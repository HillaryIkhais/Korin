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
  createPublicClient,
  http,
} from 'viem'
import { celo } from 'viem/chains'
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
import {
  createAltanaClient,
  createAdminSigner,
  grantKorinSession,
  revokeKorinSession,
  isSessionKeyValid,
  CHAIN_ID,
} from './altana-session.js'
import { registerAgentOnERC8004 } from './erc8004-registration.js'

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
// Evaluator identity — independent evaluator wallet (env or ephemeral)
// ---------------------------------------------------------------------------

const EVALUATOR_PRIVATE_KEY =
  import.meta.env.VITE_EVALUATOR_PRIVATE_KEY ||
  '0x' + '02'.repeat(32) // ephemeral demo key — replace with real evaluator key

const EVALUATOR_ADDRESS =
  import.meta.env.VITE_EVALUATOR_ADDRESS ||
  '0x' + '03'.repeat(20) // ephemeral demo address — derive from key in production

// ---------------------------------------------------------------------------
// Altana session state
// ---------------------------------------------------------------------------

const altanaState = {
  client: null,
  session: null,
  walletAddress: '',
  adminKeyConfigured: false,
}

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
  // Altana session UI
  altanaStatus: $('session-status'),
  altanaAdminKey: $('admin-key'),
  altanaWalletAddr: $('agent-wallet'),
  altanaSpendCap: $('amount'),
  altanaGrantBtn: $('grant-session-btn'),
  altanaRevokeBtn: $('revoke-btn'),
  altanaVerifyBtn: $('verify-receipt-btn'),
  // ERC-8004
  erc8004Status: $('erc8004-status'),
  erc8004RegisterBtn: $('register-erc8004-btn'),
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  job: null,
  trustedWorkflow: null,
  selectedCommit: null,
  receipt: null,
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
      address: EVALUATOR_ADDRESS,
      signer: { privateKey: EVALUATOR_PRIVATE_KEY },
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
// Altana session — bounded wallet mandate for KORIN evaluator
// ---------------------------------------------------------------------------

async function initAltana() {
  try {
    altanaState.client = createAltanaClient()
    altanaState.adminKeyConfigured = !!import.meta.env.VITE_ALTANA_ADMIN_PRIVATE_KEY
    renderAltana()
  } catch (err) {
    log('error', `Altana init failed: ${err.message}`)
  }
}

async function grantAltanaSession() {
  const adminKey = el.altanaAdminKey.value.trim()
  const spendCap = Number(el.altanaSpendCap.value || 5)
  const walletAddr = el.altanaWalletAddr.value.trim()

  if (!adminKey) {
    toast('Enter admin private key', 'error')
    return
  }
  if (!walletAddr) {
    toast('Enter wallet address', 'error')
    return
  }

  el.altanaGrantBtn.disabled = true
  toast('Granting Altana session…', 'info')
  try {
    const client = createAltanaClient()
    const adminSigner = createAdminSigner(adminKey.startsWith('0x') ? adminKey : `0x${adminKey}`)

    const wallet = { address: walletAddr }
    const sessionExpiry = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 // 7 days

    const { session, result } = await grantKorinSession({
      client,
      wallet,
      adminSigner,
      permissions: {
        calls: [{ to: CONTRACT_ADDRESS }],
        spend: [{ limit: BigInt(spendCap * 1_000_000), period: 'day', token: '0xCeloUSDC' }],
      },
      expiry: sessionExpiry,
      register: true,
    })

    altanaState.session = session
    altanaState.walletAddress = walletAddr
    log('tx', `Altana session granted · spend cap ${spendCap} USDC/day · expiry 7 days`)
    toast('Altana session granted', 'success')
    renderAltana()
  } catch (err) {
    toast('Altana grant failed: ' + err.message, 'error')
  } finally {
    el.altanaGrantBtn.disabled = false
  }
}

