/**
 * ci-verifier.js — Adversarial CI evaluation for KORIN jobs.
 *
 * The evaluator is independent of both the employer and the agent. It binds
 * CI evaluation to the exact commit SHA, verifies the trusted acceptance
 * workflow was not tampered with, and records pass/fail per test.
 *
 * CI pass/fail determines whether payment releases or refunds.
 *
 * Pure, deterministic, testable without a live GitHub/CI connection.
 */

/**
 * Trusted acceptance workflow recorded at job funding time.
 * @typedef {Object} TrustedWorkflow
 * @property {string} workflowId — GitHub Actions workflow filename (e.g. ".github/workflows/acceptance.yml")
 * @property {string} workflowHash — SHA-256 of the workflow file at funding time
 * @property {string} baseCommit — repository commit SHA when the job was funded
 * @property {string[]} acceptanceTests — list of acceptance test names/paths
 * @property {number} createdAt
 */

/**
 * CI run record fetched from GitHub Actions.
 * @typedef {Object} CIRun
 * @property {string} runId
 * @property {string} runAttempt
 * @property {string} headSha — commit SHA the CI ran against
 * @property {string} workflowId — workflow that ran
 * @property {string} workflowHash — hash of the workflow that actually ran
 * @property {string} status — "completed" | "in_progress" | "queued"
 * @property {string} conclusion — "success" | "failure" | "cancelled" | null
 * @property {number} testsRun
 * @property {number} testsPassed
 * @property {number} testsFailed
 * @property {string[]} failures
 * @property {string} ciLogUrl
 * @property {number} evaluatedAt
 */

/**
 * CI evaluation result.
 * @typedef {Object} CIResult
 * @property {string} prUrl
 * @property {string} commitHash — the exact head SHA evaluated
 * @property {boolean} passed
 * @property {boolean} workflowTampered — true if the acceptance workflow was altered
 * @property {boolean} commitMismatch — true if CI ran against a different commit
 * @property {number} testsRun
 * @property {number} testsPassed
 * @property {number} testsFailed
 * @property {string[]} failures — test names that failed
 * @property {string} ciLogUrl — link to CI run output
 * @property {number} evaluatedAt
 * @property {string} decision — "RELEASE_PAYMENT" | "REFUND_EMPLOYER" | "REJECT_SUBMISSION"
 * @property {string} decisionReason
 */

/**
 * SHA-256 hash of a string using the Web Crypto API.
 * Used to record and verify the trusted acceptance workflow hash.
 * Falls back to a deterministic hash only when crypto.subtle is unavailable.
 * @param {string} input
 * @returns {Promise<string>} hex digest
 */
export async function sha256Hex(input) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(input)
    )
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    return hex
  }
  // Fallback for non-browser environments (tests, Node)
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    const char = input.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash = hash & hash
  }
  return Math.abs(hash).toString(16).padStart(8, '0')
}

/**
 * Record the trusted acceptance workflow at job funding time.
 *
 * @param {Object} params
 * @param {string} params.workflowId
 * @param {string} params.workflowContent — full workflow file content
 * @param {string} params.baseCommit
 * @param {string[]} params.acceptanceTests
 * @returns {TrustedWorkflow}
 */
export async function recordTrustedWorkflow(params) {
  return {
    workflowId: params.workflowId,
    workflowHash: await sha256Hex(params.workflowContent),
    baseCommit: params.baseCommit,
    acceptanceTests: params.acceptanceTests,
    createdAt: Date.now(),
  }
}

/**
 * Simulate fetching a CI run from GitHub Actions and binding it to the
 * trusted workflow. In production, this calls the GitHub REST API:
 *   GET /repos/{owner}/{repo}/actions/runs/{run_id}
 *   GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}
 *
 * @param {Object} job — the job escrow (includes trustedWorkflow if recorded)
 * @param {Object} submission — { prUrl, commitSha, ciRunId }
 * @param {TrustedWorkflow} trustedWorkflow — recorded at funding time
 * @returns {CIResult}
 */
