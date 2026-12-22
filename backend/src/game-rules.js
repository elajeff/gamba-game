import { ApiError } from "./api-utils.js";

// Gameplay settings shared by the session lifecycle and its focused tests.
export const STARTING_GOLD = 888;
export const MAX_MULTIPLIER = 10;
export const GROWTH_CENTS_PER_SECOND = 80;
export const MAX_CLIENT_SEED_LENGTH = 128;
export const PUBLIC_HISTORY_LIMIT = 10;
export const STORED_HISTORY_LIMIT = 100;
export const LOANS = {
  444: { principal: 444, repayment: 533, rounds: 8 },
  888: { principal: 888, repayment: 1110, rounds: 6 },
  1500: { principal: 1500, repayment: 2025, rounds: 4 }
};

// A fresh { "444": false, "888": false, "1500": false } object for tracking loans.
export function emptyLoanFlags() {
  return Object.fromEntries(Object.keys(LOANS).map(principal => [principal, false]));
}

// The borrowed gold is not a loss when it is repaid; only the fee is.
export function loanFees(repayments) {
  return repayments.reduce((total, item) => total + item.repayment - item.principal, 0);
}

export function readRequestedMultiplierCents(body) {
  const requestedCents = body?.requestedMultiplierCents;
  if (!Number.isSafeInteger(requestedCents) || requestedCents < 100 || requestedCents > MAX_MULTIPLIER * 100) {
    throw new ApiError(400, "invalid_cashout_multiplier", "Requested cash-out multiplier must be whole cents from 100 to 1000.");
  }
  return requestedCents;
}


export function maxStakeForSafeBalance(balance) {
  // The stake is deducted first, so an x10 payout can add nine times the stake to the starting balance.
  return Math.max(0, Math.floor((Number.MAX_SAFE_INTEGER - balance) / (MAX_MULTIPLIER - 1)));
}

export function calculatePayout(stake, multiplierCents) {
  return Number(BigInt(stake) * BigInt(multiplierCents) / 100n);
}
