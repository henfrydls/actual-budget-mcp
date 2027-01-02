import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * The line people paste into issues. Checked as source rather than by running
 * the server: it is printed at module scope, before anything can be stubbed.
 */
describe('the startup diagnostic line', () => {
  const source = readFileSync('src/index.ts', 'utf8');

  it('reports the N-API version, which is what decides whether it can run', () => {
    // The floor is an N-API floor; a reader looking at `abi 127` cannot tell
    // whether their Node is new enough, and that is the question.
    expect(source).toMatch(/napi \$\{process\.versions\.napi/);
  });

  it('says nothing about a binary being installed', () => {
    // The package finds its own. `not-bundled` was printed on bundles that
    // carried eight of them.
    expect(source).not.toMatch(/abi-install|sqlite=/);
  });
});
