import { utils } from '@actual-app/api';
import { budgetDecimalPlaces } from './currency.js';

/**
 * How many decimals every stored amount has, whatever the currency.
 *
 * From Actual 26.12 an amount is an integer with two implied decimals in every
 * currency: ¥1,500 is stored as `150000`, the same way $1,500.00 is. The
 * currency's own decimal count only decides how many digits are shown
 * (actualbudget/actual#9313). Until 0.12.0 this server converted with the
 * currency's count instead (#141), which matched how 26.11 treated budget
 * cells and is a hundred times off against 26.12 in IRR, JPY and KRW.
 */
export const STORED_DECIMAL_PLACES = 2;

/** An amount as the engine stores it, back to the figure a person means. */
export function centsToAmount(cents: number): number {
  return utils.integerToAmount(cents, STORED_DECIMAL_PLACES);
}

/** A figure a person means, as the engine stores it. */
export function amountToCents(amount: number): number {
  return utils.amountToInteger(amount, STORED_DECIMAL_PLACES);
}

/**
 * An amount for a reply, with the digits its currency shows.
 *
 * The decimals follow the currency: printing a yen as "1,000.00" claims a
 * precision the amount does not have. A stored fraction is still shown, the
 * way the app shows ¥1,500.50: hiding it would make two different amounts
 * read the same.
 */
export function formatMoney(cents: number): string {
  const places = cents % 100 !== 0 ? STORED_DECIMAL_PLACES : budgetDecimalPlaces();
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: places,
    maximumFractionDigits: places,
  }).format(centsToAmount(cents));
}

/**
 * Whether an amount is a round hundred in the budget's own currency.
 *
 * A difference like 100.00 or 300.00 is common by chance, so an amount match
 * against one is weak evidence; one with centavos is worth chasing. With every
 * currency stored at two decimals, a hundred is `10000` in all of them.
 */
export function isRoundHundred(cents: number): boolean {
  return Math.abs(cents) % amountToCents(100) === 0;
}
