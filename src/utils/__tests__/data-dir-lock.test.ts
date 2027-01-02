import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  acquireDataDirLock,
  releaseDataDirLock,
  readDataDirLock,
  ensureDataDirExists,
  LOCK_FILE,
} from '../data-dir-lock.js';

describe('data dir lock', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lock-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('acquires the lock when the directory is free', () => {
    const result = acquireDataDirLock(dir, '0.8.1');

    expect(result.acquired).toBe(true);
    expect(result.heldBy).toBeUndefined();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(true);
  });

  it('records our pid so another process can name us', () => {
    acquireDataDirLock(dir, '0.8.1');

    expect(readDataDirLock(dir)?.pid).toBe(process.pid);
  });

  it('reports contention when a live process already holds it', () => {
    // A pid that is certainly alive and is not us: the parent process.
    const otherPid = process.ppid;
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ pid: otherPid, startedAt: new Date().toISOString(), version: '0.8.1' }),
    );

    const result = acquireDataDirLock(dir, '0.8.1');

    expect(result.acquired).toBe(false);
    expect(result.heldBy?.pid).toBe(otherPid);
  });

  it('leaves the incumbent lock alone so the error can still name it', () => {
    const otherPid = process.ppid;
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ pid: otherPid, startedAt: '2026-01-01T00:00:00.000Z', version: '0.8.1' }),
    );

    acquireDataDirLock(dir, '0.8.1');

    expect(readDataDirLock(dir)?.pid).toBe(otherPid);
  });

  it('takes over a stale lock left by a dead process', () => {
    // Very high pid that no live process can plausibly own.
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ pid: 4194303, startedAt: '2020-01-01T00:00:00.000Z', version: '0.1.0' }),
    );

    const result = acquireDataDirLock(dir, '0.8.1');

    expect(result.acquired).toBe(true);
    expect(readDataDirLock(dir)?.pid).toBe(process.pid);
  });

  it('re-acquiring in the same process is not contention', () => {
    acquireDataDirLock(dir, '0.8.1');
    const again = acquireDataDirLock(dir, '0.8.1');

    expect(again.acquired).toBe(true);
  });

  it('treats an unreadable lock file as absent rather than failing', () => {
    writeFileSync(join(dir, LOCK_FILE), 'not json at all');

    const result = acquireDataDirLock(dir, '0.8.1');

    expect(result.acquired).toBe(true);
  });

  it('never throws when the directory does not exist', () => {
    const missing = join(dir, 'nope', 'deeper');

    expect(acquireDataDirLock(missing, '0.8.1')).toEqual({ acquired: false });
    expect(readDataDirLock(missing)).toBeNull();
  });

  it('releases only its own lock', () => {
    acquireDataDirLock(dir, '0.8.1');
    releaseDataDirLock(dir);

    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  it('does not release a lock held by someone else', () => {
    const otherPid = process.ppid;
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ pid: otherPid, startedAt: new Date().toISOString(), version: '0.8.1' }),
    );

    releaseDataDirLock(dir);

    expect(readDataDirLock(dir)?.pid).toBe(otherPid);
  });

  it('reports no holder once the lock is gone', () => {
    expect(readDataDirLock(dir)).toBeNull();
  });

  it('ignores a lock whose owner has died when reporting a holder', () => {
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ pid: 4194303, startedAt: '2020-01-01T00:00:00.000Z', version: '0.1.0' }),
    );

    expect(readDataDirLock(dir)).toBeNull();
  });
});

describe('ensureDataDirExists', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'datadir-test-'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('creates the directory when it is missing', () => {
    const target = join(base, 'not-there');

    ensureDataDirExists(target);

    expect(existsSync(target)).toBe(true);
  });

  it('creates missing parents too, so a nested default works on a fresh machine', () => {
    const target = join(base, 'a', 'b', 'c');

    ensureDataDirExists(target);

    expect(existsSync(target)).toBe(true);
  });

  it('leaves an existing directory alone', () => {
    writeFileSync(join(base, 'keep.txt'), 'x');

    ensureDataDirExists(base);

    expect(existsSync(join(base, 'keep.txt'))).toBe(true);
  });

  it('never throws when the directory cannot be created', () => {
    // A path under a regular file can never be a directory.
    const file = join(base, 'a-file');
    writeFileSync(file, 'x');

    expect(() => ensureDataDirExists(join(file, 'nested'))).not.toThrow();
  });
});

describe('a lock written in another container', () => {
  let dir = '';
  const file = () => join(dir, LOCK_FILE);
  const theirs = (over: Record<string, unknown> = {}) =>
    writeFileSync(
      file(),
      JSON.stringify({
        // Both are pid 1 in theirs. Here, ours.
        pid: process.pid,
        startedAt: '2026-01-01T00:00:00.000Z',
        version: '0.15.0',
        instance: 'another',
        place: 'another-container pid:[1]',
        ...over,
      }),
    );
  const age = (seconds: number) => {
    const then = new Date(Date.now() - seconds * 1000);
    utimesSync(file(), then, then);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lock-test-'));
  });
  afterEach(() => {
    releaseDataDirLock(dir);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is respected although it has our pid', () => {
    theirs();
    expect(acquireDataDirLock(dir, '0.15.0').acquired).toBe(false);
    releaseDataDirLock(dir);
    expect(readDataDirLock(dir)?.instance).toBe('another');
  });

  it('is respected although no process here has its pid', () => {
    theirs({ pid: 2 ** 30 });
    expect(acquireDataDirLock(dir, '0.15.0').acquired).toBe(false);
  });

  it('is taken over when nobody has touched it for a while', () => {
    theirs();
    age(120);
    expect(acquireDataDirLock(dir, '0.15.0').acquired).toBe(true);
    expect(readDataDirLock(dir)?.instance).not.toBe('another');
  });

  it('with our pid and our place is from before, and is taken over at once', () => {
    acquireDataDirLock(dir, '0.15.0');
    const { place } = JSON.parse(readFileSync(file(), 'utf8')) as { place: string };
    releaseDataDirLock(dir);
    theirs({ place });
    expect(acquireDataDirLock(dir, '0.15.0').acquired).toBe(true);
  });

  it('is kept fresh by whoever holds it, until it is let go', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    acquireDataDirLock(dir, '0.15.0');
    age(120);
    vi.advanceTimersByTime(20_000);
    expect(Date.now() - statSync(file()).mtimeMs).toBeLessThan(10_000);
    // Not one that somebody else took meanwhile.
    theirs();
    age(120);
    vi.advanceTimersByTime(20_000);
    expect(Date.now() - statSync(file()).mtimeMs).toBeGreaterThan(100_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
