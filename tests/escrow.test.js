/**
 * tests/escrow.test.js — Unit tests for src/escrow.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createJob,
  assignAgent,
  submitPR,
  evaluateCI,
  releasePayment,
  refund,
  isExpired,
  validateJobParams,
} from '../src/escrow.js'

const now = Date.now()
const future = now + 7 * 86400000

// ---------------------------------------------------------------------------
// createJob
// ---------------------------------------------------------------------------

const job = createJob({
  id: 'job_1',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/42',
  acceptanceTests: 'Build must pass\nQNX 8.0 support returns exit code 0',
  repository: 'HillaryIkhais/CRUX',
  amount: 10000,
  token: '0xcUSDC',
  employer: '0xEmployer',
  deadlineAt: future,
})

assert.strictEqual(job.id, 'job_1')
assert.strictEqual(job.repository, 'HillaryIkhais/CRUX')
assert.strictEqual(job.amount, 10000)
assert.strictEqual(job.employer, '0xEmployer')
assert.strictEqual(job.agent, null)
assert.strictEqual(job.status, 'open')
assert.strictEqual(job.prUrl, null)
assert.strictEqual(job.commitHash, null)
assert.strictEqual(job.ciPassed, false)
assert.strictEqual(job.paymentTx, null)
assert.strictEqual(job.refundTx, null)
assert.ok(job.createdAt <= now + 1000, 'createdAt is recent')

// ---------------------------------------------------------------------------
// assignAgent
// ---------------------------------------------------------------------------

const assignResult = assignAgent(job, '0xAgent')
assert.strictEqual(assignResult.ok, true)
assert.strictEqual(job.agent, '0xAgent')
assert.strictEqual(job.status, 'in_progress')

// Cannot assign to a non-open job
const assignResult2 = assignAgent(job, '0xAgent2')
assert.strictEqual(assignResult2.ok, false)
assert.strictEqual(assignResult2.reason, 'job is not open')

// ---------------------------------------------------------------------------
// submitPR
// ---------------------------------------------------------------------------

const submitResult = submitPR(job, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/43',
  commitHash: 'abc123def',
  agentAddress: '0xAgent',
})
assert.strictEqual(submitResult.ok, true)
assert.strictEqual(job.prUrl, 'https://github.com/HillaryIkhais/CRUX/pull/43')
assert.strictEqual(job.commitHash, 'abc123def')

// Wrong agent cannot submit
const submitResult2 = submitPR(job, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/44',
  commitHash: 'def456',
  agentAddress: '0xOther',
})
assert.strictEqual(submitResult2.ok, false)

// ---------------------------------------------------------------------------
// evaluateCI
// ---------------------------------------------------------------------------

const evalPass = evaluateCI(job, {
  evaluator: '0xEvaluator',
  ciPassed: true,
})
assert.strictEqual(evalPass.ok, true)
assert.strictEqual(job.status, 'completed')
assert.strictEqual(job.ciPassed, true)
assert.strictEqual(job.evaluator, '0xEvaluator')
assert.ok(job.evaluatedAt > 0)

// Reset for failed CI test
const job2 = createJob({
  id: 'job_2',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/43',
  acceptanceTests: 'Test must pass',
  repository: 'HillaryIkhais/CRUX',
  amount: 5000,
  token: '0xcUSDC',
  employer: '0xEmployer',
  deadlineAt: future,
})
assignAgent(job2, '0xAgent2')
submitPR(job2, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/44',
  commitHash: 'def456',
  agentAddress: '0xAgent2',
})

const evalFail = evaluateCI(job2, {
  evaluator: '0xEvaluator',
  ciPassed: false,
})
assert.strictEqual(evalFail.ok, true)
assert.strictEqual(job2.status, 'disputed')
assert.strictEqual(job2.ciPassed, false)

// ---------------------------------------------------------------------------
// releasePayment
// ---------------------------------------------------------------------------

const releaseResult = releasePayment(job, '0xPaymentTx')
assert.strictEqual(releaseResult.ok, true)
assert.strictEqual(job.status, 'paid')
assert.strictEqual(job.paymentTx, '0xPaymentTx')

// Cannot release payment twice
const releaseResult2 = releasePayment(job, '0xPaymentTx2')
assert.strictEqual(releaseResult2.ok, false)

// ---------------------------------------------------------------------------
// refund
// ---------------------------------------------------------------------------

const refundResult = refund(job2, '0xRefundTx', 'ci_failed')
assert.strictEqual(refundResult.ok, true)
assert.strictEqual(job2.status, 'refunded')
assert.strictEqual(job2.refundTx, '0xRefundTx')

// Cannot refund a paid job
const refundResult2 = refund(job, '0xRefundTx2', 'ci_failed')
assert.strictEqual(refundResult2.ok, false)

// ---------------------------------------------------------------------------
// isExpired
// ---------------------------------------------------------------------------

const expiredJob = createJob({
  id: 'job_expired',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/44',
  acceptanceTests: 'Test',
  repository: 'HillaryIkhais/CRUX',
  amount: 1000,
  token: '0xcUSDC',
  employer: '0xEmployer',
  deadlineAt: now - 1000, // in the past
})
assert.strictEqual(isExpired(expiredJob), true)
assert.strictEqual(isExpired(job), false)

// ---------------------------------------------------------------------------
// validateJobParams
// ---------------------------------------------------------------------------

assert.strictEqual(validateJobParams({
  githubIssueUrl: 'https://github.com/o/r/issues/1',
  repository: 'o/r',
  amount: 100,
  employer: '0xE',
  deadlineAt: future,
}).valid, true)

assert.strictEqual(validateJobParams({
  githubIssueUrl: '',
  repository: 'o/r',
  amount: 100,
  employer: '0xE',
  deadlineAt: future,
}).valid, false)

assert.strictEqual(validateJobParams({
  githubIssueUrl: 'https://github.com/o/r/issues/1',
  repository: 'o/r',
  amount: 0,
  employer: '0xE',
  deadlineAt: future,
}).valid, false)

assert.strictEqual(validateJobParams({
  githubIssueUrl: 'https://github.com/o/r/issues/1',
  repository: 'o/r',
  amount: 100,
  employer: '0xE',
  deadlineAt: now - 1000,
}).valid, false)

console.log('escrow.test.js: all assertions passed')
