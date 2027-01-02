import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readEnv } from './env.js';
import { join } from 'node:path';
import { homedir, hostname } from 'node:os';

export const LOCK_FILE = '.actual-mcp-lock.json';

const APP_DIR = 'actual-budget-mcp';

/**
 * Where the budget cache lives when the user has not chosen a location.
 *
 * This used to be a hardcoded `/tmp/actual-budget-mcp-data`, which was wrong
 * twice over. `/tmp` is not a path on Windows — it resolves to `C:\tmp`, off the
 * current drive root, where writing may not even be permitted. And on Unix /tmp
 * is cleared on reboot, so every restart threw away the cache and forced a full
 * budget download; on a large budget that looks like a server that hangs on
 * startup.
 *
 * The per-platform user data directory fixes both: it is writable, it is where
 * each OS expects an application's cache to live, and it survives reboots.
 */
function platformDataDir(): string {
  const home = homedir();
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), APP_DIR);
  }
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', APP_DIR);
  }
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), APP_DIR);
}

/** The directory the configuration asks for. */
export function effectiveDataDir(): string {
  return readEnv('ACTUAL_DATA_DIR') || platformDataDir();
}

/**
 * The directory this process actually holds, which is not always the
 * configured one: #71 has it step aside when a live server already holds that.
 *
 * Kept here rather than in the caller because the error messages need it too.
 * Reporting contention on the configured directory after stepping away from it
 * would name a directory this process is not touching, which is a confident
 * wrong answer of exactly the kind these messages exist to prevent.
 */
let activeDir: string | null = null;

export function activeDataDir(): string {
  return activeDir ?? effectiveDataDir();
}

export function forgetActiveDataDir(): void {
  activeDir = null;
}

/**
 * Make sure the cache directory exists before Actual is told to use it.
 *
 * `api.init()` accepts a missing directory happily; `downloadBudget()` then
 * fails with a bare `ENOENT ... scandir`. On a fresh machine the default lives
 * under /tmp, which is empty after every boot, so the very first run of a new
 * install failed every time — and the error names a file the user has never
 * heard of, so there is no way to guess that the fix is a mkdir. Worse, it
 * masks every other diagnostic: a wrong password and a wrong budget id both
 * surface as the same ENOENT, so none of the specific messages ever fire.
 *
 * Failure to create it is swallowed: Actual will raise a better-placed error
 * than anything we could invent here.
 */
export function ensureDataDirExists(dataDir: string): void {
  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    // Unwritable path, or a file where the directory should be.
  }
}

export interface LockInfo {
  pid: number;
  startedAt: string;
  version: string;
  /** One per process. Two containers can both be pid 1. */
  instance?: string;
  /** Where the pid means something: this machine, or this container. */
  place?: string;
}

/** This process, and nothing else that ever had its pid. */
const INSTANCE = randomUUID();

/**
 * The machine and, on Linux, the group of processes that see each other.
 *
 * Two containers on one volume have a name each, unless they share the
 * network of the host. The namespace tells those apart as well.
 */
