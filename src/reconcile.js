/**
 * reconcile.js — Payment reconciliation and proof record for MERGESET.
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
      walletId: wallet.id,
      spent: wallet.spent,
      cap: wallet.spendingCap,
    },
    hasSignedTransaction: !!(
      isPaid ? job.paymentTx : job.refundTx
    ),
    hasCIEvidence: evaluation.evaluatedAt > 0,
    hasAgentID: agentID.eligible,
    hasERC8004: false,
    hasX402: false,
    hasExactCommit: false,
    hasWorkflowIntegrity: false,
    commitHash: job.commitHash || null,
  }
}
