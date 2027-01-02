import * as api from '@actual-app/api';
import { ensureConnection } from '../connection.js';

/**
 * Whether this is the whole name, and not part of it.
 *
 * A name that only fits something closed or hidden in full must not fall back
 * to part of the name of something else: with "Savings" closed, "Savings" went
 * to "Savings 2".
 */
function isWholeName(name: string, given: string): boolean {
  return name.trim().toLowerCase() === given.trim().toLowerCase();
}

/**
 * Match candidates by name, preferring an exact (case-insensitive) match.
 * Substring matching only runs as a fallback when no exact match exists.
 * This prevents "ambiguous" errors when a name is a prefix/substring of
 * another (e.g. "Savings" vs "Savings - Emergency Fund"). See #22/#27.
 */
function matchByName<T>(items: T[], nameOrId: string, getName: (item: T) => string): T[] {
  const lower = nameOrId.trim().toLowerCase();
  // Every name contains an empty one, so a blank would pick the only account.
  if (lower === '') return [];
  const exact = items.filter((item) => getName(item).trim().toLowerCase() === lower);
  if (exact.length > 0) return exact;
  return items.filter((item) => getName(item).toLowerCase().includes(lower));
}

/**
 * The message for a name that matches more than one thing (#222).
 *
 * With the names alone it read `Matches: Ahorro, Ahorro`, which is a list of
 * one name twice and nothing to act on. The ids are what make the choice
 * possible, and they are what every other part of this server asks for when
 * a name is not enough. `resolveCategoryId` has said it this way since #218;
 * this is the same sentence for the rest.
 */
export function ambiguous(
  label: string,
  nameOrId: string,
  matches: Array<{ id: string; name: string }>,
): Error {
  const described = matches.map((item) => `${item.name} (${item.id})`).join('; ');
  return new Error(
    `Ambiguous ${label} name "${nameOrId}". Matches: ${described}. Pass the id of the one ` +
      `you mean.`,
  );
}

/**
 * The same resolution, against a list already in hand.
 *
 * A batch resolves many names at once (#83), and calling the loading versions
 * per row would fetch every account and category once per transaction: for the
 * 22 movements of one day, 44 round trips to answer questions whose answers
 * cannot change between them. The loading versions below now call these, so
 * there is one rule rather than two that can drift.
 */
export function resolveAccountIn(
  accounts: Array<{ id: string; name: string; closed?: boolean }>,
  nameOrId: string,
): string {
  const byId = accounts.find((a) => a.id === nameOrId);
  if (byId) return byId.id;

  const candidates = accounts.filter((a) => !a.closed);
  const matches = matchByName(candidates, nameOrId, (a) => a.name);
  const closed = accounts.find((a) => a.closed && isWholeName(a.name, nameOrId));
  if (closed && !matches.some((a) => isWholeName(a.name, nameOrId))) {
    throw new Error(
      `The account "${closed.name}" is closed. Open it again in Actual, or pass its id: ` +
        `${closed.id}.`,
    );
  }

  if (matches.length === 0) {
    const names = candidates.map((a) => a.name).join(', ');
    throw new Error(`No account found matching "${nameOrId}". Available: ${names}`);
  }
  if (matches.length > 1) {
    throw ambiguous('account', nameOrId, matches);
  }
  return matches[0].id;
}

/** Refuse part of a name when a hidden category has the whole of it. */
function requireNotHidden(
  categories: Array<{ id: string; name: string; hidden?: boolean }>,
  matches: Array<{ name: string }>,
  given: string,
): void {
  const hidden = categories.find((c) => c.hidden && 'group_id' in c && isWholeName(c.name, given));
  if (!hidden || matches.some((c) => isWholeName(c.name, given))) return;
  throw new Error(
    `The category "${hidden.name}" is hidden. Unhide it with update_category, or pass its id: ` +
      `${hidden.id}.`,
  );
}

