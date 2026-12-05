/**
 * main.js — KORIN independent acceptance verifier.
 *
 * Code work that only gets paid when an independent evaluator runs the
 * pinned acceptance workflow against the exact submitted commit.
 */

import {
  recordTrustedWorkflow,
  evaluateCI,
  buildAcceptanceReceipt,
  verifyReceipt,
  sha256Hex,
  fetchGitHubFile,
} from './ci-verifier.js'
import {
  createAltanaClient,
  createAdminSigner,
  grantKorinSession,
  revokeKorinSession,
  persistSession,
  CHAIN_ID,
} from './altana-session.js'
import { createJob, submitPR, releasePayment, refund, validateJobParams } from './escrow.js'
import { ATTRIBUTION_TAG } from './attribution-tag.js'
import { registerAgentOnERC8004 } from './erc8004-registration.js'
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  formatUnits,
  getContract,
  hexToBytes,
} from 'viem'
import { celo } from 'viem/chains'

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS ||
  '0x0000000000000000000000000000000000000000'

const KORIN_ESCROW_ABI = [
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function refund(uint256 jobId, string calldata reason) external',
  'function registerEvaluator(address evaluator) external',
  'function isEvaluator(address evaluator) external view returns (bool)',
]

const CELO_USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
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
  fundBtn: $('fund-btn'),
  submitBtn: $('submit-btn'),
  evaluateBtn: $('evaluate-btn'),
  refundBtn: $('refund-btn'),
  revokeBtn: $('revoke-btn'),
  pinnedHash: $('pinned-hash'),
  commitList: $('commit-list'),
  verdictBox: $('verdict-box'),
  escrowState: $('escrow-state'),
  log: $('log'),
  toast: $('toast'),
  repository: $('repository'),
  issueUrl: $('issueUrl'),
  amount: $('amount'),
  employer: $('employer'),
  workflowFile: $('workflowFile'),
  acceptanceTests: $('acceptanceTests'),
  baseCommit: $('baseCommit'),
  adminKey: $('admin-key'),
  usdcToken: $('usdc-token-input'),
  evaluator: $('evaluator-input'),
  grantBtn: $('grant-session-btn'),
  sessionStatus: $('session-status'),
  receiptBox: $('receipt-box'),
  verifyReceiptBtn: $('verify-receipt-btn'),
  tagDisplay: $('attribution-tag'),
  copyTagBtn: $('copy-tag-btn'),
  agentWallet: $('agent-wallet'),
  erc8004Status: $('erc8004-status'),
  registerBtn: $('register-erc8004-btn'),
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  job: null,
  trustedWorkflow: null,
  client: null,
  adminSigner: null,
  adminKey: null,
  session: null,
  walletAddress: null,
  selectedCommit: null,
  receipt: null,
  erc8004Registered: false,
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

function fmt(n, d = 2) {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
}

function fmtCompact(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  const v = Number(n)
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(2) + 'B'
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(2) + 'M'
  if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(2) + 'K'
  return v.toFixed(2)
}

function fmtPrice(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  const v = Number(n)
  const d = v >= 1000 ? 2 : v >= 1 ? 3 : 6
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
}

