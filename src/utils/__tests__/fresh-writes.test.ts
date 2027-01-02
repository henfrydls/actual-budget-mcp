import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', () => ({ default: {}, sync: vi.fn(), utils: {} }));
vi.mock('../currency.js', () => ({ refreshBudgetDecimalPlaces: vi.fn() }));
vi.mock('../../connection.js', () => ({
  reauthenticate: vi.fn(),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { runFresh, WAITED_META } from '../fresh-writes.js';
import { resetSyncClock, syncNow, withSyncScope } from '../sync-clock.js';
import { syncFailureNotice } from '../write-notice.js';

const reply = (text = 'done') => ({ content: [{ type: 'text', text }] });
const textOf = (r: { content: Array<{ text: string }> }) => r.content[0].text;
/** The write and what its notice says, as the registration puts them together. */
const write = async (tool: string, body: () => Promise<ReturnType<typeof reply>>, ctx?: object) => {
  const { result, scope } = (await withSyncScope(() => runFresh(tool, ctx, body))) as never as {
    result: ReturnType<typeof reply> & { isError?: boolean };
    scope: never;
  };
  return { result, notice: syncFailureNotice(scope) };
};
const CHANGES = 'update_budget_amount';
const ADDS = 'create_transaction';

describe('a write on a fresh copy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSyncClock();
    vi.mocked(api.sync).mockReset().mockResolvedValue(undefined as never);
    vi.mocked(ensureConnection).mockReset().mockResolvedValue(undefined as never);
  });
  afterEach(() => vi.useRealTimers());

  it('pulls before the write', async () => {
    const order: string[] = [];
    vi.mocked(api.sync).mockImplementation((async () => void order.push('pull')) as never);
    await write(CHANGES, async () => (order.push('write'), reply()));
    expect(order).toEqual(['pull', 'write']);
  });

  it('refuses a change when the pull failed, and lets an addition through with a notice', async () => {
    vi.mocked(api.sync).mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
    const body = vi.fn(async () => reply());

    const change = await write(CHANGES, body);
    expect(change.result.isError).toBe(true);
    expect(textOf(change.result)).toMatch(/Nothing was done.*You can call it again/);
    expect(body).not.toHaveBeenCalled();

    const added = await write(ADDS, async () => (await syncNow(), body()));
    expect(body).toHaveBeenCalledOnce();
    expect(added.notice).toContain('may be here twice');
  });

  it('leaves that notice out when the tool asked instead of writing', async () => {
    vi.mocked(api.sync).mockRejectedValueOnce(new Error('down'));
    expect((await write(ADDS, async () => reply('Is this one new?'))).notice).toBeUndefined();
  });

  it('stops waiting for a pull with no answer after 15 seconds', async () => {
    vi.mocked(api.sync).mockReturnValue(new Promise(() => {}) as never);
    const body = vi.fn(async () => reply());
    const call = write(CHANGES, body);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(textOf((await call).result)).toContain('Nothing was done');
    expect(body).not.toHaveBeenCalled();
  });

  it('does not count a sync that began before the call', async () => {
    let finish!: () => void;
    vi.mocked(api.sync).mockReturnValueOnce(new Promise<void>((r) => (finish = r)) as never);
    const earlier = syncNow();
    await vi.advanceTimersByTimeAsync(10);
    const body = vi.fn(async () => reply());
    const call = write(CHANGES, body);
    await vi.advanceTimersByTimeAsync(10);
    expect(body).not.toHaveBeenCalled();

    finish();
    await earlier;
    await call;
    expect(api.sync).toHaveBeenCalledTimes(2);
    expect(body).toHaveBeenCalledOnce();
  });

  it('shares one pull among calls that arrived together', async () => {
    vi.mocked(api.sync).mockImplementation(
      () => new Promise<void>((r) => setTimeout(r, 5)) as never,
    );
    const calls = Promise.all([1, 2, 3].map(() => write(CHANGES, async () => reply())));
    await vi.advanceTimersByTimeAsync(100);
    await calls;
    expect(api.sync).toHaveBeenCalledTimes(1);
  });

  it('does not run later a write that it said was not run', async () => {
    let finish!: () => void;
    const first = write(CHANGES, () => new Promise((r) => (finish = () => r(reply()))));
    await vi.advanceTimersByTimeAsync(0);
    const body = vi.fn(async () => reply());
    const second = write(CHANGES, body);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(textOf((await second).result)).toMatch(/Nothing was done.*still being made/);

    finish();
    await first;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(body).not.toHaveBeenCalled();
  });

  it('counts the time a worker was told the call had waited', async () => {
    vi.mocked(api.sync).mockReturnValue(new Promise(() => {}) as never);
    const ctx = { mcpReq: { _meta: { [WAITED_META]: 30_000 } } };
    let answered = false;
    const call = write(CHANGES, async () => reply(), ctx).finally(() => (answered = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(answered).toBe(true);
    await call;
  });

  it('does not start a write the client cancelled', async () => {
    const gone = new AbortController();
    vi.mocked(api.sync).mockImplementation((async () => gone.abort()) as never);
    const body = vi.fn(async () => reply());
    const { result } = await write(ADDS, body, { mcpReq: { signal: gone.signal } });
    expect(textOf(result)).toContain('cancelled before it started');
    expect(body).not.toHaveBeenCalled();
  });

  it('answers in 20 seconds when the push gets no reply, and says it is still going', async () => {
    vi.mocked(api.sync)
      .mockResolvedValueOnce(undefined as never)
      .mockReturnValue(new Promise(() => {}) as never);
    const call = write(CHANGES, async () => {
      await syncNow();
      return reply();
    });
    await vi.advanceTimersByTimeAsync(20_000);
    const { notice } = await call;
    expect(notice).toContain('still being sent');
    expect(notice).toContain('Do not repeat the call');
  });

  it('says the budget is still opening rather than waiting past the limit', async () => {
    vi.mocked(ensureConnection).mockReturnValue(new Promise(() => {}) as never);
    const call = write(ADDS, async () => reply());
    await vi.advanceTimersByTimeAsync(35_000);
    expect(textOf((await call).result)).toContain('still opening');
  });
});
