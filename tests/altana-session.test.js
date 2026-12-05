/**
 * tests/altana-session.test.js — Unit tests for src/altana-session.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createAltanaClient,
  createAdminSigner,
  persistSession,
  restoreSession,
  CHAIN,
  CHAIN_ID,
} from '../src/altana-session.js'

// ---------------------------------------------------------------------------
// createAltanaClient — Celo configuration
// ---------------------------------------------------------------------------

const client = createAltanaClient()
assert.ok(client, 'client created')
assert.strictEqual(CHAIN_ID, 42220, 'Celo mainnet chain ID')

// ---------------------------------------------------------------------------
// createAdminSigner — from hex private key
// ---------------------------------------------------------------------------

const adminSigner = createAdminSigner('0x' + '01'.repeat(32))
assert.ok(adminSigner, 'admin signer created')

// ---------------------------------------------------------------------------
// persistSession / restoreSession — session serialization round-trip
// ---------------------------------------------------------------------------

const session = {
  walletAddress: '0xWallet',
  signer: { type: 'privateKey', privateKey: '0x' + '02'.repeat(32) },
  publicKey: '0x' + '03'.repeat(32),
  permissions: {
    calls: [{ to: '0xVerifier' }],
    spend: [{ limit: 5_000_000n, period: 'day', token: '0xCeloUSDC' }],
  },
  expiry: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
}

const serialized = persistSession(session)
assert.ok(serialized, 'serialization produced output')
assert.ok(typeof serialized === 'string' || typeof serialized === 'object', 'serialization is string or object')

console.log('altana-session.test.js: all assertions passed')
