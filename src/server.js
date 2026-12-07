/**
 * src/server.js — KORIN independent acceptance verifier server.
 *
 * Product: Don't pay an AI coding agent until its code passes the original
 * acceptance tests.
 *
 * Flow:
 *   1. Maintainer funds a job and pins the acceptance workflow hash.
 *   2. Agent submits a commit.
 *   3. KORIN verifies the agent's payment via x402.
 *   4. KORIN runs the acceptance tests in an isolated git worktree.
 *   5. KORIN issues a cryptographically signed acceptance receipt.
 *
 * On-chain settlement is attempted when a wallet client is configured;
 * otherwise the server runs in local-demo mode with in-memory state.
 * Local-demo mode is clearly labelled in the frontend.
 */

import express from 'express';
import {
  createPublicClient,
  createWalletClient,
  http,
  getContract,
  parseEther,
  getAddress,
} from 'viem';
import { withAttribution } from '@celo/attribution-tags';
import {
  paymentMiddleware,
  x402ResourceServer,
} from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { celo } from 'viem/chains';

import {
  createJob,
  submitPR,
  assignAgent,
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
import { registerAgentOnERC8004, isAgentRegistered } from './erc8004-registration.js'
import { runAcceptanceTests } from './ci-runner.js'

// ============================================================================
// Config
// ============================================================================

const CONTRACT_ADDRESS =
  process.env.CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const SELLER_PAY_TO = getAddress(process.env.SELLER_PAY_TO || '0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A');
const RECEIPT_PRIVATE_KEY = process.env.RECEIPT_PRIVATE_KEY;
const SELLER_PRIVATE_KEY = process.env.SELLER_PRIVATE_KEY || process.env.EMPLOYER_ADMIN_PRIVATE_KEY;

const CELO_RPC = 'https://forno.celo.org';
const CELO_USDT = process.env.CELO_USDT || '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';

const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC),
});

const walletClient = SELLER_PRIVATE_KEY
  ? createWalletClient({
      chain: celo,
      transport: http(CELO_RPC),
      account: SELLER_PRIVATE_KEY,
    }).extend(withAttribution('celo_283eadaac3cd'))
  : null;

const EVALUATOR_ADDRESS = walletClient
  ? walletClient.account.address
  : null;

// Escrow contract ABI
const KORIN_ESCROW_ABI = [
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function refund(uint256 jobId, string calldata reason) external',
  'function registerEvaluator(address evaluator) external',
  'function isEvaluator(address evaluator) external view returns (bool)',
];

const escrowWriter = walletClient
  ? getContract({
      address: CONTRACT_ADDRESS,
      abi: KORIN_ESCROW_ABI,
      client: walletClient,
    })
  : null;

// Track whether evaluator is registered on-chain
let evaluatorRegistered = false;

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

// express.json() with raw-body capture for x402 payment verification.
// The verify callback captures the raw request body before JSON parsing,
// so req.rawBody is available during request processing (not after res.end()).
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf.toString();
  },
}));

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
  demoMode: !walletClient, // true when no wallet configured
};

// ============================================================================
// Routes
// ============================================================================

app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', chainId: 42220, demoMode: state.demoMode });
});

