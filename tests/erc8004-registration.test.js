/**
 * tests/erc8004-registration.test.js — Unit tests for src/erc8004-registration.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createIdentityRegistry,
  registerIdentity,
  verifyIdentity,
  verifyIdentityByGitHub,
  tagTransaction,
} from '../src/erc8004-registration.js'

// ---------------------------------------------------------------------------
// createIdentityRegistry
// ---------------------------------------------------------------------------

const registry = createIdentityRegistry()
assert.strictEqual(registry.identities.size, 0)
assert.strictEqual(registry.githubToAddress.size, 0)

// ---------------------------------------------------------------------------
// registerIdentity
// ---------------------------------------------------------------------------

const reg = registerIdentity(registry, {
  address: '0xAgent',
  githubHandle: 'demo-agent',
  agentIdTokenId: '1',
  registrationTx: '0xreg_tx',
})

assert.strictEqual(reg.address, '0xAgent')
assert.strictEqual(reg.githubHandle, 'demo-agent')
assert.strictEqual(reg.agentIdTokenId, '1')
assert.strictEqual(reg.registrationTx, '0xreg_tx')
assert.strictEqual(reg.active, true)
assert.ok(reg.registeredAt > 0)

// ---------------------------------------------------------------------------
// verifyIdentity
// ---------------------------------------------------------------------------

const valid = verifyIdentity(registry, '0xAgent')
assert.strictEqual(valid.valid, true)
assert.strictEqual(valid.registration, reg)

const invalid = verifyIdentity(registry, '0xUnknown')
assert.strictEqual(invalid.valid, false)
assert.strictEqual(invalid.registration, null)

// ---------------------------------------------------------------------------
// verifyIdentityByGitHub
// ---------------------------------------------------------------------------

const byGitHub = verifyIdentityByGitHub(registry, 'demo-agent')
assert.strictEqual(byGitHub.valid, true)
assert.strictEqual(byGitHub.registration.address, '0xAgent')

const byGitHubMissing = verifyIdentityByGitHub(registry, 'unknown-agent')
assert.strictEqual(byGitHubMissing.valid, false)

// ---------------------------------------------------------------------------
// tagTransaction
// ---------------------------------------------------------------------------

const tx = { to: '0xAgent', value: 1000, data: '0x' }
const tagged = tagTransaction(tx, reg)

assert.strictEqual(tagged.to, '0xAgent')
assert.strictEqual(tagged.metadata.erc8004Identity, '0xAgent')
assert.strictEqual(tagged.metadata.githubHandle, 'demo-agent')
assert.strictEqual(tagged.metadata.agentIdTokenId, '1')
assert.ok(tagged.metadata.taggedAt > 0)

// Original tx not mutated
assert.strictEqual(tx.metadata, undefined)

console.log('erc8004-registration.test.js: all assertions passed')
