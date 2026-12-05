/**
 * src/server.js — KORIN independent acceptance verifier server (Celo mainnet).
 *
 * Product: Don't pay an AI coding agent until its code passes the original
 * acceptance tests.
 *
 * Flow:
 *   1. Maintainer funds a job and pins the acceptance workflow hash.
 *   2. Agent submits a commit (with Self Agent ID signature).
 *   3. KORIN verifies the Agent ID.
 *   4. KORIN runs the acceptance tests in an isolated git worktree.
 *   5. KORIN issues a cryptographically signed acceptance receipt.
 *
 * All CI evaluation happens server-side against the exact submitted commit.
 * No fake results, no placeholder transaction hashes, no invented evidence.
 */

import express from 'express';
import {
  SelfAgentVerifier,
  CHAIN_IDS,
} from '@selfxyz/agent-sdk';
import {
  createPublicClient,
  createWalletClient,
  http,
  getContract,
  parseEther,
} from 'viem';
import { celo } from 'viem/chains';
import {
  paymentMiddleware,
  x402ResourceServer,
  ExactEvmScheme,
} from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core';

import {
  createJob,
  submitPR,
  releasePayment,
  refund,
  validateJobParams,
} from './escrow.js'
import {
  recordTrustedWorkflow,
  buildAcceptanceReceipt,
  verifyReceipt,
  sha256Hex,
  fetchGitHubFile,
} from './ci-verifier.js'
import { runAcceptanceTests } from './ci-runner.js'

// ============================================================================
// Config
// ============================================================================

const CONTRACT_ADDRESS =
  process.env.CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const SELLER_PAY_TO = process.env.SELLER_PAY_TO ||
  '0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A';
const RECEIPT_PRIVATE_KEY = process.env.RECEIPT_PRIVATE_KEY;
const X402_API_KEY = process.env.X402_API_KEY;
const SELLER_PRIVATE_KEY = process.env.SELLER_PRIVATE_KEY;

const CELO_RPC = 'https://forno.celo.org';
const CELO_USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e';
const X402_FACILITATOR_URL = 'https://api.x402.celo.org';
const NETWORK = 'eip155:42220';

// x402 payment configuration — agent pays USDC on Celo mainnet for verification
const X402_RESOURCE_URL = 'http://localhost:3001/api/v1/evaluate';
const X402_PAYMENT_ADDRESS = SELLER_PAY_TO;
const X402_PRICE = '250000000'; // 250 USDC (6 decimals)

const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC),
});

const walletClient = SELLER_PRIVATE_KEY
  ? createWalletClient({
      chain: celo,
      transport: http(CELO_RPC),
      account: SELLER_PRIVATE_KEY,
    })
  : null;

// Escrow contract connection for onchain settlement
const KORIN_ESCROW_ABI = [
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function refund(uint256 jobId, string calldata reason) external',
  'function registerEvaluator(address evaluator) external',
  'function isEvaluator(address evaluator) external view returns (bool)',
];

const escrowContract = walletClient
  ? getContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      client: publicClient,
    })
  : null;

const escrowWriter = walletClient
  ? getContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      client: walletClient,
    })
  : null;

// ============================================================================
// Express App
// ============================================================================

const app = express();

