import { forgetPreview, previewChanged, rememberPreview, type Shown } from './preview-memory.js';

/** What the caller passed in the tool's confirmation arguments. */
export interface ConfirmationInput {
  confirm?: boolean;
  confirm_name?: string;
}

export interface ConfirmationRequest {
  /** What is being deleted, e.g. `Category: Groceries`. */
  subject: string;
  /** Lines describing what would be lost. Already indented by the caller. */
  losses: string[];
  /**
   * What would be lost, as values: counts, balances, ids. Not the text, which
   * can change without the loss changing. `key` is the thing and its id.
   * `choice` is the part that the call decides and not the budget.
   */
  losing: Shown & { key: string };
  /** The first line, when what is confirmed is not a plain delete. */
  opening?: string;
  /** What confirming does, after "To really". `delete it` when left out. */
  action?: string;
  /** The caller's confirmation arguments. */
  input: ConfirmationInput;
  /**
   * The target's exact name, when the tool resolves its target *by name*. Set
   * it and the caller must echo it back. Leave it undefined for tools that take
   * an exact id: there is no wrong-target ambiguity for an echo to catch, so
   * requiring one would be empty ceremony.
   */
  confirmName?: string;
  /** A non-destructive option to offer first, when one exists. */
  alternative?: string;
}

export interface ConfirmationOutcome {
  confirmed: boolean;
  /** The preview to return to the caller. Empty when confirmed. */
  lines: string[];
}

/** What a delete tool did with the call it was given. */
export interface DeletionOutcome {
  deleted: boolean;
  /**
   * True when nothing was deleted because the caller has not confirmed yet,
   * which is the first step working. Left out when the delete could not be
   * done at all.
   */
  preview?: boolean;
  lines: string[];
}

/**
 * The reply of a delete tool, and the one place that decides its `isError`.
 *
 * A preview used to carry it, so that it could not be mistaken for a finished
 * deletion. Clients read the flag as "the call failed" and retried or gave up
 * on the step they were meant to take next (#306). The first line of a preview
 * says that nothing was deleted, and that is what tells the two apart. The
 * flag is left for a delete that could not be done.
 */
export function deletionReply({ deleted, preview, lines }: DeletionOutcome): {
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
} {
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    ...(deleted || preview ? {} : { isError: true }),
  };
}

/**
 * The preview-then-confirm guard shared by every destructive tool.
 *
 * It lives here rather than inline per tool for the reason #44 taught: a guard
 * that each tool re-implements is a guard the next tool forgets. A tool states
 * what it would destroy; this decides whether destroying it is authorised.
 */
export function requireConfirmation(request: ConfirmationRequest): ConfirmationOutcome {
  const { subject, losses, input, confirmName, alternative } = request;

  // A mismatched echo is a wrong-target signal, not a missing step: fail loudly
  // rather than falling through to another preview.
  if (
    confirmName !== undefined &&
    input.confirm &&
    input.confirm_name !== undefined &&
    input.confirm_name !== confirmName
  ) {
    throw new Error(
      `confirm_name "${input.confirm_name}" does not match "${confirmName}". Nothing was deleted.`,
    );
  }

  const echoSatisfied = confirmName === undefined || input.confirm_name !== undefined;
  const { key } = request.losing;
  const changed = previewChanged(key, request.losing);
  const asked = input.confirm && echoSatisfied;
  if (asked && !changed.facts && !changed.choice) {
    forgetPreview(key);
    return { confirmed: true, lines: [] };
  }
  rememberPreview(key, request.losing);

  const retry =
    confirmName === undefined
      ? '  confirm: true'
      : `  confirm: true, confirm_name: "${confirmName}"`;

  const lines = [
    ...(asked && changed.choice
      ? ['This is not what was last shown: the transactions would go somewhere else. Nothing was done.', '']
      : []),
    ...(asked && changed.facts
      ? ['The budget changed since this was last shown, so nothing was done. This is how it is now.', '']
      : []),
    request.opening ?? 'Nothing was deleted. Review what this would destroy:',
    `  ${subject}`,
    ...losses,
  ];
  if (alternative) {
    lines.push('', alternative);
  }
  lines.push('', `To really ${request.action ?? 'delete it'}, call again with:`, retry);

  return { confirmed: false, lines };
}
