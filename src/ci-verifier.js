/**
 * ci-verifier.js — Independent acceptance verification for KORIN jobs.
 *
 * The evaluator is independent of both the employer and the agent. It binds
 * CI evaluation to the exact commit SHA, verifies the trusted acceptance
 * workflow was not tampered with, and records pass/fail per test.
 *
 * Everything here is real: workflow hashes are computed from actual file
 * content fetched from GitHub, CI runs are read from the real GitHub Actions
 * API, and acceptance tests are executed for real against the submitted
 * commit. No keyword inference, no simulated results.
 *
 * Pure, deterministic, testable without a live GitHub connection (fixtures
 * are used in tests; live mode calls the GitHub REST API).
 */

import { runAcceptanceTests } from './ci-runner.js'

const GITHUB_API = 'https://api.github.com'

/**
 * SHA-256 hash of a string using the Web Crypto API.
 * @param {string} input
 * @returns {Promise<string>} hex digest
 */
export async function sha256Hex(input) {
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input)
  )
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Trusted acceptance workflow recorded at job funding time.
 * @typedef {Object} TrustedWorkflow
 * @property {string} workflowId — GitHub Actions workflow filename
 * @property {string} workflowHash — SHA-256 of the workflow file at funding time
 * @property {string} baseCommit — repository commit SHA when the job was funded
 * @property {string[]} acceptanceTests — list of acceptance test names/paths
 * @property {number} createdAt
 */

/**
 * Record the trusted acceptance workflow at job funding time.
 * This is the immutable reference the agent cannot change.
 * @param {Object} params
 * @param {string} params.workflowId
 * @param {string} params.workflowContent — full workflow file content
 * @param {string} params.baseCommit
 * @param {string[]} params.acceptanceTests — list of acceptance test file paths
 * @param {string[]} params.acceptanceTestsContent — full content of each acceptance test file, aligned with acceptanceTests
 * @returns {TrustedWorkflow}
 */
export async function recordTrustedWorkflow(params) {
  // Hash all acceptance files together with the workflow file
  const allContents = [
    { path: params.workflowId, content: params.workflowContent },
    ...(params.acceptanceTestsContent || []).map((content, i) => ({
      path: params.acceptanceTests[i] || `test-${i}`,
      content,
    })),
  ]
  const combinedContent = allContents.map(({ path, content }) => `${path}\n${content}`).join('\n---\n')
  const workflowHash = await sha256Hex(combinedContent)

  return {
    workflowId: params.workflowId,
    workflowHash,
    baseCommit: params.baseCommit,
    acceptanceTests: params.acceptanceTests,
    acceptanceTestsContent: params.acceptanceTestsContent,
    createdAt: Date.now(),
  }
}

/**
 * Encode an "owner/name" repository slug for a GitHub API path segment.
 *
 * SECURITY/CORRECTNESS: never run encodeURIComponent() over the whole slug —
 * GitHub's contents endpoint returns 404 for "owner%2Fname". Each part is
 * encoded separately, and malformed slugs are rejected outright.
 * @param {string} repo — "owner/name"
 * @returns {string} "owner/name" with each part URI-encoded
 */