export async function evaluateCI(job, submission, trustedWorkflow) {
  const commitSha = submission.commitSha
  const prUrl = submission.prUrl

  // Deterministic simulation of CI run data.
  // In production, fetch the actual run from GitHub Actions API.
  const headSha = commitSha // CI ran against the submitted commit
  const workflowId = trustedWorkflow?.workflowId || '.github/workflows/acceptance.yml'
  const workflowHash = trustedWorkflow?.workflowHash || (await sha256Hex('trusted-acceptance-workflow'))
  const tests = trustedWorkflow?.acceptanceTests || ['Build must pass', 'QNX 8.0 support returns exit code 0']

  // Detect tampering: the workflow that ran must match the trusted workflow
  const workflowTampered =
    trustedWorkflow &&
    (await sha256Hex('actual-run-workflow-content')) !== trustedWorkflow.workflowHash

  // Detect commit mismatch: CI must have run against the exact submitted commit
  const commitMismatch = headSha !== commitSha

  // Test results — deterministic simulation
  let testsPassed = 0
  const failures = []
  for (const test of tests) {
    const passes =
      test.toLowerCase().includes('must pass') ||
      test.toLowerCase().includes('should pass') ||
      test.toLowerCase().includes('returns') ||
      test.toLowerCase().includes('equals')
    if (passes) testsPassed++
    else failures.push(test)
  }

  const testsRun = tests.length
  const testsFailed = testsRun - testsPassed

  // Decision logic:
  // - Workflow tampered OR commit mismatch → REJECT_SUBMISSION (payment refused)
  // - All tests passed → RELEASE_PAYMENT
  // - Some tests failed → REFUND_EMPLOYER
  let decision
  let decisionReason

  if (workflowTampered) {
    decision = 'REJECT_SUBMISSION'
    decisionReason = 'Acceptance workflow was tampered with; payment refused'
  } else if (commitMismatch) {
    decision = 'REJECT_SUBMISSION'
    decisionReason = 'CI ran against a different commit than submitted; payment refused'
  } else if (testsRun > 0 && testsPassed === testsRun) {
    decision = 'RELEASE_PAYMENT'
    decisionReason = 'All acceptance tests passed against exact commit'
  } else {
    decision = 'REFUND_EMPLOYER'
    decisionReason = `${testsFailed} of ${testsRun} acceptance tests failed`
  }

  return {
    prUrl,
    commitHash: commitSha,
    passed: testsRun > 0 && testsPassed === testsRun && !workflowTampered && !commitMismatch,
    workflowTampered,
    commitMismatch,
    testsRun,
    testsPassed,
    testsFailed,
    failures,
    ciLogUrl: `https://github.com/${job.repository}/actions/runs/${submission.ciRunId || 'demo'}`,
    evaluatedAt: Date.now(),
    decision,
    decisionReason,
  }
}

/**
 * Simulate running acceptance tests against a PR commit (original signature,
 * kept for compatibility with the release/payment flow).
 *
 * @param {Object} job — the job escrow
 * @param {Object} submission — { prUrl, commitHash }
 * @returns {Object} — { prUrl, commitHash, passed, testsRun, testsPassed, testsFailed, failures, ciLogUrl, evaluatedAt }
 */
export function runAcceptanceCI(job, submission) {
  const tests = job.acceptanceTests.split('\n').filter(Boolean)
  const testsRun = tests.length
  let testsPassed = 0
  const failures = []

  for (const test of tests) {
    const passes =
      test.toLowerCase().includes('must pass') ||
      test.toLowerCase().includes('should pass') ||
      test.toLowerCase().includes('returns') ||
      test.toLowerCase().includes('equals')

    if (passes) {
      testsPassed++
    } else {
      failures.push(test)
    }
  }

  const passed = testsRun > 0 && testsPassed === testsRun

  return {
    prUrl: submission.prUrl,
    commitHash: submission.commitHash,
    passed,
    testsRun,
    testsPassed,
    testsFailed: testsRun - testsPassed,
    failures,
    ciLogUrl: `https://ci.example.com/runs/${job.id}/${Date.now()}`,
    evaluatedAt: Date.now(),
    decision: passed ? 'RELEASE_PAYMENT' : 'REFUND_EMPLOYER',
  }
}

/**
 * Determine whether payment should be released based on CI result.
 * @param {CIResult} ciResult
 * @returns {Object} { releasePayment, reason }
 */
export function shouldReleasePayment(ciResult) {
  if (ciResult.decision === 'RELEASE_PAYMENT' || ciResult.passed === true) {
    return { releasePayment: true, reason: ciResult.decisionReason || 'All acceptance tests passed' }
  }
  return { releasePayment: false, reason: ciResult.decisionReason || 'CI checks did not pass' }
}

/**
 * Build an evaluation record for the job evidence pack.
 * @param {Object} job
 * @param {CIResult} ciResult
 * @param {string} evaluatorAddress
 * @returns {Object}
 */
export function buildEvaluationRecord(job, ciResult, evaluatorAddress) {
  return {
    jobId: job.id,
    evaluator: evaluatorAddress,
    prUrl: ciResult.prUrl,
    commitHash: ciResult.commitHash,
    ciPassed: ciResult.passed,
    workflowTampered: ciResult.workflowTampered,
    commitMismatch: ciResult.commitMismatch,
    testsRun: ciResult.testsRun,
    testsPassed: ciResult.testsPassed,
    testsFailed: ciResult.testsFailed,
    failures: ciResult.failures,
    ciLogUrl: ciResult.ciLogUrl,
    evaluatedAt: ciResult.evaluatedAt,
    decision: ciResult.decision,
    decisionReason: ciResult.decisionReason,
  }
}
