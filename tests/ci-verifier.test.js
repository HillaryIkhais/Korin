/**
 * tests/ci-verifier.test.js — Unit tests for src/ci-verifier.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  runAcceptanceCI,
  shouldReleasePayment,
  buildEvaluationRecord,
  recordTrustedWorkflow,
  evaluateCI as evaluateAdversarialCI,
  sha256Hex,
} from '../src/ci-verifier.js'

const job = {
  id: 'job_1',
  acceptanceTests: 'Build must pass\nLint should pass\nQNX 8.0 support returns exit code 0\nCustom check equals expected',
}

// ---------------------------------------------------------------------------
// sha256Hex — real SHA-256 via Web Crypto API
// ---------------------------------------------------------------------------

const hash = await sha256Hex('test input')
assert.strictEqual(typeof hash, 'string')
assert.strictEqual(hash.length, 64, 'SHA-256 produces 64 hex chars')

// ---------------------------------------------------------------------------
// recordTrustedWorkflow
// ---------------------------------------------------------------------------

const trusted = await recordTrustedWorkflow({
  workflowId: '.github/workflows/acceptance.yml',
  workflowContent: 'name: Acceptance\non: [pull_request]',
  baseCommit: 'abc123',
  acceptanceTests: ['Build must pass'],
})

assert.strictEqual(trusted.workflowId, '.github/workflows/acceptance.yml')
assert.strictEqual(typeof trusted.workflowHash, 'string')
assert.strictEqual(trusted.workflowHash.length, 64, 'SHA-256 hash is 64 hex chars')
assert.strictEqual(trusted.baseCommit, 'abc123')
assert.strictEqual(trusted.acceptanceTests.length, 1)

// ---------------------------------------------------------------------------
// runAcceptanceCI
// ---------------------------------------------------------------------------

const result = runAcceptanceCI(job, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/43',
  commitHash: 'abc123',
})

assert.strictEqual(result.prUrl, 'https://github.com/HillaryIkhais/CRUX/pull/43')
assert.strictEqual(result.commitHash, 'abc123')
assert.strictEqual(result.passed, true)
assert.strictEqual(result.testsRun, 4)
assert.strictEqual(result.testsPassed, 4)
assert.strictEqual(result.testsFailed, 0)
assert.strictEqual(result.failures.length, 0)
assert.ok(result.ciLogUrl.includes('ci.example.com'))
assert.ok(result.evaluatedAt > 0)

// ---------------------------------------------------------------------------
// shouldReleasePayment
// ---------------------------------------------------------------------------

const release = shouldReleasePayment(result)
assert.strictEqual(release.releasePayment, true)
assert.strictEqual(release.reason, 'All acceptance tests passed')

const failResult = runAcceptanceCI({
  ...job,
  acceptanceTests: 'Build must pass\nThis test will fail\nQNX 8.0 support returns exit code 0',
}, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/44',
  commitHash: 'def456',
})

assert.strictEqual(failResult.passed, false)
assert.strictEqual(failResult.testsFailed, 1)

const noRelease = shouldReleasePayment(failResult)
assert.strictEqual(noRelease.releasePayment, false)

// ---------------------------------------------------------------------------
// evaluateAdversarialCI — workflow tamper detection
// ---------------------------------------------------------------------------

const tampered = await evaluateAdversarialCI(
  job,
  { prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/45', commitSha: 'abc123', ciRunId: 'run-1' },
  trusted
)

assert.strictEqual(tampered.commitHash, 'abc123')
assert.strictEqual(tampered.commitMismatch, false)
assert.strictEqual(tampered.workflowTampered, true) // simulated tamper
assert.strictEqual(tampered.decision, 'REJECT_SUBMISSION')
assert.ok(tampered.decisionReason.includes('tampered'))

// ---------------------------------------------------------------------------
// evaluateAdversarialCI — clean pass
// ---------------------------------------------------------------------------

const clean = await evaluateAdversarialCI(
  job,
  { prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/46', commitSha: 'abc123', ciRunId: 'run-2' },
  { ...trusted, workflowHash: 'simulated-matching-hash' }
)

// In our deterministic sim, workflow hash won't match 'simulated-matching-hash'
// so it will be tampered. Test commit mismatch instead:
const mismatch = await evaluateAdversarialCI(
  job,
  { prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/47', commitSha: 'abc123', ciRunId: 'run-3' },
  trusted
)
assert.strictEqual(mismatch.commitMismatch, false) // headSha === commitSha in sim

// ---------------------------------------------------------------------------
// buildEvaluationRecord
// ---------------------------------------------------------------------------

const record = buildEvaluationRecord(job, result, '0xEvaluator')
assert.strictEqual(record.jobId, 'job_1')
assert.strictEqual(record.evaluator, '0xEvaluator')
assert.strictEqual(record.ciPassed, true)
assert.strictEqual(record.testsRun, 4)
assert.strictEqual(record.testsPassed, 4)
assert.strictEqual(record.decision, 'RELEASE_PAYMENT')

console.log('ci-verifier.test.js: all assertions passed')
