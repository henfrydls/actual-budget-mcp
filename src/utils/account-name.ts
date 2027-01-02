/**
 * Refuse a name that another account already has.
 *
 * Actual allows it, and then neither account can be told apart by its name:
 * every later call that names one is refused as ambiguous.
 */
export function requireFreeAccountName(
  accounts: Array<{ id: string; name: string; closed?: boolean }>,
  name: string,
  own?: string,
): void {
  const clash = accounts.find(
    (a) => a.id !== own && a.name.trim().toLowerCase() === name.trim().toLowerCase(),
  );
  if (!clash) return;
  throw new Error(
    `Another account is already called "${clash.name}"${clash.closed ? ', and it is closed' : ''}. ` +
      'Two accounts sharing a name cannot be told apart by name afterwards, so nothing was changed.',
  );
}
