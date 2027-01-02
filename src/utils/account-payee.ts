import * as api from '@actual-app/api';
import { findPayeeIn } from './resolvers.js';

type Payees = Awaited<ReturnType<typeof api.getPayees>>;
type Accounts = Awaited<ReturnType<typeof api.getAccounts>>;

/**
 * The payees of the accounts with this name.
 *
 * `targets` are the ones that can make a transfer from at least one of the
 * accounts in `from`: not a closed account, and not the only one the
 * transactions are in. Actual lets two accounts share a name.
 */
export function accountPayees(
  payees: Payees,
  accounts: Accounts,
  name: string,
  from: Array<string | undefined>,
): { same: Payees; targets: Payees } {
  const wanted = name.trim().toLowerCase();
  const same = payees.filter((p) => p.transfer_acct && p.name.trim().toLowerCase() === wanted);
  const targets = same.filter(
    (p) =>
      from.some((account) => account !== p.transfer_acct) &&
      !accounts.find((a) => a.id === p.transfer_acct)?.closed,
  );
  return { same, targets };
}

/**
 * The payees, as lines, with the ones that stand for an open account apart.
 *
 * Actual gives those the name of the account, so in one list they look like
 * any other, and using one makes a transfer.
 */
export async function listPayees(): Promise<{ ordinary: string[]; accounts: string[] }> {
  const payees = (await api.getPayees())
    .filter((p) => p.name !== '')
    .sort((a, b) => a.name.localeCompare(b.name));
  const line = (p: Payees[number]) => `  ${p.name} (${p.id})`;
  const ordinary = payees.filter((p) => !p.transfer_acct).map(line);
  const ofAccounts = payees.filter((p) => p.transfer_acct);
  if (ofAccounts.length === 0) return { ordinary, accounts: [] };

  const closed = new Set((await api.getAccounts()).filter((a) => a.closed).map((a) => a.id));
  const open = ofAccounts.filter((p) => !closed.has(p.transfer_acct!)).map(line);
  return {
    ordinary,
    accounts:
      open.length === 0
        ? []
        : ['', 'Your accounts. Using one of these ids as a payee makes a transfer:', ...open],
  };
}

/** The payee ids as they go in a reply, and what to know before using one. */
export function transferAdvice(targets: Payees): { ids: string; after: string } {
  return {
    ids: targets.map((p) => `"${p.id}"`).join(' or '),
    after:
      (targets.length > 1 ? 'More than one account has that name, and each id is one of them. ' : '') +
      'Actual then adds the matching transaction in that account. If that account already has ' +
      'its own, delete that one first or it will be there twice.',
  };
}

/**
 * What to say when a name was taken as an ordinary payee and is also the name
 * of an account, or null when there is nothing to say (#341).
 *
 * The ordinary payee is the right choice for a shop named like an account. It
 * is the wrong one for whoever meant a transfer, and the reply looks the same.
 * An id was an explicit choice, so it gets no note.
 *
 * `from` has the account of each transaction, and `list` is true when they
 * were given as a list, which cannot be made transfers in one call.
 */
export async function ordinaryPayeeNote(
  given: string | undefined,
  from: string[],
  list: boolean,
): Promise<string | null> {
  const wanted = given?.trim();
  if (!wanted) return null;
  const payees = await api.getPayees();
  const payee = findPayeeIn(payees, wanted);
  if (!payee || payee.transfer_acct || payee.id === wanted) return null;

  // Most payees share no name with an account, and then the accounts are not read.
  if (accountPayees(payees, [], payee.name, from).targets.length === 0) return null;
  const { targets } = accountPayees(payees, await api.getAccounts(), payee.name, from);
  if (targets.length === 0) return null;
  const { ids, after } = transferAdvice(targets);
  const inside = targets.some((p) => from.includes(p.transfer_acct!));
  return (
    `Note: "${payee.name}" is both an ordinary payee and one of your accounts. This uses the ` +
    'ordinary payee, so it is not a transfer. ' +
    (list
      ? `To make transfers instead, do it one at a time, with transaction_id and payee: ${ids}. ` +
        (inside ? 'A transaction cannot be a transfer to the account it is in. ' : '')
      : `To make it a transfer to the account, call again with payee: ${ids}. `) +
    after
  );
}
