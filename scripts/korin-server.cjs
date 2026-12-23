#!/usr/bin/env node
/**
 * korin-server.cjs — KORIN's local stack for the demo and the video.
 *
 * Three real things live here:
 *
 *  1. A REAL CI runner. It checks out a specific commit of the fixture
 *     repository into a throwaway git worktree and executes the repository's
 *     own acceptance tests with `node --test`. The pass/fail counts are
 *     whatever the tests actually produced.
 *
 *  2. A REAL hash. The acceptance workflow file is read out of that same
 *     commit and hashed with SHA-256. That hash is what the escrow contract
 *     compares against the hash the employer pinned at funding time.
 *
 *  3. A REAL escrow. KorinEscrow.sol is deployed to a local Hardhat chain.
 *     Funding, submission and release are signed transactions with real
 *     hashes and real revert reasons.
 *
 * The browser holds no keys and simulates nothing.
 */

const { spawn, execFileSync } = require('node:child_process')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')

const ROOT = path.resolve(__dirname, '..')
const REPO = path.join(ROOT, 'demo', 'repo')
const RPC_URL = 'http://127.0.0.1:8546'
const PORT = Number(process.env.DEMO_PORT || 5181)
const UI_FILE = path.join(ROOT, 'index.html')

const ACCOUNTS = {
  employer: { index: 0, label: 'Employer (maintainer)' },
  agent: { index: 1, label: 'Coding agent' },
  evaluator: { index: 2, label: 'Independent CI evaluator' },
}

// 0.05 ETH on the local Hardhat chain. A real, visible escrow balance, not a
// symbolic dust amount: the release is checkable against the account balances.
const JOB_AMOUNT = 50000000000000000n

const state = {
  node: null,
  provider: null,
  signers: {},
  addresses: {},
  escrow: null,
  jobId: 0,
  pinned: null, // { workflowHash, baseCommit, workflowId }
  settlementTxHash: null,
  // The signed acceptance receipt for the current job (set on RELEASE by the
  // evaluator key). The server owns it — it is the signer — and readState
  // serves it to the UI, so a page reload still shows a verifiable receipt.
  signedReceipt: null,
  log: [],
  chainInfo: null,
}

function log(line, kind = 'info') {
  const entry = { at: new Date().toISOString(), kind, line }
  state.log.push(entry)
  console.log(`[korin-demo] ${line}`)
  return entry
}

// ---------------------------------------------------------------------------
// Git helpers — the repository is real, so these are real git operations
// ---------------------------------------------------------------------------

function git(args, cwd = REPO) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/**
 * Read a file out of a commit WITHOUT trimming. The exact bytes matter:
 * the pinned hash and the observed hash must be computed over the same
 * byte string, including the trailing newline.
 */
function gitRaw(args, cwd = REPO) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function listCommits() {
  const raw = git([
    'log',
    '--reverse',
    '--format=%H%x1f%s%x1f%aI%x1f',
  ])
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject, date] = line.split('\x1f')
      return { sha, subject, date, short: sha.slice(0, 12) }
    })
}

function readFileAtCommit(commit, filePath) {
  return gitRaw(['show', `${commit}:${filePath}`])
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * A git commit id is 20 bytes (SHA-1). Solidity wants a 32-byte word, so
 * the commit id is left-padded with zero bytes. This is a lossless,
 * reversible encoding — the 40 hex characters are preserved exactly.
 */
function shaToBytes32(sha) {
  const hex = String(sha).replace(/^0x/, '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(hex)) {
    throw new Error(`not a git sha: ${sha}`)
  }
  return '0x' + hex.padStart(64, '0')
}

/** Recover the 40-hex git sha from the 32-byte word the contract stores. */
function bytes32ToSha(hex) {
  const clean = String(hex).replace(/^0x/, '').toLowerCase()
  return clean.replace(/^0+/, '').padStart(40, '0')
}

/** A bare 64-hex digest -> the 0x-prefixed bytes32 word ethers wants. */
function toBytes32(hex) {
  const clean = String(hex).replace(/^0x/, '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`not a sha-256 digest: ${hex}`)
  }
  return '0x' + clean
}

/**
 * Run the repository's real acceptance tests at a specific commit —
 * INSIDE the locked-down Docker sandbox (src/ci-runner.js).
 *
 * SECURITY: submitted repository code never executes on this host. The
 * worktree is mounted read-only into a container with --network=none,
 * read-only rootfs and memory/CPU/pids caps. If the sandbox cannot start,
 * evaluation fails closed — there is no `shell: true` host fallback.
 *
 * @param {string} commit — 40-hex commit sha
 * @param {string[]} testPaths — repo-relative pinned acceptance test files
 */
async function runTestsAtCommit(commit, testPaths) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'korin-ci-'))
  let stdout = ''
  let passed = 0
  let failed = 0
  const tests = []

  const failAll = (reason) => ({
    tests: (testPaths || []).map((p) => ({ name: p, passed: false, error: reason })),
    testsRun: (testPaths || []).length,
    testsPassed: 0,
    testsFailed: (testPaths || []).length,
    log: `SANDBOX REFUSED — ${reason}`,
    stderr: reason,
    sandboxed: false,
  })

  try {
    git(['worktree', 'add', '--detach', '-q', worktree, commit])

    const existing = (testPaths || []).filter((p) => fs.existsSync(path.join(worktree, p)))
    if (existing.length === 0) {
      return failAll('pinned acceptance test files not found at this commit')
    }

    const { runTestsInSandbox } = await import(
      pathToFileURL(path.join(ROOT, 'src', 'ci-runner.js')).href
    )
    const sandbox = await runTestsInSandbox(worktree, existing)
    stdout = sandbox.output

    // Parse the TAP output for real per-test results.
    for (const line of stdout.split('\n')) {
      const ok = line.match(/^ok\s+\d+\s+-\s+(.+)$/)
      const notOk = line.match(/^not ok\s+\d+\s+-\s+(.+)$/)
      if (ok) {
        passed++
        tests.push({ name: ok[1].trim(), passed: true })
      } else if (notOk) {
        failed++
        tests.push({ name: notOk[1].trim(), passed: false })
      }
    }

    if (passed + failed === 0) {
      // No TAP at all — infrastructure problem, never a silent pass.
      return failAll('sandbox produced no TAP output')
    }
  } catch (err) {
    return failAll(String(err.message || err))
  } finally {
    try {
      git(['worktree', 'remove', '--force', worktree])
    } catch {
      try { fs.rmSync(worktree, { recursive: true, force: true }) } catch {}
    }
    try { fs.rmSync(path.join(worktree, '.git'), { force: true }) } catch {}
  }

  return {
    tests,
    testsRun: passed + failed,
    testsPassed: passed,
    testsFailed: failed,
    log: stdout.split('\n').slice(0, 60).join('\n'),
    stderr: '',
    sandboxed: true,
  }
}

