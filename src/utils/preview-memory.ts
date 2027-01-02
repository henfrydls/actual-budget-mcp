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

const shown = new Map<string, { facts: string; at: number }>();

export function rememberPreview(key: string, facts: unknown): void {
  shown.delete(key);
  shown.set(key, { facts: JSON.stringify(facts), at: Date.now() });
  // The oldest is the first: each one goes in at the end.
  if (shown.size > MOST) shown.delete(shown.keys().next().value!);
}

/** Whether a preview was given and what it said is no longer so. */
export function previewChanged(key: string, facts: unknown): boolean {
  const last = shown.get(key);
  if (last === undefined || Date.now() - last.at > KEPT_MS) return false;
  return last.facts !== JSON.stringify(facts);
}

export function forgetPreview(key: string): void {
  shown.delete(key);
}

/** For tests: as if the process had just started. */
export function resetPreviews(): void {
  shown.clear();
}