function fmtPct(n, d = 1) {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  return (Number(n) * 100).toFixed(d) + '%'
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function renderChain() {
  el.modeDot.textContent = '● CELO MAINNET'
  el.modeLabel.textContent = 'chainId 42220 · Altana session-gated verifier'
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
    el.escrowState.innerHTML = '<div class="empty-state">No job funded yet.</div>'
    return
  }
  const tw = job.trustedWorkflow
  el.escrowState.innerHTML = `
    <div class="metric"><div class="metric-label">Job</div><div class="metric-value">#${job.id}</div></div>
    <div class="metric"><div class="metric-label">Status</div><div class="metric-value ${job.status === 'paid' ? 'safe' : job.status === 'refunded' ? 'danger' : 'warning'}">${esc(job.status.toUpperCase())}</div></div>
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

function renderSession() {
  if (!state.session) {
    el.sessionStatus.innerHTML = '<span class="mono">No Altana session granted.</span>'
    return
  }
  const s = state.session
  const expired = Date.now() / 1000 > s.expiry
  el.sessionStatus.innerHTML = `
    <div class="metric"><div class="metric-label">Session key</div><div class="metric-value hash">${esc(s.publicKey.slice(0, 16))}…</div></div>
    <div class="metric"><div class="metric-label">Status</div><div class="metric-value ${expired ? 'danger' : 'safe'}">${expired ? 'EXPIRED' : 'GRANTED'}</div></div>
    <div class="metric"><div class="metric-label">Expires</div><div class="metric-value">${new Date(s.expiry * 1000).toLocaleString()}</div></div>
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

function renderTag() {
  el.tagDisplay.innerHTML = `
    <div class="metric"><div class="metric-label">Attribution tag (ERC-8021)</div><div class="metric-value hash mono" style="font-size:11px">${esc(ATTRIBUTION_TAG)}</div></div>
    <div class="tiny muted" style="margin-top:6px">Appended to every Celo mainnet transaction calldata.</div>
  `
}

function renderERC8004() {
  el.erc8004Status.innerHTML = `
    <div class="metric"><div class="metric-label">ERC-8004 identity</div><div class="metric-value ${state.erc8004Registered ? 'safe' : 'warning'}">${state.erc8004Registered ? 'REGISTERED' : 'NOT REGISTERED'}</div></div>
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

    log('tx', `Job funded · workflow hash pinned: ${hash.slice(0, 16)}…`)
    toast('Job funded — workflow hash pinned', 'success')
    renderEscrow()
  } catch (err) {
    toast('Funding failed: ' + err.message, 'error')
  } finally {
    el.fundBtn.disabled = false
  }
}

async function grantSession() {
  const key = el.adminKey.value.trim()
  if (!key) { toast('Enter admin private key', 'error'); return }

  let normalized = key.startsWith('0x') ? key : '0x' + key
  if (normalized.length !== 66) {
    toast('Invalid key — must be 0x + 64 hex chars', 'error')
    return
  }

  el.grantBtn.disabled = true
  toast('Granting Altana session…', 'info')

  try {
    const { privateKeyToAccount } = await import('viem/accounts')
    const account = privateKeyToAccount(normalized)
    const walletAddress = account.address

    // Check CELO balance BEFORE any onchain operation
    const balance = await publicClient.getBalance({ address: walletAddress })
    const balanceCELO = Number(formatUnits(balance, 18))

    // Altana session grant requires onchain account authorization (~12.5 CELO)
    if (balanceCELO < 12.5) {
      toast(`Altana requires ~13 CELO for account authorization. You have ${balanceCELO.toFixed(4)} CELO — get more CELO for wallet ${walletAddress.slice(0, 10)}… on Celo mainnet (chainId 42220).`, 'error')
      el.grantBtn.disabled = false
      return
    }

    const client = createAltanaClient()
    const adminSigner = createAdminSigner(normalized)
    const wallet = { address: walletAddress }

    const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    const usdt = el.usdcToken.value.trim() || CELO_USDT

    const { session, result } = await grantKorinSession({
      client,
      wallet,
      adminSigner,
      permissions: {
        spend: [{ limit: 5_000_000n, period: 'day', token: usdt }],
      },
      expiry,
      register: false,
      feeToken: usdt,
    })

    state.client = client
    state.adminSigner = adminSigner
    state.adminKey = normalized
    state.walletAddress = wallet.address
    state.session = session

    if (el.agentWallet) el.agentWallet.value = wallet.address

    log('tx', `Session granted · wallet ${wallet.address.slice(0, 12)}… · tx ${result.transactionHash?.slice(0, 12)}…`)
    toast(`Session granted — wallet ${wallet.address.slice(0, 12)}…`, 'success')
    renderSession()
    renderEscrow()
    renderERC8004()
  } catch (err) {
    console.error('Grant failed:', err)
    const msg = err?.message || String(err)
    let hint = msg
    if (msg.includes('CELO') || msg.includes('registration') || msg.includes('gas') || msg.includes('insufficient')) {
      hint = `Altana requires ~13 CELO for account authorization on Celo mainnet. You have ${Number(formatUnits(await publicClient.getBalance({ address: account.address }), 18)).toFixed(4)} CELO. Get more CELO for wallet ${walletAddress.slice(0, 10)}…`
    } else if (msg.includes('CORS') || msg.includes('fetch')) {
      hint = 'Cannot reach Altana relay — check internet connection'
    } else if (msg.includes('private key') || msg.includes('signer') || msg.includes('invalid') || msg.includes('64')) {
      hint = 'Invalid private key — use 0x-prefixed hex (64 hex chars after 0x)'
    }
    toast('Grant failed: ' + hint, 'error')
  } finally {
    el.grantBtn.disabled = false
  }
}

async function revokeSession() {
  if (!state.client || !state.adminSigner || !state.session) {
    toast('No active session', 'error')
    return
  }
  el.revokeBtn.disabled = true
  toast('Revoking session…', 'info')
  try {
    await revokeKorinSession({
      client: state.client,
      wallet: { address: state.walletAddress },
      adminSigner: state.adminSigner,
      session: state.session,
    })
    log('info', 'Session revoked')
    toast('Session revoked', 'success')
    state.session = null
    renderSession()
  } catch (err) {
    toast('Revoke failed: ' + err.message, 'error')
  } finally {
    el.revokeBtn.disabled = false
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

async function registerERC8004() {
  if (!state.client || !state.adminSigner) {
    toast('Grant session first', 'error')
    return
  }
  el.registerBtn.disabled = true
  toast('Registering ERC-8004…', 'info')
  try {
    await registerAgentOnERC8004({
      client: state.client,
      wallet: { address: state.walletAddress },
      adminSigner: state.adminSigner,
      githubHandle: 'HillaryIkhais',
    })
    state.erc8004Registered = true
    log('tx', 'ERC-8004 registered')
    toast('ERC-8004 registered', 'success')
    renderERC8004()
  } catch (err) {
    toast('ERC-8004 failed: ' + err.message, 'error')
  } finally {
    el.registerBtn.disabled = false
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
el.grantBtn.addEventListener('click', grantSession)
el.revokeBtn.addEventListener('click', revokeSession)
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