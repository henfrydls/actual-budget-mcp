import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimDataDir, crowdedNotice, readDataDirLock, LOCK_FILE } from '../data-dir-lock.js';

let root: string;

/** A lock file naming a process that is certainly alive: this one. */
const liveLock = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, LOCK_FILE),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), version: '0.0.0' }),
  );
};

/** A live lock that says it has been there since a given day. */
const liveLockFrom = (dir: string, startedAt: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, LOCK_FILE),
    JSON.stringify({ pid: process.pid, startedAt, version: '0.0.0' }),
  );
};

/**
 * A lock held by a live process that is not this one.
 *
 * `process.ppid` is the vitest process that started this worker, so it is
 * alive for as long as the test is. The other helpers name this process,
 * which works while `process.pid` is mocked to something that does not
 * exist, and that is exactly the case that cannot see whether this server
 * counts itself.
 */
const liveLockHeldByAnother = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, LOCK_FILE),
    JSON.stringify({ pid: process.ppid, startedAt: '2001-01-01T00:00:00.000Z', version: '0.0.0' }),
  );
};

/** A lock naming a pid that cannot exist, standing in for a crashed server. */
const deadLock = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, LOCK_FILE),
    JSON.stringify({ pid: 2 ** 30, startedAt: '2026-01-01T00:00:00.000Z', version: '0.0.0' }),
  );
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claim-test-'));
  process.env.ACTUAL_DATA_DIR = join(root, 'cache');
});

afterEach(() => {
  delete process.env.ACTUAL_DATA_DIR;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('claiming a data dir that another server may be using', () => {
  it('uses the configured directory when nobody holds it', () => {
    const claim = claimDataDir('1.0.0');

    expect(claim.dataDir).toBe(join(root, 'cache'));
    expect(claim.contended).toBeUndefined();
    expect(claim.shared).toBeUndefined();
  });

  it('creates the directory, since a missing one masks every later error', () => {
    claimDataDir('1.0.0');

    expect(existsSync(join(root, 'cache'))).toBe(true);
  });

  it('records itself as the holder', () => {
    claimDataDir('1.0.0');

    expect(readDataDirLock(join(root, 'cache'))?.pid).toBe(process.pid);
  });

  it('steps aside rather than sharing a directory a live server holds', () => {
    // A different process cannot be faked with our own pid, so the lock is
    // written first and the claim then finds it taken.
    liveLock(join(root, 'cache'));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_001);

    const claim = claimDataDir('1.0.0');

    expect(claim.dataDir).toBe(join(root, 'cache-2'));
    expect(claim.contended).toBe(join(root, 'cache'));
    expect(claim.shared).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('keeps stepping aside past several live servers', () => {
    liveLock(join(root, 'cache'));
    liveLock(join(root, 'cache-2'));
    liveLock(join(root, 'cache-3'));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_002);

    expect(claimDataDir('1.0.0').dataDir).toBe(join(root, 'cache-4'));
    vi.restoreAllMocks();
  });

  it('keeps every live server around it, not just the first', () => {
    // The count is what the startup line is for (#207): landing on `-4` means
    // three others are running, and naming only the holder of the first
    // directory says nothing about the other two.
    liveLock(join(root, 'cache'));
    liveLock(join(root, 'cache-2'));
    liveLock(join(root, 'cache-3'));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_003);

    const claim = claimDataDir('1.0.0');
    vi.restoreAllMocks();

    expect(claim.others).toHaveLength(3);
  });

  it('counts the ones behind a directory that was freed', () => {
    // The case a closed session leaves: the search stops at the first free
    // directory, and the free one is in the middle. Counting only what it
    // walked past reported one neighbour out of three, and the oldest it
    // named was a server that had started that morning.
    liveLockFrom(join(root, 'cache'), '2001-02-02T00:00:00.000Z');
    deadLock(join(root, 'cache-2'));
    liveLockFrom(join(root, 'cache-3'), '2001-01-01T00:00:00.000Z');
    liveLock(join(root, 'cache-4'));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_006);

    const claim = claimDataDir('1.0.0');
    const notice = crowdedNotice(claim)!;
    vi.restoreAllMocks();

    expect(claim.dataDir, 'the choice is unchanged').toBe(join(root, 'cache-2'));
    expect(claim.others).toHaveLength(3);
    expect(notice).toContain('4 actual-budget-mcp servers');
    expect(notice).toContain('The oldest started on 2001-01-01.');
  });

  it('reclaims a directory whose holder is gone instead of leaving it behind', () => {
    // The state after a crash or a reboot. Abandoning these would grow a new
    // cache directory on every restart.
    deadLock(join(root, 'cache'));

    const claim = claimDataDir('1.0.0');

    expect(claim.dataDir).toBe(join(root, 'cache'));
    expect(claim.contended).toBeUndefined();
  });

  it('never refuses to start, even when every candidate is taken', () => {
    liveLock(join(root, 'cache'));
    for (let n = 2; n <= 8; n++) liveLock(join(root, `cache-${n}`));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_003);

    const claim = claimDataDir('1.0.0');

    // Sharing is wrong. Not starting is worse, and #47 settled that.
    expect(claim.dataDir).toBe(join(root, 'cache'));
    expect(claim.shared).toBe(true);
    vi.restoreAllMocks();
  });

  it('leaves the incumbent nameable, so the warning can say who is there', () => {
    const incumbent = process.pid;
    liveLock(join(root, 'cache'));
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_004);

    const claim = claimDataDir('1.0.0');

    expect(claim.heldBy?.pid).toBe(incumbent);
    vi.restoreAllMocks();
  });
});