app.post('/api/v1/fundJob', async (req, res) => {
  const { repo, issueUrl, amount, employer, agent, workflowFile, acceptanceTests, acceptanceTestContents, baseCommit } = req.body;

  if (!repo || !issueUrl || !amount || !employer || !agent || !workflowFile || !baseCommit) {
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
      acceptanceTestsContent: acceptanceTestContents || [],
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
      agent: EVALUATOR_ADDRESS, // agent == evaluator wallet (single-wallet demo mode)
      deadlineAt: Date.now() + 7 * 86400000,
      trustedWorkflow,
      commits: [],
    });

    // On-chain funding when wallet is configured
    let onchainJobId = null;
    let fundingError = null;
    if (escrowWriter && walletClient) {
      try {
        // Register evaluator if not already registered
        if (!evaluatorRegistered) {
          const isEval = await escrowWriter.read.isEvaluator([EVALUATOR_ADDRESS]);
          if (!isEval) {
            const regTx = await escrowWriter.write.registerEvaluator([EVALUATOR_ADDRESS]);
            await publicClient.waitForTransactionReceipt({ hash: regTx });
            evaluatorRegistered = true;
            log('tx', 'Evaluator registered on-chain');
          }
        }

        const amountWei = parseEther(String(amount)); // amount in CELO (18 decimals)
        const deadline = Math.floor(state.job.deadlineAt / 1000);
        const tx = await escrowWriter.write.fundJob(
          state.job.agent, // agent
          EVALUATOR_ADDRESS,  // evaluator
          amountWei,
          trustedWorkflow.workflowHash,
          baseCommit,
          deadline,
          { value: amountWei }, // attach native CELO — contract requires msg.value == amount
        );
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });

        // Extract jobId from the FundJob event
        const fundEvent = receipt.logs.find((l) => {
          try {
            const parsed = escrowWriter.formatEventLog(l);
            return parsed.eventName === 'FundJob';
          } catch { return false; }
        });
        if (fundEvent) {
          onchainJobId = fundEvent.args.jobId.toString();
        } else {
          onchainJobId = receipt.blockNumber.toString();
        }
        log('tx', `Escrow funded on-chain · job ${onchainJobId} · tx ${tx.slice(0, 16)}…`);
      } catch (err) {
        fundingError = err.message;
        log('warn', `On-chain funding failed: ${err.message}`);
      }
    } else {
      log('info', 'Demo mode: no wallet configured — local in-memory funding only');
    }

    res.json({
      jobId: state.job.id,
      onchainJobId,
      demoMode: state.demoMode,
      fundingError,
      workflowHash: state.trustedWorkflow.workflowHash,
      baseCommit: state.trustedWorkflow.baseCommit,
    });
  } catch (err) {
    console.error('Funding failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/submitCommit', async (req, res) => {
  const { commitSha, prUrl, agent } = req.body;

  if (!state.job) {
    return res.status(400).json({ error: 'No active job. Fund a job first.' });
  }

  if (!commitSha) {
    return res.status(400).json({ error: 'Missing commitSha' });
  }

  if (!agent) {
    return res.status(400).json({ error: 'Missing agent address' });
  }

  try {
    // Assign the agent before submitting (job starts as 'open' with no agent)
    const assignResult = assignAgent(state.job, EVALUATOR_ADDRESS);
    if (!assignResult.ok) {
      return res.status(400).json({ error: assignResult.reason });
    }

    submitPR(state.job, {
      prUrl: prUrl || `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`,
      commitHash: commitSha,
      agentAddress: EVALUATOR_ADDRESS,
    });

    state.selectedCommit = commitSha;

    // On-chain submitCommit when wallet is configured
    let onchainSubmitError = null;
    if (escrowWriter && walletClient && state.job.id) {
      try {
        // The contract expects a numeric jobId. Our local ID is 'job_XXXX'.
        // We use the on-chain jobId if available, otherwise skip.
        const contractJobId = state.job.onchainJobId;
        if (contractJobId != null) {
          const tx = await escrowWriter.write.submitCommit(
            BigInt(contractJobId),
            commitSha,
            state.job.prUrl,
          );
          await publicClient.waitForTransactionReceipt({ hash: tx });
          log('tx', `Commit submitted on-chain · tx ${tx.slice(0, 16)}…`);
        }
      } catch (err) {
        onchainSubmitError = err.message;
        log('warn', `On-chain submitCommit failed: ${err.message}`);
      }
    }

    res.json({
      commitHash: state.selectedCommit,
      prUrl: state.job.prUrl,
      jobId: state.job.id,
      demoMode: state.demoMode,
      onchainSubmitError,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// x402-protected evaluation route (Celo mainnet)
const facilitator = new HTTPFacilitatorClient({
  url: 'https://api.x402.celo.org',
  createAuthHeaders: async () => {
    const headers = {};
    if (process.env.X402_API_KEY) {
      headers['X-API-Key'] = process.env.X402_API_KEY;
    }
    return { verify: headers, settle: headers, supported: headers };
  },
});

const x402Server = new x402ResourceServer(facilitator);
x402Server.register('eip155:42220', new ExactEvmScheme());

const EVALUATE_ROUTES = {
  '/api/v1/evaluate': {
    accepts: [{
      scheme: 'exact',
      payTo: SELLER_PAY_TO,
      price: {
        amount: '10000', // $0.01 USDC (6 decimals)
        asset: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', // USDC on Celo mainnet
        extra: { name: 'USDC', version: '2' }, // EIP-712 domain
      },
      network: 'eip155:42220',
    }],
    resource: 'KORIN acceptance evaluation',
    description: 'Independent acceptance verification for paid AI coding work',
  },
};

app.use(paymentMiddleware(EVALUATE_ROUTES, x402Server));

app.post('/api/v1/evaluate', async (req, res) => {
  // 1. Validate preconditions
  if (!state.selectedCommit || !state.job || !state.trustedWorkflow) {
    return res.status(400).json({ error: 'Fund a job and submit a commit first' });
  }

  try {
    // 2. Verify workflow integrity — fetch the workflow and acceptance test
    //    files at the submitted commit and hash them together, matching the
    //    same combination used at funding time.
    const fetchedWorkflow = await fetchGitHubFile(
      state.job.repository,
      state.trustedWorkflow.workflowId,
      state.selectedCommit
    );
    const fetchedTests = await Promise.all(
      state.trustedWorkflow.acceptanceTests.map(async (testPath) => {
        try {
          const fetched = await fetchGitHubFile(state.job.repository, testPath, state.selectedCommit);
          return fetched.content;
        } catch {
          return '[FILE NOT FOUND]';
        }
      })
    );
    const allContents = [
      { path: state.trustedWorkflow.workflowId, content: fetchedWorkflow.content },
      ...fetchedTests.map((content, i) => ({
        path: state.trustedWorkflow.acceptanceTests[i] || `test-${i}`,
        content,
      })),
    ];
    const combinedContent = allContents.map(({ path, content }) => `${path}\n${content}`).join('\n---\n');
    const observedHash = await sha256Hex(combinedContent);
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

      // Sign with the evaluator's own address so verification passes
      if (!RECEIPT_PRIVATE_KEY) {
        return res.status(500).json({ error: 'RECEIPT_PRIVATE_KEY not configured; cannot sign receipt' });
      }
      state.receipt = await buildAcceptanceReceipt(ciResult, state.job, {
        signer: { privateKey: RECEIPT_PRIVATE_KEY },
      });

      return res.json({
        verdict: ciResult.decision,
        receipt: state.receipt,
        workflowTampered: true,
        testsRun: 0,
        demoMode: state.demoMode,
      });
    }

    // 3. Run the acceptance tests in an isolated worktree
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

    // 4. Sign the acceptance receipt with the evaluator's own address
    if (!RECEIPT_PRIVATE_KEY) {
      return res.status(500).json({ error: 'RECEIPT_PRIVATE_KEY not configured; cannot sign receipt' });
    }
    state.receipt = await buildAcceptanceReceipt(ciResult, state.job, {
      signer: { privateKey: RECEIPT_PRIVATE_KEY },
    });

    // 5. On-chain settlement
    let settlementTx = null;
    let settlementError = null;
    if (escrowWriter && walletClient && state.job.onchainJobId != null) {
      try {
        const tx = await escrowWriter.write.recordVerdictAndSettle(
          BigInt(state.job.onchainJobId),
          observedHash,
          ciRun.testsPassed,
          ciRun.testsRun,
        );
        const receipt2 = await publicClient.waitForTransactionReceipt({ hash: tx });
        settlementTx = receipt2.transactionHash;
        log('tx', `On-chain settlement · tx ${settlementTx.slice(0, 16)}…`);
      } catch (err) {
        settlementError = err.message;
        log('warn', `On-chain settlement failed: ${settlementError}`);
      }
    }

    res.json({
      verdict: ciResult.decision,
      receipt: state.receipt,
      workflowTampered: false,
      testsRun: ciRun.testsRun,
      testsPassed: ciRun.testsPassed,
      testsFailed: ciRun.testsFailed,
      settlementTx,
      settlementError,
      demoMode: state.demoMode,
      ciLog: ciRun.log.slice(0, 5000),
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

    let refundTx = null;
    let refundError = null;
    if (escrowWriter && walletClient && state.job.onchainJobId != null) {
      try {
        const tx = await escrowWriter.write.refund(
          BigInt(state.job.onchainJobId),
          reason || 'ci_failed',
        );
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
        refundTx = receipt.transactionHash;
        log('tx', `On-chain refund · tx ${refundTx.slice(0, 16)}…`);
      } catch (err) {
        refundError = err.message;
        log('warn', `On-chain refund failed: ${refundError}`);
      }
    }

    res.json({ status: 'refunded', jobId, reason, refundTx, refundError, demoMode: state.demoMode });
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

app.post('/api/v1/erc8004/register', async (req, res) => {
  const { githubHandle } = req.body;
  if (!walletClient) {
    return res.status(500).json({ error: 'Server wallet not configured' });
  }
  if (!githubHandle) {
    return res.status(400).json({ error: 'Missing githubHandle' });
  }
  try {
    const result = await registerAgentOnERC8004({ walletClient, githubHandle });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/v1/erc8004/check', async (req, res) => {
  const { address } = req.query;
  if (!address) {
    return res.status(400).json({ error: 'Missing address query param' });
  }
  try {
    const result = await isAgentRegistered({ publicClient, address });
    res.json(result);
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
    demoMode: state.demoMode,
  });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`KORIN server listening on port ${PORT}`);
  console.log(`Contract address: ${CONTRACT_ADDRESS}`);
  console.log(`Chain: Celo mainnet (chainId 42220)`);
  console.log(`Demo mode: ${state.demoMode}`);
  console.log(`Evaluator address: ${EVALUATOR_ADDRESS ?? 'none (demo only)'}`);
});
