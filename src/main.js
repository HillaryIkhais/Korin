/**
 * main.js — KORIN independent acceptance verifier frontend (Celo mainnet).
 *
 * Product: Don't pay an AI coding agent until its code passes the original
 * acceptance tests.
 *
 * This frontend talks to the KORIN backend (src/server.js) for all
 * state-changing operations: funding jobs, submitting commits, running CI,
 * and issuing signed receipts. All CI evaluation happens server-side in
 * isolated git worktrees — never in the browser.
 */

import {
  sha256Hex,
  verifyReceipt,
  fetchGitHubFile,
} from './crypto-utils.js'
import {
  ATTRIBUTION_TAG,
  ATTRIBUTION_CODES,
  ATTRIBUTION_SUFFIX,
} from './attribution-tag.js'

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// The demo server (scripts/korin-server.cjs) exposes the same action names
// under /api, so the page works against either backend without a rebuild.
const API_BASE = ''

// The local demo stack ships a fixture repository and a local chain, so the
// page skips the hosted-backend-only steps (GitHub fetch, evaluation)
// headers). The escrow, the CI run and the settlement are all real.
const DEMO_MODE = Boolean(
  window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost'
)

// `import.meta.env` only exists under Vite. The demo server serves this
// module directly, so read the env defensively and fall back to the
// deployed Celo mainnet escrow.
const VITE_ENV =
  (typeof import.meta !== 'undefined' && import.meta.env) || {}

const CONTRACT_ADDRESS =
  VITE_ENV.VITE_CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4'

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
  fundGithubBtn: $('fund-github-btn'),
  verifyPrBtn: $('verify-pr-btn'),
  prUrl: $('pr-url'),
  prResult: $('pr-result'),
  submitBtn: $('submit-btn'),
  evaluateBtn: $('evaluate-btn'),
  refundBtn: $('refund-btn'),
  verifyReceiptBtn: $('verify-receipt-btn'),
  copyTagBtn: $('copy-tag-btn'),
  commitList: $('commit-list'),
  verdictBox: $('verdict-box'),
  receiptBox: $('receipt-box'),
  escrowState: $('escrow-state'),
  toast: $('toast'),
  log: $('log'),
  pinnedHash: $('pinned-hash'),
  agentAddress: $('agent-address'),
  // Agent Vault
  agentVaultStatus: $('agent-vault-status'),
  agentVaultConnect: $('agent-vault-connect'),
  agentVaultCatalog: $('agent-vault-catalog'),
  agentVaultPay: $('agent-vault-pay'),
  agentVaultResult: $('agent-vault-result'),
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
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => E[c])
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

/** Pull the authoritative state from the server and re-render. */
async function refreshState() {
  const s = await api('/state')
  if (s.chain) renderChain(s.chain)
  if (s.job) {
    state.job = s.job
    state.trustedWorkflow = s.job.trustedWorkflow || s.trustedWorkflow
    state.receipt = s.receipt || state.receipt
    renderCommits()
    renderReceipt()
  } else {
    state.job = null
    state.trustedWorkflow = null
    state.selectedCommit = null
    state.receipt = null
    renderCommits()
    renderReceipt()
  }
  // Always render the escrow panel, so the empty state shows when there is
  // no funded mandate yet.
  renderEscrow()
  // The server keeps the authoritative event log; mirror it into the
  // page's log so the proof trail is visible after a reload.
  if (Array.isArray(s.log) && s.log.length) {
    const entries = s.log.map((e) => ({
      kind: e.kind || 'tx',
      line: e.line,
      ts: e.ts || (e.at ? Date.parse(e.at) : Date.now()),
    }))
    localStorage.setItem('korin-log', JSON.stringify(entries))
    renderLog()
  }
  return s
}

