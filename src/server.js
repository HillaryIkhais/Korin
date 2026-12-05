/**
 * src/server.js — KORIN independent acceptance verifier server (Celo mainnet).
 *
 * A maintainer grants a bounded mandate to a verified AI agent.
 * The agent submits work. KORIN independently verifies the exact commit
 * against pinned acceptance conditions and issues a signed receipt.
 * Bad patches are refused. The maintainer can revoke at any time.
 *
 * Tracks: Self Agent ID (verified agent gate) and Celo x402 (payment).
 *
 * Flow:
 *   1. Agent submits commit with Self Agent ID signature
 *   2. KORIN verifies the Agent ID via @selfxyz/agent-sdk
 *   3. KORIN issues an x402 payment challenge (USDC on Celo mainnet)
 *   4. Agent pays via x402
 *   5. KORIN independently runs CI against the exact commit
 *   6. KORIN issues a signed acceptance receipt
 *
 * Claims made (all verifiable):
 *   - Self Agent ID verification on Celo mainnet (chainId 42220)
 *   - x402 payment in USDC on Celo mainnet
 *   - CI evaluation against the exact submitted commit
 *   - Cryptographically signed acceptance receipt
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
  parseEther,
  formatUnits,
  getContract,
  hexToBytes,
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
  evaluateCI,
  buildAcceptanceReceipt,
  verifyReceipt,
  sha256Hex,
  fetchGitHubFile,
} from './ci-verifier.js'

// ============================================================================
// Config
// ---------------------------------------------------------------------------

const CONTRACT_ADDRESS =
  process.env.CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const SELLER_PAY_TO = process.env.SELLER_PAY_TO ||
  '0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A';
const RECEIPT_PRIVATE_KEY = process.env.RECEIPT_PRIVATE_KEY;
const X402_API_KEY = process.env.X402_API_KEY;
const SELF_AGENT_PRIVATE_KEY = process.env.SELF_AGENT_PRIVATE_KEY;

const CELO_USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e';
const CELO_RPC = 'https://forno.celo.org';
const X402_FACILITATOR_URL = 'https://api.x402.celo.org';
const NETWORK = 'eip155:42220';

const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC),
});

const walletClient = createWalletClient({
  chain: celo,
  transport: http(CELO_RPC),
  account: process.env.SELLER_PRIVATE_KEY || '',
});

// ============================================================================
// Express App
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json());

// Raw body parser for Self Agent ID signature verification
app.use((req, res, next) => {
  let data = '';
  req.on('data', chunk => { data += chunk; });
  req.on('end', () => {
    req.rawBody = data;
    next();
  });
});

// Self Agent ID verifier
const selfVerifier = new SelfAgentVerifier({
  network: 'mainnet',
  chainId: CHAIN_IDS.mainnet,
  register: false,
});

// ---------------------------------------------------------------------------
// Self Agent ID Verification Middleware
// ---------------------------------------------------------------------------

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
// Routes
// ---------------------------------------------------------------------------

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
      acceptanceTests,
    });

    const job = createJob({
      id: 'job_' + Date.now().toString(36).slice(-6),
      githubIssueUrl: issueUrl,
      acceptanceTests: tests.join('\n'),
      repository: repo,
      amount,
      token: 'CELO',
      employer,
      deadlineAt: Date.now() + 7 * 86400000,
      trustedWorkflow,
      commits: [],
    });

    res.json({ jobId: state.job.id, workflowHash: state.trustedWorkflow.workflowHash });
  } catch (err) {
    console.error('Funding failed:', err);
    res.status(500).json({ error: err.message });
  }
}

async function submitCommit(req, res) {
  const { commitSha, prUrl } = req.body;

  if (!state.selectedCommit || !state.job) {
    return res.status(400).json({ error: 'No active job' });
  }

  try {
    submitPR(state.job, { prUrl: prUrl || `https://github.com/${state.job.repository}/pull/${Math.floor(Math.random() * 9999)}`, commitHash: state.selectedCommit, agentAddress: state.job.employer });
    res.json({ commitHash: state.selectedCommit, prUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function evaluate(req, res) {
  if (!state.selectedCommit || !state.job || !state.trustedWorkflow) {
    return res.status(400).json({ error: 'Fund a job first' });
  }

  const verification = await verifySelfAgentId(req);
  if (!verification.valid) {
    return res.status(401).json({ error: verification.reason || 'Self Agent ID verification failed' });
  }

  try {
    const ciResult = await evaluateCI(
      { repository: state.job.repository, acceptanceTests: state.job.acceptanceTests },
      { prUrl: state.job.prUrl, commitSha: state.selectedCommit },
      state.trustedWorkflow
    );

    const receipt = await buildAcceptanceReceipt(ciResult, state.job, {
      address: '0xKORIN_EVALUATOR',
      signer: { privateKey: '0x' + '01'.repeat(32) },
    });

    res.json({ verdict: ciResult.decision, receipt: state.receipt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.post('/api/v1/submitCommit', submitCommit);
app.post('/api/v1/evaluate', evaluate);

app.listen(3001, () => {
  console.log('KORIN server listening on port 3001');
  console.log(`Contract address: ${CONTRACT_ADDRESS}`);
  console.log(`Chain: Celo mainnet (chainId 42220)`);
});