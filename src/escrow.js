/**
 * escrow.js — ERC-8183-style job escrow for MERGESET.
 *
 * A maintainer funds a job tied to a GitHub issue with acceptance tests.
 * A coding agent works under a bounded Altana session wallet and submits a PR.
 * An independent evaluator runs CI checks. Passing releases payment; failure
 * or expiry triggers a refund.
 *
 * Pure, deterministic, testable without a live Celo connection. The contract
 * interface below is what gets deployed to Celo mainnet.
 */

/**
 * A job escrow as defined by ERC-8183 (Job Board for AI Agents).
 * @typedef {Object} Job
 * @property {string} id — job identifier
 * @property {string} githubIssueUrl — the issue this job addresses
 * @property {string} acceptanceTests — description of acceptance criteria/tests
 * @property {string} repository — GitHub repo (owner/name)
 * @property {number} amount — escrow amount in USDC (minor units)
 * @property {string} token — token address (cUSDC on Celo)
 * @property {string} employer — maintainer who funded the job
 * @property {string} agent — agent assigned to the job
 * @property {string} status — 'open' | 'in_progress' | 'completed' | 'disputed' | 'refunded' | 'paid'
 * @property {string} prUrl — pull request URL submitted by the agent
 * @property {string} commitHash — commit hash of the PR
 * @property {number} createdAt — timestamp
 * @property {number} deadlineAt — expiry timestamp
 * @property {number} evaluatedAt — evaluation timestamp
 * @property {boolean} ciPassed — whether CI checks passed
 * @property {string} evaluator — independent evaluator address
 * @property {string} paymentTx — transaction hash of released payment
 * @property {string} refundTx — transaction hash of refund
 */

/**
 * Create a new job escrow.
 * @param {Object} params
 * @param {string} params.githubIssueUrl
 * @param {string} params.acceptanceTests
 * @param {string} params.repository
 * @param {number} params.amount
 * @param {string} params.token
 * @param {string} params.employer
 * @param {number} params.deadlineAt
 * @param {string} params.id
 * @returns {Job}
 */
export function createJob(params) {
  return {
    id: params.id,
    githubIssueUrl: params.githubIssueUrl,
    acceptanceTests: params.acceptanceTests,
    repository: params.repository,
    amount: Number(params.amount),
    token: params.token,
    employer: params.employer,
    agent: null,
    status: 'open',
    prUrl: null,
    commitHash: null,
    createdAt: Date.now(),
    deadlineAt: params.deadlineAt,
    evaluatedAt: null,
    ciPassed: false,
    evaluator: null,
    paymentTx: null,
    refundTx: null,
  }
}

/**
 * Assign an agent to an open job.
 * @param {Job} job
 * @param {string} agentAddress
 * @returns {Object} { ok, reason }
 */
export function assignAgent(job, agentAddress) {
  if (job.status !== 'open') {
    return { ok: false, reason: 'job is not open' }
  }
  if (Date.now() > job.deadlineAt) {
    return { ok: false, reason: 'job deadline has passed' }
  }
  job.agent = agentAddress
  job.status = 'in_progress'
  return { ok: true, reason: null }
}

/**
 * Submit a PR for a job in progress.
 * @param {Job} job
 * @param {Object} submission — { prUrl, commitHash, agentAddress }
 * @returns {Object} { ok, reason }
 */
export function submitPR(job, submission) {
  if (job.status !== 'in_progress') {
    return { ok: false, reason: 'job is not in progress' }
  }
  if (job.agent !== submission.agentAddress) {
    return { ok: false, reason: 'submitter is not the assigned agent' }
  }
  job.prUrl = submission.prUrl
  job.commitHash = submission.commitHash
  return { ok: true, reason: null }
}

/**
 * Record CI evaluation result.
 * @param {Job} job
 * @param {Object} evaluation — { evaluator, ciPassed }
 * @returns {Object} { ok, reason }
 */
export function evaluateCI(job, evaluation) {
  if (job.status !== 'in_progress') {
    return { ok: false, reason: 'job is not in progress' }
  }
  job.evaluator = evaluation.evaluator
  job.ciPassed = evaluation.ciPassed
  job.evaluatedAt = Date.now()
  if (evaluation.ciPassed) {
    job.status = 'completed'
  } else {
    job.status = 'disputed'
  }
  return { ok: true, reason: null }
}

/**
 * Release payment to the agent (CI passed).
 * @param {Job} job
 * @param {string} paymentTxHash
 * @returns {Object} { ok, reason }
 */
export function releasePayment(job, paymentTxHash) {
  if (job.status !== 'completed') {
    return { ok: false, reason: 'job is not completed' }
  }
  job.status = 'paid'
  job.paymentTx = paymentTxHash
  return { ok: true, reason: null }
}

/**
 * Refund the employer (CI failed or job expired).
 * @param {Job} job
 * @param {string} refundTxHash
 * @param {string} reason — 'ci_failed' | 'expired' | 'cancelled'
 * @returns {Object} { ok, reason }
 */
export function refund(job, refundTxHash, reason) {
  if (job.status === 'paid' || job.status === 'refunded') {
    return { ok: false, reason: 'job already settled' }
  }
  job.status = 'refunded'
  job.refundTx = refundTxHash
  return { ok: true, reason }
}

/**
 * Check if a job is past its deadline and still open/in_progress.
 * @param {Job} job
 * @returns {boolean}
 */
export function isExpired(job) {
  return Date.now() > job.deadlineAt &&
    (job.status === 'open' || job.status === 'in_progress')
}

/**
 * Validate that a job has all required fields before funding.
 * @param {Object} params
 * @returns {Object} { valid, reason }
 */
export function validateJobParams(params) {
  if (!params.githubIssueUrl) return { valid: false, reason: 'githubIssueUrl required' }
  if (!params.repository) return { valid: false, reason: 'repository required' }
  if (!params.amount || params.amount <= 0) return { valid: false, reason: 'amount must be positive' }
  if (!params.employer) return { valid: false, reason: 'employer required' }
  if (!params.deadlineAt || params.deadlineAt <= Date.now()) return { valid: false, reason: 'deadline must be in the future' }
  return { valid: true, reason: null }
}