/**
 * What the server says at startup when it is not on the first directory.
 *
 * In the live test of 0.10.7 the line named one directory and one pid, while
 * several servers were running against the same budget and one of them had
 * been left by a session closed weeks earlier. Nothing said so.
 */
describe('the line about a crowded directory', () => {
  it('counts them, including this one, and says since when', () => {
    // The oldest second, on purpose: the directories are met in order and
    // the one it met first is not the one that has been there longest.
    liveLockFrom(join(root, 'cache'), '2001-02-02T00:00:00.000Z');
    liveLockFrom(join(root, 'cache-2'), '2001-01-01T00:00:00.000Z');
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_004);

    const notice = crowdedNotice(claimDataDir('1.0.0'))!;
    vi.restoreAllMocks();

    expect(notice).toContain('3 actual-budget-mcp servers');
    expect(notice, 'the oldest, not whichever came first').toContain(
      'The oldest started on 2001-01-01.',
    );
    expect(notice).toContain('left over from sessions');
    expect(notice).toContain('Closing the ones you are not using');
  });

  it('names no pids', () => {
    // What clears this is closing the sessions that left them. A list of
    // numbers reads as something to go and kill one by one.
    liveLockFrom(join(root, 'cache'), '2001-01-01T00:00:00.000Z');
    vi.spyOn(process, 'pid', 'get').mockReturnValue(999_005);

    const notice = crowdedNotice(claimDataDir('1.0.0'))!;
    vi.restoreAllMocks();

    expect(notice).not.toMatch(/pid/i);
    expect(notice).not.toContain(String(process.pid));
  });

  it('does not count itself among them', () => {
    // With a real pid in its own lock, a count that forgets to skip this
    // server reads one too many, and the number is the whole point of the
    // line. The other tests cannot see it: they mock `process.pid` to
    // something that does not exist, so this server's own lock reads as a
    // dead one and is skipped for the wrong reason.
    liveLockHeldByAnother(join(root, 'cache'));

    const claim = claimDataDir('1.0.0');

    expect(claim.dataDir).toBe(join(root, 'cache-2'));
    expect(claim.others, 'the neighbour, not the neighbour and itself').toHaveLength(1);
    expect(crowdedNotice(claim)).toContain('2 actual-budget-mcp servers');
  });

  it('says nothing when this server has the directory to itself', () => {
    expect(crowdedNotice(claimDataDir('1.0.0'))).toBeUndefined();
  });

  it('says nothing when the holder was gone and the directory was reclaimed', () => {
    deadLock(join(root, 'cache'));

    expect(crowdedNotice(claimDataDir('1.0.0'))).toBeUndefined();
  });
});

// A volume at the root of a container: the user the server runs as can write
// in it and cannot create anything beside it. Root can, so it is skipped there.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a data dir with nothing writable beside it',
  () => {
    let cache: string;
    /** The lock of a server in another container, touched some seconds ago. */
    const elsewhere = (dir: string, secondsAgo: number) => {
      const file = join(dir, LOCK_FILE);
      writeFileSync(
        file,
        JSON.stringify({
          pid: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
          version: '0.0.0',
          instance: 'another',
          place: 'another-container',
        }),
      );
      const at = new Date(Date.now() - secondsAgo * 1000);
      utimesSync(file, at, at);
    };
    beforeEach(() => {
      cache = join(root, 'cache');
      mkdirSync(cache);
      chmodSync(root, 0o555);
    });
    afterEach(() => chmodSync(root, 0o755));

    it('steps aside to a folder that works, inside the configured one', () => {
      elsewhere(cache, 5);
      const claim = claimDataDir('1.0.0');

      expect(claim.contended).toBe(cache);
      expect(claim.dataDir.startsWith(cache + '/')).toBe(true);
      writeFileSync(join(claim.dataDir, 'budget'), 'x');
      expect(readFileSync(join(claim.dataDir, 'budget'), 'utf8')).toBe('x');
      expect(readDataDirLock(claim.dataDir)?.pid).toBe(process.pid);
      expect(claim.others).toHaveLength(1);
    });

    it('goes past the folders that others are in, and counts them', () => {
      elsewhere(cache, 5);
      const second = join(cache, '.actual-mcp-2');
      mkdirSync(second);
      elsewhere(second, 5);
      const claim = claimDataDir('1.0.0');

      expect(claim.dataDir).toBe(join(cache, '.actual-mcp-3'));
      expect(claim.others).toHaveLength(2);
    });

    it('uses the configured one when its last holder has gone quiet', () => {
      elsewhere(cache, 120);
      expect(claimDataDir('1.0.0').dataDir).toBe(cache);
    });

    it('stays on a configured folder that cannot be created, and says nothing else has it', () => {
      process.env.ACTUAL_DATA_DIR = join(root, 'missing');
      const claim = claimDataDir('1.0.0');
      expect(claim).toEqual({ dataDir: join(root, 'missing') });
    });
  },
);
