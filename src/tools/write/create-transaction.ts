import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveDate } from '../../utils/dates.js';
import { resolveAccountId, resolveCategoryId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { needsChecking, verifyFailedWrite, WriteReportedError } from '../../utils/write-outcome.js';
import {
  newWriteMarker,
  findByMarker,
  findSavedRow,
  findSavedParts,
  corroborateAbsence,
  type SavedRow,
} from '../../utils/write-marker.js';
import {
  changesMadeByRules,
  byRule,
  describeSplitCategories,
  rowForComparison,
  splitPayee,
  type AskedRow,
  type RuleChanges,
} from '../../utils/rule-changes.js';
import {
  findPossibleDuplicates,
  describePossibleDuplicates,
  findUnlinkedCounterpart,
  describeCounterpartClash,
} from '../../utils/duplicate-check.js';
import { updatePreservingChildAmount } from '../../utils/transactions.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { syncNow } from '../../utils/sync-clock.js';
import { findTransferTarget, isOffBudget, transferEffect } from '../../utils/transfer-rule.js';
import {
  transferLegs,
  clearsCategory,
  effectParagraphs,
  legTable,
  type TransferLeg,
} from '../../utils/transfer-legs.js';
import {
  clearMatchingRows,
  describeCleared,
  readTransferCleared,
} from '../../utils/transfer-cleared.js';

export interface CreateTransactionInput {
  /** Go ahead even though a transaction with the same account, date and amount exists. */
  allow_duplicate?: boolean;
  /**
   * What to tell the caller instead of the default "pass allow_duplicate".
   * Internal: set by tools that create through this one and whose safe way
   * forward is different. Not part of the tool's own schema.
   */
  duplicateAdvice?: string[];
  account: string;
  amount: number;
  payee?: string;
  category?: string;
  date?: string;
  notes?: string;
  cleared?: boolean;
}

/**
 * Create a single transaction, guaranteeing that an explicit `category` wins.
 *
 * The Actual SDK applies the learned payee→category mapping on add via its
 * internal rules engine. This happens regardless of `learnCategories: false`
 * (that flag only disables *learning* new mappings, not *applying* existing
 * ones), so the caller's explicit category can be silently overridden (#26).
 *
 * `api.addTransactions` resolves to the literal `'ok'` (never the new ids), so
 * the created row cannot be read from its return value. It is given an id of
 * our own before the write, looked up by that id afterwards, and corrected with
 * `updateTransaction` (which does not re-run the learning override, so the
 * correction sticks). This used to diff the account's transactions for the date
 * instead, which could reach another process's row.
 *
 * Returns the human-readable confirmation lines.
 */
export async function createTransaction(input: CreateTransactionInput): Promise<string[]> {
  await ensureConnection();

  const accountId = await resolveAccountId(input.account);
  const txnDate = resolveDate(input.date);
  const amountCents = amountToCents(input.amount);
  const accounts = await api.getAccounts();

  // A payee that names another account is a transfer: route it through that
  // account's transfer payee with runTransfers so both sides are linked (#24),
  // unless a category was asked for and both accounts are on budget (#137).
  //
  // The rule lives in transfer-rule.ts, where the batch tool reads the same
  // one. Having it twice is what #154 is: the batch refused the row this
  // creates, so an assistant that learned one tool got a different answer from
  // the other for the same input.
  const sourceOffBudget = isOffBudget(accounts.find((a) => a.id === accountId));
  const target = findTransferTarget({
    accounts,
    sourceAccountId: accountId,
    payee: input.payee,
    hasCategory: Boolean(input.category),
  });

  let transferPayeeId: string | undefined;
  let transferTargetName: string | undefined;
  let transferTargetOffBudget = false;
  if (target) {
    const payees = await api.getPayees();
    const transferPayee = payees.find((p) => p.transfer_acct === target.id);
    if (!transferPayee) {
      throw new Error(`No transfer payee found for account "${target.name}".`);
    }
    transferPayeeId = transferPayee.id;
    transferTargetName = target.name;
    transferTargetOffBudget = target.offBudget;
  }

  // Resolved whichever this turns out to be. A transfer to an off-budget
  // account keeps it, which is what the engine does; between on-budget
  // accounts the branch above means there is no category to keep.
  const categoryId = input.category ? await resolveCategoryId(input.category) : undefined;

  const transaction: Record<string, unknown> = {
    date: txnDate,
    amount: amountCents,
    cleared: input.cleared ?? false,
  };
  if (transferPayeeId) {
    transaction.payee = transferPayeeId;
  } else if (input.payee) {
    transaction.payee_name = input.payee;
  }
  if (categoryId) transaction.category = categoryId;
  if (input.notes) transaction.notes = input.notes;

  const acctNameForCheck = accounts.find((a) => a.id === accountId)?.name || accountId;

  // Asked before writing, and asked with the same values the write will use:
  // `accountId`, `txnDate` and `amountCents` are the ones assembled above, not
  // a second reading of the input. A check that asks a different question from
  // the write it guards lies at the edges, which is the shape that produced two
  // regressions in #96.
  if (!input.allow_duplicate) {
    // The other account first, when this is a transfer. Its row is the one
    // nothing used to look at: the check below asks about the account being
    // written to, and a transfer also writes a row somewhere else.
    if (target) {
      const counterpart = await findUnlinkedCounterpart(target.id, txnDate, amountCents);
      if (counterpart.length > 0) {
        return describeCounterpartClash(counterpart, target.name, txnDate);
      }
    }

    const existing = await findPossibleDuplicates(accountId, txnDate, amountCents, {
      // The call above already pulled, and a second round trip would ask the
      // server the same question twice in a row.
      alreadyPulled: Boolean(target),
    });
    if (existing.length > 0) {
      // Nothing is created. A warning that warns after creating leaves the
      // duplicate behind, which is the harm this exists to prevent; the caller
      // decides first, the way the destructive tools already ask.
      //
      // And like those, it is not returned with `isError`: nothing failed, and
      // an agent that reads an error retries, which is what duplicates.
      return describePossibleDuplicates(existing, acctNameForCheck, input.duplicateAdvice);
    }
  }

  // Label the write before sending it. This is what identifies the row
  // afterwards, instead of a snapshot and a date window (#93): rules can
  // rewrite the amount and the date, so nothing else on the row is both stable
  // and ours.
  const marker = newWriteMarker();
  transaction.id = marker;

  const acctName = accounts.find((a) => a.id === accountId)?.name || accountId;

  // The row as the budget holds it, read once after the write. Everything the
  // reply says about the transaction is read from here rather than from the
  // request that produced it (#184).
  let saved: SavedRow | null = null;
  // The parts, when a rule turned the row into a split. They carry what the
  // parent does not.
  let parts: SavedRow[] = [];
  // Whether the category on the row had to be forced back to the one that was
  // asked for, which is the one thing here that writes.
  let corrected = false;
  // Whether Actual is going to take the category off this transfer, which it
  // does after the row can first be read.
  let categoryCleared = false;
  // Every movement this transaction made. More than one when a rule split it.
  let legs: TransferLeg[] = [];
  const movedRows = () => legs.flatMap((leg) => (leg.row ? [leg.row] : []));
  // What a rule did to the row, for the reply. Both are about a transaction
  // that is not what the caller described, which is the part worth saying.
  let categoryFromRule: string | undefined;
  let splitByRule = false;
  let added = false;

  try {
    await api.addTransactions(accountId, [transaction as any], {
      learnCategories: false,
      runTransfers: !!transferPayeeId,
    });
    added = true;

    // One read, by the marker the write was labelled with rather than by "new
    // rows around this date". The old diff could reach another process's row
    // and give it this transaction's category: silent, on the success path,
    // and invisible in a reconciliation.
    //
    // It costs one local query and no waiting: measured against the engine,
    // everything a rule does to a transaction is on the row in the first read
    // after the write. The names come back as part of the same query, so a
    // reply that has to say which payee or category the row ended up with
    // does not go back for them.
    //
    // `findSavedRow` swallows its own failures and answers null, which
    // matters here more than it looks: the write has already happened by this
    // point, and a throw would land in the catch below, which decides the
    // write may not have been applied, reports an error and skips the sync.
    // Measured with the read rejecting: the row was in the budget and the
    // reply said Error. Nothing this learns is worth telling someone their
    // transaction failed when it did not.
    saved = await findSavedRow(marker);

    if (saved?.isParent) {
      // A rule can split the row instead. The parent carries neither payee
      // nor category, so one more query reads the parts, which carry both.
      // Only for a split.
      splitByRule = true;
      parts = (await findSavedParts([saved.id])) ?? [];
    }

    // Worked out before anything is decided about the category, and from the
    // engine's rule rather than from the row, because the row answers this
    // one too early. A split's category lives on its parts, so only a plain
    // row has one to lose here.
    legs = transferLegs({
      saved,
      parts,
      accounts,
      sourceOffBudget,
      fallbackName: transferTargetName,
      fallbackOffBudget: transferTargetOffBudget,
    });
    categoryCleared =
      !splitByRule && legs.length === 1 && clearsCategory(legs[0], sourceOffBudget);

    if (!splitByRule && !categoryId && !categoryCleared && saved?.categoryName) {
      // Nobody asked for a category, so anything the row ended up with was put
      // there by a rule, and the reply said nothing about it: the transaction
      // came back looking uncategorised and the category turned up later in a
      // report.
      categoryFromRule = saved.categoryName;
    }

    if (categoryId) {
      if (categoryCleared) {
        // Nothing to force. Actual takes the category off both rows of a
        // transfer between two accounts on the same side of the budget, and
        // it does it again on every update, so forcing it back buys one more
        // clear and a reply the budget contradicts seconds later.
      } else if (splitByRule) {
        // Nothing to force, and nothing to warn about. Measured against the
        // engine: `makeChild` copies the parent's category onto every part,
        // so a category asked for on a row a rule splits is applied, on the
        // parts. The warning this printed said the opposite, and the reply
        // repeated it. A rule that sets its own category on a part wins
        // there, which is the rule doing its job, so forcing it back would
        // undo it. The reply says which categories the parts carry.
      } else if (saved) {
        if (saved.category !== categoryId) {
          // #44: pass the amount we already have, so the update can never
          // reset it.
          await updatePreservingChildAmount(saved.id, {
            category: categoryId,
            amount: saved.amount,
          });
          corrected = true;
        }
      } else {
        // Warn on stderr — never stdout, which is the MCP protocol channel.
        console.error(
          `[create_transaction] warning: could not find the new transaction on ${txnDate} to enforce its category; it may have been overridden by a learned mapping.`,
        );
      }
    }

    // The engine writes the other side of a transfer uncleared whatever was
    // asked for here (#304).
    if (input.cleared) await clearMatchingRows(movedRows());

    await syncNow();

    // What the correction achieved is not knowable from the row as it was
    // before it, and it is not knowable from the row straight after the
    // update either: measured, a read taken between the update and the sync
    // still answers with the category the rules left. So it is read here,
    // after the sync, and only when something was corrected. Measured on a
    // transfer between two off-budget accounts, where Actual discards the
    // category: the reply announced it as kept and then said it had not been.
    if (corrected) saved = (await findSavedRow(marker)) ?? saved;
  } catch (error) {
    if (!needsChecking(error, added)) throw error;

    // Actual can apply a write and fail afterwards, so "Error" does not mean
    // "it did not happen". Go and look before saying anything.
    const { verdict, message } = await verifyFailedWrite(error, {
      action: 'The transaction',
      whereToLook: `${acctName} on ${txnDate}`,
      probe: {
            marker,
            find: findByMarker,
            corroborate: () => corroborateAbsence(accountId, marker),
          },
    });
    throw new WriteReportedError(message, verdict);
  }

  const acct = accounts.find((a) => a.id === accountId);

  // What a rule changed on the way in, field by field. Empty when the row
  // could not be read: a reply that repeats the request is worse than one
  // that reads the row, and better than one that says nothing at all.
  const asked: AskedRow = {
    date: txnDate,
    amountCents,
    payee: input.payee,
    transferPayeeId,
    notes: input.notes,
    cleared: input.cleared ?? false,
  };
  // A split's payee lives on its parts: measured, the parent carries none and
  // a rule can set one on the parts. When the parts agree, that payee stands
  // for the transaction; when they do not, nothing single does, and the reply
  // names them rather than comparing the parent's empty one.
  const { agreed: agreedPayee, names: partPayees } = splitPayee(parts);
  const compared: SavedRow | null = saved ? rowForComparison(saved, parts) : null;
  const changes: RuleChanges = compared ? changesMadeByRules(asked, compared) : {};

  // The account is not among them, and not by omission: `addTransactions`
  // writes the account argument over whatever the rules left, so a rule
  // cannot move a transaction written through here. It does move one that
  // arrives through an import or a bank sync, which is a different route and
  // has its own test. If the one for this route ever goes red, the account
  // has to start being read off the row like everything else.

  // The two the reply opens with, read off the row.
  const shownDate = saved?.date ?? txnDate;
  const shownAmount = saved?.amount ?? amountCents;

  // A transfer, only if the budget says so, and the row that says so is not
  // always the one that was written. `addTransfer` returns early on a split
  // parent, so when a rule splits the transaction the link is on a part:
  // measured, the part carries `transfer_id` and the other account holds the
  // matching row, while the reply said nothing had been created there.
  //
  // A rule that rewrites the payee to something that is not a transfer payee
  // leaves the row pointing nowhere: `transfer_id` is null and that account
  // is empty, while the reply announced a transfer and a matching row. With
  // no row to read, it falls back to what was asked for, as it did before.
  const isTransfer = Boolean(transferPayeeId) && (saved ? legs.length > 0 : true);
  // One leg and no split is the ordinary transfer, and it reads as it always
  // did. Anything else is described as the list of movements it is.
  const onlyLeg = !splitByRule && legs.length === 1 ? legs[0] : undefined;
  const transferName = onlyLeg?.accountName ?? transferTargetName;
  const transferOffBudget = onlyLeg?.offBudget ?? transferTargetOffBudget;
  const transferRedirected =
    onlyLeg?.row !== undefined && onlyLeg.row.payee !== transferPayeeId;
  // The list shape, for a transaction that moved more than once or whose
  // movement is on a part. One leg and no split reads as it always did.
  const manyLegs = legs.length > 1 || (splitByRule && legs.length > 0);

  // A rule can put another account's transfer payee on a row nobody asked to
  // transfer. The row points at that account and nothing was written there,
  // which is a transfer with one side: measured, the other account is empty
  // and `transfer_id` is null.
  const dangling = (saved?.isParent ? parts : saved ? [saved] : []).find(
    (row) => row.payeeTransferAccount && row.transferId === null,
  );
  const danglingAccount = dangling
    ? accounts.find((a) => a.id === dangling.payeeTransferAccount)
    : undefined;

  const lines = [
    isTransfer ? 'Transfer created:' : 'Transaction created:',
    `  Account:  ${acct?.name || accountId}`,
    `  Date:     ${shownDate}${byRule(changes.date)}`,
    `  Amount:   ${formatMoney(shownAmount)}${byRule(changes.amount)}`,
  ];
  if (isTransfer && manyLegs) {
    // No single destination to name. The table below names each one, and a
    // header reading "Transfer to: Savings" above a part that went somewhere
    // else is what this was reported for.
  } else if (isTransfer) {
    // Direction from the sign, not from the argument. A positive amount is
    // money arriving, so the other account is where it came from; calling that
    // a transfer "to" them says the opposite of what the engine just did.
    const redirected = transferRedirected
      ? ` (set by one of your rules, asked for ${input.payee})`
      : '';
    lines.push(
      shownAmount >= 0
        ? `  Transfer from: ${transferName}${redirected}`
        : `  Transfer to: ${transferName}${redirected}`,
    );
  } else if (saved?.isParent && !agreedPayee && parts.length > 0) {
    // The parts disagree, so there is no one payee to print. Attributed one
    // by one: calling all of them a rule's doing takes credit away from the
    // one the caller asked for, which is usually among them.
    const asWritten = (name: string | null) => name ?? 'none';
    const wanted = (input.payee ?? '').trim().toLowerCase();
    const fromRules = partPayees.filter(
      (name) => (name ?? '').trim().toLowerCase() !== wanted,
    );
    const said =
      fromRules.length > 0
        ? ` (one per part; ${fromRules.map(asWritten).join(', ')} set by ` +
          `${fromRules.length === 1 ? 'a rule' : 'your rules'}` +
          `${input.payee ? `, you asked for ${input.payee}` : ''})`
        : ' (one per part)';
    lines.push(`  Payee:    ${partPayees.map(asWritten).join(', ')}${said}`);
  } else {
    const shownPayee = compared && !compared.isParent ? compared.payeeName : input.payee ?? null;
    if (shownPayee) {
      lines.push(`  Payee:    ${shownPayee}${byRule(changes.payee)}`);
    } else if (changes.payee) {
      lines.push(`  Payee:    ${changes.payee.actual}${byRule(changes.payee)}`);
    }
  }
  if (splitByRule) {
    // First, because a split answers the category question whichever way it
    // was asked, and it answers it from the parts.
    // A part that is itself a transfer between two accounts on the same side
    // of the budget loses its category the same way a plain row does, and
    // the read is just as early, so those parts are read as having none.
    const clearedParts = new Set(
      legs
        .filter((leg) => leg.row && clearsCategory(leg, sourceOffBudget))
        .map((leg) => leg.row!.id),
    );
    lines.push(`  ${describeSplitCategories(parts, categoryId, clearedParts)}`);
  } else if (categoryCleared) {
    // Not printed at all, however the row reads right now. Actual takes the
    // category off both rows of a transfer between two accounts on the same
    // side of the budget, and it does it after the row can first be read, so
    // a reply built from that read announced a category the budget dropped
    // seconds later. The paragraph below says why.
  } else if (saved?.categoryName) {
    // The category on the row, named rather than echoed. A caller who gave an
    // id used to get the id back; a rule's choice is named as a rule's doing,
    // not presented as if it had been asked for, because one of them is a
    // choice the caller made and the other is something that happened to the
    // transaction, and a rule can be wrong.
    lines.push(
      `  Category: ${saved.categoryName}` + (input.category ? '' : ' (set by one of your rules)'),
    );
  } else if (saved && input.category) {
    lines.push('  Category: none, because the one you asked for was not kept');
  } else if (!saved && input.category) {
    lines.push(`  Category: ${input.category}`);
  }
  // Only when a rule moved it. Nothing has ever printed whether a new
  // transaction is cleared, and a line that appears on every reply to say
  // "no" would be noise; a rule deciding it is the part worth a line.
  //
  // A transfer has two rows, so there it also says when the flag was asked
  // for, and what each side holds rather than only this one.
  if (movedRows().length > 0 && (input.cleared || changes.cleared)) {
    const text = describeCleared({
      written: movedRows(),
      states: await readTransferCleared(movedRows()),
      accounts,
      here: acctName,
    });
    lines.push(`  Cleared:  ${text}${byRule(changes.cleared)}`);
  } else if (changes.cleared) {
    lines.push(`  Cleared:  ${changes.cleared.actual}${byRule(changes.cleared)}`);
  }
  if (transferPayeeId && !isTransfer) {
    lines.push(
      '',
      `${transferTargetName} is one of your accounts, so this was sent as a transfer, but ` +
        `the saved transaction is not linked to one and nothing was created in ` +
        `${transferTargetName}. It is an ordinary transaction.`,
    );
  } else if (!transferPayeeId && danglingAccount) {
    lines.push(
      '',
      `The payee a rule put on this is the one Actual uses for transfers to ${danglingAccount.name}, ` +
        `but nothing was created there and the row is not linked to anything. It is not a ` +
        `transfer, and it points at an account rather than at someone you paid.`,
    );
  }
  if (isTransfer && manyLegs) {
    // More than one movement, or a split that made one: described as the list
    // it is, rather than as a sentence about a single destination. A rule can
    // split a transfer and send the parts to different accounts, and then
    // nothing about "the other account" is true (#184).
    const acctName = acct?.name || accountId;
    const count = legs.length;
    lines.push(
      '',
      `${transferTargetName} is one of your accounts, so this was sent as a transfer. A rule ` +
        `split it, and ${count === 1 ? 'the part that moved did so' : 'each part moved'} on ` +
        `its own, with a matching row in the account it reached:`,
      '',
      ...legTable(
        legs.map((leg, index) => ({
          label: count === 1 ? 'part' : `part ${index + 1}`,
          from: acctName,
          leg,
        })),
      ),
      ...effectParagraphs(legs),
    );
  } else if (isTransfer) {
    // Said out loud, because the caller asked for a payee and got a transfer,
    // and in #137 the person did not find out until they went looking for the
    // spending they thought they had recorded.
    //
    // By name, never by id: the payee can be given either way, and echoing a
    // uuid back as "the name of an account" tells the reader nothing.
    const incoming = shownAmount >= 0;
    const direction = incoming ? 'from' : 'to';
    lines.push(
      '',
      `${transferName} is one of your accounts, so this was recorded as a transfer ` +
        `${direction} it.`,
      `A matching row was created there.`,
    );
    // What this did to the budget, read from the leg rather than from which
    // accounts were asked for. With no row to read there is no leg, and it
    // falls back to what was asked for, as it did before.
    const kind =
      onlyLeg?.effect ??
      transferEffect({
        amountCents: shownAmount,
        sourceOffBudget,
        targetOffBudget: transferOffBudget,
      });
    const acctName = acct?.name || accountId;
    // Where the category landed, measured: on the row it was asked for, which
    // is this account's. It counts only if this account is in the budget.
    const categoryCounts = !sourceOffBudget;
    const otherName = transferName ?? '';

    if (kind === 'inside') {
      lines.push('The money moved between accounts inside your budget, so it is not spending.');
      if (input.category) {
        // A category was given, so asking for one is the wrong advice. It is
        // also gone: `clearCategory` fires when the two accounts are on the
        // same side of the budget, which is what this is, and a rule that
        // redirects the transfer to an on-budget account lands here without
        // the caller doing anything.
        lines.push(
          'The category was not kept: Actual discards it on a transfer between two accounts',
          'on the same side of your budget.',
        );
      } else {
        lines.push(
          'To record a purchase instead, give it a category, or use a payee that is not an',
          'account name.',
        );
      }
    } else if (kind === 'outside') {
      lines.push(
        `${acctName} and ${otherName} are both off budget, so this does not affect your ` +
          `budget at all.`,
        // Read from the engine, not from the row: `clearCategory` runs when
        // the two accounts are on the same side of the budget, which is what
        // "both off budget" is, and it clears both rows. It runs after the
        // row can first be read, which is why this cannot be decided by
        // looking.
        ...(input.category
          ? [
              `The category was not kept: Actual discards it on a transfer where neither ` +
                `account is in the budget. Nothing counts it, so there is nothing to put it ` +
                `on.`,
            ]
          : []),
      );
    } else {
      // One side in, one side out: the sign of the effect says which way.
      const arrived = kind === 'incoming';
      const offBudgetSide = sourceOffBudget ? acctName : otherName;
      lines.push(
        `${offBudgetSide} is off budget, so this money ` +
          (arrived ? 'came into your budget.' : 'left your budget.'),
      );
      if (input.category && categoryCounts) {
        // The category named as the budget holds it. Given by id, this
        // printed the uuid back; and this is the one transfer where it
        // survives, because the two accounts are on opposite sides of the
        // budget and `clearCategory` only fires when they are on the same
        // one.
        lines.push(
          `It counts in ${acctName}, under ${saved?.categoryName ?? input.category}.`,
        );
      } else if (input.category) {
        lines.push(
          `The category stays on the row in ${acctName}, but an off-budget account is ` +
            `outside your budget, so it does not count there. To make this ` +
            `${arrived ? 'income' : 'spending'} count, set a category on the row in ` +
            `${otherName}.`,
        );
      } else if (categoryFromRule && categoryCounts) {
        // A rule put one there, so asking for a category asks for something
        // that is done. Where it counts is the part still worth saying.
        lines.push(
          `It counts in ${acctName}, under ${categoryFromRule} (set by one of your rules).`,
        );
      } else if (categoryFromRule) {
        // The rule's category is on the row that does not count, so the
        // request stands, and saying only "give it a category" would read as
        // if the row had none.
        //
        // Not reachable with the engine as it is, and kept deliberately.
        // Measured both directions of a transfer with an off-budget side and
        // a rule keyed on notes: Actual leaves the off-budget row with no
        // category, so `categoryFromRule` is empty whenever `categoryCounts`
        // is false. The branch is here for the day that changes, which is why
        // no test covers it: there is no way to ask for it today.
        lines.push(
          `A rule set ${categoryFromRule} on the row in ${acctName}, but an off-budget ` +
            `account is outside your budget, so it does not count there. To make this ` +
            `${arrived ? 'income' : 'spending'} count, set a category on the row in ` +
            `${otherName}.`,
        );
      } else {
        lines.push(
          `Give the row in ${categoryCounts ? acctName : otherName} a category to say ` +
            `where it counts.`,
        );
      }
    }
  }
  // The notes on the row. A rule can prepend to them, append to them or
  // replace them, and all three land before the row is saved.
  const shownNotes = saved ? saved.notes : input.notes ?? null;
  if (shownNotes) {
    lines.push(`  Notes:    ${shownNotes}${byRule(changes.notes)}`);
  } else if (changes.notes) {
    lines.push(`  Notes:    ${changes.notes.actual}${byRule(changes.notes)}`);
  }

  if (!saved) {
    // Said, rather than left to look like a reply that had checked. Falling
    // back to the request is the right answer when the budget cannot be read,
    // and letting it pass for a reading of the row is not: every line above
    // is then what was asked for, and a rule may have changed any of them.
    lines.push(
      '',
      'The transaction was created. The budget could not be read back just now, so the lines ' +
        'above are what was asked for: if one of your rules changed something, this does not ' +
        'show it. Read the transaction to see what it holds.',
    );
  }

  return lines;
}

export function registerCreateTransaction(server: Registrar): void {
  server.tool(
    'create_transaction',
    'Record one transaction in an account. A payee that does not exist is created; one that is the name of another of your accounts makes this a transfer. ' +
      'If a transaction with the same account, date and amount already exists, nothing is created and that one is returned, unless allow_duplicate is set. ' +
      'For several, use create_transactions; for one purchase across categories, create_split_transaction.',
    {
      account: z.string().describe('Account name or ID'),
      amount: z
        .number()
        .describe(
          'Amount (negative for expenses, positive for income). Use human amounts like -150.50, not cents.',
        ),
      payee: z
        .string()
        .optional()
        .describe(
          'Payee name, or the name of one of your accounts to make a transfer. Naming an ' +
            'account moves money between accounts and creates the matching row there. ' +
            'Giving a category turns it into an ordinary purchase instead, but only when ' +
            'both accounts are on budget, for when a shop happens to share an account ' +
            'name. If either account is off budget it stays a transfer, because money is ' +
            'crossing the edge of the budget and losing one side would hide that.',
        ),
      category: z
        .string()
        .optional()
        .describe(
          'Category name or ID. Giving one stops a payee that names an account from ' +
            'becoming a transfer, but only when both accounts are on budget. An empty ' +
            'string counts as no category.',
        ),
      date: z
        .string()
        .optional()
        .describe(
          'Transaction date (YYYY-MM-DD or "today", "yesterday"). Defaults to today.',
        ),
      notes: z.string().optional().describe('Transaction notes'),
      cleared: z
        .boolean()
        .optional()
        .default(false)
        .describe('Whether the transaction is cleared'),
      allow_duplicate: z
        .boolean()
        .optional()
        .describe(
          'Create it even though a transaction with the same account, date and amount already exists. Without this, such a call returns the existing one and creates nothing.',
        ),
    },
    { title: 'Add transaction', readOnlyHint: false },
    async (input) =>
      // Serialised with every other transaction write, so two calls
      // sent without awaiting the first cannot read each other half
      // done (#111).
      queueTransactionWrite(async () => {
      try {
        const lines = await createTransaction(input);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        // A write that landed is not reported as an error, however the
        // operation ended: an agent reading "Error:" has every reason to try
        // again, and trying again is what duplicates. That covers a duplicate
        // too — it landed twice, so repeating it is the last thing to do.
        if (error instanceof WriteReportedError && (error.verdict === 'applied' || error.verdict === 'duplicated')) {
          return { content: [{ type: 'text', text: error.message }] };
        }
        const message = describeError(error);
        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
      },
    ),
  );
}
