import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireConfirmation } from '../confirm.js';
import { previewChanged, rememberPreview, resetPreviews } from '../preview-memory.js';

const ask = (total: number, confirm?: boolean) =>
  requireConfirmation({
    subject: 'Payee "Shop"',
    losses: [`  Transactions: ${total}`],
    losing: { key: 'payee p1', facts: { total } },
    input: { confirm },
  });

describe('a confirmation against the preview that was shown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPreviews();
  });
  afterEach(() => vi.useRealTimers());

  it('shows the preview again when the figures changed, and then goes ahead', () => {
    ask(0);

    const second = ask(1, true);
    expect(second.confirmed).toBe(false);
    expect(second.lines[0]).toContain('The budget changed since this was last shown');
    expect(second.lines.join('\n')).toContain('Transactions: 1');

    expect(ask(1, true).confirmed).toBe(true);
  });

  it('goes ahead when they did not change', () => {
    ask(3);
    expect(ask(3, true).confirmed).toBe(true);
  });

  it('goes ahead when no preview was shown', () => {
    expect(ask(3, true).confirmed).toBe(true);
  });

  it('forgets one after half an hour', () => {
    ask(0);
    vi.advanceTimersByTime(31 * 60_000);
    expect(ask(1, true).confirmed).toBe(true);
  });

  it('keeps the newest 200', () => {
    for (let i = 0; i <= 200; i++) rememberPreview(`k${i}`, { facts: 0 });
    expect(previewChanged('k0', { facts: 1 }).facts).toBe(false);
    expect(previewChanged('k1', { facts: 1 }).facts).toBe(true);
  });
});