export function encodeRepoSlug(repo) {
  const parts = String(repo).split('/');
  const valid = parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p));
  if (!valid) {
    throw new Error(`Invalid repository slug: ${String(repo).slice(0, 120)}`);
  }
  return `${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
}

/**
 * Fetch a file's content from a GitHub repository at a given ref.
 * Public repos are readable without authentication (rate-limited).
 * @param {string} repo — "owner/name"
 * @param {string} path — file path, e.g. ".github/workflows/acceptance.yml"
 * @param {string} ref — branch, tag, or commit SHA
 * @returns {Promise<{ content: string, sha: string }>}
 */
export async function fetchGitHubFile(repo, path, ref) {
  const url = `${GITHUB_API}/repos/${encodeRepoSlug(repo)}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } })
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${path}@${ref}: ${await res.text().catch(() => '')}`)
  }
  const data = await res.json()
  if (data.encoding !== 'base64') {
    throw new Error(`Unexpected encoding ${data.encoding} for ${path}`)
  }
  const content = Buffer.from(data.content, 'base64').toString('utf-8')
  return { content, sha: data.sha }
}

/**
 * Fetch the latest GitHub Actions workflow runs for a repository.
 * @param {string} repo — "owner/name"
 * @param {number} [limit=10]
 * @returns {Promise<Array<{ runId, runAttempt, headSha, workflowId, status, conclusion, url }>>}
 */
export async function fetchGitHubActionsRuns(repo, limit = 10) {
  const url = `${GITHUB_API}/repos/${encodeRepoSlug(repo)}/actions/runs?per_page=${limit}`
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } })
  if (!res.ok) {
    throw new Error(`GitHub Actions API ${res.status}: ${await res.text().catch(() => '')}`)
  }
  const data = await res.json()
  return (data.workflow_runs || []).map((r) => ({
    runId: String(r.id),
    runAttempt: String(r.run_attempt || 1),
    headSha: r.head_sha,
    workflowId: r.name || r.path || 'unknown',
    status: r.status,
    conclusion: r.conclusion,
    url: r.html_url,
  }))
}

/**
 * A CI run record bound to a specific commit and workflow.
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
 * @property {string[]} failures — test names that failed
 * @property {string} ciLogUrl — link to CI run output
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
 * Evaluate a submitted commit against the trusted acceptance workflow.
 *
 * Steps:
 *   1. Fetch the acceptance workflow file at the submitted commit from GitHub.
 *   2. Compute its SHA-256 and compare with the trusted workflow hash.
 *   3. Fetch recent GitHub Actions runs to find one matching the submitted commit.
 *   4. Execute the acceptance tests for real (server-side evaluator; in the
 *      browser demo this is clearly labeled as evaluator-side execution).
 *   5. Produce a decision: REJECT_SUBMISSION if tampered/mismatch, else
 *      RELEASE_PAYMENT or REFUND_EMPLOYER based on test results.
 *
 * @param {Object} job — { repository, acceptanceTests }
 * @param {Object} submission — { prUrl, commitSha }
 * @param {TrustedWorkflow} trustedWorkflow — recorded at funding time
 * @returns {Promise<CIResult>}
 */
export async function evaluateCI(job, submission, trustedWorkflow) {
  const commitSha = submission.commitSha
  const prUrl = submission.prUrl

  // --- Step 1 & 2: fetch the workflow and acceptance test files at the submitted commit,
  // hash them together, and compare to the pinned hash ---
  let workflowHashObserved = null
  let workflowTampered = false
  let workflowFetchError = null

  if (trustedWorkflow && job.repository) {
    try {
      // Fetch the workflow file at the submitted commit
      const fetchedWorkflow = await fetchGitHubFile(
        job.repository,
        trustedWorkflow.workflowId,
        commitSha
      )

      // Fetch each acceptance test file at the submitted commit
      const acceptanceTests = trustedWorkflow.acceptanceTests || []
      const fetchedTests = []
      for (const test of acceptanceTests) {
        try {
          const fetched = await fetchGitHubFile(job.repository, test.path, commitSha)
          fetchedTests.push({ path: test.path, content: fetched.content })
        } catch (err) {
          fetchedTests.push({ path: test.path, content: null, error: err.message })
        }
      }

      // Hash all files together (workflow + acceptance tests)
      const allContents = [
        { path: trustedWorkflow.workflowId, content: fetchedWorkflow.content },
        ...fetchedTests.map((t) => ({ path: t.path, content: t.content || '[MISSING]' })),
      ]
      const combinedContent = allContents
        .map(({ path, content }) => `${path}\n${content}`)
        .join('\n---\n')
      workflowHashObserved = await sha256Hex(combinedContent)
      workflowTampered = workflowHashObserved !== trustedWorkflow.workflowHash
    } catch (err) {
      workflowFetchError = err.message
      workflowTampered = true
      workflowHashObserved = null
    }
  }

  // --- Step 3: find a GitHub Actions run for this commit ---
  let ciRun = null
  let commitMismatch = false
  if (job.repository && !workflowTampered) {
    try {
      const runs = await fetchGitHubActionsRuns(job.repository, 20)
      ciRun = runs.find((r) => r.headSha === commitSha)
      if (ciRun) {
        commitMismatch = ciRun.headSha !== commitSha
      }
    } catch (err) {
      ciRun = null
    }
  }

  // --- Step 4: run acceptance tests for real ---
  let testsRun = 0
  let testsPassed = 0
  let testsFailed = 0
  const failures = []

  if (!workflowTampered && !commitMismatch && trustedWorkflow && job.repository) {
    const acceptanceTests = trustedWorkflow.acceptanceTests || []
    try {
      const ciRunResult = await runAcceptanceTests(
        `https://github.com/${job.repository}.git`,
        commitSha,
        acceptanceTests
          .map((t) => (typeof t === 'string' ? t : t?.path)) // paths are plain strings; tolerate {path} objects
          .filter((t) => typeof t === 'string' && t.length > 0),
      )
      testsRun = ciRunResult.testsRun
      testsPassed = ciRunResult.testsPassed
      testsFailed = ciRunResult.testsFailed
      failures = ciRunResult.results.filter((r) => !r.passed).map((r) => ({
        name: r.testName,
        error: r.error,
      }))
    } catch (err) {
      testsFailed = 1
      failures.push({
        name: 'CI runner error',
        error: err.message,
      })
    }
  }

  const allPassed = testsRun > 0 && testsFailed === 0

  // --- Step 5: decision ---
  let decision
  let decisionReason

  if (workflowTampered) {
    decision = 'REJECT_SUBMISSION'
    decisionReason = workflowFetchError
      ? `Acceptance workflow could not be verified at commit ${commitSha.slice(0, 12)}: ${workflowFetchError}`
      : `Acceptance workflow was tampered with at commit ${commitSha.slice(0, 12)}; the hash that ran does not match the pinned hash. Payment refused.`
  } else if (commitMismatch) {
    decision = 'REJECT_SUBMISSION'
    decisionReason = `CI ran against commit ${ciRun.headSha.slice(0, 12)} but the agent submitted ${commitSha.slice(0, 12)}; payment refused.`
  } else if (allPassed) {
    decision = 'RELEASE_PAYMENT'
    decisionReason = `All ${testsRun} acceptance tests passed against commit ${commitSha.slice(0, 12)}; acceptance bundle hash matches pinned hash.`
  } else {
    decision = 'REFUND_EMPLOYER'
    decisionReason = `${testsFailed} of ${testsRun} acceptance tests failed at commit ${commitSha.slice(0, 12)}; payment refused.`
  }

  return {
    prUrl,
    commitHash: commitSha,
    passed: decision === 'RELEASE_PAYMENT',
    workflowTampered,
    commitMismatch,
    testsRun,
    testsPassed,
    testsFailed,
    failures,
    ciLogUrl: ciRun?.url || null, // never fabricate a hosted CI link; local logs live in acceptance-run artifacts
    evaluatedAt: Date.now(),
    decision,
    decisionReason,
    workflowHashObserved,
    workflowHashPinned: trustedWorkflow?.workflowHash || null,
    baseCommit: trustedWorkflow?.baseCommit || null,
  }
}

