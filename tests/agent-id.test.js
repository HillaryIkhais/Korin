/**
 * tests/agent-id.test.js — Unit tests for src/agent-id.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createAgentIDRegistry,
  registerHolder,
  isHolder,
  validateAgentEligibility,
  holderCount,
} from '../src/agent-id.js'

// ---------------------------------------------------------------------------
// createAgentIDRegistry
// ---------------------------------------------------------------------------

const registry = createAgentIDRegistry()
assert.strictEqual(registry.totalHolders, 0)
assert.strictEqual(registry.holders.size, 0)

// ---------------------------------------------------------------------------
// registerHolder / isHolder
// ---------------------------------------------------------------------------

registerHolder(registry, '0xAgentA')
assert.strictEqual(registry.totalHolders, 1)
assert.strictEqual(isHolder(registry, '0xAgentA'), true)
assert.strictEqual(isHolder(registry, '0xAgentB'), false)

// Duplicate registration doesn't double-count
registerHolder(registry, '0xAgentA')
assert.strictEqual(registry.totalHolders, 1)

registerHolder(registry, '0xAgentB')
registerHolder(registry, '0xAgentC')
assert.strictEqual(holderCount(registry), 3)

// ---------------------------------------------------------------------------
// validateAgentEligibility
// ---------------------------------------------------------------------------

const eligible = validateAgentEligibility(registry, '0xAgentA')
assert.strictEqual(eligible.eligible, true)
assert.strictEqual(eligible.reason, null)

const notEligible = validateAgentEligibility(registry, '0xUnknown')
assert.strictEqual(notEligible.eligible, false)
assert.ok(notEligible.reason.includes('Agent ID'))

console.log('agent-id.test.js: all assertions passed')
