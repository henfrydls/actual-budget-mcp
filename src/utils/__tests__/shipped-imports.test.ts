import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

/**
 * What is published imports only what an install brings. Two helpers of the
 * tests were shipped, and they needed typescript, which nobody gets.
 */
describe('the published files', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && !file.split(path.sep).includes('__tests__'),
  );
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
    dependencies: Record<string, string>;
  };

  it('need no development dependency', () => {
    expect(files.length).toBeGreaterThan(50);
    const missing = files.flatMap((file) =>
      [...readFileSync(path.join('src', file), 'utf8').matchAll(/^(?:import|export)\b[^;]*?from '([^'.][^']*)'/gm)]
        .map(([, name]) => name)
        .filter((name) => !name.startsWith('node:') && !builtinModules.includes(name))
        .map((name) => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'))
        .filter((name) => !(name in dependencies))
        .map((name) => `${file}: ${name}`),
    );
    expect(missing).toEqual([]);
  });
});