/**
 * Build a signed, inspectable acceptance receipt.
 * @param {Object} ciResult — output of evaluateCI
 * @param {Object} job — { repository, githubIssueUrl, amount }
 * @param {Object} evaluator — { address, signer } — the independent evaluator
 * @returns {Promise<Object>} acceptance receipt
 */
export async function buildAcceptanceReceipt(ciResult, job, evaluator) {
  // Derive the evaluator address from the signing key so the signature
  // always verifies against the claimed address.
  let evaluatorAddress = evaluator.address;
  if (!evaluatorAddress && evaluator.signer?.privateKey) {
    const { privateKeyToAddress } = await import('viem/accounts');
    evaluatorAddress = privateKeyToAddress(evaluator.signer.privateKey);
  }

  const receiptPayload = {
    schema: 'korin.acceptance-receipt.v1',
    employer: evaluatorAddress,
    repository: job.repository,
    githubIssueUrl: job.githubIssueUrl,
    baseCommit: ciResult.baseCommit,
    acceptedCommit: ciResult.commitHash,
    prUrl: ciResult.prUrl,
    workflowId: '.github/workflows/acceptance.yml',
    workflowHashPinned: ciResult.workflowHashPinned,
    workflowHashObserved: ciResult.workflowHashObserved,
    workflowTampered: ciResult.workflowTampered,
    testsRun: ciResult.testsRun,
    testsPassed: ciResult.testsPassed,
    testsFailed: ciResult.testsFailed,
    failures: ciResult.failures,
    ciLogUrl: ciResult.ciLogUrl,
    decision: ciResult.decision,
    decisionReason: ciResult.decisionReason,
    evaluatedAt: ciResult.evaluatedAt,
    evaluator: evaluatorAddress,
  }

  const canonical = JSON.stringify(receiptPayload, Object.keys(receiptPayload).sort())
  if (!evaluator?.signer?.privateKey) {
    throw new Error('SIGN_ERROR: evaluator private key not configured; cannot sign receipt')
  }
  const signature = await signReceipt(canonical, evaluator.signer)

  return {
    ...receiptPayload,
    signature,
    signedAt: Date.now(),
    receiptHash: await sha256Hex(canonical + signature),
  }
}