// ---------------------------------------------------------------------------
// Acceptance baseline — workflow + test bundle pinned at funding time
// ---------------------------------------------------------------------------

/** Pinned acceptance test files at a commit (repo-relative paths). */
function listTestFilesAtCommit(commit) {
  const out = git(['ls-tree', '-r', '--name-only', commit, 'tests'])
  return out.split('\n').filter((p) => p.endsWith('.js') || p.endsWith('.mjs'))
}

/**
 * Read the acceptance baseline (workflow + test bundle) out of a commit.
 * A file missing at that commit reads as [FILE NOT FOUND] — a deletion can
 * never silently match the pinned baseline.
 */
function readBaseline(workflowPath, testPaths, commit) {
  const files = [{ path: workflowPath, content: readFileAtCommit(commit, workflowPath) }]
  for (const p of testPaths) {
    let content
    try {
      content = readFileAtCommit(commit, p)
    } catch {
      content = '[FILE NOT FOUND]'
    }
    files.push({ path: p, content })
  }
  return files
}

/**
 * SHA-256 over the canonical "path\ncontent" bundle joined by \n---\n —
 * the exact same scheme the hosted verifier (src/ci-verifier.js) uses.
 */
function baselineHashOf(files) {
  return sha256(files.map((f) => `${f.path}\n${f.content}`).join('\n---\n'))
}

// ---------------------------------------------------------------------------
// Local chain
// ---------------------------------------------------------------------------