function here(): string {
  try {
    return `${hostname()} ${readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return hostname();
  }
}

/**
 * How a holder in another place shows it is running: it touches its lock.
 *
 * Its pid cannot be looked up from here. A lock nobody has touched for this
 * long is taken over, so a container that was killed costs one start in
 * another folder at most, and only when it comes back within the minute.
 */
const TOUCH_MS = 15_000;
const SILENT_MS = 60_000;
const touching = new Map<string, ReturnType<typeof setInterval>>();

function keepTouching(dataDir: string): void {
  stopTouching(dataDir);
  const timer = setInterval(() => {
    try {
      if (!isOurs(readLock(dataDir))) return stopTouching(dataDir);
      const now = new Date();
      utimesSync(lockPath(dataDir), now, now);
    } catch {
      // Gone, or read-only. Never a prerequisite.
    }
  }, TOUCH_MS);
  timer.unref();
  touching.set(dataDir, timer);
}

function stopTouching(dataDir: string): void {
  clearInterval(touching.get(dataDir));
  touching.delete(dataDir);
}

function isOurs(info: LockInfo | null): boolean {
  // One written before locks had an instance goes by its pid, as it did then.
  return info !== null && (info.instance ?? INSTANCE) === INSTANCE && info.pid === process.pid;
}

/** Whether whoever wrote this lock is still running. */
function holderIsRunning(info: LockInfo, dataDir: string): boolean {
  if (isOurs(info)) return true;
  if (info.place === undefined || info.place === here()) {
    // Our own pid on another instance is one from before, whose pid we got.
    return info.pid !== process.pid && isAlive(info.pid);
  }
  try {
    return Date.now() - statSync(lockPath(dataDir)).mtimeMs < SILENT_MS;
  } catch {
    return false;
  }
}

export interface LockResult {
  acquired: boolean;
  /** The live process already using this directory, when there is one. */
  heldBy?: LockInfo;
}

/**
 * Whether a pid belongs to a process that still exists.
 *
 * Signal 0 performs the permission and existence checks without delivering
 * anything. EPERM means the process is alive but owned by someone else, which
 * still counts as "in use".
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function lockPath(dataDir: string): string {
  return join(dataDir, LOCK_FILE);
}

/** What the lock says, whoever wrote it and whether or not they are there. */
function readLock(dataDir: string): LockInfo | null {
  let raw: string;
  try {
    raw = readFileSync(lockPath(dataDir), 'utf8');
  } catch {
    return null;
  }

  let info: LockInfo;
  try {
    info = JSON.parse(raw) as LockInfo;
  } catch {
    // A truncated or hand-edited file tells us nothing; treat it as absent.
    return null;
  }

  return typeof info?.pid === 'number' ? info : null;
}

/** The live holder of this data dir, or null if nobody holds it. */
export function readDataDirLock(dataDir: string): LockInfo | null {
  const info = readLock(dataDir);
  return info !== null && holderIsRunning(info, dataDir) ? info : null;
}

/**
 * Claim this data dir, or report who already has it.
 *
 * Advisory on purpose. Two servers sharing an `ACTUAL_DATA_DIR` push the budget
 * into `out-of-sync` (#47), but refusing to start would break setups that work
 * most of the time today, and a stale lock would leave someone unable to start
 * at all. So this never blocks: it records who is here, and lets the caller
 * explain the contention when something later fails.
 *
 * When another live process holds the lock its file is left untouched, so the
 * incumbent stays nameable in error messages rather than being overwritten by
 * whoever started last.
 */
export function acquireDataDirLock(dataDir: string, version: string): LockResult {
  const holder = readDataDirLock(dataDir);
  if (holder && !isOurs(holder)) {
    return { acquired: false, heldBy: holder };
  }

  const info: LockInfo = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version,
    instance: INSTANCE,
    place: here(),
  };

  // Created exclusively so two servers starting at the same moment cannot both
  // decide the directory is free. That is not a rare race: it is what happens
  // when a machine boots and several clients launch their servers together,
  // which is exactly the case #71 is about. A plain write would let both win.
  try {
    writeFileSync(lockPath(dataDir), JSON.stringify(info), { flag: 'wx' });
    keepTouching(dataDir);
    return { acquired: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // Nobody can hold a folder that is not there, this server included.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { acquired: false };
    if (code !== 'EEXIST') {
      // A read-only directory must not stop the server: the lock is a
      // diagnostic aid, never a prerequisite.
      return { acquired: true };
    }
  }

  // The file existed. Either it is stale, in which case take it over, or
  // someone claimed it between our check and our write.
  const now = readDataDirLock(dataDir);
  if (now && !isOurs(now)) return { acquired: false, heldBy: now };
  try {
    writeFileSync(lockPath(dataDir), JSON.stringify(info));
    keepTouching(dataDir);
  } catch {
    // As above: never a prerequisite.
  }
  return { acquired: true };
}

/** Drop our own lock. A lock held by anyone else is left alone. */
export function releaseDataDirLock(dataDir: string): void {
  stopTouching(dataDir);
  try {
    if (!isOurs(readLock(dataDir))) return;
    unlinkSync(lockPath(dataDir));
  } catch {
    // Nothing to release, or someone removed it first.
  }
}

/** Where the server ended up, and why, so the caller can say so once. */
export interface ClaimedDataDir {
  /** The directory to actually open. */
  dataDir: string;
  /** The configured directory, when it was in use and we stepped aside. */
  contended?: string;
  /** The live process holding the configured directory. */
  heldBy?: LockInfo;
  /**
   * Every live server on this directory or one of its siblings.
   *
   * The count is the point (#207). A server that lands on a high-numbered
   * sibling has that many others running against the same budget, each with a
   * full copy of it on disk, and "<dir> is in use" says none of that. It was
   * found in the live test of 0.10.7, where one of the servers still holding
   * a directory had been started in a session closed weeks before.
   */
  others?: LockInfo[];
  /** True when every candidate was taken and we are sharing after all. */
  shared?: boolean;
}

/**
 * What to say at startup when this server is not on the first directory.
 *
 * The count, how long the oldest has been there, and what it costs. Not the
 * pids: what clears this is closing the sessions that left them, and a list
 * of numbers reads as something to go and kill one by one.
 *
 * From Actual 26.11 a leftover server costs one more thing: it holds a
 * session on the server as well as a directory here, and a session only ends
 * when the process shuts down in an orderly way. One that is killed outright
 * leaves its row behind for good, since those never expire (#219).
 *
 * Nothing is reclaimed on a guess, which was decided when this was written.
 * A directory whose holder is gone is taken over already, which is
 * `readDataDirLock` answering null for a pid that no longer exists. What is
 * left after that is a pid the system has handed to something else, and
 * telling that apart costs a platform-specific lookup that can be wrong.
 * Wrong puts two servers in one directory, which is the thing this mechanism
 * exists to prevent; right saves one download.
 */
export function crowdedNotice(claim: ClaimedDataDir): string | undefined {
  const others = claim.others ?? [];
  if (claim.contended === undefined || others.length === 0) return undefined;

  const total = others.length + 1;
  const oldest = others
    .map((other) => other.startedAt)
    .filter((at): at is string => typeof at === 'string' && at !== '')
    .sort()[0];
  const since = oldest === undefined ? '' : ` The oldest started on ${oldest.slice(0, 10)}.`;

  return (
    `${total} actual-budget-mcp servers are running against this budget, counting this ` +
    `one.${since} They are usually left over from sessions that were closed without ` +
    `stopping the server. This one is using ${claim.dataDir}, which holds its own copy ` +
    'of the budget: every one of them is a full download on disk and one more client ' +
    'writing to the same Actual server. Closing the ones you are not using is what ' +
    'clears this.'
  );
}

/**
 * How many siblings to try before giving up and sharing.
 *
 * Eight is far past any real setup: it means eight live servers on one machine
 * all pointed at the same directory. Past that, sharing is still better than
 * refusing to start.
 */
const MAX_SIBLINGS = 8;

/** The two places for the nth folder: beside the configured one, or in it. */
const beside = (configured: string, n: number) => `${configured}-${n}`;
const within = (configured: string, n: number) => join(configured, `.actual-mcp-${n}`);

/** Create a folder if it is missing, and say whether a budget can go in it. */
function isUsable(dir: string): boolean {
  ensureDataDirExists(dir);
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claim a data directory, stepping aside instead of sharing a contended one.
 *
 * Two servers on one directory drive the budget `out-of-sync` (#47), and the
 * lock used to do nothing about it but say so on stderr. That was not enough,
 * and #71 has the measurement: four live servers on this project's own machine,
 * all configured with the same directory, one of them already holding the
 * budget open. The warning had been printed correctly every time and nobody had
 * ever seen it.
 *
 * The constraint from #47 still holds and is still right: never refuse to
 * start. A stale lock must never leave someone unable to run the server at all.
 * So this never blocks. It picks `<dir>-2`, `-3` and so on, or a folder inside
 * `<dir>` where those cannot be created, until it finds one no live process
 * holds, which means:
 *
 *   - one server, the common case, is untouched and keeps its warm cache
 *   - a second client pays one budget download and gets a correct budget
 *   - a directory whose lock names a dead process is reclaimed, not abandoned,
 *     so these do not pile up after a reboot
 *
 * Stepping aside applies to an explicitly configured ACTUAL_DATA_DIR too. That
 * is deliberate, and it is the case that actually bites: the four servers
 * measured in #71 all had it set to the same path. Honouring the setting to the
 * letter would mean corrupting the budget it points at.
 */
/**
 * Every live server on the configured directory or one of its siblings.
 *
 * Counted after the choice and never used to make it, which keeps the two
 * questions apart: where this server goes is decided by the first directory
 * it can take, and how many others are running is decided by all of them.
 *
 * Counting only the ones it walked past is what the search leaves behind. The
 * search stops at the first free directory, and a closed session leaves a
 * free directory in the middle: with a live server on the first, a dead lock
 * on the second and live servers on the third and fourth, it stops at the
 * second and would report one neighbour out of three.
 */
function liveNeighbours(configured: string): LockInfo[] {
  const found: LockInfo[] = [];
  const dirs = [configured];
  for (let n = 2; n <= MAX_SIBLINGS; n++) dirs.push(beside(configured, n), within(configured, n));
  for (const dir of dirs) {
    const lock = readDataDirLock(dir);
    if (lock && !isOurs(lock)) found.push(lock);
  }
  return found;
}

export function claimDataDir(version: string): ClaimedDataDir {
  const configured = effectiveDataDir();

  ensureDataDirExists(configured);
  // Not held by anybody, whether or not it can be used: when it cannot, Actual
  // has the better error, and another folder is not what was asked for.
  if (acquireDataDirLock(configured, version).heldBy === undefined) {
    activeDir = configured;
    return { dataDir: configured };
  }

  for (let n = 2; n <= MAX_SIBLINGS; n++) {
    // In a container the configured folder is a volume at the root, and the
    // user the server runs as cannot create another one beside it.
    const candidate = [beside(configured, n), within(configured, n)].find(isUsable);
    if (candidate === undefined) break;
    if (acquireDataDirLock(candidate, version).acquired) {
      activeDir = candidate;
      return {
        dataDir: candidate,
        contended: configured,
        heldBy: readDataDirLock(configured) ?? undefined,
        others: liveNeighbours(configured),
      };
    }
  }

  // Everything is taken. Sharing is wrong, and not starting is worse.
  ensureDataDirExists(configured);
  activeDir = configured;
  return {
    dataDir: configured,
    contended: configured,
    heldBy: readDataDirLock(configured) ?? undefined,
    others: liveNeighbours(configured),
    shared: true,
  };
}