async function api(path, options = {}) {
  // /state and /verifyReceipt are reads; everything else is an action.
  const isRead = path === '/state' || path === '/verifyReceipt'
  const url = isRead ? `/api${path}` : `/api/act`

  let payload
  if (!isRead) {
    const raw = typeof options.body === 'string' ? JSON.parse(options.body || '{}') : (options.body || {})
    payload = JSON.stringify({ action: path.replace(/^\//, ''), ...raw })
  }

  const res = await fetch(url, {
    method: options.method || (payload ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...options.headers },
    // Action calls send the merged payload (action name + fields). Reads that
    // still need a body — verifyReceipt posts the receipt to check — must send
    // the caller's body verbatim, or the server receives an empty request.
    body: isRead ? options.body : payload,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error || `API error ${res.status}`)
  }
  const data = await res.json()
  // The demo server wraps results: { ok, action, ...result }.
  if (data && data.ok === false) throw new Error(data.error || 'action failed')
  return data
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

/**
 * Show which chain this page is actually talking to.
 *
 * The banner must never claim mainnet while running on a local chain:
 * the escrow, the CI run and the settlement are real, but the chain is not
 * Celo mainnet, and the video says so out loud.
 */
function renderChain(chain) {
  if (!chain) return
  const local = Number(chain.chainId) !== 42220
  el.modeDot.textContent = local ? '● LOCAL CHAIN' : '● CELO MAINNET'
  el.modeDot.className = local ? 'dot' : 'dot live'
  el.modeLabel.textContent = `chainId ${chain.chainId} · ${chain.name || 'chain'}`
  const banner = document.getElementById('env-banner')
  if (!banner) return
  if (local) {
    banner.className = 'banner warning'
    banner.innerHTML =
      `<b>LOCAL HARDHAT CHAIN (chainId ${esc(chain.chainId)}).</b> ` +
      `This is the demo stack, not Celo mainnet. The escrow contract is real, ` +
      `the acceptance tests are a real <span class="mono">node --test</span> run against a real ` +
      `commit, and the funding, submission and settlement transactions are real signed transactions ` +
      `with real hashes and real revert reasons — on this local chain. ` +
      `On Celo mainnet the same contract is deployed at ` +
      `<span class="mono">${esc(CONTRACT_ADDRESS)}</span>, and every transaction carries the ` +
      `ERC-8021 attribution suffix <span class="mono">${esc(ATTRIBUTION_TAG)}</span>.`
  } else {
    banner.className = 'banner info'
    banner.innerHTML =
      `<b>CELO MAINNET (chainId ${esc(chain.chainId)}).</b> ` +
      `The escrow contract <span class="mono">KorinEscrow.sol</span> is deployed at ` +
      `<span class="mono">${esc(CONTRACT_ADDRESS)}</span>. Attribution tag ` +
      `<span class="mono">${esc(ATTRIBUTION_TAG)}</span> is appended to every mainnet ` +
      `transaction calldata.`
  }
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
    <div class="metric"><div class="metric-label">Status</div><div class="metric-value ${job.status === 'released' ? 'safe' : job.status === 'refunded' ? 'danger' : 'warning'}\">${esc(job.status.toUpperCase())}</div></div>
    <div class="metric"><div class="metric-label">Escrowed · released</div><div class="metric-value ${job.status === 'released' ? 'safe' : ''}">${esc(job.releasedAmount ? `${job.releasedAmount} ETH released` : `${job.escrowedAmount} ETH`)}</div></div>
    <div class="metric" style="grid-column: span 2;"><div class="metric-label">Pinned workflow hash</div><div class="metric-value hash hash-ok">${esc(tw?.workflowHash || '—')}</div></div>
    <div class="metric" style="grid-column: span 2;"><div class="metric-label">Submitted commit</div><div class="metric-value hash">${esc(job.commitHash?.slice(0, 12) || '—')}…</div></div>
  `
}

function renderVerdict(v) {
  // Three distinct refusals — do not collapse them into one banner. A
  // weakened test file is NOT a modified workflow, and saying so would be
  // a false claim on screen.
  const tampered = v.workflowTampered
  const banner = v.workflowOnlyTampered
    ? `<div class="banner danger"><b>PAYMENT REFUSED — WORKFLOW_TAMPERED.</b> The acceptance workflow at the submitted commit does not match the pinned hash.</div>`
    : v.testsTampered
      ? `<div class="banner danger"><b>PAYMENT REFUSED — TESTS_TAMPERED.</b> An acceptance test file was changed after funding — the suite that would judge this work is not the one the employer pinned.</div>`
      : v.testsFailed > 0
        ? `<div class="banner danger"><b>PAYMENT REFUSED — CI FAILED.</b> ${v.testsFailed} of ${v.testsRun} acceptance tests failed.</div>`
        : `<div class="banner success"><b>PAYMENT RELEASED.</b> Baseline matches the pinned hash and all ${v.testsRun} acceptance tests passed.</div>`

  el.verdictBox.innerHTML = `
    ${banner}
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px;margin-bottom:12px">
      <div class="metric"><div class="metric-label">Pinned hash</div><div class="metric-value hash hash-ok">${esc(v.workflowHashPinned?.slice(0, 16) || '—')}…</div></div>
      <div class="metric"><div class="metric-label">Observed hash</div><div class="metric-value hash ${tampered ? 'hash-bad' : 'hash-ok'}\">${esc(v.workflowHashObserved?.slice(0, 16) || '—')}…</div></div>
      <div class="metric"><div class="metric-label">Tests</div><div class="metric-value ${v.testsFailed ? 'danger' : 'safe'}\">${v.testsPassed} / ${v.testsRun} passed</div></div>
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
  // The signed receipt carries a real secp256k1 signature from the evaluator.
  // Show it so the judge can see exactly what "Verify receipt signature" checks.
  const signatureMetric = r.signature
    ? `<div class="metric"><div class="metric-label">ECDSA signature</div><div class="metric-value hash">${esc(r.signature.slice(0, 20))}…</div></div>`
    : ''
  el.receiptBox.innerHTML = `
    <div class="banner ${r.decision === 'RELEASE_PAYMENT' ? 'success' : 'warning'}\">
      <b>Acceptance receipt</b> — ${esc(r.decision)}
    </div>
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px">
      <div class="metric"><div class="metric-label">Receipt hash</div><div class="metric-value hash">${esc(r.receiptHash?.slice(0, 16))}…</div></div>
      <div class="metric"><div class="metric-label">Decision</div><div class="metric-value ${r.decision === 'RELEASE_PAYMENT' ? 'safe' : 'danger'}\">${esc(r.decision)}</div></div>
      ${signatureMetric}
    </div>
    ${r.signature ? '<div class="tiny muted">Signed by the registered evaluator · schema korin.acceptance-receipt.v1 — verify it with the button below.</div>' : ''}
  `
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function fundJob() {
  const repo = el.repo.value.trim()
  const issueUrl = el.issueUrl.value.trim()
  const amount = Number(el.amount.value)
  const employer = el.employer.value.trim()
  const agent = el.agentAddress.value.trim()
  const workflowFile = el.workflowFile.value.trim()
  const tests = el.acceptanceTests.value.trim().split('\n').filter(Boolean)
  const baseCommit = el.baseCommit.value.trim()

  if (!repo || !issueUrl || !amount || !employer || !agent || !workflowFile || !baseCommit) {
    toast('Fill all job fields', 'error')
    return
  }
  if (tests.length === 0) {
    toast('List at least one acceptance test path — a job with no pinned tests cannot be verified', 'error')
    return
  }

  el.fundBtn.disabled = true
  toast('Reading workflow and acceptance tests, pinning hash…', 'info')
  try {
    // The local demo stack already has the fixture repository checked out,
    // so the server pins the hash itself. Fetching from GitHub only makes
    // sense for the hosted backend.
    let fetchedWorkflow = null
    let acceptanceTestContents = []
    if (!DEMO_MODE) {
      fetchedWorkflow = await fetchGitHubFile(repo, workflowFile, baseCommit)
      acceptanceTestContents = await Promise.all(
        tests.map(async (testPath) => {
          try {
            const fetched = await fetchGitHubFile(repo, testPath, baseCommit)
            return fetched.content
          } catch (err) {
            return `[FILE NOT FOUND: ${testPath}]`
          }
        })
      )
    }
    const result = await api('/fundJob', {
      method: 'POST',
      body: JSON.stringify({
        // Test *contents* are intentionally NOT sent: the server fetches the
        // trusted baseline itself from repo@baseCommit (baseline provenance).
        repo, issueUrl, amount, employer, agent,
        workflowFile, acceptanceTests: tests, baseCommit,
      }),
    })

    state.trustedWorkflow = {
      workflowId: workflowFile,
      workflowHash: result.workflowHash,
      baseCommit: result.baseCommit,
      acceptanceTests: tests,
      acceptanceTestsContent: acceptanceTestContents,
      createdAt: Date.now(),
    }
    state.job = {
      id: result.jobId,
      githubIssueUrl: issueUrl,
      acceptanceTests: tests.join('\n'),
      repository: repo,
      amount,
      token: 'CELO',
      employer,
      status: 'open',
      prUrl: null,
      commitHash: null,
      deadlineAt: Date.now() + 7 * 86400000,
      trustedWorkflow: state.trustedWorkflow,
      commits: [],
    }

    el.pinnedHash.textContent = `Pinned: ${result.workflowHash.slice(0, 16)}…`
    // A new mandate has no acceptance receipt yet — without this the PREVIOUS
    // job's receipt would stay on screen next to the new job's verdict.
    state.receipt = null
    log('tx', `Mandate funded · workflow hash pinned: ${result.workflowHash.slice(0, 16)}…`)
    toast('Mandate funded — workflow hash pinned', 'success')
    if (DEMO_MODE) {
      await refreshState()
    } else {
      renderEscrow()
      renderCommits()
    }
  } catch (err) {
    toast('Funding failed: ' + err.message, 'error')
  } finally {
    el.fundBtn.disabled = false
  }
}

// --- GitHub-native path: baseline and PR head both come from GitHub --------

async function fundJobGitHub() {
  const repo = el.repo.value.trim()
  const workflowFile = el.workflowFile.value.trim()
  const tests = el.acceptanceTests.value.trim().split('\n').filter(Boolean)
  const baseCommit = el.baseCommit.value.trim()

  if (!repo || !workflowFile || !baseCommit || tests.length === 0) {
    toast('Repository, workflow file, base commit and at least one test path are required', 'error')
    return
  }

  el.fundGithubBtn.disabled = true
  toast('Reading workflow + tests from GitHub, pinning baseline hash…', 'info')
  try {
    const result = await api('/fundJobGitHub', {
      method: 'POST',
      body: JSON.stringify({ repo, workflowFile, acceptanceTests: tests, baseCommit }),
    })
    el.pinnedHash.textContent = `Pinned: ${result.baselineHash.slice(0, 16)}…`
    // New mandate → the old job's receipt must not survive into this run.
    state.receipt = null
    log('tx', `GitHub baseline pinned · ${result.baselineHash.slice(0, 16)}… (${tests.length} test files @ ${baseCommit.slice(0, 12)})`)
    toast('Baseline pinned from GitHub', 'success')
    el.prResult.innerHTML = `<div class="banner success">Baseline pinned onchain at <code>${esc(baseCommit.slice(0, 12))}</code> — hash <code>${esc(result.baselineHash.slice(0, 24))}…</code></div>`
    await refreshState()
  } catch (err) {
    toast('Pinning failed: ' + err.message, 'error')
  } finally {
    el.fundGithubBtn.disabled = false
  }
}

function renderPrResult(r) {
  const badge = r.passed ? 'success' : 'danger'
  const title = r.passed ? 'PAYMENT RELEASED' : 'PAYMENT REFUSED'
  const check = r.github?.posted
    ? `Check posted → <a href="${esc(r.prUrl)}" target="_blank" rel="noopener"><code>korin/acceptance</code> = ${r.passed ? 'success' : 'failure'}</a>`
    : `<span class="muted">Check not posted: ${esc((r.github?.results || []).map((x) => x.reason).join('; ') || 'unknown')}</span>`
  const settlement = r.settlement?.ok
    ? `Settlement tx <code>${esc(r.settlement.txHash.slice(0, 20))}…</code> (block ${r.settlement.blockNumber})`
    : r.settlement?.onchainReverted
      ? `Onchain guard rejected it — the contract compares the whole pinned baseline, so its string is coarse: <code>${esc(r.settlement.error)}</code>`
      : esc(r.settlement?.error || 'not settled')

  el.prResult.innerHTML = `
    <div class="banner ${badge}"><b>${title}</b> — PR #${r.prNumber} <code>${esc(r.headSha.slice(0, 12))}</code></div>
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(180px,1fr));gap:12px;margin-top:10px">
      <div class="metric"><div class="metric-label">Pinned baseline</div><div class="metric-value hash hash-ok">${esc(r.baselineHash.slice(0, 16))}…</div></div>
      <div class="metric"><div class="metric-label">Observed at PR head</div><div class="metric-value hash ${r.workflowTampered ? 'hash-bad' : 'hash-ok'}">${esc(r.observedHash.slice(0, 16))}…</div></div>
      <div class="metric"><div class="metric-label">Sandbox tests</div><div class="metric-value ${r.testsFailed ? 'danger' : 'safe'}">${r.testsPassed} / ${r.testsRun} passed</div></div>
      <div class="metric"><div class="metric-label">Docker sandbox</div><div class="metric-value ${r.sandboxed ? 'safe' : 'danger'}">${r.sandboxed ? 'network=none' : 'NOT SANDBOXED'}</div></div>
    </div>
    <div class="tiny muted" style="margin-top:10px">${esc(r.decisionReason)}</div>
    <div class="tiny muted" style="margin-top:4px">${settlement}</div>
    <div class="tiny" style="margin-top:4px">${check}</div>`
}

async function verifyPr() {
  const prUrl = el.prUrl.value.trim()
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)) {
    toast('Enter a pull request URL like https://github.com/owner/repo/pull/1', 'error')
    return
  }
  el.verifyPrBtn.disabled = true
  el.prResult.innerHTML = '<div class="tiny muted">Cloning the PR head, running the pinned tests in the Docker sandbox, settling onchain…</div>'
  toast('Verifying pull request…', 'info')
  try {
    const r = await api('/verifyPr', { method: 'POST', body: JSON.stringify({ prUrl }) })
    renderPrResult(r)
    // A released PR carries a signed acceptance receipt — store it so the
    // receipt panel and "Verify receipt signature" work after a PR run too.
    state.receipt = r.receipt || null
    log(r.passed ? 'tx' : 'revert', `PR #${r.prNumber}: ${r.verdict} — ${r.decisionReason}`)
    toast(r.passed ? 'Payment released' : 'Payment refused', r.passed ? 'success' : 'warning')
    await refreshState()
  } catch (err) {
    el.prResult.innerHTML = `<div class="banner danger">${esc(err.message)}</div>`
    toast('Verification failed: ' + err.message, 'error')
  } finally {
    el.verifyPrBtn.disabled = false
  }
}

async function submitCommit() {
  if (!state.selectedCommit || !state.job) {
    toast('Pick a commit and fund a job first', 'error')
    return
  }  el.submitBtn.disabled = true
  try {
    const agentAddress = el.agentAddress.value.trim()
    if (!agentAddress && !DEMO_MODE) {
      toast('Enter agent wallet address', 'error')
      return
    }
    const result = await api('/submitCommit', {
      method: 'POST',
      body: JSON.stringify({
        commitSha: state.selectedCommit,
        prUrl: `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`,
        agent: agentAddress,
      }),
    })
    log('tx', `Commit ${state.selectedCommit.slice(0, 12)}… submitted`)
    toast('Commit submitted', 'success')
    if (DEMO_MODE) {
      await refreshState()
    } else {
      renderEscrow()
    }
  } catch (err) {
    toast('Submit failed: ' + err.message, 'error')
  } finally {
    el.submitBtn.disabled = false
  }
}

async function evaluate() {
  if (!state.selectedCommit || !state.job || !state.trustedWorkflow) {
    toast('Fund a job and submit a commit first', 'error')
    return
  }

  el.evaluateBtn.disabled = true
  toast('Running independent CI…', 'info')
  try {
    const result = await api('/evaluate', {
      method: 'POST',
      body: JSON.stringify({ commitSha: state.selectedCommit }),
    })

    state.receipt = result.receipt
    log('tx', `Verdict: ${result.verdict}`)
    renderVerdict(result)
    if (DEMO_MODE) {
      await refreshState()
    } else {
      renderReceipt()
      renderEscrow()
    }
    toast(result.verdict === 'RELEASE_PAYMENT' ? 'Payment released' : 'Payment refused', result.verdict === 'RELEASE_PAYMENT' ? 'success' : 'warning')
  } catch (err) {
    toast('Evaluation failed: ' + err.message, 'error')
  } finally {
    el.evaluateBtn.disabled = false
  }
}

// ============================================================================
// Agent Vault Integration
// ============================================================================

// Agent Vault holds the agent wallet (and its key) — KORIN never sees a
// private key, an auth code, or an access token. The browser asks the
// server to start PKCE login, the popup returns via /callback on this
// origin, and all MCP calls go through the server proxy.

let avWalletCard = null

function avToolText(result) {
  const texts = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text)
  if (texts.length) return texts.join('\n')
  return result?.structuredContent ? JSON.stringify(result.structuredContent, null, 2) : ''
}

function avToolError(result) {
  return result?.isError ? (avToolText(result) || 'Agent Vault tool returned an error') : null
}

async function avApi(path, opts) {
  const r = await fetch(path, opts)
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
  return j
}

// MCP output is untrusted: always render via textContent, never innerHTML.
function avRender(target, text) {
  target.textContent = typeof text === 'string' ? text : JSON.stringify(text, null, 2)
}

async function avLoadCatalog() {
  const { result } = await avApi('/api/agentvault/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'get_token_catalog', arguments: {} }),
  })
  const err = avToolError(result)
  if (err) throw new Error(err.slice(0, 300))

  let catalog = result.structuredContent
  if (!catalog) {
    try { catalog = JSON.parse(avToolText(result)) } catch { catalog = result }
  }
  avRender(el.agentVaultCatalog, catalog)
  el.agentVaultCatalog.style.display = 'block'

  avWalletCard = catalog?.wallets?.[0]?.card || null
  if (avWalletCard) {
    el.agentVaultStatus.textContent = 'Connected — Agent Vault wallet granted, ready to pay'
    el.agentVaultConnect.textContent = 'Connected'
    el.agentVaultConnect.disabled = true
    el.agentVaultPay.style.display = 'inline-block'
  } else {
    // First get_token_catalog creates the connection; the user must grant
    // specific cards/wallet in Agent Vault → Connected apps before use.
    el.agentVaultStatus.textContent =
      'Signed in. Now open Agent Vault → Connected apps, connect KORIN, and grant access to your agent wallet — then click Connect again.'
    el.agentVaultConnect.disabled = false
  }
  return catalog
}

el.agentVaultConnect.addEventListener('click', async () => {
  el.agentVaultConnect.disabled = true
  el.agentVaultStatus.textContent = 'Opening Agent Vault sign-in…'
  let popup
  try {
    const { authUrl } = await avApi('/api/agentvault/login', { method: 'POST' })
    popup = window.open(authUrl, 'agentvault-auth', 'width=520,height=640')
    if (!popup) {
      el.agentVaultStatus.textContent = 'Sign-in popup blocked — allow popups for this site and retry.'
      el.agentVaultConnect.disabled = false
      return
    }
  } catch (err) {
    el.agentVaultStatus.textContent = 'Could not start Agent Vault sign-in: ' + err.message
    el.agentVaultConnect.disabled = false
    return
  }

  const cleanup = () => {
    window.removeEventListener('message', handler)
    clearInterval(poll)
  }
  const handler = async (event) => {
    if (event.origin !== window.location.origin || event.data?.type !== 'agentvault-callback') return
    cleanup()
    if (!event.data.ok) {
      el.agentVaultStatus.textContent = 'Agent Vault sign-in failed: ' + (event.data.error || 'cancelled')
      el.agentVaultConnect.disabled = false
      return
    }
    el.agentVaultStatus.textContent = 'Signed in — loading wallet…'
    try {
      await avLoadCatalog()
    } catch (err) {
      el.agentVaultStatus.textContent =
        'Signed in, but wallet not available yet: ' + err.message +
        ' — grant access in Agent Vault → Connected apps, then click Connect again.'
      el.agentVaultConnect.disabled = false
    }
  }
  const poll = setInterval(() => {
    if (popup.closed) {
      cleanup()
      el.agentVaultConnect.disabled = false
      el.agentVaultStatus.textContent = 'Sign-in window closed — click Connect to try again.'
    }
  }, 800)
  window.addEventListener('message', handler)
})

el.agentVaultPay.addEventListener('click', async () => {
  if (!avWalletCard) {
    el.agentVaultResult.textContent = 'No Agent Vault wallet granted yet. Connect first and grant wallet access in Connected apps.'
    return
  }

  // Payment confirmation happens HERE before pay_request is called, and
  // Agent Vault applies its own per-card/payment approvals. Exact details:
  //   maximum spend : $0.01 per request
  //   payment asset : USDC, USDT, or USAT accepted by Buy; exact asset
  //                   shown in Agent Vault approval (KORIN can verify which
  //                   matching Transfer settled on Celo mainnet)
  //   recipient     : Buy payTo 0x20faAca5F980E29639A0FCC6dcA6988E18ed333B
  //   purpose       : paid read-only Chainstack Celo eth_blockNumber request
  //                   used to verify KORIN's Celo mainnet integration
  const approved = window.confirm(
    'Approve Agent Vault payment?\n\n' +
    'Pay UP TO $0.01.\n' +
    'Payment asset: USDC, USDT, or USAT accepted by Buy; exact asset shown in Agent Vault approval.\n' +
    'Recipient (Buy payTo): 0x20faAca5F980E29639A0FCC6dcA6988E18ed333B\n' +
    'Purpose: paid read-only Chainstack Celo eth_blockNumber verification for KORIN.\n' +
    'Network: Celo mainnet, chain ID 42220.\n' +
    'This sends no funds itself; it authorises Agent Vault pay_request subject to Agent Vault permissions/approvals.',
  )
  if (!approved) return

  el.agentVaultPay.disabled = true
  el.agentVaultResult.textContent = 'Paying via Agent Vault pay_request… success is only shown after settlement verification.'
  try {
    const { result, verification } = await avApi('/api/agentvault/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'pay_request',
        arguments: {
          card: avWalletCard,
          url: 'https://gateway.usebuy.ai/chainstack/celo',
          method: 'POST',
          body: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
          maxAmount: '0.01',
          // no retry logic here; ambiguous payment outcomes must reuse the
          // SAME idempotency key / result, never silently pay twice.
        },
      }),
    })
    const err = avToolError(result)
    if (err) {
      el.agentVaultResult.textContent = 'Payment did NOT complete: ' + err
      return
    }
    if (!verification?.ok) {
      el.agentVaultResult.textContent =
        'Payment NOT independently confirmed. Do NOT retry with a new payment key. ' +
        (verification?.reason || 'No verified Celo transaction receipt was returned.') +
        (verification?.txHash ? '\nPossible transaction hash: ' + verification.txHash : '') +
        '\nRaw tool output:\n' + avToolText(result)
      return
    }
    avRender(
      el.agentVaultResult,
      'x402 payment CONFIRMED via Agent Vault pay_request + Celo verification.\n' +
        `Chain: Celo mainnet ${verification.chainId}\n` +
        `Transaction: ${verification.txHash}\n` +
        `Asset: ${verification.token} (${verification.asset})\n` +
        `Amount paid (base units): ${verification.amountBaseUnits}; maximum authorised $0.01; actual receipt amount shown above in base units\n` +
        `Recipient: ${verification.recipient}\n\nRaw tool output:\n` +
        avToolText(result),
    )
  } catch (err) {
    el.agentVaultResult.textContent = 'Payment failed or verification unavailable. Do NOT blindly retry; check the payment result / same key. ' + err.message
  } finally {
    el.agentVaultPay.disabled = false
  }
})

