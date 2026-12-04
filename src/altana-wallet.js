/**
 * altana-wallet.js — Bounded Altana session wallet for MERGESET agents.
 *
 * The agent works under a spending-capped Altana wallet with an approved
 * recipient and expiry. This prevents the agent from spending beyond the
 * job budget or to unauthorized destinations.
 *
 * Pure, deterministic, testable without a live Altana connection.
 */

/**
 * A bounded session wallet.
 * @typedef {Object} SessionWallet
 * @property {string} id
 * @property {string} agentAddress — Altana agent identifier
 * @property {string} approvedRecipient — only this address can receive funds
 * @property {number} spendingCap — maximum spend in USDC minor units
 * @property {number} spent — amount already spent
 * @property {number} expiresAt — session expiry timestamp
 * @property {string} status — 'active' | 'spent' | 'expired' | 'revoked'
 * @property {Object[]} transactions — { to, amount, txHash, timestamp }
 */

/**
 * Create a bounded session wallet for an agent.
 * @param {Object} params
 * @param {string} params.agentAddress
 * @param {string} params.approvedRecipient
 * @param {number} params.spendingCap
 * @param {number} params.expiresAt
 * @param {string} params.id
 * @returns {SessionWallet}
 */
export function createSessionWallet(params) {
  return {
    id: params.id,
    agentAddress: params.agentAddress,
    approvedRecipient: params.approvedRecipient,
    spendingCap: Number(params.spendingCap),
    spent: 0,
    expiresAt: params.expiresAt,
    status: 'active',
    transactions: [],
  }
}

/**
 * Authorize a spend from the session wallet.
 * @param {SessionWallet} wallet
 * @param {Object} spend — { to, amount, txHash }
 * @returns {Object} { ok, reason }
 */
export function authorizeSpend(wallet, spend) {
  if (wallet.status !== 'active') {
    return { ok: false, reason: `wallet is ${wallet.status}` }
  }
  if (Date.now() > wallet.expiresAt) {
    wallet.status = 'expired'
    return { ok: false, reason: 'session expired' }
  }
  if (spend.to !== wallet.approvedRecipient) {
    return { ok: false, reason: 'recipient not approved' }
  }
  if (Number(spend.amount) <= 0) {
    return { ok: false, reason: 'amount must be positive' }
  }
  if (wallet.spent + Number(spend.amount) > wallet.spendingCap) {
    return { ok: false, reason: 'spend would exceed cap' }
  }

  wallet.spent += Number(spend.amount)
  wallet.transactions.push({
    to: spend.to,
    amount: Number(spend.amount),
    txHash: spend.txHash,
    timestamp: Date.now(),
  })

  if (wallet.spent >= wallet.spendingCap) {
    wallet.status = 'spent'
  }

  return { ok: true, reason: null }
}

/**
 * Get remaining budget.
 * @param {SessionWallet} wallet
 * @returns {number}
 */
export function remainingBudget(wallet) {
  return Math.max(0, wallet.spendingCap - wallet.spent)
}

/**
 * Revoke the session wallet.
 * @param {SessionWallet} wallet
 * @returns {Object} { ok, reason }
 */
export function revokeWallet(wallet) {
  if (wallet.status === 'revoked') {
    return { ok: false, reason: 'already revoked' }
  }
  wallet.status = 'revoked'
  return { ok: true, reason: null }
}

/**
 * Check if wallet is expired.
 * @param {SessionWallet} wallet
 * @returns {boolean}
 */
export function isExpired(wallet) {
  return Date.now() > wallet.expiresAt && wallet.status === 'active'
}
