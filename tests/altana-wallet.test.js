/**
 * tests/altana-wallet.test.js — Unit tests for src/altana-wallet.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createSessionWallet,
  authorizeSpend,
  remainingBudget,
  revokeWallet,
  isExpired,
} from '../src/altana-wallet.js'

const now = Date.now()
const future = now + 7 * 86400000
const past = now - 1000

// ---------------------------------------------------------------------------
// createSessionWallet
// ---------------------------------------------------------------------------

const wallet = createSessionWallet({
  id: 'wallet_1',
  agentAddress: '0xAgent',
  approvedRecipient: '0xAgent',
  spendingCap: 10000,
  expiresAt: future,
})

assert.strictEqual(wallet.id, 'wallet_1')
assert.strictEqual(wallet.agentAddress, '0xAgent')
assert.strictEqual(wallet.approvedRecipient, '0xAgent')
assert.strictEqual(wallet.spendingCap, 10000)
assert.strictEqual(wallet.spent, 0)
assert.strictEqual(wallet.status, 'active')
assert.strictEqual(wallet.transactions.length, 0)

// ---------------------------------------------------------------------------
// authorizeSpend
// ---------------------------------------------------------------------------

const spendResult = authorizeSpend(wallet, {
  to: '0xAgent',
  amount: 3000,
  txHash: 'altana_tx_1',
})
assert.strictEqual(spendResult.ok, true)
assert.strictEqual(wallet.spent, 3000)
assert.strictEqual(wallet.transactions.length, 1)
assert.strictEqual(wallet.transactions[0].to, '0xAgent')
assert.strictEqual(wallet.transactions[0].amount, 3000)
assert.strictEqual(wallet.transactions[0].txHash, 'altana_tx_1')

// Cannot spend to unapproved recipient
const badRecipient = authorizeSpend(wallet, {
  to: '0xOther',
  amount: 1000,
  txHash: 'altana_tx_2',
})
assert.strictEqual(badRecipient.ok, false)
assert.strictEqual(badRecipient.reason, 'recipient not approved')

// Cannot exceed cap
const overCap = authorizeSpend(wallet, {
  to: '0xAgent',
  amount: 8000, // 3000 + 8000 = 11000 > 10000 cap
  txHash: 'altana_tx_3',
})
assert.strictEqual(overCap.ok, false)
assert.strictEqual(overCap.reason, 'spend would exceed cap')

// Valid spend within cap
const validSpend = authorizeSpend(wallet, {
  to: '0xAgent',
  amount: 7000, // 3000 + 7000 = 10000 == cap
  txHash: 'altana_tx_4',
})
assert.strictEqual(validSpend.ok, true)
assert.strictEqual(wallet.spent, 10000)
assert.strictEqual(wallet.status, 'spent') // cap reached

// Cannot spend after cap reached
const afterCap = authorizeSpend(wallet, {
  to: '0xAgent',
  amount: 1,
  txHash: 'altana_tx_5',
})
assert.strictEqual(afterCap.ok, false)

// ---------------------------------------------------------------------------
// remainingBudget
// ---------------------------------------------------------------------------

const freshWallet = createSessionWallet({
  id: 'wallet_2',
  agentAddress: '0xAgent2',
  approvedRecipient: '0xAgent2',
  spendingCap: 5000,
  expiresAt: future,
})
assert.strictEqual(remainingBudget(freshWallet), 5000)

authorizeSpend(freshWallet, { to: '0xAgent2', amount: 2000, txHash: 'tx' })
assert.strictEqual(remainingBudget(freshWallet), 3000)

// ---------------------------------------------------------------------------
// revokeWallet
// ---------------------------------------------------------------------------

const revokeResult = revokeWallet(freshWallet)
assert.strictEqual(revokeResult.ok, true)
assert.strictEqual(freshWallet.status, 'revoked')

const revokeAgain = revokeWallet(freshWallet)
assert.strictEqual(revokeAgain.ok, false)

// ---------------------------------------------------------------------------
// isExpired
// ---------------------------------------------------------------------------

const expiredWallet = createSessionWallet({
  id: 'wallet_expired',
  agentAddress: '0xAgent',
  approvedRecipient: '0xAgent',
  spendingCap: 1000,
  expiresAt: past,
})
assert.strictEqual(isExpired(expiredWallet), true)
assert.strictEqual(isExpired(wallet), false)

// An expired wallet's spend should be blocked
const spendExpired = authorizeSpend(expiredWallet, {
  to: '0xAgent',
  amount: 100,
  txHash: 'tx',
})
assert.strictEqual(spendExpired.ok, false)
assert.strictEqual(spendExpired.reason, 'session expired')
assert.strictEqual(expiredWallet.status, 'expired')

console.log('altana-wallet.test.js: all assertions passed')
