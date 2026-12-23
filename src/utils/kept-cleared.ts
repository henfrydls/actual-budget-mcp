import type { SavedRow } from './write-marker.js';

/**
 * Why a row cannot take this value of `cleared`, or null when it can (#342).
 *
 * Both writes go through without a complaint, measured against the engine:
 *
 *  - a reconciled row is left reconciled and not cleared, a state the app does
 *    not let anyone reach;
 *  - a part of a split keeps what the split has.
 */
export function clearedRefusal(row: SavedRow, cleared: boolean): string | null {
  if (row.cleared === cleared) return null;
  if (row.reconciled && !cleared) return 'is reconciled, so it has to stay cleared';
  if (row.parentId !== null) {
    return `is part of a split, which decides whether it is cleared. Pass ${row.parentId} instead`;
  }
  return null;
}
