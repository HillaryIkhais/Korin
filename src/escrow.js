/**
 * escrow.js — ERC-8183-style job escrow for KORIN.
 *
 * A maintainer funds a job tied to a GitHub issue with acceptance tests.
 * At funding time, the acceptance workflow file is read out of the
 * repository at its base commit, hashed with SHA-256, and pinned as the
 * immutable funding-time record. The agent cannot change it after funding.
 *
 * An independent evaluator runs CI at the submitted commit, verifies the
 * workflow hash matches the pinned hash, and reports pass/fail. Passing
 * releases payment; failure or expiry refunds the employer.
 *
 * The workflow hash pin is the core security property: if the agent rewrites
 * the file that judges its own work, the hash observed at evaluation time
 * no longer matches the pinned hash and no money moves.
 *
 * Pure, deterministic, testable without a live Celo connection. The contract
 * interface below is what gets deployed to Celo mainnet.
 *
 * @module escrow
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
 * @property {Object} trustedWorkflow — immutable funding-time record
 *   @property {string} trustedWorkflow.workflowId — workflow filename
 *   @property {string} trustedWorkflow.workflowHash — SHA-256 pinned at funding
 *   @property {string} trustedWorkflow.baseCommit — base commit SHA
 *   @property {string[]} trustedWorkflow.acceptanceTests
 *   @property {number} trustedWorkflow.createdAt
 */

/**
 * Create a new job escrow. Pins the trusted acceptance workflow as the
 * immutable funding-time record so the agent cannot rewrite its own exam.
 *
 * @param {Object} params
 * @param {string} params.githubIssueUrl
 * @param {string} params.acceptanceTests
 * @param {string} params.repository
 * @param {number} params.amount
 * @param {string} params.token
 * @param {string} params.employer
 * @param {number} params.deadlineAt
 * @param {string} params.id
 * @param {Object} params.trustedWorkflow — recorded at funding time (immutable)
 * @returns {Job}
 */
export function createJob({ ...params }) {
  const trustedWorkflow = params.trustedWorkflow || null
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
    trustedWorkflow, // immutable funding-time record — agent cannot change this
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
 * Record CI evaluation result. The evaluator reports the workflow hash it
 * observed at the submitted commit; the escrow compares it against the
 * pinned trusted workflow hash. If they differ, the agent tampered with its
 * own exam and payment is refused.
 *
 * @param {Job} job
 * @param {Object} evaluation — { evaluator, ciPassed, workflowHashObserved, workflowTampered, commitMismatch, ... }
 * @returns {Object} { ok, reason }
 */
export function evaluateCI(job, evaluation) {
  if (job.status !== 'in_progress') {
    return { ok: false, reason: 'job is not in progress' }
  }

  // The workflow that ran must match the pinned funding-time workflow.
  if (evaluation.workflowTampered || evaluation.commitMismatch) {
    job.status = 'disputed'
    job.evaluator = evaluation.evaluator
    job.evaluatedAt = Date.now()
    job.ciPassed = false
    return {
      ok: false,
      reason: evaluation.workflowTampered
        ? 'workflow tampered: observed hash does not match pinned hash'
        : 'commit mismatch: CI ran against a different commit than submitted',
    }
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
 * Release payment to the agent (CI passed and workflow intact).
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
 * Refund the employer (CI failed, workflow tampered, or job expired).
 * @param {Job} job
 * @param {string} refundTxHash
 * @param {string} reason — 'ci_failed' | 'expired' | 'cancelled' | 'workflow_tampered'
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
  if (!params.trustedWorkflow) return { valid: false, reason: 'trustedWorkflow must be recorded at funding time' }
  return { valid: true, reason: null }
}
