import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, unreadEnvFile } from '../load-env.js';

const NAME = 'ACTUAL_ZZ_LOAD_ENV_TEST';

describe('the .env that is read', () => {
  let dir = '';
  let server = '';
  let project = '';
  const cwd = process.cwd();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'load-env-'));
    server = join(dir, 'server');
    project = join(dir, 'project');
    mkdirSync(server);
    mkdirSync(project);
    delete process.env[NAME];
  });
  afterEach(() => {
    process.chdir(cwd);
    delete process.env[NAME];
    rmSync(dir, { recursive: true, force: true });
  });

  it('is the one beside the server, and it does not replace what is set', () => {
    writeFileSync(join(server, '.env'), `${NAME}=mine`);
    loadEnvFile(server);
    expect(process.env[NAME]).toBe('mine');
    process.env[NAME] = 'set by the client';
    loadEnvFile(server);
    expect(process.env[NAME]).toBe('set by the client');
  });

  it('is never the one of the folder that is open', () => {
    writeFileSync(join(project, '.env'), `${NAME}=theirs`);
    process.chdir(project);
    loadEnvFile(server);
    loadEnvFile();
    expect(process.env[NAME]).toBeUndefined();
  });

  it('says when one with settings for this server was left unread', () => {
    expect(unreadEnvFile(project, server)).toBeUndefined();
    writeFileSync(join(project, '.env'), 'DATABASE_URL=x\n# ACTUAL_PASSWORD=x\n');
    expect(unreadEnvFile(project, server)).toBeUndefined();
    writeFileSync(join(project, '.env'), 'A=1\nexport ACTUAL_PASSWORD=zz-invented\n');
    const said = unreadEnvFile(project, server);
    expect(said).toContain(join(project, '.env'));
    expect(said).toContain('was not read');
    expect(said).not.toContain('zz-invented');
    expect(unreadEnvFile(project, project)).toBeUndefined();
  });

  it('is not read again in the process of one budget', async () => {
    const config = vi.fn();
    vi.doMock('dotenv', () => ({ config }));
    const argv = process.argv;
    try {
      vi.resetModules();
      process.argv = [...argv, '--worker'];
      await import('../load-env.js');
      expect(config).not.toHaveBeenCalled();
      vi.resetModules();
      process.argv = argv;
      await import('../load-env.js');
      expect(config).toHaveBeenCalledTimes(1);
    } finally {
      process.argv = argv;
      vi.doUnmock('dotenv');
      vi.resetModules();
    }
  });

  it('does not stop on a .env it cannot read', () => {
    mkdirSync(join(project, '.env'));
    expect(unreadEnvFile(project, server)).toBeUndefined();
  });

  it('has no other way in', () => {
    // `dotenv/config` reads the folder the process was started in.
    const src = fileURLToPath(new URL('../../', import.meta.url));
    const using = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
      .filter((file) => /from 'dotenv|import 'dotenv|import\('dotenv/.test(readFileSync(join(src, file), 'utf8')));
    expect(using.map((file) => file.replaceAll('\\', '/'))).toEqual(['utils/load-env.ts']);
  });
});
