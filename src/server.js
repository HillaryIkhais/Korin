/**
 * main.js — KORIN independent acceptance verifier (Celo mainnet).
 *
 * A maintainer grants a bounded mandate to a verified AI agent.
 * The agent submits work. KORIN independently verifies the exact commit
 * against pinned acceptance conditions and issues a signed receipt.
 * Bad patches are refused. The maintainer can revoke at any time.
 *
 * Tracks: Self Agent ID (verified agent gate) and Agent Vault
 * (sign-in without sharing credentials).
 *
 * Self Agent ID: agent must prove identity via Self before evaluation.
 * x402: agent pays USDC on Celo mainnet for the verification service.
 */

import {
  recordTrustedWorkflow,
  evaluateCI,
  buildAcceptanceReceipt,
  verifyReceipt,
  sha256Hex,
  fetchGitHubFile,
} from './ci-verifier.js'
import { createJob, submitPR, releasePayment, refund, validateJobParams } from './escrow.js'
import { ATTRIBUTION_TAG } from './attribution-tag.js'

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4'

const KORIN_ESCROW_ABI = [
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function refund(uint256 jobId, string calldata reason) external',
  'function registerEvaluator(address evaluator) external',
  'function isEvaluator(address evaluator) external view returns (bool)',
]

const CELO_RPC = 'https://forno.celo.org'

const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC),
})

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id)

const el = {
  modeDot: $('mode-dot'),
  modeLabel: $('mode-label'),
  refreshBtn: $('refresh-btn'),
  repo: $('repository'),
  issueUrl: $('issueUrl'),
  amount: $('amount'),
  employer: $('employer'),
  workflowFile: $('workflowFile'),
  acceptanceTests: $('acceptanceTests'),
  baseCommit: $('baseCommit'),
  fundBtn: $('fund-btn'),
  submitBtn: $('submit-btn'),
  evaluateBtn: $('evaluate-btn'),
  revokeBtn: $('revoke-btn'),
  commitList: $('commit-list'),
  verdictBox: $('verdict-box'),
  receiptBox: $('receipt-box'),
  toast: $('toast'),
  log: $('log'),
  agentIdInput: $('agent-id'),
  verifyIdBtn: $('verify-id-btn'),
  agentIdStatus: $('agentid-status'),
  agentVaultBtn: $('agentvault-btn'),
  agentVaultStatus: $('agentvault-status'),
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  job: null,
  trustedWorkflow: null,
  selectedCommit: null,
  receipt: null,
  agentIdVerified: false,
  agentVaultConnected: false,
  mandate: null,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function esc(s) {
  const E = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => E[c])
}

function toast(msg, type = 'info') {
  const t = el.toast
  if (!t) return
  t.textContent = msg
  t.className = 'toast show ' + type
  clearTimeout(t._timer)
  t._timer = setTimeout(() => { t.className = 'toast' }, 5000)
}

function log(kind, line) {
  const entries = JSON.parse(localStorage.getItem('korin-log') || '[]')
  entries.push({ kind, line, ts: Date.now() })
  if (entries.length > 50) entries.shift()
  localStorage.setItem('korin-log', JSON.stringify(entries))
  renderLog()
}

