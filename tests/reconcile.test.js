/**
 * tests/reconcile.test.js — Unit tests for src/reconcile.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import { buildProofRecord } from '../src/reconcile.js'

const job = {
  id: 'job_1',
  repository: 'HillaryIkhais/CRUX',
  githubIssueUrl: 'https://github.com/HillaryIkhais/CRUX/issues/42',
  employer: '0xEmployer',
  agent: '0xAgent',
  status: 'paid',
  amount: 10000,
  paymentTx: '0xPaymentTx',
  refundTx: null,
}

const evaluation = {
  ciPassed: true,
  testsPassed: 4,
  testsRun: 4,
  ciLogUrl: 'https://ci.example.com/runs/job_1/123',
  evaluatedAt: Date.now(),
  evaluator: '0xEvaluator',
}

const wallet = {
  id: 'wallet_1',
  spent: 1000,
  spendingCap: 10000,
}

const agentID = {
  eligible: true,
}

// ---------------------------------------------------------------------------
// buildProofRecord (paid job)
// ---------------------------------------------------------------------------

const proof = buildProofRecord(job, evaluation, wallet, agentID)

assert.strictEqual(proof.jobId, 'job_1')
assert.strictEqual(proof.repository, 'HillaryIkhais/CRUX')
assert.strictEqual(proof.githubIssueUrl, 'https://github.com/HillaryIkhais/CRUX/issues/42')
assert.strictEqual(proof.employer, '0xEmployer')
assert.strictEqual(proof.agent, '0xAgent')
assert.strictEqual(proof.status, 'paid')
assert.strictEqual(proof.amount, 10000)
assert.strictEqual(proof.paymentTx, '0xPaymentTx')
assert.strictEqual(proof.refundTx, null)
assert.strictEqual(proof.ciPassed, true)
assert.strictEqual(proof.testsPassed, 4)
assert.strictEqual(proof.testsRun, 4)
assert.strictEqual(proof.ciLogUrl, 'https://ci.example.com/runs/job_1/123')
assert.strictEqual(proof.evaluator, '0xEvaluator')
assert.strictEqual(proof.altanaSpend.walletId, 'wallet_1')
assert.strictEqual(proof.altanaSpend.spent, 1000)
assert.strictEqual(proof.altanaSpend.cap, 10000)
assert.strictEqual(proof.hasSignedTransaction, true)
assert.strictEqual(proof.hasCIEvidence, true)
assert.strictEqual(proof.hasAgentID, true)
assert.strictEqual(proof.hasERC8004, false)
assert.strictEqual(proof.hasX402, false)
assert.strictEqual(proof.hasExactCommit, false)
assert.strictEqual(proof.hasWorkflowIntegrity, false)
assert.strictEqual(proof.commitHash, null)
assert.ok(typeof proof.recordedAt === 'string' && proof.recordedAt.length > 0)

// ---------------------------------------------------------------------------
// buildProofRecord (refunded job)
// ---------------------------------------------------------------------------

const refundedJob = {
  ...job,
  status: 'refunded',
  paymentTx: null,
  refundTx: '0xRefundTx',
}

const refundProof = buildProofRecord(refundedJob, evaluation, wallet, agentID)
assert.strictEqual(refundProof.status, 'refunded')
assert.strictEqual(refundProof.paymentTx, null)
assert.strictEqual(refundProof.refundTx, '0xRefundTx')
assert.strictEqual(refundProof.hasSignedTransaction, true)
assert.strictEqual(refundProof.hasERC8004, false)
assert.strictEqual(refundProof.hasX402, false)
assert.strictEqual(refundProof.hasExactCommit, false)
assert.strictEqual(refundProof.hasWorkflowIntegrity, false)

// ---------------------------------------------------------------------------
// buildProofRecord (no agent ID)
// ---------------------------------------------------------------------------

const noAgentID = { eligible: false, reason: 'not a holder' }
const noAgentProof = buildProofRecord(job, evaluation, wallet, noAgentID)
assert.strictEqual(noAgentProof.hasAgentID, false)

// ---------------------------------------------------------------------------
// buildProofRecord (no CI evidence)
// ---------------------------------------------------------------------------

const noCI = { ...evaluation, evaluatedAt: 0 }
const noCIProof = buildProofRecord(job, noCI, wallet, agentID)
assert.strictEqual(noCIProof.hasCIEvidence, false)

console.log('reconcile.test.js: all assertions passed')
