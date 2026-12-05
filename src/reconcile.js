/**
 * reconcile.js — Payment reconciliation and proof record for KORIN.
 *
 * Produces the transaction-backed evidence that payment was released only
 * after CI passed, or refunded when CI failed / the job expired.
 */

/**
 * A proof record for one settled job.
 * @typedef {Object} ProofRecord
 * @property {string} recordedAt
 * @property {string} jobId
 * @property {string} repository
 * @property {string} githubIssueUrl
 * @property {string} employer
 * @property {string} agent
 * @property {string} status — 'paid' | 'refunded'
 * @property {number} amount
 * @property {string} paymentTx — null if refunded
 * @property {string} refundTx — null if paid
 * @property {boolean} ciPassed
 * @property {number} testsPassed
 * @property {number} testsRun
 * @property {string} ciLogUrl
 * @property {string} evaluator
 * @property {Object} altanaSpend — { walletId, spent, cap }
 * @property {boolean} hasSignedTransaction
 * @property {boolean} hasCIEvidence
 * @property {boolean} hasAgentID
 * @property {boolean} hasERC8004
 * @property {boolean} hasX402
 * @property {boolean} hasExactCommit
 * @property {boolean} hasWorkflowIntegrity
 * @property {string} commitHash
 */

/**
 * Build a proof record for a settled job.
 * @param {Object} job — the settled job escrow
 * @param {Object} evaluation — CI evaluation record
 * @param {Object} wallet — Altana session wallet
 * @param {Object} agentID — Agent ID validation result
 * @returns {ProofRecord}
 */
export function buildProofRecord(job, evaluation, wallet, agentID) {
  const isPaid = job.status === 'paid'
  const paymentTx = isPaid ? job.paymentTx : null
  const refundTx = !isPaid ? job.refundTx : null

  const workflowIntegrity = evaluation.workflowTampered === false && evaluation.commitMismatch === false
  const exactCommit = !!job.commitHash && job.commitHash.length > 0

  return {
    recordedAt: new Date().toISOString(),
    jobId: job.id,
    repository: job.repository,
    githubIssueUrl: job.githubIssueUrl,
    employer: job.employer,
    agent: job.agent,
    status: isPaid ? 'paid' : 'refunded',
    amount: job.amount,
    paymentTx,
    refundTx,
    ciPassed: evaluation.ciPassed,
    testsPassed: evaluation.testsPassed,
    testsRun: evaluation.testsRun,
    ciLogUrl: evaluation.ciLogUrl,
    evaluator: evaluation.evaluator,
    altanaSpend: {
      walletId: wallet?.id || null,
      spent: wallet?.spent || null,
      cap: wallet?.spendingCap || null,
    },
    hasSignedTransaction: !!(
      isPaid ? job.paymentTx : job.refundTx
    ),
    hasCIEvidence: evaluation.evaluatedAt > 0,
    hasAgentID: agentID?.eligible ?? false,
    hasERC8004: wallet?.erc8004Registered ?? false,
    hasX402: wallet?.x402Paid ?? false,
    hasExactCommit: exactCommit,
    hasWorkflowIntegrity: workflowIntegrity,
    commitHash: job.commitHash || null,
  }
}