export function resolveCategoryIn(
  categories: Array<{ id: string; name: string; hidden?: boolean; group_id?: string }>,
  nameOrId: string,
  groups: Array<{ id: string; name: string }> = [],
): string {
  const byId = categories.find((c) => c.id === nameOrId);
  if (byId) return byId.id;

  const candidates = categories.filter((c) => 'group_id' in c && !c.hidden);
  const cats = matchByName(candidates, nameOrId, (c) => c.name);
  requireNotHidden(categories, cats, nameOrId);

  if (cats.length === 0) {
    const names = candidates.map((c) => c.name).join(', ');
    throw new Error(`No category found matching "${nameOrId}". Available: ${names}`);
  }
  if (cats.length > 1) {
    // With the groups in hand, say which group each one is in: two
    // categories called the same thing in one budget are usually in
    // different groups, and that is what tells them apart to a person
    // reading the reply (#222).
    throw ambiguous(
      'category',
      nameOrId,
      cats.map((c) => {
        const group = groups.find((g) => g.id === c.group_id)?.name;
        return { id: c.id, name: group === undefined ? c.name : `${c.name} in ${group}` };
      }),
    );
  }
  return cats[0].id;
}

/**
 * A payee by id or by its whole name, against a list already in hand.
 *
 * By the **whole** name, where `resolveAccountId` and `resolveCategoryId` fall
 * back to part of one. The difference is what the answer is used for: those
 * resolve something for one call, and this one is stored. A rule keeps running
 * until somebody deletes it, so "Uber" saved as "Uber Eats" because that was
 * the only payee containing it goes on recategorising transactions for months,
 * and the reply that said the rule was created named "Uber".
 *
 * Case is ignored, because that is a way of writing the same name rather than
 * a different one.
 *
 * Transfer payees are left out of the name match by `transfer_acct`. They carry
 * their account's name, so "Checking" would otherwise find the payee every
 * transfer into that account uses. Asked for by id, any payee is found.
 *
 * Two payees can share a name: measured, `createPayee` accepts a second
 * "Amazon" and both come back. That is ambiguous and is refused, since picking
 * either would be picking at random.
 */
export function resolvePayeeIn(
  payees: Array<{ id: string; name: string; transfer_acct?: string | null }>,
  nameOrId: string,
): string {
  // Transfer payees are left out of the name match by `transfer_acct`. They
  // carry their account's name, so "Checking" would otherwise find the payee
  // every transfer into that account uses. Asked for by id, any payee is
  // found, which is why the id lookup happens inside `resolveByWholeName`
  // against the unfiltered list.
  return resolveByWholeName(payees, payees.filter((p) => !p.transfer_acct && p.name !== ''), nameOrId, 'payee');
}

/**
 * The same matching, for anything a rule stores by id.
 *
 * Shared because the four of them have to answer alike: a rule is stored and
 * keeps running, so a name matched loosely in one field and strictly in
 * another is the kind of difference that is invisible until a rule does
 * something nobody asked for.
 *
 * `all` is searched by id and `candidates` by name. They differ where some
 * entries can be named but not matched, which is the transfer payees.
 */
/** "a" or "an", so a message built from a field name reads like English. */
function article(label: string): string {
  return /^[aeiou]/i.test(label) ? 'An' : 'A';
}

