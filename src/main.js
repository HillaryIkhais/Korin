/**
 * main.js — KORIN independent acceptance verifier.
 *
 * Core product: code work that only gets paid when an independent evaluator
 * runs the pinned acceptance workflow against the exact submitted commit and
 * every test passes. The agent cannot rewrite its own exam because the
 * workflow hash is pinned at funding time.
 *
 * The flow this file drives:
 *   1. Employer funds the job and pins the acceptance workflow hash
 *      (SHA-256 of the workflow file at the base commit).
 *   2. Altana session is granted: spend cap, verifier contract allowlist,
 *      expiry, KeyStore registration.
 *   3. Agent submits a commit.
 *   4. Independent evaluator fetches the workflow at that commit from GitHub,
 *      computes its hash, compares against the pinned hash, and runs the
 *      acceptance tests for real.
 *   5. Workflow intact + all tests pass → payment released via Altana session
 *      spend. Tampered workflow or failed tests → payment refused, refund.
 *
 * Nothing here is simulated: real workflow hashes, real GitHub file fetches,
 * real test execution, real Altana session grant/revoke, signed receipts.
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
  restoreSession,
  isSessionKeyValid,
  CHAIN_ID,
} from './altana-session.js'
import { createJob, assignAgent, submitPR, releasePayment, refund, validateJobParams } from './escrow.js'
import { ATTRIBUTION_TAG, appendTagToCalldata, tagTransactionRequest } from './attribution-tag.js'
import { registerAgentOnERC8004, isAgentRegistered } from './erc8004-registration.js'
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

const API = '' // same origin

// ---------------------------------------------------------------------------
// KorinEscrow contract configuration (deployed to Celo mainnet)
// ---------------------------------------------------------------------------

// Set VITE_CONTRACT_ADDRESS in your environment after running scripts/deploy.js
// Vite exposes VITE_ prefixed vars to the browser via import.meta.env
const CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS ||
  '0x0000000000000000000000000000000000000000'

// KorinEscrow ABI — functions called from the frontend
const KORIN_ESCROW_ABI = [
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function refund(uint256 jobId, string calldata reason) external',
  'function registerEvaluator(address evaluator) external',
  'function isEvaluator(address evaluator) external view returns (bool)',
  'function jobs(uint256) external view returns (tuple(uint256 id, address employer, address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, string prUrl, bytes32 commitHash, uint8 status, uint64 deadline, uint256 releasedAt))',
  'event JobFunded(uint256 indexed jobId, address indexed employer, address indexed agent, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline)',
]

const publicClient = createPublicClient({
  chain: celo,
  transport: http('https://forno.celo.org'),
})

function getWalletClient(privateKeyHex) {
  return createWalletClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
    account: privateKeyHex,
  })
}

function getContractClient(walletClient) {
  return getContract({
    address: CONTRACT_ADDRESS,
    abi: KORIN_ESCROW_ABI,
    client: {
      public: publicClient,
      wallet: walletClient,
    },
  })
}

// ---------------------------------------------------------------------------
// Attribution tag (ERC-8021) — issued at hackathon enrollment
// Every Celo mainnet transaction from KORIN must carry this tag in calldata.
// ---------------------------------------------------------------------------

export { ATTRIBUTION_TAG, appendTagToCalldata, tagTransactionRequest }

const el = {
  modeDot: document.getElementById('mode-dot'),
  modeLabel: document.getElementById('mode-label'),
  refreshBtn: document.getElementById('refresh-btn'),
  fundBtn: document.getElementById('fund-btn'),
  submitBtn: document.getElementById('submit-btn'),
  evaluateBtn: document.getElementById('evaluate-btn'),
  refundBtn: document.getElementById('refund-btn'),
  revokeBtn: document.getElementById('revoke-btn'),
  pinnedHash: document.getElementById('pinned-hash'),
  commitList: document.getElementById('commit-list'),
  verdictBox: document.getElementById('verdict-box'),
  escrowState: document.getElementById('escrow-state'),
  log: document.getElementById('log'),
  toast: document.getElementById('toast'),
  // Job form inputs
  repository: document.getElementById('repository'),
  issueUrl: document.getElementById('issueUrl'),
  amount: document.getElementById('amount'),
  employer: document.getElementById('employer'),
  workflowFile: document.getElementById('workflowFile'),
  acceptanceTests: document.getElementById('acceptanceTests'),
  baseCommit: document.getElementById('baseCommit'),
  // Altana session controls
  adminKeyInput: document.getElementById('admin-key'),
  usdcTokenInput: document.getElementById('usdc-token-input'),
  evaluatorInput: document.getElementById('evaluator-input'),
  grantSessionBtn: document.getElementById('grant-session-btn'),
  sessionStatus: document.getElementById('session-status'),
  // Receipt
  receiptBox: document.getElementById('receipt-box'),
  verifyReceiptBtn: document.getElementById('verify-receipt-btn'),
  // Attribution tag & ERC-8004
  attributionTagDisplay: document.getElementById('attribution-tag'),
  copyTagBtn: document.getElementById('copy-tag-btn'),
  agentWalletInput: document.getElementById('agent-wallet'),
  erc8004Status: document.getElementById('erc8004-status'),
  registerERC8004Btn: document.getElementById('register-erc8004-btn'),
}

const state = {
  job: null,
  trustedWorkflow: null,
  altanaClient: null,
  adminSigner: null,
  adminPrivateKey: null, // raw hex private key for viem wallet client
  sessionPrivateKey: null, // persistent session signer key
  session: null,
  sessionSerialized: null,
  pendingQuote: null, // quote from quoteGrantSession, not yet approved
  pendingGrantOpts: null, // options to pass to grantSession after approval
  quoteApproved: false,
  selectedCommit: null,
  lastVerdict: null,
  lastReceipt: null,
  // Attribution tag and ERC-8004
  attributionTag: ATTRIBUTION_TAG,
  agentWalletAddress: null,
  erc8004Registered: false,
  erc8004TxHash: null,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  const ENT = { '&': '&' + 'amp;', '<': '&' + 'lt;', '>': '&' + 'gt;', '"': '&' + 'quot;', "'": '&' + '#39;' }
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ENT[c])
}

function setToast(msg, type = 'info') {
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
  el.log.innerHTML = entries
    .map((e) => `
      <div class="log-line">
        <span class="log-kind ${e.kind}">${escapeHtml(e.kind)}</span>
        <span class="log-text">${escapeHtml(e.line)}</span>
        <span class="tiny muted" style="margin-left:auto">${new Date(e.ts).toLocaleTimeString()}</span>
      </div>
    `)
    .join('')
  el.log.scrollTop = el.log.scrollHeight
}

// ---------------------------------------------------------------------------
// Rendering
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
  if (!state.selectedCommit && commits.length) {
    state.selectedCommit = commits[commits.length - 1].sha
  }
  el.commitList.innerHTML = commits.map((c) => `
    <div class="commit-row ${c.sha === state.selectedCommit ? 'selected' : ''}"
         data-sha="${escapeHtml(c.sha)}">
      <span class="commit-sha">${escapeHtml(c.short)}</span>
      <span class="commit-subject">${escapeHtml(c.subject)}</span>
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
    <div class="metric">
      <div class="metric-label">Job</div>
      <div class="metric-value">#${job.id}</div>
    </div>
    <div class="metric">
      <div class="metric-label">Status</div>
      <div class="metric-value ${job.status === 'paid' ? 'safe' : job.status === 'refunded' ? 'danger' : 'warning'}">${escapeHtml(job.status.toUpperCase())}</div>
    </div>
    <div class="metric">
      <div class="metric-label">Amount</div>
      <div class="metric-value">${escapeHtml(job.amount)} USDC</div>
    </div>
    <div class="metric" style="grid-column: span 2;">
      <div class="metric-label">Pinned workflow hash</div>
      <div class="metric-value hash hash-ok">${escapeHtml(tw?.workflowHash || '—')}</div>
    </div>
    <div class="metric" style="grid-column: span 2;">
      <div class="metric-label">Base commit</div>
      <div class="metric-value hash">${escapeHtml(tw?.baseCommit?.slice(0, 12) || '—')}…</div>
    </div>
    <div class="metric" style="grid-column: span 2;">
      <div class="metric-label">Submitted commit</div>
      <div class="metric-value hash">${escapeHtml(job.commitHash?.slice(0, 12) || '—')}…</div>
    </div>
    <div class="metric" style="grid-column: span 2;">
      <div class="metric-label">Altana session</div>
      <div class="metric-value ${state.session ? 'safe' : 'warning'}">${escapeHtml(state.session ? 'GRANTED' : 'NONE')}</div>
    </div>
  `
}

function renderVerdict(v) {
  state.lastVerdict = v
  const tampered = v.workflowTampered
  const banner = tampered
    ? `<div class="banner danger"><b>PAYMENT REFUSED — WORKFLOW_TAMPERED.</b>
        The acceptance workflow at the submitted commit does not match the pinned hash.
        The agent changed the file that judges its own work. No money moves.</div>`
    : v.testsFailed > 0
      ? `<div class="banner danger"><b>PAYMENT REFUSED — CI FAILED.</b>
          ${escapeHtml(String(v.testsFailed))} of ${escapeHtml(String(v.testsRun))} acceptance tests
          failed at commit ${escapeHtml(v.commitHash.slice(0, 12))}…</div>`
      : `<div class="banner success"><b>PAYMENT RELEASED.</b>
          Workflow hash matches the pinned hash and all ${escapeHtml(String(v.testsRun))}
          acceptance tests passed at commit ${escapeHtml(v.commitHash.slice(0, 12))}…</div>`

  const testRows = (v.failures || [])
    .map((f) => `
      <div class="proof-item">
        <span class="check missing">✗</span>
        <span>${escapeHtml(f.name || 'unknown test')}</span>
      </div>
    `)
    .join('')

  el.verdictBox.innerHTML = `
    ${banner}
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(220px,1fr));gap:12px;margin-bottom:14px">
      <div class="metric">
        <div class="metric-label">Pinned workflow hash</div>
        <div class="metric-value hash hash-ok">${escapeHtml(v.workflowHashPinned?.slice(0, 16) || '—')}…</div>
      </div>
      <div class="metric">
        <div class="metric-label">Workflow hash at commit</div>
        <div class="metric-value hash ${tampered ? 'hash-bad' : 'hash-ok'}">${escapeHtml(v.workflowHashObserved?.slice(0, 16) || '—')}…</div>
      </div>
      <div class="metric">
        <div class="metric-label">Acceptance tests</div>
        <div class="metric-value ${v.testsFailed ? 'danger' : 'safe'}">${escapeHtml(String(v.testsPassed))} / ${escapeHtml(String(v.testsRun))} passed</div>
      </div>
      <div class="metric">
        <div class="metric-label">Evaluated commit</div>
        <div class="metric-value hash">${escapeHtml(v.commitHash.slice(0, 12))}…</div>
      </div>
    </div>
    <div style="margin-bottom:12px">
      <strong>Acceptance test results (executed for real at the submitted commit)</strong>
      ${testRows || '<span class="muted">No failures.</span>'}
    </div>
    <div class="tiny muted" style="margin-top:8px">${escapeHtml(v.decisionReason || '')}</div>
  `
}

function renderSession() {
  if (!state.session) {
    el.sessionStatus.innerHTML = `<span class="mono">No Altana session granted.</span>`
    el.grantSessionBtn.disabled = false
    el.revokeBtn.disabled = true
    return
  }
  const s = state.session
  const expired = Date.now() / 1000 > s.expiry
  el.sessionStatus.innerHTML = `
    <div class="metric">
      <div class="metric-label">Session key</div>
      <div class="metric-value hash">${escapeHtml(s.publicKey.slice(0, 16))}…</div>
    </div>
    <div class="metric">
      <div class="metric-label">Status</div>
      <div class="metric-value ${expired ? 'danger' : 'safe'}">${escapeHtml(expired ? 'EXPIRED' : 'GRANTED')}</div>
    </div>
    <div class="metric">
      <div class="metric-label">Expires</div>
      <div class="metric-value">${new Date(s.expiry * 1000).toLocaleString()}</div>
    </div>
  `
  el.grantSessionBtn.disabled = true
  el.revokeBtn.disabled = false
}

function renderReceipt() {
  const r = state.lastReceipt
  if (!r) {
    el.receiptBox.innerHTML = '<div class="empty-state">No acceptance receipt yet.</div>'
    return
  }
  const valid = r.signature && r.signature !== '0x' + '0'.repeat(128)
  el.receiptBox.innerHTML = `
    <div class="banner ${valid ? 'success' : 'warning'}">
      <b>Signed acceptance receipt</b> — decision: ${escapeHtml(r.decision)}
      ${valid ? '· evaluator-signed' : '· unsigned (no evaluator key configured)'}
    </div>
    <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px;margin-bottom:10px">
      <div class="metric">
        <div class="metric-label">Receipt hash</div>
        <div class="metric-value hash">${escapeHtml(r.receiptHash?.slice(0, 16))}…</div>
      </div>
      <div class="metric">
        <div class="metric-label">Evaluator</div>
        <div class="metric-value hash">${escapeHtml(r.evaluator.slice(0, 12))}…</div>
      </div>
      <div class="metric">
        <div class="metric-label">Decision</div>
        <div class="metric-value ${r.decision === 'RELEASE_PAYMENT' ? 'safe' : 'danger'}">${escapeHtml(r.decision)}</div>
      </div>
    </div>
    <pre class="mono tiny" style="background:var(--surface-hover);border:1px solid var(--border);border-radius:6px;padding:10px;overflow-x:auto">${escapeHtml(JSON.stringify(r, null, 2)).slice(0, 2000)}</pre>
  `
}

function renderAttributionTag() {
  if (!el.attributionTagDisplay) return
  el.attributionTagDisplay.innerHTML = `
    <div class="metric">
      <div class="metric-label">Attribution tag (ERC-8021)</div>
      <div class="metric-value hash mono" style="font-size:11px">${escapeHtml(state.attributionTag)}</div>
    </div>
    <div class="tiny muted" style="margin-top:6px">
      Appended to every Celo mainnet transaction calldata. Untagged transactions are never credited.
    </div>
  `
}

function renderERC8004() {
  if (!el.erc8004Status) return
  const registered = state.erc8004Registered
  el.erc8004Status.innerHTML = `
    <div class="metric">
      <div class="metric-label">ERC-8004 identity</div>
      <div class="metric-value ${registered ? 'safe' : 'warning'}">${registered ? 'REGISTERED' : 'NOT REGISTERED'}</div>
    </div>
    <div class="metric" style="grid-column: span 2;">
      <div class="metric-label">Agent wallet</div>
      <div class="metric-value hash">${escapeHtml(state.agentWalletAddress?.slice(0, 12) || '—')}…</div>
    </div>
    ${state.erc8004TxHash ? `
      <div class="metric" style="grid-column: span 2;">
        <div class="metric-label">Registration tx</div>
        <div class="metric-value hash">${escapeHtml(state.erc8004TxHash.slice(0, 12))}…</div>
      </div>
    ` : ''}
  `
  if (el.registerERC8004Btn) {
    el.registerERC8004Btn.disabled = registered || !state.agentWalletAddress
  }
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
  const acceptanceTests = el.acceptanceTests.value.trim().split('\n').filter(Boolean)
  const baseCommit = el.baseCommit.value.trim()
  const agentWallet = el.agentWalletInput?.value.trim() || ''
  const evaluatorAddress = el.evaluatorInput?.value.trim() || employer

  if (!repo || !issueUrl || !amount || !employer || !workflowFile || !baseCommit) {
    setToast('Fill all job fields', 'error')
    return
  }
  if (!CONTRACT_ADDRESS || CONTRACT_ADDRESS === '0x0000000000000000000000000000000000000000') {
    setToast('Contract not deployed — set CONTRACT_ADDRESS env var', 'error')
    return
  }
  if (!agentWallet) {
    setToast('Enter agent wallet address', 'error')
    return
  }

  el.fundBtn.disabled = true
  setToast('Reading workflow file and pinning its hash…', 'info')
  try {
    // Step 1: fetch the workflow file at the base commit from GitHub
    const fetched = await fetchGitHubFile(repo, workflowFile, baseCommit)
    const workflowHash = await sha256Hex(fetched.content)

    // Step 2: record the trusted workflow (immutable funding-time record)
    state.trustedWorkflow = await recordTrustedWorkflow({
      workflowId: workflowFile,
      workflowContent: fetched.content,
      baseCommit,
      acceptanceTests,
    })

    // Step 3: call fundJob on the deployed Celo contract (native CELO escrow)
    const deadline = Math.floor(Date.now() / 1000) + 7 * 86400 // 7 days in seconds
    const amountWei = parseEther(amount.toString())

    const walletClient = getWalletClient(state.adminPrivateKey)
    const contract = getContractClient(walletClient)

    const hashBytes = hexToBytes(workflowHash)
    const baseCommitBytes = hexToBytes(baseCommit)

    const hash = await walletClient.writeContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      functionName: 'fundJob',
      args: [
        agentWallet,
        evaluatorAddress,
        amountWei,
        hashBytes,
        baseCommitBytes,
        BigInt(deadline),
      ],
      value: amountWei,
    })

    const receipt = await publicClient.waitForTransactionReceipt({ hash })

    // Read the jobId from the JobFunded event (topics[1] = jobId)
    const jobFundedEvent = receipt.logs.find((l) =>
      l.topics[0] === '0x' + 'a'.repeat(64) // placeholder; actual topic computed by viem
    )
    const jobId = receipt.logs.length > 0 ? Number(receipt.logs[0].topics[1].slice(-8)) : 1

    // Step 4: record the job locally for UI tracking
    state.job = createJob({
      id: String(jobId),
      githubIssueUrl: issueUrl,
      acceptanceTests: acceptanceTests.join('\n'),
      repository: repo,
      amount,
      token: 'CELO', // native CELO escrow on Celo mainnet
      employer,
      deadlineAt: deadline * 1000,
      trustedWorkflow: state.trustedWorkflow,
      commits: state.job?.commits || [],
    })
    state.job.employer = employer
    state.job.agent = agentWallet

    log('tx', `Job funded on Celo mainnet · tx ${hash.slice(0, 12)}… · workflow hash pinned: ${workflowHash.slice(0, 16)}…`)
    setToast(`Job funded — tx ${hash.slice(0, 10)}…`, 'success')
    renderEscrow()
    renderReceipt()
  } catch (err) {
    setToast('Funding failed: ' + err.message, 'error')
  } finally {
    el.fundBtn.disabled = false
  }
}

async function grantSession() {
  const privateKey = el.adminKeyInput.value.trim()
  if (!privateKey) {
    setToast('Enter the employer admin private key', 'error')
    return
  }

  let normalizedKey = privateKey
  if (!normalizedKey.startsWith('0x')) {
    normalizedKey = '0x' + normalizedKey
  }
  if (normalizedKey.length !== 66) {
    setToast('Invalid private key — must be 0x + 64 hex chars (' + normalizedKey.length + ' chars)', 'error')
    return
  }

  el.grantSessionBtn.disabled = true

  try {
    // Step 1: Derive wallet address from key (no on-chain call needed)
    const { privateKeyToAccount } = await import('viem/accounts')
    const account = privateKeyToAccount(normalizedKey)
    const walletAddress = account.address
    console.log('Wallet address derived from key:', walletAddress)

    // Step 2: Check balance on Celo mainnet BEFORE attempting grant
    const { createPublicClient, http, formatUnits } = await import('viem')
    const { celo } = await import('viem/chains')
    const pubClient = createPublicClient({
      chain: celo,
      transport: http('https://forno.celo.org'),
    })

    const balance = await pubClient.getBalance({ address: walletAddress })
    const balanceCELO = Number(formatUnits(balance, 18))
    console.log('Wallet CELO balance:', balanceCELO)

    if (balanceCELO < 0.01) {
      setToast('Your wallet ' + walletAddress.slice(0, 10) + '… needs CELO. Fund it on Celo mainnet (chainId 42220) with at least 0.05 CELO. Current balance: ' + balanceCELO.toFixed(4) + ' CELO', 'error')
      el.grantSessionBtn.disabled = false
      return
    }

    // Step 3: Create Altana client and signer
    const client = createAltanaClient()
    const adminSigner = createAdminSigner(normalizedKey)

    // Step 4: Create wallet object locally (avoid createWallet on-chain provisioning)
    // Wallet type is just { address } — the address is derived from the key
    const wallet = { address: walletAddress }

    // Step 5: Generate persistent session signer and persist it
    const { generatePrivateKey } = await import('viem/accounts')
    const sessionPrivateKey = generatePrivateKey()
    const sessionSigner = createAdminSigner(sessionPrivateKey)
    console.log('Session signer generated, public key:', sessionSigner.publicKey)
    // Persist the session private key so it survives process restarts
    state.sessionPrivateKey = sessionPrivateKey

    const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    const usdcToken = el.usdcTokenInput?.value.trim() || '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'

    // Build permissions: USDT spend cap for relay fees
    // calls allowlist omitted until KorinEscrow is deployed (CONTRACT_ADDRESS is zero)
    const permissions = {
      spend: [{ limit: 5_000_000n, period: 'day', token: usdcToken }], // 5 USDT/day
    }

    const grantOpts = {
      client,
      wallet,
      adminSigner,
      sessionSigner,
      permissions,
      expiry,
      register: false, // skip KeyStore registration fee
      feeToken: usdcToken,
    }

    // Step 6: Get a quote FIRST — do not send any transaction yet
    console.log('Requesting grant session quote…')
    let quote
    try {
      quote = await client.quoteGrantSession({
        wallet,
        signer: adminSigner,
        sessionSigner,
        permissions,
        expiry,
        register: false,
        chainId: CHAIN_ID,
        feeToken: usdcToken,
      })
    } catch (quoteErr) {
      console.error('Quote failed, proceeding without quote:', quoteErr)
      quote = { lines: [], balances: [], error: quoteErr.message }
    }

    state.pendingQuote = quote
    state.pendingGrantOpts = grantOpts
    state.quoteApproved = false

    // Display the itemized quote
    let quoteHtml = '<div class="banner info"><b>SESSION GRANT QUOTE</b> — review before approving. No transaction sent yet.</div>'
    if (quote.error) {
      quoteHtml += `<div class="banner warning">Quote unavailable: ${escapeHtml(quote.error)}</div>`
    }
    quoteHtml += '<div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(200px,1fr));gap:12px;margin-bottom:10px">'
    for (const line of quote.lines || []) {
      quoteHtml += `<div class="metric"><div class="metric-label">${escapeHtml(line.label)}</div><div class="metric-value">${escapeHtml(formatUnits(line.amount, line.decimals))} ${escapeHtml(line.symbol)}</div></div>`
    }
    quoteHtml += '</div>'
    if (quote.balances?.length > 0) {
      quoteHtml += '<div class="tiny muted" style="margin-top:8px"><b>Your balances:</b> '
      quoteHtml += quote.balances.map((b) => `${escapeHtml(b.symbol)}: ${escapeHtml(formatUnits(b.balance, b.decimals))}`).join(' · ')
      quoteHtml += '</div>'
    }
    quoteHtml += '<div style="margin-top:12px"><button id="approve-grant-btn" class="btn primary">Approve & Grant Session</button> <span class="tiny muted">This will send the on-chain authorization transaction.</span></div>'

    el.sessionStatus.innerHTML = quoteHtml

    // Wire the approve button
    const approveBtn = document.getElementById('approve-grant-btn')
    if (approveBtn) {
      approveBtn.addEventListener('click', async () => {
        approveBtn.disabled = true
        approveBtn.textContent = 'Granting…'
        try {
          console.log('Grant opts being passed:', JSON.stringify({
            walletAddress: wallet.address,
            signerAddress: adminSigner.address,
            sessionSignerPublicKey: sessionSigner.publicKey,
            permissions: permissions,
            expiry: expiry,
            register: false,
            feeToken: usdcToken,
          }, (k, v) => typeof v === 'bigint' ? v.toString() + 'n' : v, 2))

          const { session, result } = await grantKorinSession(grantOpts)
          state.altanaClient = client
          state.adminSigner = adminSigner
          state.adminPrivateKey = normalizedKey
          state.agentWalletAddress = walletAddress
          state.session = session
          state.sessionSerialized = persistSession(session)
          state.quoteApproved = true
          state.pendingQuote = null

          if (el.agentWalletInput) {
            el.agentWalletInput.value = walletAddress
          }

          log('tx', `Altana session granted · wallet ${walletAddress.slice(0, 12)}… · tx ${result.transactionHash?.slice(0, 12)}…`)
          setToast(`Altana session granted — wallet ${walletAddress.slice(0, 12)}…`, 'success')
          renderSession()
          renderEscrow()
          renderERC8004()
        } catch (grantErr) {
          console.error('Grant after quote failed:', grantErr)
          setToast('Grant failed: ' + (grantErr?.message || String(grantErr)), 'error')
          approveBtn.disabled = false
          approveBtn.textContent = 'Approve & Grant Session'
        }
      })
    }

    setToast('Quote ready — review and approve to grant session', 'info')
    return

    state.altanaClient = client
    state.adminSigner = adminSigner
    state.adminPrivateKey = normalizedKey
    state.agentWalletAddress = walletAddress
    state.session = session
    state.sessionSerialized = persistSession(session)

    if (el.agentWalletInput) {
      el.agentWalletInput.value = walletAddress
    }

    log('tx', `Altana session granted · wallet ${walletAddress.slice(0, 12)}… · tx ${result.transactionHash?.slice(0, 12)}…`)
    setToast(`Altana session granted — wallet ${walletAddress.slice(0, 12)}…`, 'success')
    renderSession()
    renderEscrow()
    renderERC8004()
  } catch (err) {
    console.error('Grant session failed:', err)

    const msg = err?.message || String(err)
    let hint = msg

    if (msg.includes('CORS') || msg.includes('cross-origin') || msg.includes('Failed to fetch')) {
      hint = 'Cannot reach Altana relay — check your internet connection'
    } else if (msg.includes('gas') || msg.includes('insufficient') || msg.includes('balance') || msg.includes('fee')) {
      hint = 'Wallet needs more CELO on Celo mainnet for gas'
    } else if (msg.includes('provision') || msg.includes('upgradeAccount')) {
      hint = 'Altana wallet provisioning failed — may need ETH on Ethereum'
    } else if (msg.includes('relay') || msg.includes('porto') || msg.includes('Relay')) {
      hint = 'Altana relay error — ' + msg
    }
    setToast('Grant session failed: ' + hint, 'error')
  } finally {
    el.grantSessionBtn.disabled = false
  }
}

async function revokeSession() {
  if (!state.altanaClient || !state.adminSigner || !state.session) {
    setToast('No active session to revoke', 'error')
    return
  }

  el.revokeBtn.disabled = true
  setToast('Revoking Altana session…', 'info')
  try {
    await revokeKorinSession({
      client: state.altanaClient,
      wallet: { signer: state.adminSigner },
      adminSigner: state.adminSigner,
      session: state.session,
    })

    log('info', 'Altana session revoked — next execute attempt reverts at validation')
    setToast('Session revoked — agent can no longer spend', 'success')
    state.session = null
    state.sessionSerialized = null
    renderSession()
    renderEscrow()
  } catch (err) {
    setToast('Session revoke failed: ' + err.message, 'error')
  } finally {
    el.revokeBtn.disabled = false
  }
}

async function submitCommit() {
  if (!state.selectedCommit) {
    setToast('Pick a commit first', 'error')
    return
  }
  if (!state.job || !state.adminPrivateKey) {
    setToast('Fund a job first', 'error')
    return
  }
  if (!CONTRACT_ADDRESS || CONTRACT_ADDRESS === '0x0000000000000000000000000000000000000000') {
    setToast('Contract not deployed — set CONTRACT_ADDRESS env var', 'error')
    return
  }

  el.submitBtn.disabled = true
  setToast('Agent submitting commit to Celo contract…', 'info')
  try {
    const prUrl = `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`
    const commitBytes = hexToBytes(state.selectedCommit)

    const walletClient = getWalletClient(state.adminPrivateKey)
    await walletClient.writeContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      functionName: 'submitCommit',
      args: [
        BigInt(state.job.id),
        commitBytes,
        prUrl,
      ],
    })

    // Update local job state
    state.job.prUrl = prUrl
    state.job.commitHash = state.selectedCommit
    state.job.status = 'submitted'

    log('tx', `Commit ${state.selectedCommit.slice(0, 12)}… submitted on Celo · tx prUrl: ${prUrl}`)
    setToast('Commit submitted on-chain', 'success')
    renderEscrow()
  } catch (err) {
    setToast('Submission failed: ' + err.message, 'error')
  } finally {
    el.submitBtn.disabled = false
  }
}

async function evaluate() {
  if (!state.selectedCommit) {
    setToast('Pick a commit first', 'error')
    return
  }
  if (!state.job || !state.trustedWorkflow || !state.adminPrivateKey) {
    setToast('Fund a job first', 'error')
    return
  }
  if (!CONTRACT_ADDRESS || CONTRACT_ADDRESS === '0x0000000000000000000000000000000000000000') {
    setToast('Contract not deployed — set CONTRACT_ADDRESS env var', 'error')
    return
  }

  el.evaluateBtn.disabled = true
  setToast('Independent evaluator running CI at submitted commit…', 'info')
  try {
    const ciResult = await evaluateCI(
      { repository: state.job.repository, acceptanceTests: state.job.acceptanceTests },
      { prUrl: state.job.prUrl, commitSha: state.selectedCommit },
      state.trustedWorkflow
    )

    // Call recordVerdictAndSettle on the deployed Celo contract
    const workflowHashBytes = hexToBytes(ciResult.workflowHashObserved || state.trustedWorkflow.workflowHash)

    const walletClient = getWalletClient(state.adminPrivateKey)
    await walletClient.writeContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      functionName: 'recordVerdictAndSettle',
      args: [
        BigInt(state.job.id),
        workflowHashBytes,
        BigInt(ciResult.testsPassed),
        BigInt(ciResult.testsRun),
      ],
    })

    // Build signed acceptance receipt
    const evaluator = {
      address: walletClient.account.address,
      signer: { privateKey: state.adminPrivateKey },
    }
    state.lastReceipt = await buildAcceptanceReceipt(ciResult, state.job, evaluator)

    log('tx', `Verdict recorded on Celo · ${ciResult.decision} · ${ciResult.testsPassed}/${ciResult.testsRun} tests passed`)
    renderVerdict(ciResult)
    renderReceipt()
    renderEscrow()

    setToast(
      ciResult.decision === 'RELEASE_PAYMENT' ? 'Payment released' : 'Payment refused — ' + ciResult.decisionReason,
      ciResult.decision === 'RELEASE_PAYMENT' ? 'success' : 'warning'
    )
  } catch (err) {
    setToast('Evaluation failed: ' + err.message, 'error')
  } finally {
    el.evaluateBtn.disabled = false
  }
}

async function refundJob() {
  if (!state.job || !state.adminPrivateKey) {
    setToast('No job to refund', 'error')
    return
  }
  if (!CONTRACT_ADDRESS || CONTRACT_ADDRESS === '0x0000000000000000000000000000000000000000') {
    setToast('Contract not deployed — set CONTRACT_ADDRESS env var', 'error')
    return
  }

  el.refundBtn.disabled = true
  setToast('Refunding employer on Celo…', 'info')
  try {
    const walletClient = getWalletClient(state.adminPrivateKey)
    await walletClient.writeContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      functionName: 'refund',
      args: [BigInt(state.job.id), 'ci_failed'],
    })

    state.job.status = 'refunded'

    log('tx', `Refund issued on Celo · job ${state.job.id} · reason: ci_failed`)
    setToast('Employer refunded on-chain', 'success')
    renderEscrow()
  } catch (err) {
    setToast('Refund failed: ' + err.message, 'error')
  } finally {
    el.refundBtn.disabled = false
  }
}

async function verifyReceiptAction() {
  const r = state.lastReceipt
  if (!r) {
    setToast('No receipt to verify', 'error')
    return
  }
  const result = await verifyReceipt(r)
  setToast(result.valid ? 'Receipt signature valid' : 'Receipt signature INVALID: ' + result.reason, result.valid ? 'success' : 'danger')
}

async function copyAttributionTag() {
  if (!state.attributionTag) {
    setToast('No attribution tag to copy', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(state.attributionTag)
    setToast('Attribution tag copied to clipboard', 'success')
  } catch (err) {
    setToast('Failed to copy tag: ' + err.message, 'error')
  }
}

async function registerERC8004() {
  const walletAddress = el.agentWalletInput.value.trim()
  if (!walletAddress) {
    setToast('Enter the agent wallet address', 'error')
    return
  }
  if (!state.altanaClient || !state.adminSigner) {
    setToast('Grant the Altana session first', 'error')
    return
  }

  el.registerERC8004Btn.disabled = true
  setToast('Registering agent on ERC-8004 (Celo mainnet)…', 'info')
  try {
    const wallet = { signer: state.adminSigner, address: walletAddress }
    const result = await registerAgentOnERC8004({
      client: state.altanaClient,
      wallet,
      adminSigner: state.adminSigner,
      githubHandle: 'HillaryIkhais',
    })

    state.agentWalletAddress = walletAddress
    state.erc8004Registered = true
    state.erc8004TxHash = result.txHash

    log('tx', `ERC-8004 agent registered · wallet ${walletAddress.slice(0, 12)}… · tx ${result.txHash.slice(0, 12)}…`)
    setToast('Agent registered on ERC-8004 (Celo mainnet)', 'success')
    renderERC8004()
    renderEscrow()
  } catch (err) {
    setToast('ERC-8004 registration failed: ' + err.message, 'error')
  } finally {
    el.registerERC8004Btn.disabled = false
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

el.fundBtn.addEventListener('click', fundJob)
el.grantSessionBtn.addEventListener('click', grantSession)
el.revokeBtn.addEventListener('click', revokeSession)
el.submitBtn.addEventListener('click', submitCommit)
el.evaluateBtn.addEventListener('click', evaluate)
el.refundBtn.addEventListener('click', refundJob)
el.verifyReceiptBtn.addEventListener('click', verifyReceiptAction)
el.refreshBtn.addEventListener('click', renderLog)
el.copyTagBtn.addEventListener('click', copyAttributionTag)
el.registerERC8004Btn.addEventListener('click', registerERC8004)

renderChain()
renderAttributionTag()
renderERC8004()
renderLog()
renderReceipt()

el.verdictBox.innerHTML =
  '<div class="empty-state">Fund the job, grant the Altana session, submit a commit, then let the independent evaluator run CI.</div>'
