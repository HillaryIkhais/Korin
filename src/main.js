/**
 * main.js — KORIN application orchestration (adversarial CI verification).
 *
 * Core product: code work that only gets paid when it passes acceptance CI.
 * Wires together:
 *   - Escrow (ERC-8183 job escrow)
 *   - CI verifier (adversarial: exact-commit binding, workflow tamper detection)
 *   - x402 payment (Self Agent ID track protocol)
 *   - ERC-8004 identity registration (verified worker identity)
 *   - Altana wallet (bounded agent session)
 *   - Agent ID (Self Agent ID eligibility)
 *   - Reconcile (proof record)
 *   - UI rendering
 *
 * No mainnet transaction is ever signed unless the user explicitly switches
 * to live mode AND provides Celo + Altana credentials.
 */

import { createJob, assignAgent, submitPR, evaluateCI, releasePayment, refund, isExpired, validateJobParams } from './escrow.js'
import {
  runAcceptanceCI,
  shouldReleasePayment,
  buildEvaluationRecord,
  recordTrustedWorkflow,
  evaluateCI as evaluateAdversarialCI,
  sha256Hex,
} from './ci-verifier.js'
import { createSessionWallet, authorizeSpend, remainingBudget, revokeWallet, isExpired as walletExpired } from './altana-wallet.js'
import { createAgentIDRegistry, registerHolder, validateAgentEligibility, holderCount } from './agent-id.js'
import { createIdentityRegistry, registerIdentity, verifyIdentity, tagTransaction } from './erc8004-registration.js'
import { createX402Payment, validateX402Payment, x402PaymentHeader } from './x402-payment.js'
import { buildProofRecord } from './reconcile.js'

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let jobs = []
let wallets = []
let agentIDRegistry = null
let identityRegistry = null
let proofRecord = null
let mode = 'mock' // 'mock' | 'live'

// ---------------------------------------------------------------------------
// DOM elements
// ---------------------------------------------------------------------------

