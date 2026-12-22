import { findSavedRowsByMarker, type SavedRow } from './write-marker.js';
import { updatePreservingChildAmount } from './transactions.js';

/**
 * Whether the two rows of a transfer are marked cleared, seen from the row
 * that was written: `here` is its own account and `there` is the other one.
 */
export type TransferCleared = 'both' | 'neither' | 'here' | 'there';

const linked = (rows: SavedRow[]): Array<SavedRow & { transferId: string }> =>
  rows.filter((row): row is SavedRow & { transferId: string } => row.transferId !== null);

/**
 * Mark the matching row of each transfer cleared, when the row that was
 * written is (#304).
 *
 * The engine writes the matching row itself, always with `cleared: false`,
 * whatever the first row says. So a card payment recorded as cleared left the
 * card side waiting to be cleared by hand.
 *
 * One case is left alone. Any update to a transfer makes the engine copy the
 * notes of the updated row onto the other one, so if a rule gave the matching
 * row a note of its own, clearing it would replace the note the caller wrote.
 * The reply says which side was left, because it is read from the budget.
 *
 * It never throws. By the time this runs the transfer is in the budget, and an
 * error here would be reported as a transfer that failed, which is what makes
 * a caller send it twice.
 */
export async function clearMatchingRows(written: SavedRow[]): Promise<void> {
  try {
    const cleared = linked(written).filter((row) => row.cleared);
    const others = await findSavedRowsByMarker(cleared.map((row) => row.transferId));
    for (const row of cleared) {
      const other = others?.get(row.transferId);
      if (!other || other.cleared || other.notes !== row.notes) continue;
      await updatePreservingChildAmount(other.id, { cleared: true, amount: other.amount });
    }
  } catch (error) {
    // stderr, never stdout, which is the MCP protocol channel.
    console.error('[transfer] could not mark the matching row cleared:', error);
  }
}

/**
 * How both sides of each transfer ended up, by the id of the row written.
 *
 * Read after the sync and not worked out from what was asked, since a rule can
 * set the flag on either row. A transfer missing from the map could not be
 * read back.
 */
export async function readTransferCleared(
  written: SavedRow[],
): Promise<Map<string, TransferCleared>> {
  const rows = linked(written);
  const now = await findSavedRowsByMarker(rows.flatMap((row) => [row.id, row.transferId]));
  const states = new Map<string, TransferCleared>();
  for (const { id, transferId } of rows) {
    const here = now?.get(id);
    const there = now?.get(transferId);
    if (!here || !there) continue;
    states.set(
      id,
      here.cleared ? (there.cleared ? 'both' : 'here') : there.cleared ? 'there' : 'neither',
    );
  }
  return states;
}

/** The state in words, with the accounts named when the sides differ. */
function describeState(state: TransferCleared | undefined, here: string, there: string): string {
  switch (state) {
    case 'both':
      return 'both sides';
    case 'neither':
      return 'neither side';
    case 'here':
      return `only ${here}, not ${there}`;
    case 'there':
      return `only ${there}, not ${here}`;
    default:
      return 'could not be read back';
  }
}

/**
 * One line for one transaction, which is usually one transfer and is several
 * when a rule split it. Parts that ended up the same are said once.
 *
 * The other account is read from the row, because a rule can send the money
 * somewhere other than where it was asked to go (#184).
 */
export function describeCleared(options: {
  written: SavedRow[];
  states: Map<string, TransferCleared>;
  accounts: Array<{ id: string; name: string }>;
  here: string;
}): string {
  const { written, states, accounts, here } = options;
  const texts = linked(written).map((row) =>
    describeState(
      states.get(row.id),
      here,
      accounts.find((a) => a.id === row.payeeTransferAccount)?.name ?? 'the other account',
    ),
  );
  return [...new Set(texts)].join('; ') || describeState(undefined, here, '');
}