// Resume hint if a server-side session already exists.
avApi('/api/agentvault/status')
  .then((s) => {
    if (s.connected) el.agentVaultStatus.textContent = 'Agent Vault session found — click Connect to load the wallet.'
  })
  .catch(() => {})

async function refundJob() {
  if (!state.job) { toast('No job', 'error'); return }
  el.refundBtn.disabled = true
  try {
    await api('/refund', {
      method: 'POST',
      body: JSON.stringify({ jobId: state.job.id }),
    })
    log('tx', 'Refund issued')
    toast('Refunded', 'success')
    renderEscrow()
  } catch (err) {
    toast('Refund failed: ' + err.message, 'error')
  } finally {
    el.refundBtn.disabled = false
  }
}

/** Render the ERC-8021 attribution panel: both codes and the wire suffix. */
function renderAttribution() {
  const box = document.getElementById('attribution-tag')
  if (!box) return
  box.innerHTML = `
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(220px,1fr));gap:12px">
      <div class="metric">
        <div class="metric-label">Enrollment tag</div>
        <div class="metric-value hash">${esc(ATTRIBUTION_CODES[0])}</div>
      </div>
      <div class="metric">
        <div class="metric-label">Repository code</div>
        <div class="metric-value hash">${esc(ATTRIBUTION_CODES[1])}</div>
      </div>
    </div>
    <div class="metric" style="margin-top:12px">
      <div class="metric-label">ERC-8021 calldata suffix (what the verifier decodes)</div>
      <div class="metric-value hash" style="word-break:break-all;line-height:1.5">${esc(ATTRIBUTION_SUFFIX)}</div>
    </div>
  `
}