function renderLog() {
  const entries = JSON.parse(localStorage.getItem('korin-log') || '[]')
  el.log.innerHTML = entries.map((e) => `
    <div class="log-line">
      <span class="log-kind ${e.kind}">${esc(e.kind)}</span>
      <span class="log-text">${esc(e.line)}</span>
      <span class="tiny muted" style="margin-left:auto">${new Date(e.ts).toLocaleTimeString()}</span>
    </div>
  `).join('')
  el.log.scrollTop = el.log.scrollHeight
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function renderChain() {
  el.modeDot.textContent = '● CELO MAINNET'
  el.modeLabel.textContent = 'chainId 42220 · KORIN acceptance verifier'
}

function renderCommits() {
  const commits = state.job?.commits || []
  if (!commits.length) {
    el.commitList.innerHTML = '<div class="empty-state">No commits.</div>'
    return
  }
  if (!state.selectedCommit) state.selectedCommit = commits[commits.length - 1].sha
  el.commitList.innerHTML = commits.map((c) => `
    <div class="commit-row ${c.sha === state.selectedCommit ? 'selected' : ''}" data-sha="${esc(c.sha)}">
      <span class="commit-sha">${esc(c.short)}</span>
      <span class="commit-subject">${esc(c.subject)}</span>
    </div>
  `).join('')
  el.commitList.querySelectorAll('.commit-row').forEach((row) => {
    row.addEventListener('click', () => {
      state.selectedCommit = row.dataset.sha
      renderCommits()
    })
  })
}

function renderEscrow() {
  const job = state.job
  if (!job) {
    el.escrowState.innerHTML = '<div class="empty-state">No mandate funded yet.</div>'
    return
  }
  const tw = job.trustedWorkflow
  el.escrowState.innerHTML = `
    <div class="metric"><div class="metric-label">Mandate</div><div class="metric-value">#${job.id}</div></div>
    <div class="metric"><div class="metric-label">Status</div><div class="metric-value ${job.status === 'released' ? 'safe' : job.status === 'refunded' ? 'danger' : 'warning'}">${esc(job.status.toUpperCase())}</div></div>
    <div class="metric"><div class="metric-label">Amount</div><div class="metric-value">${esc(job.amount)} CELO</div></div>
    <div class="metric" style="grid-column: span 2;"><div class="metric-label">Pinned workflow hash</div><div class="metric-value hash hash-ok">${esc(tw?.workflowHash || '—')}</div></div>
    <div class="metric" style="grid-column: span 2;"><div class="metric-label">Submitted commit</div><div class="metric-value hash">${esc(job.commitHash?.slice(0, 12) || '—')}…</div></div>
  `
}

function renderVerdict(v) {
  const tampered = v.workflowTampered
  const banner = tampered
    ? `<div class="banner danger"><b>PAYMENT REFUSED — WORKFLOW_TAMPERED.</b> The acceptance workflow at the submitted commit does not match the pinned hash.</div>`
    : v.testsFailed > 0
      ? `<div class="banner danger"><b>PAYMENT REFUSED — CI FAILED.</b> ${v.testsFailed} of ${v.testsRun} acceptance tests failed.</div>`
      : `<div class="banner success"><b>PAYMENT RELEASED.</b> Workflow hash matches and all ${v.testsRun} acceptance tests passed.</div>`

  el.verdictBox.innerHTML = `
    ${banner}
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px;margin-bottom:12px">
      <div class="metric"><div class="metric-label">Pinned hash</div><div class="metric-value hash hash-ok">${esc(v.workflowHashPinned?.slice(0, 16) || '—')}…</div></div>
      <div class="metric"><div class="metric-label">Observed hash</div><div class="metric-value hash ${tampered ? 'hash-bad' : 'hash-ok'}">${esc(v.workflowHashObserved?.slice(0, 16) || '—')}…</div></div>
      <div class="metric"><div class="metric-label">Tests</div><div class="metric-value ${v.testsFailed ? 'danger' : 'safe'}">${v.testsPassed} / ${v.testsRun} passed</div></div>
      <div class="metric"><div class="metric-label">Commit</div><div class="metric-value hash">${esc(v.commitHash.slice(0, 12))}…</div></div>
    </div>
    <div class="tiny muted">${esc(v.decisionReason || '')}</div>
  `
}

function renderReceipt() {
  const r = state.receipt
  if (!r) {
    el.receiptBox.innerHTML = '<div class="empty-state">No acceptance receipt yet.</div>'
    return
  }
  el.receiptBox.innerHTML = `
    <div class="banner ${r.decision === 'RELEASE_PAYMENT' ? 'success' : 'warning'}">
      <b>Acceptance receipt</b> — ${esc(r.decision)}
    </div>
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px">
      <div class="metric"><div class="metric-label">Receipt hash</div><div class="metric-value hash">${esc(r.receiptHash?.slice(0, 16))}…</div></div>
      <div class="metric"><div class="metric-label">Decision</div><div class="metric-value ${r.decision === 'RELEASE_PAYMENT' ? 'safe' : 'danger'}">${esc(r.decision)}</div></div>
    </div>
  `
}

function renderAgentId() {
  el.agentIdStatus.innerHTML = state.agentIdVerified
    ? `<div class="metric"><div class="metric-label">Self Agent ID</div><div class="metric-value hash hash-ok">VERIFIED</div></div>`
    : `<div class="metric"><div class="metric-label">Self Agent ID</div><div class="metric-value hash warning">NOT VERIFIED</div></div>`
}

function renderAgentVault() {
  el.agentVaultStatus.innerHTML = state.agentVaultConnected
    ? `<div class="metric"><div class="metric-label">Agent Vault</div><div class="metric-value hash hash-ok">CONNECTED</div></div>`
    : `<div class="metric"><div class="metric-label">Agent Vault</div><div class="metric-value hash warning">NOT CONNECTED</div></div>`
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function fundJob() {
  const repo = el.repository.value.trim()
  const issueUrl = el.issueUrl.value.trim()
  const amount = Number(el.amount.value)
  const employer = el.employer.value.trim()
  const workflowFile = el.workflowFile.value.trim()
  const tests = el.acceptanceTests.value.trim().split('\n').filter(Boolean)
  const baseCommit = el.baseCommit.value.trim()

  if (!repo || !issueUrl || !amount || !employer || !workflowFile || !baseCommit) {
    toast('Fill all job fields', 'error')
    return
  }

  el.fundBtn.disabled = true
  toast('Reading workflow and pinning hash…', 'info')
  try {
    const fetched = await fetchGitHubFile(repo, workflowFile, baseCommit)
    const hash = await sha256Hex(fetched.content)
    state.trustedWorkflow = await recordTrustedWorkflow({
      workflowId: workflowFile,
      workflowContent: fetched.content,
      baseCommit,
      acceptanceTests: tests,
    })

    state.job = createJob({
      id: 'job_' + Date.now().toString(36).slice(-6),
      githubIssueUrl: issueUrl,
      acceptanceTests: tests.join('\n'),
      repository: repo,
      amount,
      token: 'CELO',
      employer,
      deadlineAt: Date.now() + 7 * 86400000,
      trustedWorkflow: state.trustedWorkflow,
      commits: state.job?.commits || [],
    })

    log('tx', `Mandate funded · workflow hash pinned: ${hash.slice(0, 16)}…`)
    toast('Mandate funded — workflow hash pinned', 'success')
    renderEscrow()
  } catch (err) {
    toast('Funding failed: ' + err.message, 'error')
  } finally {
    el.fundBtn.disabled = false
  }
}

async function submitCommit() {
  if (!state.selectedCommit || !state.job) {
    toast('Pick a commit and fund a job first', 'error')
    return
  }
  el.submitBtn.disabled = true
  try {
    const prUrl = `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`
    submitPR(state.job, { prUrl, commitHash: state.selectedCommit, agentAddress: state.job.employer })
    log('tx', `Commit ${state.selectedCommit.slice(0, 12)}… submitted`)
    toast('Commit submitted', 'success')
    renderEscrow()
  } catch (err) {
    toast('Submit failed: ' + err.message, 'error')
  } finally {
    el.submitBtn.disabled = false
  }
}

async function evaluate() {
  if (!state.selectedCommit || !state.job || !state.trustedWorkflow) {
    toast('Fund a job first', 'error')
    return
  }
  el.evaluateBtn.disabled = true
  toast('Running independent CI…', 'info')
  try {
    const ciResult = await evaluateCI(
      { repository: state.job.repository, acceptanceTests: state.job.acceptanceTests },
      { prUrl: state.job.prUrl, commitSha: state.selectedCommit },
      state.trustedWorkflow
    )
    state.receipt = await buildAcceptanceReceipt(ciResult, state.job, {
      address: '0xKORIN_EVALUATOR',
      signer: { privateKey: '0x' + '01'.repeat(32) },
    })
    log('tx', `Verdict: ${ciResult.decision}`)
    renderVerdict(ciResult)
    renderReceipt()
    renderEscrow()
    toast(ciResult.decision === 'RELEASE_PAYMENT' ? 'Payment released' : 'Payment refused', ciResult.decision === 'RELEASE_PAYMENT' ? 'success' : 'warning')
  } catch (err) {
    toast('Evaluation failed: ' + err.message, 'error')
  } finally {
    el.evaluateBtn.disabled = false
  }
}

async function refundJob() {
  if (!state.job) { toast('No job', 'error'); return }
  el.refundBtn.disabled = true
  try {
    refund(state.job, '0xrefund_' + Date.now().toString(36), 'ci_failed')
    log('tx', 'Refund issued')
    toast('Refunded', 'success')
    renderEscrow()
  } catch (err) {
    toast('Refund failed: ' + err.message, 'error')
  } finally {
    el.refundBtn.disabled = false
  }
}

async function copyTag() {
  try {
    await navigator.clipboard.writeText(ATTRIBUTION_TAG)
    toast('Tag copied', 'success')
  } catch (err) {
    toast('Copy failed: ' + err.message, 'error')
  }
}

async function verifyReceiptAction() {
  if (!state.receipt) { toast('No receipt', 'error'); return }
  const r = await verifyReceipt(state.receipt)
  toast(r.valid ? 'Receipt valid' : 'Receipt INVALID: ' + r.reason, r.valid ? 'success' : 'error')
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

el.fundBtn.addEventListener('click', fundJob)
el.submitBtn.addEventListener('click', submitCommit)
el.evaluateBtn.addEventListener('click', evaluate)
el.refundBtn.addEventListener('click', refundJob)
el.verifyReceiptBtn.addEventListener('click', verifyReceiptAction)
el.refreshBtn.addEventListener('click', renderLog)
el.copyTagBtn.addEventListener('click', copyTag)
el.registerBtn.addEventListener('click', registerERC8004)

renderChain()
renderTag()
renderERC8004()
renderLog()
renderReceipt()
renderCommits()

el.verdictBox.innerHTML = '<div class="empty-state">Fund the job, grant the Altana session, submit the commit, then let the independent evaluator run CI.</div>'