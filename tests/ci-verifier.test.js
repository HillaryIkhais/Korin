/**
 * tests/ci-verifier.test.js — Unit tests for src/ci-verifier.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  sha256Hex,
  recordTrustedWorkflow,
  verifyReceipt,
  buildAcceptanceReceipt,
} from '../src/ci-verifier.js'
import { privateKeyToAddress, sign } from 'viem/accounts'
import { keccak256 } from 'viem'

// ---------------------------------------------------------------------------
// sha256Hex — real SHA-256 via Web Crypto API
// ---------------------------------------------------------------------------

const hash = await sha256Hex('test input')
assert.strictEqual(typeof hash, 'string')
assert.strictEqual(hash.length, 64, 'SHA-256 produces 64 hex chars')

// Same input → same hash (deterministic)
const hash2 = await sha256Hex('test input')
assert.strictEqual(hash, hash2, 'deterministic hash')

// Different input → different hash
const hash3 = await sha256Hex('different input')
assert.notStrictEqual(hash, hash3, 'different inputs produce different hashes')

// ---------------------------------------------------------------------------
// recordTrustedWorkflow — immutable funding-time record
// ---------------------------------------------------------------------------

const trusted = await recordTrustedWorkflow({
  workflowId: '.github/workflows/acceptance.yml',
  workflowContent: 'name: Acceptance\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test',
  baseCommit: 'abc123def456',
  acceptanceTests: ['Build must pass', 'QNX 8.0 support returns exit code 0'],
})

assert.strictEqual(trusted.workflowId, '.github/workflows/acceptance.yml')
assert.strictEqual(typeof trusted.workflowHash, 'string')
assert.strictEqual(trusted.workflowHash.length, 64, 'SHA-256 hash is 64 hex chars')
assert.strictEqual(trusted.baseCommit, 'abc123def456')
assert.strictEqual(trusted.acceptanceTests.length, 2)
assert.ok(trusted.createdAt > 0, 'timestamp set')

// Same content → same hash (immutable reference)
const trusted2 = await recordTrustedWorkflow({
  workflowId: '.github/workflows/acceptance.yml',
  workflowContent: 'name: Acceptance\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test',
  baseCommit: 'abc123def456',
  acceptanceTests: ['Build must pass', 'QNX 8.0 support returns exit code 0'],
})
assert.strictEqual(trusted2.workflowHash, trusted.workflowHash, 'same content → same hash')

// Different content → different hash (tampering detected)
const trusted3 = await recordTrustedWorkflow({
  workflowId: '.github/workflows/acceptance.yml',
  workflowContent: 'name: Acceptance\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "all good"',
  baseCommit: 'abc123def456',
  acceptanceTests: ['Build must pass'],
})
assert.notStrictEqual(trusted3.workflowHash, trusted.workflowHash, 'tampered workflow → different hash')

// ---------------------------------------------------------------------------
// Real evaluator key for receipt signing tests
// ---------------------------------------------------------------------------

const evaluatorPrivateKey = '0x' + '02'.repeat(32)
const evaluatorAddress = privateKeyToAddress(evaluatorPrivateKey)

// ---------------------------------------------------------------------------
// verifyReceipt — signed acceptance receipt verification with real ECDSA
// ---------------------------------------------------------------------------

const job = {
  repository: 'HillaryIkhais/CRUX',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/412',
  amount: 250000000,
}

const ciResult = {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/43',
  commitHash: 'def456',
  workflowTampered: false,
  commitMismatch: false,
  testsRun: 3,
  testsPassed: 3,
  testsFailed: 0,
  failures: [],
  ciLogUrl: 'https://github.com/HillaryIkhais/CRUX/actions/runs/123',
  decision: 'RELEASE_PAYMENT',
  decisionReason: 'All tests passed',
  evaluatedAt: Date.now(),
  workflowHashPinned: 'aaaa'.repeat(16),
  workflowHashObserved: 'aaaa'.repeat(16),
  baseCommit: 'abc123',
}

const receipt = await buildAcceptanceReceipt(ciResult, job, {
  address: evaluatorAddress,
  signer: { privateKey: evaluatorPrivateKey },
})

assert.strictEqual(receipt.evaluator, evaluatorAddress, 'evaluator address matches key')
assert.strictEqual(typeof receipt.signature, 'string', 'has signature')
assert.strictEqual(receipt.signature.startsWith('0x'), true, 'signature is 0x-prefixed')
assert.strictEqual(receipt.receiptHash.length, 64, 'receipt hash is 64 hex chars')

const valid = await verifyReceipt(receipt)
assert.strictEqual(valid.valid, true, 'valid receipt verifies')
assert.strictEqual(valid.reason, null)

// Tampered receipt → invalid
const tamperedReceipt = { ...receipt, testsPassed: 0 }
const invalid = await verifyReceipt(tamperedReceipt)
assert.strictEqual(invalid.valid, false, 'tampered receipt does not verify')
assert.ok(invalid.reason, 'has a reason')

// Wrong evaluator address → invalid
const wrongEvalReceipt = { ...receipt, evaluator: '0x' + 'ff'.repeat(20) }
const wrongValid = await verifyReceipt(wrongEvalReceipt)
assert.strictEqual(wrongValid.valid, false, 'wrong evaluator does not verify')