export function resolveByWholeName(
  all: Array<{ id: string; name: string }>,
  candidates: Array<{ id: string; name: string }>,
  nameOrId: string,
  label: string,
): string {
  const byId = all.find((item) => item.id === nameOrId);
  if (byId) return byId.id;

  const wanted = nameOrId.trim().toLowerCase();
  const matches = candidates.filter((item) => item.name.trim().toLowerCase() === wanted);

  // An id that is not in the list is a different problem from a name that
  // matched nothing, and the advice about whole names reads as nonsense next
  // to a UUID. Measured for accounts: a closed one is returned by neither
  // `getAccounts()` nor a query, so it cannot be reached at all, by name or by
  // id.
  if (matches.length === 0 && /^[0-9a-f-]{36}$/i.test(nameOrId.trim())) {
    throw new Error(
      `No ${label} with the id "${nameOrId}". It may have been deleted, or, for an account, ` +
        `closed: a closed account is not returned by the API at all, so nothing here can ` +
        `name it.`,
    );
  }

  if (matches.length === 0) {
    // The entries that contain what was asked for, where there are any: those
    // are what someone meant, and listing everything in the budget instead
    // buries it.
    const near = candidates.filter((item) => item.name.toLowerCase().includes(wanted));
    const detail =
      near.length > 0
        ? ` Did you mean: ${near.map((item) => item.name).join(', ')}?`
        : ` Available: ${candidates.map((item) => item.name).join(', ')}`;
    throw new Error(
      `No ${label} found matching "${nameOrId}". ${article(label)} ${label} is matched by ` +
        `its whole name here, not by part of one.${detail}`,
    );
  }
  if (matches.length > 1) {
    const names = matches.map((item) => `${item.name} (${item.id})`).join(', ');
    throw new Error(
      `Ambiguous ${label} name "${nameOrId}". More than one ${label} is called that: ` +
        `${names}. Give the id instead.`,
    );
  }
  return matches[0].id;
}

export async function resolveAccountId(nameOrId: string): Promise<string> {
  await ensureConnection();
  return resolveAccountIn(await api.getAccounts(), nameOrId);
}

/**
 * `includeHidden` is for the one tool that has to address a hidden category.
 *
 * A hidden category is left out of the name match everywhere else on
 * purpose: it is hidden because nobody wants it offered, and a transaction
 * should not land in one by a name that also fits something visible.
 *
 * `update_category` is the exception, because unhiding one is its job.
 * Measured against the engine while fixing #218: hide `Groceries` and it
 * stops resolving by name, so it can only be brought back by id, and the
 * error says `No category found matching "Groceries"` and lists the ones
 * that are visible. The category is right there.
 */
export async function resolveCategoryId(
  nameOrId: string,
  options: { includeHidden?: boolean; prefer?: 'visible' | 'hidden' } = {},
): Promise<string> {
  await ensureConnection();
  const categories = await api.getCategories();

  // Exact ID match
  const byId = categories.find((c) => c.id === nameOrId);
  if (byId) return byId.id;

  // Case-insensitive name match (filter only actual categories, not groups;
  // exact wins over substring)
  const visible = (c: { hidden?: boolean }) => options.includeHidden === true || !c.hidden;
  const candidates = categories.filter((c) => 'group_id' in c && visible(c));
  const cats = matchByName(candidates, nameOrId, (c) => c.name);
  if (options.includeHidden !== true && cats.length > 0) {
    requireNotHidden(categories, cats, nameOrId);
  }

  if (cats.length === 0) {
    const names = categories
      .filter((c) => 'group_id' in c && visible(c))
      .map((c) => c.name)
      .join(', ');
    // A hidden one that matches is the likeliest reason for being here, and
    // the list above cannot say so.
    const hiddenMatch =
      options.includeHidden === true
        ? []
        : matchByName(
            categories.filter((c) => 'group_id' in c && c.hidden),
            nameOrId,
            (c) => c.name,
          );
    const alsoHidden =
      hiddenMatch.length === 0
        ? ''
        : ` A hidden category is named "${hiddenMatch[0].name}": unhide it with ` +
          `update_category, or pass its id.`;
    throw new Error(
      `No category found matching "${nameOrId}". Available: ${names}.${alsoHidden}`,
    );
  }
  if (cats.length > 1) {
    // Actual allows one name in two groups, so a tie is ordinary rather than
    // a mistake. When the caller has said which kind it wants and exactly one
    // match is of that kind, that is the answer: unhiding "Groceries" means
    // the hidden one, and hiding or renaming it means the one in the way.
    const wanted =
      options.prefer === undefined
        ? []
        : cats.filter((c) =>
            options.prefer === 'hidden'
              ? (c as { hidden?: boolean }).hidden === true
              : (c as { hidden?: boolean }).hidden !== true,
          );
    if (wanted.length === 1) return wanted[0].id;

    // Still tied: say what tells them apart, which the names cannot.
    let groups: Array<{ id: string; name: string }> = [];
    try {
      // `?? []`, not only the catch: a caller that stubs this out answers
      // `undefined` rather than throwing, and the names below are worth
      // having without the groups.
      groups = ((await api.getCategoryGroups()) ?? []) as Array<{ id: string; name: string }>;
    } catch {
      // Same reason.
    }
    const described = cats
      .map((c) => {
        const row = c as { id: string; name: string; group_id?: string; hidden?: boolean };
        const group = groups.find((g) => g.id === row.group_id)?.name;
        return (
          `${row.name}${group === undefined ? '' : ` in ${group}`}` +
          `${row.hidden === true ? ', hidden' : ''} (${row.id})`
        );
      })
      .join('; ');
    throw new Error(
      `Ambiguous category name "${nameOrId}". Matches: ${described}. Pass the id of ` +
        `the one you mean.`,
    );
  }

  return cats[0].id;
}

