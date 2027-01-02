/**
 * What the last preview of each thing said would be lost.
 *
 * A preview counted 0 transactions, more arrived from another client, and the
 * confirmation deleted them under a reply that still said 0. So a confirmation
 * that finds other figures than the ones shown gives the preview again.
 *
 * In memory and best effort: with nothing remembered, after a restart or when
 * no preview was asked for, a confirmation goes ahead as it always has.
 */
const KEPT_MS = 30 * 60_000;
const MOST = 200;

/** `facts` is what would be lost, and `choice` what the call chose to do with it. */
export interface Shown {
  facts: unknown;
  choice?: unknown;
}

const text = ({ facts, choice }: Shown) => ({
  facts: JSON.stringify(facts),
  choice: JSON.stringify(choice ?? null),
});

const shown = new Map<string, ReturnType<typeof text> & { at: number }>();

export function rememberPreview(key: string, now: Shown): void {
  shown.delete(key);
  shown.set(key, { ...text(now), at: Date.now() });
  // The oldest is the first: each one goes in at the end.
  if (shown.size > MOST) shown.delete(shown.keys().next().value!);
}

/** Which half of the preview that was given is no longer so. */
export function previewChanged(key: string, now: Shown): { facts: boolean; choice: boolean } {
  const last = shown.get(key);
  if (last === undefined || Date.now() - last.at > KEPT_MS) {
    return { facts: false, choice: false };
  }
  const { facts, choice } = text(now);
  return { facts: last.facts !== facts, choice: last.choice !== choice };
}

export function forgetPreview(key: string): void {
  shown.delete(key);
}

/** For tests: as if the process had just started. */
export function resetPreviews(): void {
  shown.clear();
}