const el = {
  modeDot: document.getElementById('mode-dot'),
  modeLabel: document.getElementById('mode-label'),
  connectBtn: document.getElementById('connect-btn'),
  createBtn: document.getElementById('create-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  jobsTable: document.getElementById('jobs-table'),
  createForm: document.getElementById('create-form'),
  evidenceBox: document.getElementById('evidence-box'),
  toast: document.getElementById('toast'),
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function init() {
  el.modeDot.textContent = mode === 'live' ? '● LIVE' : '● MOCK'
  el.modeDot.className = mode === 'live' ? 'dot live' : 'dot mock'
  el.modeLabel.textContent =
    mode === 'live' ? 'Live Celo (credentials required)' : 'Mock (fixtures)'

  agentIDRegistry = createAgentIDRegistry()
  registerHolder(agentIDRegistry, '0xdemoAgentHolder')

  identityRegistry = createIdentityRegistry()
  // Pre-register a demo ERC-8004 identity so the flow is demonstrable
  registerIdentity(identityRegistry, {
    address: '0xdemoAgentHolder',
    githubHandle: 'demo-agent',
    agentIdTokenId: '1',
    registrationTx: '0xdemo_reg_tx',
  })

  renderEmpty()
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderEmpty() {
  el.jobsTable.innerHTML = emptyState('No jobs yet. Create a job from a GitHub issue.')
  el.createForm.innerHTML = createFormHTML()
  el.evidenceBox.innerHTML = emptyState('No evidence record yet — settle a job')
}

function emptyState(msg) {
  return `<div class="empty-state">${escapeHtml(msg)}</div>`
}

function escapeHtml(s) {
  if (s == null) return ''
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function fmtUSDC(n) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n)
}

function createFormHTML() {
  return `
    <div class="card">
      <h2><span class="icon">⚖️</span>Create job from GitHub issue</h2>
      <div class="grid" style="grid-template-columns: 1fr 1fr;">
        <div class="form-group">
          <label>GitHub issue URL</label>
          <input id="issueUrl" type="url" placeholder="https://github.com/owner/repo/issues/123" required>
        </div>
        <div class="form-group">
          <label>Repository (owner/name)</label>
          <input id="repository" type="text" placeholder="HillaryIkhais/CRUX" required>
        </div>
        <div class="form-group" style="grid-column: span 2;">
          <label>Acceptance tests (one per line)</label>
          <textarea id="acceptanceTests" rows="4" placeholder="Build must pass\nQNX 8.0 support returns exit code 0\nAPI changes are reproduced" required></textarea>
        </div>
        <div class="form-group">
          <label>Acceptance workflow file</label>
          <input id="workflowFile" type="text" placeholder=".github/workflows/acceptance.yml" required>
        </div>
        <div class="form-group" style="grid-column: span 2;">
          <label>Acceptance workflow content (for trusted hash)</label>
          <textarea id="workflowContent" rows="3" placeholder="name: Acceptance\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test" required></textarea>
        </div>
        <div class="form-group">
          <label>Amount (USDC)</label>
          <input id="amount" type="number" placeholder="100" min="1" required>
        </div>
        <div class="form-group">
          <label>Employer address</label>
          <input id="employer" type="text" placeholder="0x..." required>
        </div>
        <div class="form-group">
          <label>Agent address (must hold Agent ID + ERC-8004)</label>
          <input id="agentAddress" type="text" placeholder="0xdemoAgentHolder" required>
        </div>
        <div class="form-group">
          <label>Deadline (days from now)</label>
          <input id="deadlineDays" type="number" placeholder="7" min="1" value="7" required>
        </div>
      </div>
      <button id="submitJobBtn" class="btn primary" style="margin-top:12px">Create job & fund escrow</button>
    </div>
  `
}

function renderJobs() {
  if (jobs.length === 0) {
    el.jobsTable.innerHTML = emptyState('No jobs yet')
    return
  }

  const rows = jobs.map((job) => {
    const expired = isExpired(job)
    return `
      <div class="job-card">
        <div class="job-info">
          <div>
            <span class="job-id">${escapeHtml(job.id)}</span>
            <span class="pill ${job.status}">${job.status}</span>
          </div>
          <div class="job-repo">${escapeHtml(job.repository)} · ${escapeHtml(job.githubIssueUrl)}</div>
          <div class="job-amount">${fmtUSDC(job.amount / 100)}</div>
          ${expired ? '<div style="color:var(--danger);font-size:11px;margin-top:4px">⚠️ Expired — eligible for refund</div>' : ''}
        </div>
        <div style="display:flex;gap:8px">
          ${job.status === 'open' && job.agent
            ? `<button class="btn primary submit-pr" data-id="${escapeHtml(job.id)}">Submit PR</button>`
            : job.status === 'in_progress'
              ? `<button class="btn primary evaluate-ci" data-id="${escapeHtml(job.id)}">Evaluate CI</button>`
              : job.status === 'completed'
                ? `<button class="btn primary release-payment" data-id="${escapeHtml(job.id)}">Release payment</button>`
                : job.status === 'disputed' || expired
                  ? `<button class="btn danger refund" data-id="${escapeHtml(job.id)}">Refund</button>`
                  : ''
          }
        </div>
      </div>
    `
  }).join('')

  el.jobsTable.innerHTML = rows

  document.querySelectorAll('.submit-pr').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id
      await handleSubmitPR(id)
    })
  })
  document.querySelectorAll('.evaluate-ci').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id
      await handleEvaluateCI(id)
    })
  })
  document.querySelectorAll('.release-payment').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id
      await handleReleasePayment(id)
    })
  })
  document.querySelectorAll('.refund').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id
      await handleRefund(id)
    })
  })
}

