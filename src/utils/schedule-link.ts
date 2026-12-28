import * as api from '@actual-app/api';
import { findSavedRow, type SavedRow } from './write-marker.js';

export interface ScheduleRef {
  id: string;
  name?: string | null;
  completed?: boolean;
}

/** A schedule in words. Actual lets one have no name. */
export function scheduleLabel(schedule: ScheduleRef): string {
  const name = schedule.name ? schedule.name : `(unnamed, ${schedule.id})`;
  return schedule.completed ? `${name} (finished)` : name;
}

/** What a saved row is linked to, in words, or null. */
export function linkedTo(row: SavedRow): string | null {
  if (row.schedule === null) return null;
  return row.scheduleName ?? `(unnamed, ${row.schedule})`;
}

/**
 * The schedule an id or a whole name stands for (#297).
 *
 * Measured: `updateTransaction` takes an id no schedule has, answers as if it
 * had worked and links nothing, so it is looked up here first. The whole name
 * and not a part of it, because the link stays. A finished schedule is found
 * too: the payments of a cancelled subscription still belong to it.
 */
export async function resolveSchedule(nameOrId: string): Promise<ScheduleRef> {
  const wanted = nameOrId.trim();
  if (wanted === '') {
    throw new Error(
      'Schedule cannot be blank. Pass null to unlink a transaction. Nothing was updated.',
    );
  }
  const schedules = (await api.getSchedules()) as ScheduleRef[];
  const byId = schedules.find((s) => s.id === wanted);
  if (byId) return byId;
  const named = schedules.filter((s) => s.name?.trim().toLowerCase() === wanted.toLowerCase());
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    throw new Error(
      `More than one schedule is called "${wanted}": ${named.map((s) => s.id).join(', ')}. ` +
        'Pass the id of the one you mean. Nothing was updated.',
    );
  }
  throw new Error(
    schedules.length === 0
      ? `There is no schedule "${wanted}": this budget has none. Nothing was updated.`
      : `There is no schedule "${wanted}". There are: ` +
          `${schedules.map(scheduleLabel).join(', ')}. Nothing was updated.`,
  );
}

/**
 * Why a row cannot be linked to this schedule, or null.
 *
 * Measured: the engine links one part of a split on its own. The app links the
 * split, and that is the row `get_schedules` and the app count as the payment.
 */
export function linkRefusal(row: SavedRow, schedule: string | null): string | null {
  if (row.parentId === null || row.schedule === schedule) return null;
  // One linked before, by a rule or by another client, can still be undone.
  if (schedule === null) return null;
  return `is part of a split, and the split is what gets linked. Pass ${row.parentId} instead`;
}

/**
 * What to say about the other side of a transfer after linking one side.
 *
 * Actual gives both the same schedule. It is read back rather than assumed.
 */
export async function otherSideNote(id: string, schedule: string | null): Promise<string | null> {
  const row = await findSavedRow(id);
  if (!row?.transferId) return null;
  const other = await findSavedRow(row.transferId);
  if (!other || other.schedule !== schedule) return null;
  const where = other.accountName ?? other.account;
  return (
    `This is a transfer, and its other side, in ${where}, was ` +
    `${schedule === null ? 'unlinked' : 'linked'} too.`
  );
}
