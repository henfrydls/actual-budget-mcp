import { beforeEach, describe, expect, it, vi } from 'vitest';

const sync = vi.fn();
vi.mock('@actual-app/api', () => ({ sync: () => sync() }));
vi.mock('../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
  reauthenticate: vi.fn(),
}));

import { registerAllTools } from '../index.js';
import { ADDS_ONLY } from '../../utils/fresh-writes.js';
import { resetSyncClock } from '../../utils/sync-clock.js';

type Handler = (args: unknown) => Promise<{ content: Array<{ text: string }> }>;

/**
 * Every real tool, with a server that does not answer.
 *
 * A tool added later is refused here until it is named as one that only adds,
 * so forgetting to decide leaves it on the strict side.
 */
describe('which writes go ahead without the server', () => {
  const writes = new Map<string, Handler>();
  registerAllTools({
    tool: (...args: unknown[]) => {
      const readOnly = args.some(
        (a) => (a as { readOnlyHint?: boolean } | undefined)?.readOnlyHint === true,
      );
      if (!readOnly) writes.set(String(args[0]), args[args.length - 1] as Handler);
    },
  } as never);

  beforeEach(() => {
    resetSyncClock();
    sync.mockReset().mockRejectedValue(new Error('down'));
  });

  it('only the ones that add something, and the repair', async () => {
    const ran: string[] = [];
    for (const [name, handler] of writes) {
      const said = await handler({}).then(
        (r) => r.content[0].text,
        (e: Error) => `threw: ${e.message}`,
      );
      if (!said.startsWith('Error: Nothing was done. This changes what is already')) ran.push(name);
    }
    expect(writes.size).toBeGreaterThan(20);
    expect([...ADDS_ONLY].filter((name) => !name.startsWith('create_'))).toEqual([]);
    expect(ran.sort()).toEqual([...ADDS_ONLY, 'repair_sync'].sort());
  });
});