/**
 * The payee an id or an exact name stands for, or undefined when there is none.
 *
 * An ordinary payee wins over an account of the same name. When only an
 * account matches, by its name or its id, its payee is returned: it has a
 * `transfer_acct`, and the caller has to look at that, because putting it on a
 * transaction makes a transfer (#341). A blank name matches nothing.
 */
export function findPayeeIn<T extends { id: string; name: string; transfer_acct?: string | null }>(
  payees: readonly T[],
  nameOrId: string,
): T | undefined {
  const wanted = nameOrId.trim();
  if (wanted === '') return undefined;
  const named = (p: T) => p.name.trim().toLowerCase() === wanted.toLowerCase();
  return (
    payees.find((p) => p.id === wanted) ??
    payees.find((p) => !p.transfer_acct && named(p)) ??
    payees.find((p) => p.transfer_acct && (p.transfer_acct === wanted || named(p)))
  );
}

export async function resolveCategoryGroupId(nameOrId: string): Promise<string> {
  await ensureConnection();
  const groups = await api.getCategoryGroups();

  // Exact ID match
  const byId = groups.find((g) => g.id === nameOrId);
  if (byId) return byId.id;

  // Case-insensitive name match (exact wins over substring)
  const matches = matchByName(groups, nameOrId, (g) => g.name);

  if (matches.length === 0) {
    const names = groups.map((g) => g.name).join(', ');
    throw new Error(
      `No category group found matching "${nameOrId}". Available: ${names}`,
    );
  }
  if (matches.length > 1) {
    throw ambiguous('category group', nameOrId, matches);
  }

  return matches[0].id;
}

export async function resolvePayeeId(nameOrId: string): Promise<string> {
  await ensureConnection();
  const payees = await api.getPayees();

  // Exact ID match
  const byId = payees.find((p) => p.id === nameOrId);
  if (byId) return byId.id;

  // Case-insensitive name match over all of them, exact before substring. Only
  // among equally good matches does a shop go before the payee of an account:
  // otherwise part of a shop's name would beat the whole name of an account.
  const named = payees.filter((p) => p.name !== '');
  const ordinary = named.filter((p) => !p.transfer_acct);
  let matches = matchByName(named, nameOrId, (p) => p.name);
  const shops = matches.filter((p) => !p.transfer_acct);
  if (shops.length > 0) matches = shops;

  if (matches.length === 0) {
    const names = ordinary.map((p) => p.name).join(', ');
    throw new Error(
      `No payee found matching "${nameOrId}". Available: ${names}`,
    );
  }
  if (matches.length > 1) {
    throw ambiguous('payee', nameOrId, matches);
  }

  return matches[0].id;
}