function startNode() {
  return new Promise((resolve, reject) => {
    log('starting local Hardhat node on 127.0.0.1:8546 …')
    const child = spawn(
      'npx',
      ['hardhat', 'node', '--hostname', '127.0.0.1', '--port', '8546'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let settled = false
    const onData = (buf) => {
      if (!settled && /Started HTTP and WebSocket JSON-RPC server/.test(buf.toString())) {
        settled = true
        log('local node is up')
        resolve(child)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code) => {
      if (!settled) {
        settled = true
        reject(new Error(`hardhat node exited early with code ${code}`))
      }
    })
    setTimeout(() => {
      if (!settled) {
        settled = true
        log('node start timed out — verifying by RPC')
        resolve(child)
      }
    }, 20000)
  })
}

async function connectProvider() {
  // NOTE: we deliberately use the plain JSON-RPC provider (not hardhat-ethers'
  // `ethers.getSigners()`), because hardhat-ethers binds to the IN-PROCESS
  // hardhat network. That would put the contracts on a different chain from
  // the one the RPC endpoint exposes. Everything — deployment, funding,
  // settlement and every block number shown in the UI — happens on the
  // single chain at RPC_URL.
  const { ethers } = require('ethers')
  const provider = new ethers.JsonRpcProvider(RPC_URL)
  const network = await provider.getNetwork()
  state.chainInfo = {
    chainId: Number(network.chainId),
    name: 'Hardhat local chain',
    rpcUrl: RPC_URL,
  }
  return provider
}

/** Read a compiled artifact straight off disk so the factory binds to RPC_URL. */
function loadArtifact(contractName) {
  const file = path.join(
    ROOT,
    'artifacts',
    'contracts',
    `${contractName}.sol`,
    `${contractName}.json`
  )
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

async function deployEscrow() {
  const { ethers } = require('ethers')
  // Hardhat Network unlocks its default accounts, so the JSON-RPC signer
  // can send transactions directly.
  for (const [key, cfg] of Object.entries(ACCOUNTS)) {
    state.signers[key] = await state.provider.getSigner(cfg.index)
    state.addresses[key] = await state.signers[key].getAddress()
  }

  const artifact = loadArtifact('KorinEscrow')
  const factory = new ethers.ContractFactory(
    artifact.abi,
    artifact.bytecode,
    state.signers.employer
  )
  state.escrow = await factory.deploy()
  await state.escrow.waitForDeployment()

  const evaluator = state.addresses.evaluator
  await (await state.escrow.connect(state.signers.employer).registerEvaluator(evaluator)).wait()
  log(`KorinEscrow deployed at ${await state.escrow.getAddress()}`)
  log(`independent CI evaluator registered: ${evaluator}`)
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GitHub-native verification — baseline and PR head come from GitHub
// ---------------------------------------------------------------------------

/** Fetch the acceptance baseline (workflow + pinned tests) from GitHub at a ref. */
async function fetchGitHubBaseline(repo, workflowPath, testPaths, ref) {
  const { fetchGitHubFile } = await import(
    pathToFileURL(path.join(ROOT, 'src', 'ci-verifier.js')).href
  )
  // Fetch in parallel: each file is an independent contents call, so one slow
  // round-trip must not serialise the whole baseline read (a sequential read
  // of six files has been observed to take 25s+ when GitHub stalls).
  // Semantics are preserved exactly: a missing workflow file throws (funding
  // refuses), a missing test file reads as [FILE NOT FOUND], and the file
  // order — which the baseline hash depends on — is unchanged.
  const [workflowContent, ...testContents] = await Promise.all([
    fetchGitHubFile(repo, workflowPath, ref).then((f) => f.content),
    ...testPaths.map((p) =>
      fetchGitHubFile(repo, p, ref)
        .then((f) => f.content)
        .catch(() => '[FILE NOT FOUND]')
    ),
  ])
  return [
    { path: workflowPath, content: workflowContent },
    ...testPaths.map((p, i) => ({ path: p, content: testContents[i] })),
  ]
}

const GITHUB_SHA_RE = /^[0-9a-f]{40}$/
const GITHUB_REPO_RE = /^[\w.-]+\/[\w.-]+$/
const PR_URL_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/

async function githubApi(urlPath, token) {
  const res = await fetch(`https://api.github.com${urlPath}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${urlPath}`)
  return res.json()
}

// ---------------------------------------------------------------------------
// Signed acceptance receipts — the same scheme as the hosted stack
// ---------------------------------------------------------------------------

/**
 * The local demo chain is Hardhat's dev chain: the public test mnemonic, no
 * real value anywhere. Deriving the evaluator's key from that same mnemonic
 * lets the demo issue a REAL ECDSA-signed acceptance receipt through the
 * shared signing code (src/ci-verifier.js) the hosted stack uses — so the
 * "Verify receipt signature" button verifies something genuine locally too.
 *
 * Fails loudly if the derived key is not the registered evaluator address:
 * a receipt must never be signed by a key the contract does not know.
 */
function localEvaluatorKey() {
  const { ethers } = require('ethers')
  const phrase =
    process.env.DEMO_MNEMONIC || 'test test test test test test test test test test test junk'
  const account = ethers.HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/2")
  const registered = String(state.addresses.evaluator || '').toLowerCase()
  if (account.address.toLowerCase() !== registered) {
    throw new Error(
      `local evaluator key mismatch: derived ${account.address}, registered ${state.addresses.evaluator}`
    )
  }
  return account.privateKey
}

/**
 * Build the signed acceptance receipt for a RELEASE verdict, reusing the
 * hosted signing path so both stacks produce receipts that verify against
 * the evaluator address.
 *
 * @param {Object} ciResult — the fields the receipt binds (commit, hashes, tests)
 * @param {Object} job — { repository, githubIssueUrl, amount }
 * @returns {Promise<Object>} the signed receipt (payload + signature + hash)
 */
async function buildLocalReceipt(ciResult, job) {
  const { buildAcceptanceReceipt } = await import(
    pathToFileURL(path.join(ROOT, 'src', 'ci-verifier.js')).href
  )
  return buildAcceptanceReceipt(ciResult, job, {
    address: state.addresses.evaluator,
    signer: { privateKey: localEvaluatorKey() },
  })
}

const ACTIONS = {
  /**
   * Fund the job. The employer pins the acceptance workflow hash of the
   * BASE commit. That hash goes onchain; the agent can never change it.
   */
  async fundJob() {
    const { ethers } = require('ethers')
    const commits = listCommits()
    const base = commits[0]
    const workflowPath = '.github/workflows/acceptance.yml'

    // BASELINE PROVENANCE: the trusted baseline is read out of the base
    // commit itself — workflow AND the full acceptance test bundle. Nothing
    // comes from the request body, so neither party can choose what
    // "passing" means after the money is locked.
    const testPaths = listTestFilesAtCommit(base.sha)
    if (testPaths.length === 0) {
      throw new Error('no acceptance test files at base commit — refusing to fund')
    }
    const baselineFiles = readBaseline(workflowPath, testPaths, base.sha)
    const workflowHash = baselineHashOf(baselineFiles)

    const tx = await state.escrow.connect(state.signers.employer).fundJob(
      state.addresses.agent,
      state.addresses.evaluator,
      JOB_AMOUNT,
      toBytes32(workflowHash),
      shaToBytes32(base.sha),
      0,
      { value: JOB_AMOUNT }
    )
    const receipt = await tx.wait()
    state.jobId = Number(await state.escrow.nextJobId()) - 1
    // A new mandate starts with no settlement: without this the previous
    // job's tx hash would be reported as THIS job's receipt hash.
    state.settlementTxHash = null
    // A new mandate also invalidates the previous job's signed receipt.
    state.signedReceipt = null
    state.pinned = {
      workflowHash, // combined baseline hash: workflow + test bundle
      workflowOnlyHash: sha256(baselineFiles[0].content),
      testsHash: baselineHashOf(baselineFiles.slice(1)),
      baselineHash: workflowHash,
      baseCommit: base.sha,
      workflowId: workflowPath,
      testPaths,
      acceptanceTests: testPaths.join('\n'),
      baseSubject: base.subject,
      createdAt: Date.now(),
    }

    log(
      `funded job #${state.jobId} — pinned baseline ${workflowHash.slice(0, 16)}… ` +
        `(workflow + ${testPaths.length} test file${testPaths.length === 1 ? '' : 's'}) @ ${base.sha.slice(0, 12)}`,
      'tx'
    )
    return {
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      jobId: state.jobId,
      workflowHash,
      baselineHash: workflowHash,
      testPaths,
      baseCommit: base.sha,
      workflowId: workflowPath,
    }
  },

  /**
   * Fund a job whose baseline is pinned from GITHUB (repo + baseCommit),
   * not from the local fixture: workflow AND acceptance test bundle fetched
   * server-side at baseCommit. Nothing comes from the request body.
   */
  async fundJobGitHub({ repo, workflowFile, acceptanceTests, baseCommit }) {
    const { ethers } = require('ethers')
    if (typeof repo !== 'string' || !GITHUB_REPO_RE.test(repo)) {
      throw new Error('repo must be "owner/name"')
    }
    if (typeof baseCommit !== 'string' || !GITHUB_SHA_RE.test(baseCommit)) {
      throw new Error('baseCommit must be a 40-char commit SHA')
    }
    const workflowPath = typeof workflowFile === 'string' && workflowFile ? workflowFile : '.github/workflows/acceptance.yml'
    const testPaths = Array.isArray(acceptanceTests) ? acceptanceTests : []
    if (testPaths.length === 0 || testPaths.some((p) => typeof p !== 'string' || !p || p.includes('..'))) {
      throw new Error('acceptanceTests must list at least one test file path')
    }

    const baselineFiles = await fetchGitHubBaseline(repo, workflowPath, testPaths, baseCommit)
    if (baselineFiles.slice(1).some((f) => f.content === '[FILE NOT FOUND]')) {
      throw new Error('pinned acceptance test file missing at baseCommit — refusing to fund')
    }
    const baselineHash = baselineHashOf(baselineFiles)

    const tx = await state.escrow.connect(state.signers.employer).fundJob(
      state.addresses.agent,
      state.addresses.evaluator,
      JOB_AMOUNT,
      toBytes32(baselineHash),
      shaToBytes32(baseCommit),
      0,
      { value: JOB_AMOUNT }
    )
    const receipt = await tx.wait()
    state.jobId = Number(await state.escrow.nextJobId()) - 1
    // New mandate → no settlement yet (see fundJob): never report the
    // previous job's settlement hash as this job's receipt.
    state.settlementTxHash = null
    // A new mandate also invalidates the previous job's signed receipt.
    state.signedReceipt = null
    state.pinnedGitHub = {
      repo,
      workflowId: workflowPath,
      testPaths,
      baseCommit,
      baselineHash,
      workflowOnlyHash: sha256(baselineFiles[0].content),
      testsHash: baselineHashOf(baselineFiles.slice(1)),
      createdAt: Date.now(),
    }
    // Keep the fixture pin in sync so the UI's pinned-hash display is truthful.
    state.pinned = {
      workflowHash: baselineHash,
      workflowOnlyHash: state.pinnedGitHub.workflowOnlyHash,
      testsHash: state.pinnedGitHub.testsHash,
      baselineHash,
      baseCommit,
      workflowId: workflowPath,
      testPaths,
      acceptanceTests: testPaths.join('\n'),
      baseSubject: `github:${repo}@${baseCommit.slice(0, 12)}`,
      createdAt: Date.now(),
    }

    log(
      `funded job #${state.jobId} from GitHub — baseline ${baselineHash.slice(0, 16)}… ` +
        `(workflow + ${testPaths.length} test files) @ ${repo}@${baseCommit.slice(0, 12)}`,
      'tx'
    )
    return {
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      jobId: state.jobId,
      baselineHash,
      repo,
      baseCommit,
      testPaths,
    }
  },

  /** The agent submits a commit. */
  async submitCommit({ commitSha, prUrl }) {
    const { ethers } = require('ethers')
    const tx = await state.escrow.connect(state.signers.agent).submitCommit(
      state.jobId,
      shaToBytes32(commitSha),
      // Never fabricate a pull-request link: the funded issue URL is the
      // honest reference until a real PR exists for this submission.
      prUrl || 'https://github.com/HillaryIkhais/Korin/issues/1'
    )
    const receipt = await tx.wait()
    log(`agent submitted commit ${commitSha.slice(0, 12)}…`, 'tx')
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber, commitSha }
  },

  /**
   * The independent evaluator runs the real CI and reports the verdict.
   * The escrow decides whether money moves.
   */
  async evaluate({ commitSha }) {
    const { ethers } = require('ethers')
    if (!state.pinned) throw new Error('no baseline pinned — fund a job first')

    const commits = listCommits()
    const commit = commits.find((c) => c.sha === commitSha) || commits[commits.length - 1]

    const workflowPath = state.pinned.workflowId
    const testPaths = state.pinned.testPaths

    // Observe the baseline AT THE SUBMITTED COMMIT with the same scheme the
    // funding used: workflow + pinned test bundle. Any change — a weakened
    // assertion, a deleted test file, an edited workflow — changes this hash.
    const observedFiles = readBaseline(workflowPath, testPaths, commit.sha)
    const workflowHashObserved = baselineHashOf(observedFiles)
    const workflowOnlyObserved = sha256(observedFiles[0].content)
    const testsObserved = baselineHashOf(observedFiles.slice(1))
    const workflowTampered = workflowHashObserved !== state.pinned.workflowHash
    const workflowOnlyTampered = workflowOnlyObserved !== state.pinned.workflowOnlyHash
    const testsTampered = testsObserved !== state.pinned.testsHash

    log(`evaluator running real acceptance tests at ${commit.sha.slice(0, 12)}… (sandbox)`, 'info')
    const ci = await runTestsAtCommit(commit.sha, testPaths)
    log(
      `CI finished: ${ci.testsPassed}/${ci.testsRun} acceptance tests passed — ` +
        `baseline ${workflowHashObserved.slice(0, 16)}… ${workflowTampered ? 'MISMATCH' : 'matches pin'}`,
      'info'
    )

    let settlement = null
    const contract = state.escrow.connect(state.signers.evaluator)
    const args = [
      state.jobId,
      toBytes32(workflowHashObserved),
      BigInt(ci.testsPassed),
      BigInt(ci.testsRun),
    ]

    // 1. Simulate first so we can surface the exact Solidity reason.
    let simulatedReason = null
    try {
      await contract.recordVerdictAndSettle.staticCall(...args)
    } catch (err) {
      simulatedReason = extractRevertReason(err)
    }

    if (simulatedReason) {
      // 2. The refusal must be enforced ONCHAIN, not merely reported by our
      //    UI. So we still send the transaction and let the chain reject it.
      let mined = false
      try {
        const tx = await contract.recordVerdictAndSettle(...args, { gasLimit: 500000n })
        await tx.wait()
        mined = true
      } catch {
        // Expected: the transaction reverted on the chain.
      }
      settlement = {
        ok: false,
        error: simulatedReason,
        onchainReverted: !mined,
      }
      // The contract's require() carries one coarse string for any baseline
      // mismatch. Say on the log WHICH part actually changed, so a reader
      // never believes the workflow was edited when only a test was.
      const cause = workflowOnlyTampered
        ? 'acceptance workflow modified'
        : testsTampered
          ? 'acceptance test file modified'
          : 'baseline matches; tests failed'
      log(`PAYMENT REFUSED — ${simulatedReason} [cause: ${cause}]`, 'revert')
    } else {
      const tx = await contract.recordVerdictAndSettle(...args)
      const receipt = await tx.wait()
      settlement = { ok: true, txHash: receipt.hash, blockNumber: receipt.blockNumber }
      state.settlementTxHash = receipt.hash
      log(`PAYMENT RELEASED — tx ${receipt.hash}`, 'tx')
    }

    const decisionReason = settlement?.ok
      ? `Baseline matches the pinned hash and all ${ci.testsRun} acceptance tests passed at ${commit.sha.slice(0, 12)}.`
      : workflowOnlyTampered
        ? 'Acceptance workflow was modified after funding; payment refused.'
        : testsTampered
          ? 'Acceptance test file was modified after funding (weakened or deleted); payment refused.'
          : `Acceptance tests did not pass (${ci.testsPassed}/${ci.testsRun}); payment refused.`

    // A RELEASE gets a signed acceptance receipt. The signature comes from the
    // local demo chain's evaluator key (localEvaluatorKey) and is checked
    // against the registered evaluator address before anything is signed.
    let signedReceipt = null
    if (settlement?.ok) {
      signedReceipt = await buildLocalReceipt(
        {
          baseCommit: state.pinned.baseCommit,
          commitHash: commit.sha,
          prUrl: null,
          workflowHashPinned: state.pinned.workflowHash,
          workflowHashObserved,
          workflowTampered,
          testsRun: ci.testsRun,
          testsPassed: ci.testsPassed,
          testsFailed: ci.testsFailed,
          failures: (ci.tests || [])
            .filter((t) => !t.passed)
            .map((t) => ({ name: t.name, error: t.error || null })),
          ciLogUrl: null,
          decision: 'RELEASE_PAYMENT',
          decisionReason,
          evaluatedAt: Date.now(),
        },
        {
          repository: state.pinnedGitHub?.repo || 'HillaryIkhais/Korin',
          githubIssueUrl: 'https://github.com/HillaryIkhais/Korin/issues/1',
          amount: Number(JOB_AMOUNT),
        }
      )
      state.signedReceipt = signedReceipt
    }

    return {
      commitSha: commit.sha,
      commitSubject: commit.subject,
      workflowHashObserved,
      baselineHashObserved: workflowHashObserved,
      pinnedWorkflowHash: state.pinned ? state.pinned.workflowHash : null,
      workflowTampered,
      workflowOnlyTampered,
      testsTampered,
      sandboxed: ci.sandboxed !== false,
      tests: ci.tests,
      testsRun: ci.testsRun,
      testsPassed: ci.testsPassed,
      testsFailed: ci.testsFailed,
      ciLog: ci.log,
      settlement,
      // The UI reads these names.
      workflowHashPinned: state.pinned ? state.pinned.workflowHash : null,
      commitHash: commit.sha,
      verdict: settlement?.ok ? 'RELEASE_PAYMENT' : 'REFUSE_PAYMENT',
      decisionReason,
      // A RELEASE carries a real, signed acceptance receipt — the same object
      // the hosted stack issues, so "Verify receipt signature" verifies a
      // genuine ECDSA signature from the registered evaluator.
      receipt: signedReceipt,
    }
  },

  /**
   * Verify a real GitHub pull request against the funded GitHub baseline:
   * observe workflow + test bundle at the PR head, run the pinned tests in
   * the Docker sandbox, settle on-chain, and post the verdict onto the PR
   * (commit status now; App check-run when configured).
   */
  async verifyPr({ prUrl }) {
    const { ethers } = require('ethers')
    if (!state.pinnedGitHub) throw new Error('fund a GitHub baseline first (fundJobGitHub)')
    const match = typeof prUrl === 'string' ? PR_URL_RE.exec(prUrl) : null
    if (!match) throw new Error('prUrl must be https://github.com/owner/name/pull/N')
    const repo = `${match[1]}/${match[2]}`
    const prNumber = Number(match[3])
    if (repo !== state.pinnedGitHub.repo) {
      throw new Error(`PR is on ${repo} but the job pinned ${state.pinnedGitHub.repo}`)
    }

    const checks = await import(pathToFileURL(path.join(ROOT, 'src', 'github-checks.js')).href)
    const { encodeRepoSlug } = await import(pathToFileURL(path.join(ROOT, 'src', 'ci-verifier.js')).href)
    const token = checks.resolveGithubToken()
    const pr = await githubApi(`/repos/${encodeRepoSlug(repo)}/pulls/${prNumber}`, token)
    const headSha = pr.head && pr.head.sha
    if (typeof headSha !== 'string' || !GITHUB_SHA_RE.test(headSha)) {
      throw new Error('could not resolve a 40-char head SHA for this PR')
    }

    log(`verifying PR #${prNumber} — head ${headSha.slice(0, 12)}… “${String(pr.title).slice(0, 60)}”`, 'info')

    // 1. Observe the baseline AT THE PR HEAD with the funding-time scheme.
    const observed = await fetchGitHubBaseline(
      repo,
      state.pinnedGitHub.workflowId,
      state.pinnedGitHub.testPaths,
      headSha
    )
    const observedHash = baselineHashOf(observed)
    const workflowOnlyObserved = sha256(observed[0].content)
    const testsObserved = baselineHashOf(observed.slice(1))
    const workflowTampered = observedHash !== state.pinnedGitHub.baselineHash
    const workflowOnlyTampered = workflowOnlyObserved !== state.pinnedGitHub.workflowOnlyHash
    const testsTampered = testsObserved !== state.pinnedGitHub.testsHash

    // 2. Run the pinned tests in the Docker sandbox (clone + checkout + run).
    const { runAcceptanceTests } = await import(
      pathToFileURL(path.join(ROOT, 'src', 'ci-runner.js')).href
    )
    let ci
    try {
      ci = await runAcceptanceTests(
        `https://github.com/${repo}.git`,
        headSha,
        state.pinnedGitHub.testPaths
      )
    } catch (err) {
      // Fail closed: sandbox/validation errors never become a pass.
      ci = {
        passed: false,
        testsRun: 0,
        testsPassed: 0,
        testsFailed: state.pinnedGitHub.testPaths.length,
        results: [],
        log: `SANDBOX REFUSED — ${err.message}`,
        sandboxed: false,
      }
    }

    const passed = !workflowTampered && Boolean(ci.passed) && ci.testsRun > 0
    const decisionReason = passed
      ? `Baseline matches the pinned hash and all ${ci.testsRun} acceptance tests passed at ${headSha.slice(0, 12)}.`
      : workflowOnlyTampered
        ? 'Acceptance workflow was modified after funding; payment refused.'
        : testsTampered
          ? 'Acceptance test file was modified after funding (weakened or deleted); payment refused.'
          : `Acceptance tests did not pass (${ci.testsPassed}/${ci.testsRun}); payment refused.`

    // 3. On-chain: submit the PR head as the agent's work, then settle.
    let settlement = null
    let submitted = false
    if (state.jobId) {
      const job = await state.escrow.getJob(state.jobId)
      const status = Number(job.status)
      if (status === 0) {
        const stx = await state.escrow.connect(state.signers.agent).submitCommit(
          state.jobId,
          shaToBytes32(headSha),
          pr.html_url
        )
        await stx.wait()
        submitted = true
        log(`agent submitted PR #${prNumber} head ${headSha.slice(0, 12)}…`, 'tx')
      }
      if (status === 0 || status === 1) {
        const contract = state.escrow.connect(state.signers.evaluator)
        const args = [state.jobId, toBytes32(observedHash), BigInt(ci.testsPassed), BigInt(ci.testsRun)]
        let simulatedReason = null
        try {
          await contract.recordVerdictAndSettle.staticCall(...args)
        } catch (err) {
          simulatedReason = extractRevertReason(err)
        }
        if (simulatedReason) {
          try {
            const tx = await contract.recordVerdictAndSettle(...args, { gasLimit: 500000n })
            await tx.wait()
          } catch {
            // expected: the chain enforces the refusal
          }
          settlement = { ok: false, error: simulatedReason, onchainReverted: true }
          const cause = workflowOnlyTampered
            ? 'acceptance workflow modified'
            : testsTampered
              ? 'acceptance test file modified'
              : 'baseline matches; tests failed'
          log(`PAYMENT REFUSED — ${simulatedReason} [cause: ${cause}]`, 'revert')
        } else {
          const tx = await contract.recordVerdictAndSettle(...args)
          const receipt = await tx.wait()
          settlement = { ok: true, txHash: receipt.hash, blockNumber: receipt.blockNumber }
          state.settlementTxHash = receipt.hash
          log(`PAYMENT RELEASED — tx ${receipt.hash}`, 'tx')
        }
      } else {
        settlement = { ok: false, error: 'job already settled', skipped: true }
      }
    }

    // 4. Post the verdict onto the PR itself.
    const description = passed
      ? `KORIN: ${ci.testsPassed}/${ci.testsRun} acceptance tests passed in sandbox`
      : workflowOnlyTampered
        ? 'KORIN: REFUSED — acceptance workflow modified after funding'
        : testsTampered
          ? 'KORIN: REFUSED — acceptance test file weakened after funding'
          : `KORIN: REFUSED — ${ci.testsPassed}/${ci.testsRun} acceptance tests passed`
    const post = await checks.postVerdict({
      repo,
      sha: headSha,
      passed,
      description,
      targetUrl: 'https://github.com/HillaryIkhais/Korin/issues/1',
      summary:
        `### KORIN acceptance verification\n\n` +
        `- **PR:** #${prNumber} ${pr.title}\n` +
        `- **head:** \`${headSha}\`\n` +
        `- **pinned baseline:** \`${state.pinnedGitHub.baselineHash}\`\n` +
        `- **observed at head:** \`${observedHash}\`\n` +
        `- workflow modified: **${workflowOnlyTampered}** · test bundle modified: **${testsTampered}**\n` +
        `- tests: **${ci.testsPassed}/${ci.testsRun}** passed (Docker sandbox, network=none)\n\n` +
        `**${decisionReason}**\n\n` +
        '```\n' + String(ci.log || '').slice(0, 3000) + '\n```',
    })
    log(
      post.posted
        ? `verdict posted to PR #${prNumber} (${post.results.map((r) => r.backend || 'status').join(', ')})`
        : `verdict computed but NOT posted: ${post.results.map((r) => r.reason).join('; ')}`,
      post.posted ? 'info' : 'revert'
    )

    // A RELEASE gets a signed acceptance receipt bound to the PR head — the
    // same signing path as the hosted stack.
    let signedReceipt = null
    if (settlement?.ok) {
      signedReceipt = await buildLocalReceipt(
        {
          baseCommit: state.pinnedGitHub.baseCommit,
          commitHash: headSha,
          prUrl: pr.html_url,
          workflowHashPinned: state.pinnedGitHub.baselineHash,
          workflowHashObserved: observedHash,
          workflowTampered,
          testsRun: ci.testsRun,
          testsPassed: ci.testsPassed,
          testsFailed: ci.testsFailed,
          failures: (ci.results || [])
            .filter((r) => !r.passed)
            .map((r) => ({ name: r.testName, error: r.error || null })),
          ciLogUrl: null,
          decision: 'RELEASE_PAYMENT',
          decisionReason,
          evaluatedAt: Date.now(),
        },
        { repository: repo, githubIssueUrl: null, amount: Number(JOB_AMOUNT) }
      )
      state.signedReceipt = signedReceipt
    }

    state.lastPrVerification = {
      prNumber,
      prTitle: pr.title,
      prUrl: pr.html_url,
      headSha,
      passed,
      verdict: passed ? 'RELEASE_PAYMENT' : 'REFUSE_PAYMENT',
      decisionReason,
      baselineHash: state.pinnedGitHub.baselineHash,
      observedHash,
      workflowOnlyTampered,
      testsTampered,
      testsRun: ci.testsRun,
      testsPassed: ci.testsPassed,
      sandboxed: ci.sandboxed !== false,
      settlement,
      receipt: signedReceipt,
      github: post,
      verifiedAt: Date.now(),
    }

    return {
      prNumber,
      prTitle: pr.title,
      prUrl: pr.html_url,
      headSha,
      submitted,
      workflowTampered,
      workflowOnlyTampered,
      testsTampered,
      sandboxed: ci.sandboxed !== false,
      testsRun: ci.testsRun,
      testsPassed: ci.testsPassed,
      testsFailed: ci.testsFailed,
      passed,
      verdict: passed ? 'RELEASE_PAYMENT' : 'REFUSE_PAYMENT',
      decisionReason,
      baselineHash: state.pinnedGitHub.baselineHash,
      observedHash,
      settlement,
      receipt: signedReceipt,
      github: post,
      ciLog: ci.log,
    }
  },

  /** Employer refunds a job that did not pass. */
  async refund() {
    const { ethers } = require('ethers')
    const tx = await state.escrow
      .connect(state.signers.employer)
      .refund(state.jobId, 'acceptance CI did not pass')
    const receipt = await tx.wait()
    log(`REFUNDED — tx ${receipt.hash}`, 'tx')
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber }
  },
}

/**
 * Pull the human-readable reason out of an EVM revert.
 *
 * Solidity's `require(cond, "REASON: detail")` produces a standard
 * Error(string) revert, which ethers decodes into `err.reason`. Custom
 * errors arrive as their own ABI-encoded payload. This handles both, plus
 * the raw `data` field some providers return.
 */
function extractRevertReason(err) {
  if (!err) return 'unknown revert'

  // 1. ethers already decoded a standard Error(string) revert.
  if (typeof err.reason === 'string' && err.reason.length) {
    return err.reason
  }

  // 2. A custom error name, e.g. "BadStatus()".
  const custom = String(err.shortMessage || err.message || '').match(
    new RegExp("reverted with custom error '([A-Za-z0-9_]+)'")
  )
  if (custom) return custom[1]

  // 3. Raw revert data: decode it with the contract ABI.
  const data =
    err.data ||
    err.info?.error?.data ||
    err.info?.error?.data?.data ||
    err.error?.data?.data
  if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
    try {
      const { ethers } = require('ethers')
      const artifact = loadArtifact('KorinEscrow')
      const iface = new ethers.Interface(artifact.abi)
      const parsed = iface.parseError(data)
      if (parsed) {
        if (parsed.name === 'Error') return String(parsed.args[0])
        return `${parsed.name}(${parsed.args.map((a) => String(a)).join(', ')})`
      }
    } catch {
      // fall through to the message scrape
    }
  }

  // 4. Scrape the provider's human-readable message.
  const candidates = [
    err?.info?.error?.message,
    err?.error?.message,
    err?.shortMessage,
    err?.message,
  ].filter(Boolean)
  for (const c of candidates) {
    const withReason = String(c).match(
      new RegExp("reverted with reason string ['\"]([^'\"]+)['\"]")
    )
    if (withReason) return withReason[1]
    const tagged = String(c).match(new RegExp("([A-Z][A-Z_]+:[^\"'\\n]*)"))
    if (tagged) return tagged[1]
  }

  return (err?.shortMessage || err?.message || 'unknown revert').toString()
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

async function readState() {
  const { ethers } = require('ethers')
  const blockNumber = await state.provider.getBlockNumber()
  let job = null
  let receipt = null
  if (state.jobId) {
    const j = await state.escrow.getJob(state.jobId)
    const statusLabel = ['FUNDED', 'SUBMITTED', 'RELEASED', 'REFUNDED'][Number(j.status)]
    job = {
      id: Number(j.id),
      employer: j.employer,
      agent: j.agent,
      evaluator: j.evaluator,
      // The contract zeroes `amount` on release (re-entrancy guard), so the
      // funded amount is remembered here from the funding transaction.
      amount: ethers.formatEther(j.amount),
      escrowedAmount: ethers.formatEther(JOB_AMOUNT),
      releasedAmount: Number(j.status) === 2 ? ethers.formatEther(JOB_AMOUNT) : null,
      workflowHash: j.workflowHash,
      baseCommit: bytes32ToSha(j.baseCommit),
      commitHash: bytes32ToSha(j.commitHash),
      prUrl: j.prUrl,
      // The UI compares against 'released' / 'refunded' / 'funded'.
      status: statusLabel.toLowerCase(),
      statusCode: Number(j.status), // 0 Funded 1 Submitted 2 Released 3 Refunded
      statusLabel,
      repository: 'HillaryIkhais/Korin',
      githubIssueUrl: 'https://github.com/HillaryIkhais/Korin/issues/1',
      acceptanceTests: state.pinned ? state.pinned.acceptanceTests : '',
      trustedWorkflow: state.pinned
        ? {
            workflowId: state.pinned.workflowId,
            workflowHash: state.pinned.workflowHash,
            baseCommit: state.pinned.baseCommit,
            createdAt: state.pinned.createdAt,
          }
        : null,
      commits: listCommits(),
    }
    if (Number(j.status) === 2 || Number(j.status) === 3) {
      // Prefer the signed acceptance receipt: it binds the commit, the
      // pinned/observed baseline hashes and the test counts, and carries the
      // evaluator's ECDSA signature. The plain object is the fallback for a
      // refund, where nothing was ever signed.
      receipt =
        state.signedReceipt || {
          receiptHash: state.settlementTxHash || null,
          decision: Number(j.status) === 2 ? 'RELEASE_PAYMENT' : 'REFUND_PAYMENT',
        }
    }
  }
  const agentBalance = await state.provider.getBalance(state.addresses.agent)
  const employerBalance = await state.provider.getBalance(state.addresses.employer)

  return {
    chain: { ...state.chainInfo, blockNumber },
    contract: await state.escrow.getAddress(),
    accounts: Object.fromEntries(
      Object.entries(state.addresses).map(([k, v]) => [k, { address: v, label: ACCOUNTS[k].label }])
    ),
    job,
    pinned: state.pinned,
    pinnedGitHub: state.pinnedGitHub || null,
    lastPrVerification: state.lastPrVerification || null,
    receipt,
    agentBalance: ethers.formatEther(agentBalance),
    employerBalance: ethers.formatEther(employerBalance),
    commits: listCommits(),
    log: state.log.slice(-40),
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function json(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  if (req.method === 'OPTIONS') return json(res, 204, {})

  if (url.pathname === '/') {
    const html = fs.readFileSync(UI_FILE, 'utf8')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  // Static assets the page imports (/src/main.js, /src/style.css, fonts).
  // Without these the page renders as static HTML and no button works.
  if (url.pathname.startsWith('/src/') || url.pathname.startsWith('/assets/')) {
    const rel = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    const file = path.resolve(ROOT, rel)
    if (!file.startsWith(path.resolve(ROOT) + path.sep)) {
      return json(res, 403, { error: 'forbidden' })
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return json(res, 404, { error: 'not found' })
    }
    const ext = path.extname(file).toLowerCase()
    const types = {
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
    }
    res.writeHead(200, {
      'content-type': types[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    return res.end(fs.readFileSync(file))
  }

  if (url.pathname === '/api/state') {
    try {
      return json(res, 200, await readState())
    } catch (err) {
      return json(res, 500, { error: err.message })
    }
  }

  // Receipt verification — the same contract as the hosted
  // /api/v1/verifyReceipt: recompute the receipt hash over the payload, then
  // recover the signer from the ECDSA signature and compare it with the
  // claimed evaluator address. The local receipt is signed by the local demo
  // chain's evaluator key, so this verifies a real signature with no network
  // access and no wallet.
  if (url.pathname === '/api/verifyReceipt' && req.method === 'POST') {
    const body = await readBody(req)
    const receipt = body?.receipt
    if (!receipt) return json(res, 400, { error: 'Missing receipt' })
    try {
      const { verifyReceipt } = await import(
        pathToFileURL(path.join(ROOT, 'src', 'ci-verifier.js')).href
      )
      const valid = await verifyReceipt(receipt)
      return json(res, 200, { valid: valid.valid, reason: valid.reason })
    } catch (err) {
      return json(res, 500, { error: err.message })
    }
  }

  if (url.pathname === '/api/act' && req.method === 'POST') {
    const body = await readBody(req)
    const action = body.action
    if (!ACTIONS[action]) return json(res, 400, { error: `unknown action: ${action}` })
    try {
      const result = await ACTIONS[action](body)
      return json(res, 200, { ok: true, action, ...result })
    } catch (err) {
      const reason = extractRevertReason(err)
      log(`${action}: REVERTED — ${reason}`, 'revert')
      return json(res, 200, { ok: false, action, error: reason, raw: err.shortMessage || err.message })
    }
  }

  return json(res, 404, { error: 'not found' })
})

async function main() {
  state.node = await startNode()
  state.provider = await connectProvider()
  await deployEscrow()
  server.listen(PORT, '127.0.0.1', () => {
    log(`KORIN app served at http://127.0.0.1:${PORT}/`)
    log('press Ctrl-C to stop')
  })
}

async function shutdown() {
  try { server.close() } catch {}
  try { state.node?.kill('SIGTERM') } catch {}
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

main().catch((err) => {
  console.error('[korin-demo] fatal:', err)
  process.exit(1)
})