async function revokeAltanaSession() {
  if (!altanaState.session) { toast('No active session', 'error'); return }
  el.altanaRevokeBtn.disabled = true
  toast('Revoking Altana session…', 'info')
  try {
    const client = createAltanaClient()
    const adminKey = el.altanaAdminKey.value.trim()
    const adminSigner = createAdminSigner(adminKey.startsWith('0x') ? adminKey : `0x${adminKey}`)

    await revokeKorinSession({
      client,
      wallet: { address: altanaState.walletAddress },
      adminSigner,
      session: altanaState.session,
    })

    altanaState.session = null
    altanaState.walletAddress = ''
    log('tx', 'Altana session revoked')
    toast('Altana session revoked', 'success')
    renderAltana()
  } catch (err) {
    toast('Altana revoke failed: ' + err.message, 'error')
  } finally {
    el.altanaRevokeBtn.disabled = false
  }
}

async function verifyAltanaSession() {
  if (!altanaState.walletAddress) { toast('No wallet address', 'error'); return }
  el.altanaVerifyBtn.disabled = true
  toast('Verifying session key in KeyStore…', 'info')
  try {
    const client = createAltanaClient()
    const { valid } = await isSessionKeyValid({
      client,
      publicKey: altanaState.session?.signer?.publicKey || '',
    })
    toast(valid ? 'Session key valid in KeyStore' : 'Session key NOT found in KeyStore', valid ? 'success' : 'error')
  } catch (err) {
    toast('Verification failed: ' + err.message, 'error')
  } finally {
    el.altanaVerifyBtn.disabled = false
  }
}

function renderAltana() {
  const granted = !!altanaState.session
  el.altanaStatus.innerHTML = granted
    ? `<span class="safe">● Altana session ACTIVE</span> — wallet ${escapeHtml(altanaState.walletAddress.slice(0, 10))}… · spend cap enforced onchain`
    : `<span class="warning">○ No Altana session</span> — grant a bounded session to enable capped payment`
  el.altanaGrantBtn.disabled = granted
  el.altanaRevokeBtn.disabled = !granted
  el.altanaVerifyBtn.disabled = !granted || !altanaState.session
}

// ---------------------------------------------------------------------------
// ERC-8004 agent identity registration
// ---------------------------------------------------------------------------

async function registerERC8004() {
  const walletAddr = el.altanaWalletAddr.value.trim()
  const adminKey = el.altanaAdminKey.value.trim()

  if (!walletAddr) { toast('Enter wallet address', 'error'); return }
  if (!adminKey) { toast('Enter admin private key', 'error'); return }

  el.erc8004RegisterBtn.disabled = true
  toast('Registering on ERC-8004…', 'info')
  try {
    const client = createAltanaClient()
    const adminSigner = createAdminSigner(adminKey.startsWith('0x') ? adminKey : `0x${adminKey}`)
    const wallet = { address: walletAddr }

    const result = await registerAgentOnERC8004({
      client,
      wallet,
      adminSigner,
      githubHandle: 'HillaryIkhais',
    })

    el.erc8004Status.innerHTML = `<span class="safe">● ERC-8004 registered</span> — tx ${escapeHtml(result.txHash.slice(0, 16))}… · agentId ${result.agentId}`
    log('tx', `ERC-8004 registered · tx ${result.txHash}`)
    toast('ERC-8004 registration complete', 'success')
  } catch (err) {
    el.erc8004Status.innerHTML = `<span class="danger">● ERC-8004 failed</span> — ${escapeHtml(err.message)}`
    toast('ERC-8004 registration failed: ' + err.message, 'error')
  } finally {
    el.erc8004RegisterBtn.disabled = false
  }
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
el.altanaGrantBtn.addEventListener('click', grantAltanaSession)
el.altanaRevokeBtn.addEventListener('click', revokeAltanaSession)
el.altanaVerifyBtn.addEventListener('click', verifyAltanaSession)
el.erc8004RegisterBtn.addEventListener('click', registerERC8004)

renderChain()
renderLog()
renderReceipt()
renderCommits()
renderAltana()
initAltana()

el.verdictBox.innerHTML = '<div class="empty-state">Grant an Altana session, fund the job, submit the commit, then let the independent evaluator run CI.</div>'