async function copyTag() {
  try {
    await navigator.clipboard.writeText(ATTRIBUTION_SUFFIX)
    toast('Attribution suffix copied', 'success')
  } catch (err) {
    toast('Copy failed: ' + err.message, 'error')
  }
}

async function verifyReceiptAction() {
  if (!state.receipt) { toast('No receipt', 'error'); return }
  try {
    const valid = await api('/verifyReceipt', {
      method: 'POST',
      body: JSON.stringify({ receipt: state.receipt }),
    })
    toast(valid.valid ? 'Receipt valid' : 'Receipt INVALID: ' + valid.reason, valid.valid ? 'success' : 'error')
  } catch (err) {
    toast('Verification failed: ' + err.message, 'error')
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

el.fundBtn.addEventListener('click', fundJob)
el.fundGithubBtn.addEventListener('click', fundJobGitHub)
el.verifyPrBtn.addEventListener('click', verifyPr)
el.submitBtn.addEventListener('click', submitCommit)
el.evaluateBtn.addEventListener('click', evaluate)
el.refundBtn.addEventListener('click', refundJob)
el.verifyReceiptBtn.addEventListener('click', verifyReceiptAction)
el.refreshBtn.addEventListener('click', renderLog)
el.copyTagBtn.addEventListener('click', copyTag)

renderLog()
renderReceipt()
renderCommits()
renderEscrow()
renderAttribution()

el.verdictBox.innerHTML = '<div class="empty-state">Fund the job, submit the commit, then let the independent evaluator run CI.</div>'

// Load current state from server
;(async () => {
  try {
    await refreshState()
  } catch (err) {
    // Server may not be running — that's OK for offline demo
    log('info', `Backend not reachable: ${err.message}`)
  }
})()