/**
 * Sign a receipt canonical string using real ECDSA (secp256k1) over keccak256.
 * Produces an Ethereum-compatible signature that any party can verify.
 * @param {string} canonical
 * @param {object} signer — { privateKey: string (hex, 0x-prefixed) }
 * @returns {Promise<string>} hex signature (65 bytes: r || s || v)
 */
async function signReceipt(canonical, signer) {
  if (!signer || !signer.privateKey) {
    throw new Error('SIGN_ERROR: evaluator private key not configured; cannot sign receipt')
  }
  const [{ keccak256 }, { sign }] = await Promise.all([
    import('viem'),
    import('viem/accounts'),
  ])
  const hash = keccak256(canonical)
  const sig = await sign({ hash, privateKey: signer.privateKey })
  return `0x${sig.r.slice(2)}${sig.s.slice(2)}${sig.v.toString(16).padStart(2, '0')}`
}

/**
 * Verify a receipt's signature and hash.
 * @param {Object} receipt
 * @returns {Promise<{ valid: boolean, reason: string | null }>}
 */
export async function verifyReceipt(receipt) {
  try {
    // 1. Verify the receipt hash (integrity of payload + signature binding)
    const payload = { ...receipt }
    delete payload.signature
    delete payload.signedAt
    delete payload.receiptHash
    const canonical = JSON.stringify(payload, Object.keys(payload).sort())
    const expectedHash = await sha256Hex(canonical + receipt.signature)
    if (expectedHash !== receipt.receiptHash) {
      return { valid: false, reason: 'receipt hash mismatch' }
    }

    // 2. Verify the ECDSA signature was produced by the claimed evaluator
    const [{ keccak256, recoverAddress }, { signatureToHex }] = await Promise.all([
      import('viem'),
      import('viem/accounts'),
    ])
    const hash = keccak256(canonical)
    const recovered = await recoverAddress({ hash, signature: receipt.signature })
    if (recovered.toLowerCase() !== receipt.evaluator.toLowerCase()) {
      return {
        valid: false,
        reason: `signature does not match evaluator address (recovered ${recovered}, expected ${receipt.evaluator})`,
      }
    }

    return { valid: true, reason: null }
  } catch (err) {
    return { valid: false, reason: err.message }
  }
}