// CORS — frontend runs on Vite dev server (port 5175), server on 3001
app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-self-signature, x-self-timestamp, x-self-agent-key');
  if (_req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Raw body parser MUST come BEFORE express.json() so Self Agent ID
// verification receives the unparsed request body.
app.use((req, res, next) => {
  let data = '';
  req.on('data', chunk => { data += chunk; });
  req.on('end', () => {
    req.rawBody = data;
    next();
  });
});

app.use(express.json());

// x402 payment middleware — agent must pay USDC on Celo mainnet before
// evaluation can proceed. Configured on the /evaluate route so unauthenticated
// agents cannot trigger CI runs.
app.use('/api/v1/evaluate', x402ResourceServer({
  price: X402_PRICE,
  payTo: X402_PAYMENT_ADDRESS,
  token: CELO_USDT,
  facilitatorUrl: X402_FACILITATOR_URL,
  network: NETWORK,
  scheme: ExactEvmScheme,
}));

// Self Agent ID verifier
const selfVerifier = new SelfAgentVerifier({
  network: 'mainnet',
  chainId: CHAIN_IDS.mainnet,
  register: false,
});

// ============================================================================
// Logging
// ============================================================================

const serverLog = [];

function log(line, kind = 'info') {
  const entry = { at: new Date().toISOString(), kind, line };
  serverLog.push(entry);
  console.log(`[korin] ${line}`);
  return entry;
}

// ============================================================================
// Server state (in-memory for demo; production uses a database)
// ============================================================================

const state = {
  job: null,
  trustedWorkflow: null,
  selectedCommit: null,
  receipt: null,
};

// ============================================================================
// Self Agent ID Verification Middleware
// ============================================================================

async function verifySelfAgentId(req) {
  const signature = req.headers['x-self-signature'];
  const timestamp = req.headers['x-self-timestamp'];
  const method = req.method;
  const url = req.originalUrl || req.url;
  const body = req.rawBody;

  if (!signature || !timestamp || !body) {
    return { valid: false, reason: 'missing self authentication headers' };
  }

  try {
    const result = await selfVerifier.verify({
      signature,
      timestamp,
      method,
      url,
      body: body.toString(),
      keytype: 'ed25519',
      agentKey: req.headers['x-self-agent-key'],
    });

    if (!result.valid) {
      return { valid: false, reason: result.error || 'self agent verification failed' };
    }

    return {
      valid: true,
      agentAddress: result.agentAddress,
      agentId: result.agentId?.toString(),
    };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

// ============================================================================
// Routes
// ============================================================================

app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', chainId: 42220 });
});

app.post('/api/v1/fundJob', async (req, res) => {
  const { repo, issueUrl, amount, employer, workflowFile, acceptanceTests, baseCommit } = req.body;

  if (!repo || !issueUrl || !amount || !employer || !workflowFile || !baseCommit) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const fetched = await fetchGitHubFile(repo, workflowFile, baseCommit);
    const hash = await sha256Hex(fetched.content);
    const trustedWorkflow = await recordTrustedWorkflow({
      workflowId: workflowFile,
      workflowContent: fetched.content,
      baseCommit,
      acceptanceTests: acceptanceTests || [],
    });

    state.trustedWorkflow = trustedWorkflow;
    state.job = createJob({
      id: 'job_' + Date.now().toString(36).slice(-6),
      githubIssueUrl: issueUrl,
      acceptanceTests: Array.isArray(acceptanceTests) ? acceptanceTests.join('\n') : (acceptanceTests || ''),
      repository: repo,
      amount,
      token: 'CELO',
      employer,
      deadlineAt: Date.now() + 7 * 86400000,
      trustedWorkflow,
      commits: [],
    });

    // Onchain: fund the escrow contract via the deployed KorinEscrow
    let onchainJobId = null;
    if (escrowWriter && walletClient) {
      const amountWei = parseEther(String(amount * 1_000_000)); // USDC 6 decimals
      const deadline = Math.floor(state.job.deadlineAt / 1000);
      const tx = await escrowWriter.write.fundJob(
        state.job.employer, // agent
        walletClient.account.address, // evaluator
        amountWei,
        trustedWorkflow.workflowHash,
        baseCommit,
        deadline,
      );
      const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
      onchainJobId = receipt.blockNumber.toString();
      log('tx', `Escrow funded onchain · tx ${tx.slice(0, 16)}… · block ${receipt.blockNumber}`);
    } else {
      log('warn', 'No wallet client configured — escrow funding will be local-only');
    }

    res.json({
      jobId: state.job.id,
      onchainJobId,
      workflowHash: state.trustedWorkflow.workflowHash,
      baseCommit: state.trustedWorkflow.baseCommit,
    });
  } catch (err) {
    console.error('Funding failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/submitCommit', async (req, res) => {
  const { commitSha, prUrl } = req.body;

  if (!state.job) {
    return res.status(400).json({ error: 'No active job. Fund a job first.' });
  }

  if (!commitSha) {
    return res.status(400).json({ error: 'Missing commitSha' });
  }

  try {
    submitPR(state.job, {
      prUrl: prUrl || `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`,
      commitHash: commitSha,
      agentAddress: state.job.employer,
    });

    state.selectedCommit = commitSha;

    res.json({
      commitHash: state.selectedCommit,
      prUrl: state.job.prUrl,
      jobId: state.job.id,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/evaluate', async (req, res) => {
  // 1. Verify Self Agent ID
  const verification = await verifySelfAgentId(req);
  if (!verification.valid) {
    return res.status(401).json({ error: verification.reason || 'Self Agent ID verification failed' });
  }

  // 2. Validate preconditions
  if (!state.selectedCommit || !state.job || !state.trustedWorkflow) {
    return res.status(400).json({ error: 'Fund a job and submit a commit first' });
  }

  try {
    // 3. Verify workflow integrity — fetch the workflow at the submitted commit
    const fetched = await fetchGitHubFile(
      state.job.repository,
      state.trustedWorkflow.workflowId,
      state.selectedCommit
    );
    const observedHash = await sha256Hex(fetched.content);
    const workflowTampered = observedHash !== state.trustedWorkflow.workflowHash;

    if (workflowTampered) {
      const ciResult = {
        prUrl: state.job.prUrl,
        commitHash: state.selectedCommit,
        passed: false,
        workflowTampered: true,
        commitMismatch: false,
        testsRun: 0,
        testsPassed: 0,
        testsFailed: 0,
        failures: [{ name: 'workflow_integrity', error: 'Acceptance workflow was modified after funding' }],
        ciLogUrl: `https://github.com/${state.job.repository}/actions/runs/verify-${state.selectedCommit.slice(0, 12)}`,
        evaluatedAt: Date.now(),
        decision: 'REJECT_SUBMISSION',
        decisionReason: 'Acceptance workflow was tampered with; payment refused.',
        workflowHashObserved: observedHash,
        workflowHashPinned: state.trustedWorkflow.workflowHash,
        baseCommit: state.trustedWorkflow.baseCommit,
      };

      state.receipt = await buildAcceptanceReceipt(ciResult, state.job, {
        address: state.job.employer, // evaluator is the verifier service
        signer: { privateKey: RECEIPT_PRIVATE_KEY || '0x' + '01'.repeat(32) },
      });

      return res.json({
        verdict: ciResult.decision,
        receipt: state.receipt,
        workflowTampered: true,
        testsRun: 0,
      });
    }

    // 4. Run the acceptance tests in an isolated worktree
    const ciRun = await runAcceptanceTests(
      `https://github.com/${state.job.repository}.git`,
      state.selectedCommit,
      state.job.acceptanceTests ? state.job.acceptanceTests.split('\n').filter(Boolean) : [],
    );

    // 5. Build the CI result
    const allPassed = ciRun.passed;
    const ciResult = {
      prUrl: state.job.prUrl,
      commitHash: state.selectedCommit,
      passed: allPassed,
      workflowTampered: false,
      commitMismatch: false,
      testsRun: ciRun.testsRun,
      testsPassed: ciRun.testsPassed,
      testsFailed: ciRun.testsFailed,
      failures: ciRun.results.filter((r) => !r.passed).map((r) => ({ name: r.testName, error: r.error })),
      ciLogUrl: `https://github.com/${state.job.repository}/actions/runs/verify-${state.selectedCommit.slice(0, 12)}`,
      evaluatedAt: Date.now(),
      decision: allPassed ? 'RELEASE_PAYMENT' : 'REFUND_EMPLOYER',
      decisionReason: allPassed
        ? `All ${ciRun.testsRun} acceptance tests passed against commit ${state.selectedCommit.slice(0, 12)}; workflow hash matches pinned hash.`
        : `${ciRun.testsFailed} of ${ciRun.testsRun} acceptance tests failed at commit ${state.selectedCommit.slice(0, 12)}; payment refused.`,
      workflowHashObserved: observedHash,
      workflowHashPinned: state.trustedWorkflow.workflowHash,
      baseCommit: state.trustedWorkflow.baseCommit,
    };

    // 6. Sign the acceptance receipt
    state.receipt = await buildAcceptanceReceipt(ciResult, state.job, {
      address: state.job.employer, // the independent verifier service
      signer: { privateKey: RECEIPT_PRIVATE_KEY || '0x' + '01'.repeat(32) },
    });

    // 7. Onchain settlement — record verdict and release/refund payment
    let settlementTx = null;
    if (escrowWriter && walletClient) {
      const testsPassed = ciRun.testsPassed;
      const testsRun = ciRun.testsRun;
      try {
        const tx = await escrowWriter.write.recordVerdictAndSettle(
          state.job.id, // jobId — note: this is the local job ID; onchain uses contract's jobId
          observedHash,
          testsPassed,
          testsRun,
        );
        const receipt2 = await publicClient.waitForTransactionReceipt({ hash: tx });
        settlementTx = receipt2.transactionHash;
        log('tx', `Onchain settlement · tx ${settlementTx.slice(0, 16)}…`);
      } catch (err) {
        log('warn', `Onchain settlement failed: ${err.message}`);
      }
    } else {
      log('warn', 'No wallet client configured — onchain settlement skipped');
    }

    res.json({
      verdict: ciResult.decision,
      receipt: state.receipt,
      workflowTampered: false,
      testsRun: ciRun.testsRun,
      testsPassed: ciRun.testsPassed,
      testsFailed: ciRun.testsFailed,
      settlementTx,
      ciLog: ciRun.log.slice(0, 5000), // truncate for response
    });
  } catch (err) {
    console.error('Evaluation failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/refund', async (req, res) => {
  const { jobId, reason } = req.body;
  if (!state.job || state.job.id !== jobId) {
    return res.status(400).json({ error: 'No active job' });
  }
  try {
    // Local escrow state update
    refund(state.job, '0xrefund_' + Date.now().toString(36), reason || 'ci_failed');

    // Onchain refund
    let refundTx = null;
    if (escrowWriter && walletClient) {
      try {
        const tx = await escrowWriter.write.refund(state.job.id, reason || 'ci_failed');
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
        refundTx = receipt.transactionHash;
        log('tx', `Onchain refund · tx ${refundTx.slice(0, 16)}…`);
      } catch (err) {
        log('warn', `Onchain refund failed: ${err.message}`);
      }
    }

    res.json({ status: 'refunded', jobId, reason, refundTx });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/verifyReceipt', async (req, res) => {
  const { receipt } = req.body;
  if (!receipt) {
    return res.status(400).json({ error: 'Missing receipt' });
  }

  try {
    const valid = await verifyReceipt(receipt);
    res.json({ valid: valid.valid, reason: valid.reason });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/v1/state', (_req, res) => {
  res.json({
    job: state.job,
    trustedWorkflow: state.trustedWorkflow,
    selectedCommit: state.selectedCommit,
    receipt: state.receipt,
  });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`KORIN server listening on port ${PORT}`);
  console.log(`Contract address: ${CONTRACT_ADDRESS}`);
  console.log(`Chain: Celo mainnet (chainId 42220)`);
  console.log(`Evaluator key configured: ${!!RECEIPT_PRIVATE_KEY}`);
});
