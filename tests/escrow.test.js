/**
 * tests/escrow.test.js — Unit tests for src/escrow.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createJob,
  assignAgent,
  submitPR,
  evaluateCI as escrowEvaluateCI,
  releasePayment,
  refund,
  isExpired,
  validateJobParams,
} from '../src/escrow.js'

const now = Date.now()
const future = now + 7 * 86400000
const past = now - 1000

const trustedWorkflow = {
  workflowId: '.github/workflows/acceptance.yml',
  workflowHash: 'aaaa'.repeat(16),
  baseCommit: 'abc123',
  acceptanceTests: ['Build must pass'],
  createdAt: now,
}

// ---------------------------------------------------------------------------
// createJob — immutable funding-time record
// ---------------------------------------------------------------------------

const job = createJob({
  id: 'job_1',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/412',
  acceptanceTests: 'Build must pass\nQNX 8.0 support returns exit code 0',
  repository: 'HillaryIkhais/CRUX',
  amount: 250000000,
  token: '0xCeloUSDC',
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})

assert.strictEqual(job.id, 'job_1')
assert.strictEqual(job.status, 'open')
assert.strictEqual(job.agent, null)
assert.strictEqual(job.commitHash, null)
assert.strictEqual(job.ciPassed, false)
assert.strictEqual(job.paymentTx, null)
assert.strictEqual(job.refundTx, null)
assert.deepStrictEqual(job.trustedWorkflow, trustedWorkflow, 'trustedWorkflow pinned and immutable')
assert.strictEqual(job.trustedWorkflow.workflowHash, 'aaaa'.repeat(16))

// Missing trustedWorkflow → invalid
const invalid = validateJobParams({
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  employer: '0xMaintainer',
  deadlineAt: future,
})
assert.strictEqual(invalid.valid, false)
assert.strictEqual(invalid.reason, 'trustedWorkflow must be recorded at funding time')

// ---------------------------------------------------------------------------
// validateJobParams
// ---------------------------------------------------------------------------

const valid = validateJobParams({
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})
assert.strictEqual(valid.valid, true)

const noRepo = validateJobParams({
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  amount: 100,
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})
assert.strictEqual(noRepo.valid, false)
assert.strictEqual(noRepo.reason, 'repository required')

const pastDeadline = validateJobParams({
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  employer: '0xMaintainer',
  deadlineAt: past,
  trustedWorkflow,
})
assert.strictEqual(pastDeadline.valid, false)
assert.strictEqual(pastDeadline.reason, 'deadline must be in the future')

// ---------------------------------------------------------------------------
// assignAgent
// ---------------------------------------------------------------------------

const openJob = createJob({
  id: 'job_2',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  acceptanceTests: 'Build must pass',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  token: '0xCeloUSDC',
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})

const assigned = assignAgent(openJob, '0xAgent')
assert.strictEqual(assigned.ok, true)
assert.strictEqual(openJob.agent, '0xAgent')
assert.strictEqual(openJob.status, 'in_progress')

// Cannot assign after deadline
const expiredJob = createJob({
  id: 'job_3',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  acceptanceTests: 'Build must pass',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  token: '0xCeloUSDC',
  employer: '0xMaintainer',
  deadlineAt: past,
  trustedWorkflow,
})
const lateAssign = assignAgent(expiredJob, '0xAgent')
assert.strictEqual(lateAssign.ok, false)
assert.strictEqual(lateAssign.reason, 'job deadline has passed')

// ---------------------------------------------------------------------------
// submitPR
// ---------------------------------------------------------------------------

const submitted = submitPR(openJob, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/43',
  commitHash: 'def456',
  agentAddress: '0xAgent',
})
assert.strictEqual(submitted.ok, true)
assert.strictEqual(openJob.prUrl, 'https://github.com/HillaryIkhais/CRUX/pull/43')
assert.strictEqual(openJob.commitHash, 'def456')

// Wrong agent cannot submit
const wrongAgent = submitPR(openJob, {
  prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/44',
  commitHash: 'def457',
  agentAddress: '0xOther',
})
assert.strictEqual(wrongAgent.ok, false)
assert.strictEqual(wrongAgent.reason, 'submitter is not the assigned agent')

// ---------------------------------------------------------------------------
// escrowEvaluateCI — workflow hash comparison
// ---------------------------------------------------------------------------

// Workflow intact + tests pass → completed
const passEval = escrowEvaluateCI(openJob, {
  evaluator: '0xEvaluator',
  ciPassed: true,
  workflowHashObserved: 'aaaa'.repeat(16),
  workflowTampered: false,
  commitMismatch: false,
})
assert.strictEqual(passEval.ok, true)
assert.strictEqual(openJob.status, 'completed')
assert.strictEqual(openJob.ciPassed, true)

// Reset job for failure case
const failJob = createJob({
  id: 'job_4',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  acceptanceTests: 'Build must pass',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  token: '0xCeloUSDC',
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})
assignAgent(failJob, '0xAgent')
submitPR(failJob, { prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/45', commitHash: 'def458', agentAddress: '0xAgent' })

// Workflow tampered → disputed, no payment
const tamperedEval = escrowEvaluateCI(failJob, {
  evaluator: '0xEvaluator',
  ciPassed: true,
  workflowHashObserved: 'bbbb'.repeat(16),
  workflowTampered: true,
  commitMismatch: false,
})
assert.strictEqual(tamperedEval.ok, false)
assert.ok(tamperedEval.reason.includes('tampered'))
assert.strictEqual(failJob.status, 'disputed')
assert.strictEqual(failJob.ciPassed, false)

// Commit mismatch → rejected
const mismatchJob = createJob({
  id: 'job_5',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/1',
  acceptanceTests: 'Build must pass',
  repository: 'HillaryIkhais/CRUX',
  amount: 100,
  token: '0xCeloUSDC',
  employer: '0xMaintainer',
  deadlineAt: future,
  trustedWorkflow,
})
assignAgent(mismatchJob, '0xAgent')
submitPR(mismatchJob, { prUrl: 'https://github.com/HillaryIkhais/CRUX/pull/46', commitHash: 'def459', agentAddress: '0xAgent' })

const mismatchEval = escrowEvaluateCI(mismatchJob, {
  evaluator: '0xEvaluator',
  ciPassed: true,
  workflowHashObserved: 'aaaa'.repeat(16),
  workflowTampered: false,
  commitMismatch: true,
})
assert.strictEqual(mismatchEval.ok, false)
assert.ok(mismatchEval.reason.includes('mismatch'))
assert.strictEqual(mismatchJob.status, 'disputed')

// ---------------------------------------------------------------------------
// releasePayment — only from completed
// ---------------------------------------------------------------------------

const release = releasePayment(openJob, '0xpayment_tx_123')
assert.strictEqual(release.ok, true)
assert.strictEqual(openJob.status, 'paid')
assert.strictEqual(openJob.paymentTx, '0xpayment_tx_123')

// Cannot release twice
const doubleRelease = releasePayment(openJob, '0xpayment_tx_456')
assert.strictEqual(doubleRelease.ok, false)
assert.strictEqual(doubleRelease.reason, 'job is not completed')

// ---------------------------------------------------------------------------
// refund — from disputed or open
// ---------------------------------------------------------------------------

const refunded = refund(failJob, '0xrefund_tx_123', 'ci_failed')
assert.strictEqual(refunded.ok, true)
assert.strictEqual(failJob.status, 'refunded')
assert.strictEqual(failJob.refundTx, '0xrefund_tx_123')

// Cannot refund twice
const doubleRefund = refund(failJob, '0xrefund_tx_456', 'ci_failed')
assert.strictEqual(doubleRefund.ok, false)
assert.strictEqual(doubleRefund.reason, 'job already settled')

// Cannot refund a paid job
const paidRefund = refund(openJob, '0xrefund_tx_789', 'ci_failed')
assert.strictEqual(paidRefund.ok, false)

// ---------------------------------------------------------------------------
// isExpired
// ---------------------------------------------------------------------------

assert.strictEqual(isExpired(createJob({
  id: 'j', githubIssueUrl: 'u', acceptanceTests: 't', repository: 'r',
  amount: 1, token: '0x', employer: '0x', deadlineAt: past, trustedWorkflow,
})), true, 'past deadline is expired')

assert.strictEqual(isExpired(createJob({
  id: 'j', githubIssueUrl: 'u', acceptanceTests: 't', repository: 'r',
  amount: 1, token: '0x', employer: '0x', deadlineAt: future, trustedWorkflow,
})), false, 'future deadline is not expired')

console.log('escrow.test.js: all assertions passed')