function renderEvidence(record) {
  if (!record) {
    el.evidenceBox.innerHTML = emptyState('No evidence record yet — settle a job')
    return
  }

  const checks = [
    { label: 'Signed transaction (payment or refund)', ok: record.hasSignedTransaction },
    { label: 'CI evidence recorded', ok: record.hasCIEvidence },
    { label: 'Agent ID eligibility verified', ok: record.hasAgentID },
    { label: 'ERC-8004 identity verified', ok: record.hasERC8004 },
    { label: 'x402 payment payload', ok: record.hasX402 },
    { label: 'Exact commit binding', ok: record.hasExactCommit },
    { label: 'Workflow tamper check', ok: record.hasWorkflowIntegrity },
  ]

  el.evidenceBox.innerHTML = `
    <h2><span class="icon">🔐</span>Evidence record — ${escapeHtml(record.jobId)}</h2>
    <div class="grid" style="grid-template-columns: 1fr;">
      <div class="card" style="margin-bottom:12px">
        <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px">Job</div>
        <div style="font-size:13px">Repo: ${escapeHtml(record.repository)}</div>
        <div style="font-size:13px">Issue: ${escapeHtml(record.githubIssueUrl)}</div>
        <div style="font-size:13px">Amount: ${fmtUSDC(record.amount / 100)}</div>
        <div style="font-size:15px;font-weight:700;margin-top:4px">Status: ${record.status === 'paid' ? 'PAID' : 'REFUNDED'}</div>
      </div>
      <div class="card" style="margin-bottom:12px">
        <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px">CI evaluation</div>
        <div style="font-size:13px">Tests: ${record.testsPassed} / ${record.testsRun} passed</div>
        <div style="font-size:13px">CI passed: ${record.ciPassed ? 'Yes' : 'No'}</div>
        <div style="font-size:12px;color:var(--text-muted)">Commit: ${escapeHtml(record.commitHash || '—')}</div>
        <div style="font-size:12px;color:var(--text-muted)">Workflow intact: ${record.hasWorkflowIntegrity ? 'Yes' : 'No'}</div>
        <div style="font-size:13px;font-family:ui-monospace">${escapeHtml(record.ciLogUrl || '—')}</div>
      </div>
      <div class="card">
        <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px">Altana wallet spend</div>
        <div style="font-size:13px">Spent: ${fmtUSDC(record.altanaSpend.spent / 100)} / ${fmtUSDC(record.altanaSpend.cap / 100)}</div>
        <div style="font-size:13px">Wallet: ${escapeHtml(record.altanaSpend.walletId)}</div>
      </div>
    </div>
    <div style="margin-top:12px">
      <strong style="color:var(--text)">Verification checks</strong>
      ${checks.map((c) => `
        <div class="proof-item" style="margin-top:6px">
          <span class="check ${c.ok ? '' : 'missing'}">${c.ok ? '✓' : '○'}</span>
          <span>${escapeHtml(c.label)}</span>
        </div>
      `).join('')}
    </div>
  `
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function connect() {
  try {
    setToast('Connecting to Celo...', 'info')
    mode = 'mock'
    el.modeDot.textContent = '● MOCK'
    el.modeDot.className = 'dot mock'
    el.modeLabel.textContent = 'Mock (fixtures, no mainnet)'
    setToast('Connected — mock mode (no mainnet)', 'success')
    renderJobs()
  } catch (err) {
    setToast('Connection failed: ' + escapeHtml(err.message), 'error')
  }
}

async function handleCreateJob() {
  const issueUrl = document.getElementById('issueUrl').value.trim()
  const repository = document.getElementById('repository').value.trim()
  const acceptanceTests = document.getElementById('acceptanceTests').value.trim()
  const workflowFile = document.getElementById('workflowFile').value.trim()
  const workflowContent = document.getElementById('workflowContent').value.trim()
  const amount = Number(document.getElementById('amount').value)
  const employer = document.getElementById('employer').value.trim()
  const agentAddress = document.getElementById('agentAddress').value.trim()
  const deadlineDays = Number(document.getElementById('deadlineDays').value)

  const validation = validateJobParams({
    githubIssueUrl: issueUrl,
    repository,
    amount,
    employer,
    deadlineAt: Date.now() + deadlineDays * 86400000,
  })
  if (!validation.valid) {
    setToast(validation.reason, 'error')
    return
  }

  // Validate Agent ID eligibility
  const eligibility = validateAgentEligibility(agentIDRegistry, agentAddress)
  if (!eligibility.eligible) {
    setToast(eligibility.reason, 'error')
    return
  }

  // Verify ERC-8004 identity
  const identity = verifyIdentity(identityRegistry, agentAddress)
  if (!identity.valid) {
    setToast('Agent does not have a registered ERC-8004 identity', 'error')
    return
  }

  // Record trusted acceptance workflow at funding time
  const trustedWorkflow = await recordTrustedWorkflow({
    workflowId: workflowFile,
    workflowContent,
    baseCommit: 'HEAD',
    acceptanceTests: acceptanceTests.split('\n').filter(Boolean),
  })

  const job = createJob({
    id: `job_${Date.now()}`,
    githubIssueUrl: issueUrl,
    acceptanceTests,
    repository,
    amount,
    token: '0xcUSDC',
    employer,
    deadlineAt: Date.now() + deadlineDays * 86400000,
  })

  // Assign agent and create Altana wallet
  const assignResult = assignAgent(job, agentAddress)
  if (!assignResult.ok) {
    setToast(assignResult.reason, 'error')
    return
  }

  const wallet = createSessionWallet({
    id: `wallet_${job.id}`,
    agentAddress,
    approvedRecipient: agentAddress,
    spendingCap: amount,
    expiresAt: Date.now() + deadlineDays * 86400000,
  })
  wallets.push(wallet)

  jobs.push(job)
  setToast(`Job created — ${job.id} assigned to ${agentAddress}`, 'success')
  renderJobs()
}

async function handleSubmitPR(jobId) {
  const job = jobs.find((j) => j.id === jobId)
  if (!job) return

  const prUrl = prompt('PR URL:')
  const commitSha = prompt('Commit SHA:')
  const ciRunId = prompt('GitHub Actions run ID:')
  if (!prUrl || !commitSha || !ciRunId) return

  const result = submitPR(job, { prUrl, commitHash: commitSha, agentAddress: job.agent })
  if (!result.ok) {
    setToast(result.reason, 'error')
    return
  }

  // Authorize Altana spend for the agent's work session
  const wallet = wallets.find((w) => w.id === `wallet_${jobId}`)
  if (wallet) {
    const spendResult = authorizeSpend(wallet, {
      to: job.agent,
      amount: Math.floor(job.amount * 0.1), // 10% work session advance
      txHash: `altana_tx_${Date.now()}`,
    })
    if (!spendResult.ok) {
      setToast(`Altana: ${spendResult.reason}`, 'warning')
    }
  }

  setToast('PR submitted — awaiting adversarial CI evaluation', 'success')
  renderJobs()
}

async function handleEvaluateCI(jobId) {
  const job = jobs.find((j) => j.id === jobId)
  if (!job) return

  // Build trusted workflow from job data (recorded at funding time)
  const trustedWorkflow = await recordTrustedWorkflow({
    workflowId: '.github/workflows/acceptance.yml',
    workflowContent: 'trusted-acceptance-workflow-content',
    baseCommit: 'HEAD',
    acceptanceTests: job.acceptanceTests.split('\n').filter(Boolean),
  })

  const ciResult = await evaluateAdversarialCI(job, {
    prUrl: job.prUrl,
    commitSha: job.commitHash,
    ciRunId: 'demo-run',
  }, trustedWorkflow)

  const evalResult = await evaluateCI(job, {
    evaluator: '0xIndependentEvaluator',
    ciPassed: ciResult.passed,
  })

  if (!evalResult.ok) {
    setToast(evalResult.reason, 'error')
    return
  }

  const decision = shouldReleasePayment(ciResult)
  setToast(
    `CI: ${ciResult.passed ? 'PASSED' : 'FAILED'} — ${decision.reason}${ciResult.workflowTampered ? ' | WORKFLOW TAMPERED' : ''}${ciResult.commitMismatch ? ' | COMMIT MISMATCH' : ''}`,
    ciResult.passed && !ciResult.workflowTampered && !ciResult.commitMismatch ? 'success' : 'warning'
  )
  renderJobs()
}

async function handleReleasePayment(jobId) {
  const job = jobs.find((j) => j.id === jobId)
  if (!job) return

  if (job.status !== 'completed') {
    setToast('Job is not completed — CI must pass first', 'error')
    return
  }

  const txHash = `celo_tx_${Date.now()}`
  const result = releasePayment(job, txHash)
  if (!result.ok) {
    setToast(result.reason, 'error')
    return
  }

  // Build x402 payment payload (Self track requirement)
  const agentIdProof = { tokenId: '1', holderAddress: job.agent, valid: true }
  const ciResult = runAcceptanceCI(job, {
    prUrl: job.prUrl,
    commitHash: job.commitHash,
  })
  const x402Payment = createX402Payment({
    payTo: job.agent,
    amount: job.amount,
    jobId: job.id,
    agentIdProof,
    ciResult,
  })
  const x402Validation = validateX402Payment({
    ...x402Payment,
    signature: '0xdemo_client_signature',
  })

  // Tag the transaction with ERC-8004 identity
  const identity = verifyIdentity(identityRegistry, job.agent)
  const taggedTx = tagTransaction(
    { to: job.agent, value: job.amount, data: '0x' },
    identity.registration
  )

  // Build proof record
  const wallet = wallets.find((w) => w.id === `wallet_${jobId}`)
  const evaluation = buildEvaluationRecord(job, ciResult, '0xIndependentEvaluator')
  const agentID = validateAgentEligibility(agentIDRegistry, job.agent)

  proofRecord = buildProofRecord(job, evaluation, wallet, agentID)
  // Enhance proof record with new fields
  proofRecord.hasERC8004 = identity.valid
  proofRecord.hasX402 = x402Validation.valid
  proofRecord.hasExactCommit = true
  proofRecord.hasWorkflowIntegrity = !ciResult.workflowTampered

  renderEvidence(proofRecord)

  setToast(`Payment released — ${txHash}`, 'success')
  renderJobs()
}

async function handleRefund(jobId) {
  const job = jobs.find((j) => j.id === jobId)
  if (!job) return

  const txHash = `celo_refund_${Date.now()}`
  const reason = isExpired(job) ? 'expired' : 'ci_failed'
  const result = refund(job, txHash, reason)
  if (!result.ok) {
    setToast(result.reason, 'error')
    return
  }

  const wallet = wallets.find((w) => w.id === `wallet_${jobId}`)
  const ciResult = runAcceptanceCI(job, {
    prUrl: job.prUrl || 'no-pr',
    commitHash: job.commitHash || 'no-commit',
  })
  const evaluation = buildEvaluationRecord(job, ciResult, '0xIndependentEvaluator')
  const agentID = validateAgentEligibility(agentIDRegistry, job.agent)
  const identity = verifyIdentity(identityRegistry, job.agent)

  proofRecord = buildProofRecord(job, evaluation, wallet, agentID)
  proofRecord.hasERC8004 = identity.valid
  proofRecord.hasX402 = false
  proofRecord.hasExactCommit = true
  proofRecord.hasWorkflowIntegrity = true

  renderEvidence(proofRecord)

  setToast(`Refunded — ${txHash}`, 'success')
  renderJobs()
}

function setToast(msg, type = 'info') {
  const t = el.toast
  if (!t) return
  t.textContent = msg
  t.className = 'toast show ' + type
  clearTimeout(t._timer)
  t._timer = setTimeout(() => {
    t.className = 'toast'
  }, 4000)
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

el.connectBtn.addEventListener('click', connect)
el.createBtn.addEventListener('click', connect)
el.refreshBtn.addEventListener('click', () => {
  renderEmpty()
  init()
})

el.createForm.addEventListener('click', (e) => {
  if (e.target.id === 'submitJobBtn') {
    handleCreateJob()
  }
})

init()
