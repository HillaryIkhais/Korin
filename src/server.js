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
  decodeEventLog,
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
import { toBytes32Hex } from './bytes32.js';
import { runAcceptanceTests } from './ci-runner.js'
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  AV_ISSUER, AV_MCP_URL, AV_SCOPE, AV_SESSION_COOKIE,
  createPkcePair, createState, statesEqual, buildAuthorizeUrl,
  isAllowedPayUrl, parseCookies, sessionCookie,
} from './agentvault-auth.js';

// ============================================================================
// Config
// ============================================================================

const CONTRACT_ADDRESS =
  process.env.CONTRACT_ADDRESS ||
  '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const SELLER_PAY_TO = getAddress(process.env.SELLER_PAY_TO || '0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A');
const RECEIPT_PRIVATE_KEY = process.env.RECEIPT_PRIVATE_KEY || process.env.EMPLOYER_ADMIN_PRIVATE_KEY;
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
  'event JobFunded(uint256 indexed jobId, address indexed employer, address indexed agent, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline)',
  'event PaymentReleased(uint256 indexed jobId, address indexed agent, uint256 amount, bytes32 commitHash)',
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
app.set('trust proxy', 1); // behind Render's proxy: req.protocol/redirect_uri must reflect https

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

// ============================================================================
// Agent Vault — website sign-in + x402 checkout via the managed agent wallet
// ----------------------------------------------------------------------------
// Agent Vault holds the agent-wallet key; KORIN never receives or needs a
// private key. Flow: authorization-code + PKCE (S256), unique single-use
// state per attempt, code exchanged server-side, tokens kept server-side in
// an httpOnly session cookie, MCP calls made server-side with the official
// SDK client (initialization + streamable-HTTP/SSE handled by the SDK).
// The browser only receives a boolean callback message — never codes/tokens.
// ============================================================================

const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || '').replace(/\/$/, '');
const avSessions = new Map(); // sessionId -> { tokens|null, pending|null }
let avClientId = process.env.AGENTVAULT_CLIENT_ID || null;

function avRedirectUri(req) {
  const origin = PUBLIC_ORIGIN || `${req.protocol}://${req.get('host')}`;
  return `${origin}/callback`;
}

function avSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let id = cookies[AV_SESSION_COOKIE];
  if (!id || !avSessions.has(id)) {
    id = randomBytes(32).toString('base64url');
    avSessions.set(id, { tokens: null, pending: null });
    res.setHeader('Set-Cookie', sessionCookie(id, { secure: req.protocol === 'https' }));
  }
  return avSessions.get(id);
}

async function ensureAvClientId(redirectUri) {
  if (avClientId) return avClientId;
  // Dynamic client registration (discovered: registration_endpoint, auth method "none")
  const r = await fetch(`${AV_ISSUER}/oauth2/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'KORIN',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: AV_SCOPE,
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!r.ok) throw new Error(`Agent Vault client registration failed (${r.status})`);
  const j = await r.json().catch(() => ({}));
  if (!j.client_id) throw new Error('Agent Vault registration returned no client_id');
  avClientId = j.client_id;
  log(`Agent Vault OAuth client registered (${avClientId.slice(0, 8)}…)`);
  return avClientId;
}

async function avTokenRequest(body) {
  const r = await fetch(`${AV_ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error(j.error_description || j.error || `token endpoint ${r.status}`);
  }
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token || null,
    expires_at: Date.now() + (Number(j.expires_in || 3600) * 1000),
  };
}

async function refreshAvToken(session, force = false) {
  const t = session.tokens;
  if (!t?.refresh_token) throw new Error('No refresh token — reconnect Agent Vault');
  if (!force && t.expires_at - Date.now() > 30_000) return t;
  session.tokens = await avTokenRequest({
    grant_type: 'refresh_token',
    client_id: avClientId,
    refresh_token: t.refresh_token,
  });
  if (!session.tokens.refresh_token) session.tokens.refresh_token = t.refresh_token;
  return session.tokens;
}

async function avCallTool(session, name, args) {
  await refreshAvToken(session);
  const attempt = async () => {
    const client = new Client({ name: 'korin', version: '0.1.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(AV_MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${session.tokens.access_token}` } },
    });
    try {
      await client.connect(transport); // MCP initialize handshake
      return await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    } finally {
      try { await client.close(); } catch { /* already closed */ }
    }
  };
  try {
    return await attempt();
  } catch (err) {
    if (/401|unauthor/i.test(err.message || '')) {
      await refreshAvToken(session, true);
      return attempt();
    }
    throw err;
  }
}

function avCallbackPage(ok, error) {
  const payload = ok
    ? "{type:'agentvault-callback',ok:true}"
    : `{type:'agentvault-callback',ok:false,error:${JSON.stringify(error || 'sign-in failed')}}`;
  return `<!doctype html><html><body><p>${ok ? 'Connected to Agent Vault. Returning…' : 'Agent Vault sign-in failed. Returning…'}</p><script>
    try{window.opener&&window.opener.postMessage(${payload},window.location.origin)}catch(e){}
    setTimeout(()=>window.close(),300);
  </script></body></html>`;
}

app.post('/api/agentvault/login', async (req, res) => {
  try {
    const session = avSession(req, res);
    const redirectUri = avRedirectUri(req);
    const clientId = await ensureAvClientId(redirectUri);
    const { verifier, challenge } = createPkcePair();
    const state = createState();
    session.pending = { state, verifier, clientId, redirectUri, exp: Date.now() + 10 * 60 * 1000 };
    res.json({
      authUrl: buildAuthorizeUrl({ clientId, redirectUri, scope: AV_SCOPE, state, challenge }),
    });
  } catch (err) {
    console.error('Agent Vault login start failed:', err.message);
    res.status(502).json({ error: 'Could not start Agent Vault sign-in' });
  }
});

app.get('/callback', async (req, res) => {
  const session = avSession(req, res);
  const done = (ok, error) => res.type('html').send(avCallbackPage(ok, error));
  const { code, state: returnedState, error } = req.query;
  const pending = session.pending;
  session.pending = null; // single-use, whatever happens next
  if (error) return done(false, 'authorization denied');
  if (!pending || Date.now() > pending.exp) return done(false, 'sign-in expired — try again');
  if (!statesEqual(returnedState, pending.state)) return done(false, 'state mismatch');
  if (!code) return done(false, 'no authorization code returned');
  try {
    session.tokens = await avTokenRequest({
      grant_type: 'authorization_code',
      code: String(code),
      client_id: pending.clientId,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
    });
    log('Agent Vault signed in (tokens held server-side; user still grants card/wallet access in Connected apps)');
    return done(true);
  } catch (err) {
    console.error('Agent Vault token exchange failed:', err.message);
    return done(false, 'token exchange failed');
  }
});

app.get('/api/agentvault/status', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const session = avSessions.get(cookies[AV_SESSION_COOKIE]);
  res.json({
    connected: !!session?.tokens?.access_token,
    expiresAt: session?.tokens?.expires_at || null,
  });
});

app.post('/api/agentvault/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  avSessions.delete(cookies[AV_SESSION_COOKIE]);
  res.setHeader('Set-Cookie', sessionCookie('', { secure: req.protocol === 'https', maxAge: 0 }));
  res.json({ ok: true });
});

const AV_ALLOWED_TOOLS = new Set(['get_token_catalog', 'pay_request']);

// Buy `chainstack/celo` currently requests 10000 base units ($0.01 on any of
// its accepted six-decimal stablecoins); payTo comes from Buy's live 402
// payment instructions. KORIN independently checks an emitted Transfer.
const AV_PAY_TO = '0x20faAca5F980E29639A0FCC6dcA6988E18ed333B';
const AV_PAY_TOKENS = {
  USDC: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
  USDT: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
  USAT: '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771',
};
const AV_MIN_BASE_UNITS = 10000n;
const TRANSFER_EVENT = {
  type: 'event',
  name: 'Transfer',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'value', type: 'uint256' },
  ],
};
const lower = (s) => String(s || '').toLowerCase();

function payRequestText(result) {
  const texts = (result?.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text || '')
    .join('\n');
  let structured = '';
  try { structured = result?.structuredContent ? JSON.stringify(result.structuredContent) : ''; } catch { /* ignore */ }
  return `${texts}\n${structured}`;
}

/** Independently verify Agent Vault `pay_request` output against Celo. */
async function verifyPayRequestResult(result, args = {}) {
  const out = { ok: false, paid: false, transactionVerified: false, transferVerified: false, txHash: null };
  if (result?.isError) return { ...out, reason: 'Agent Vault returned isError=true' };
  const text = payRequestText(result);
  if (!/\bstatus=ok\b/i.test(text)) return { ...out, reason: 'pay_request did not report status=ok' };
  if (/\bpaid=false\b/i.test(text)) return { ...out, reason: 'route asked no payment; nothing claimed as paid' };
  if (/\b(status=pending|waiting_on_owner=true)\b/i.test(text)) return { ...out, reason: 'payment pending owner approval; nothing claimed as paid' };
  if (/\bpayment_outcome_unknown\b/i.test(text)) return { ...out, reason: 'payment outcome unknown; check again with the same idempotency key; no retry with a new key' };
  if (!/\bpaid=true\b/i.test(text)) return { ...out, reason: 'pay_request did not report paid=true' };
  out.paid = true;
  if (/\breplay=true\b/i.test(text) && !/0x[0-9a-fA-F]{64}/.test(text)) {
    return { ...out, reason: 'replayed payment has no transaction hash returned; original receipt cannot be rechecked' };
  }
  const hashMatch = text.match(/0x[0-9a-fA-F]{64}/);
  if (!hashMatch) return { ...out, reason: 'paid=true but no payment transaction hash returned' };
  const txHash = hashMatch[0];
  out.txHash = txHash;
  let receipt;
  try { receipt = await publicClient.getTransactionReceipt({ hash: txHash }); }
  catch { return { ...out, reason: 'payment transaction receipt not yet readable; do not retry payment; check the same result' }; }
  if (receipt.status !== 'success') return { ...out, reason: 'payment transaction receipt reverted or not successful' };
  out.transactionVerified = true;

  const chainId = await publicClient.getChainId();
  if (chainId !== 42220) return { ...out, reason: `wrong chain id ${chainId}; expected Celo mainnet 42220` };

  let acceptedTokens = Object.entries(AV_PAY_TOKENS);
  const requestedToken = String(args.token || '').toUpperCase();
  if (requestedToken) acceptedTokens = acceptedTokens.filter(([name]) => name === requestedToken);

  for (const log of receipt.logs || []) {
    const tokenEntry = acceptedTokens.find(([, address]) => lower(address) === lower(log.address));
    if (!tokenEntry) continue;
    let decoded;
    try { decoded = decodeEventLog({ abi: [TRANSFER_EVENT], data: log.data, topics: log.topics }); }
    catch { continue; }
    if (decoded.eventName !== 'Transfer') continue;
    const a = decoded.args;
    if (lower(a.to) !== lower(AV_PAY_TO)) continue;
    if (BigInt(a.value) < AV_MIN_BASE_UNITS) continue;
    out.ok = true;
    out.transferVerified = true;
    out.chainId = 42220;
    out.asset = tokenEntry[1];
    out.token = tokenEntry[0];
    out.amountBaseUnits = BigInt(a.value).toString();
    out.recipient = a.to;
    out.amountUsdAtLeast = '0.01';
    return out;
  }
  return { ...out, reason: 'no matching stablecoin Transfer to Buy payTo with required amount + asset + recipient found' };
}

app.post('/api/agentvault/mcp', async (req, res) => {
  const { tool, arguments: args } = req.body || {};
  if (!AV_ALLOWED_TOOLS.has(tool)) {
    return res.status(400).json({ error: `Tool not allowed: ${String(tool)}` });
  }
  if (tool === 'pay_request') {
    if (!args?.card || typeof args.card !== 'string') {
      return res.status(400).json({ error: 'pay_request requires the wallet card id from get_token_catalog' });
    }
    if (
      typeof args?.maxAmount !== 'string' ||
      !/^\d+(?:\.\d{1,6})?$/.test(args.maxAmount) ||
      Number(args.maxAmount) <= 0
    ) {
      return res.status(400).json({ error: 'pay_request requires maxAmount as a positive USD string with at most 6 decimals' });
    }
    if (args.token != null && !['USDC', 'USDT', 'USAT'].includes(String(args.token).toUpperCase())) {
      return res.status(400).json({ error: 'pay_request token must be USDC, USDT, or USAT' });
    }
    if (!isAllowedPayUrl(args.url || '')) {
      return res.status(400).json({ error: 'pay_request URL must be a Buy gateway route (gateway.usebuy.ai / usebuy.ai)' });
    }
    if (args.method && !['GET', 'POST'].includes(args.method)) {
      return res.status(400).json({ error: 'pay_request method must be GET or POST' });
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  const session = avSessions.get(cookies[AV_SESSION_COOKIE]);
  if (!session?.tokens?.access_token) {
    return res.status(401).json({ error: 'Not connected to Agent Vault — sign in first' });
  }
  let result;
  try { result = await avCallTool(session, tool, args || {}); }
  catch (err) {
    console.error(`Agent Vault tool ${tool} failed:`, err.message);
    if (/refresh token|no refresh/i.test(err.message || '')) session.tokens = null;
    return res.status(502).json({ error: `Agent Vault ${tool} call failed — reconnect if this persists; check the same payment result/key before any retry` });
  }
  // MCP output is returned verbatim; for pay_request KORIN ALSO checks
  // status/paid, Celo receipt, chain, Transfer recipient/token/amount.
  let verification = null;
  if (tool === 'pay_request') {
    try { verification = await verifyPayRequestResult(result, args || {}); }
    catch (err) {
      verification = {
        ok: false,
        paid: /\bpaid=true\b/i.test(payRequestText(result)),
        transactionVerified: false,
        transferVerified: false,
        txHash: payRequestText(result).match(/0x[0-9a-fA-F]{64}/)?.[0] || null,
        reason: 'payment may have occurred; independent verification failed. Do NOT retry with a new key. Check this result / original payment key. ' + err.message,
      };
    }
  }
  return res.json({ result, verification });
});

app.post('/api/v1/fundJob', async (req, res) => {
  // NOTE: acceptance test *contents* are never accepted from the request body.
  // The trusted baseline must be fetched server-side from the repository at
  // baseCommit — otherwise the "original tests" are whatever the caller sent.
  const { repo, issueUrl, amount, employer, agent, workflowFile, acceptanceTests, baseCommit } = req.body;

  if (!repo || !issueUrl || !amount || !employer || !agent || !workflowFile || !baseCommit) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return res.status(400).json({ error: 'repo must be "owner/name"' });
  }
  if (!/^[0-9a-f]{7,40}$/i.test(baseCommit)) {
    return res.status(400).json({ error: 'baseCommit must be a commit SHA' });
  }
  const testPaths = Array.isArray(acceptanceTests) ? acceptanceTests : [];
  if (testPaths.length === 0 || testPaths.some((p) => typeof p !== 'string' || p.length === 0)) {
    return res.status(400).json({ error: 'acceptanceTests must list at least one test file path' });
  }

  try {
    // Fetch the workflow AND the full acceptance test bundle from the repo at
    // baseCommit. Funding fails closed if any baseline file is missing.
    const fetched = await fetchGitHubFile(repo, workflowFile, baseCommit);
    const fetchedTests = await Promise.all(
      testPaths.map((testPath) => fetchGitHubFile(repo, testPath, baseCommit))
    );
    const trustedWorkflow = await recordTrustedWorkflow({
      workflowId: workflowFile,
      workflowContent: fetched.content,
      baseCommit,
      acceptanceTests: testPaths,
      acceptanceTestsContent: fetchedTests.map((t) => t.content),
    });

    state.trustedWorkflow = trustedWorkflow;
    state.job = createJob({
      id: 'job_' + Date.now().toString(36).slice(-6),
      githubIssueUrl: issueUrl,
      acceptanceTests: Array.isArray(acceptanceTests) ? acceptanceTests.join('\n') : (acceptanceTests || ''),
      repository: repo,
      amount,
      token: 'CELO',
      employer: getAddress(employer), // employer address (must match the server's escrow owner onchain)
      agent: getAddress(agent), // agent from request body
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
            const regReceipt = await publicClient.waitForTransactionReceipt({ hash: regTx });
            if (regReceipt.status === 'reverted') throw new Error('registerEvaluator transaction reverted');
            evaluatorRegistered = true;
            log('tx', 'Evaluator registered on-chain');
          }
        }

        const amountWei = parseEther(String(amount)); // amount in CELO (18 decimals)
        const deadline = Math.floor(state.job.deadlineAt / 1000);
        const tx = await escrowWriter.write.fundJob(
          getAddress(agent), // agent from request body (not local in-memory state)
          EVALUATOR_ADDRESS,  // evaluator
          amountWei,
          trustedWorkflow.workflowHash,
          toBytes32Hex(baseCommit, 'baseCommit'),
          deadline,
          { value: amountWei }, // attach native CELO — contract requires msg.value == amount
        );
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
        if (receipt.status === 'reverted') throw new Error('fundJob transaction reverted');

        // Extract jobId from the contract's actual JobFunded event.
        // No block-number fallback: a wrong job id must never be fabricated.
        const fundEvent = receipt.logs.find((l) => {
          try {
            const parsed = escrowWriter.formatEventLog(l);
            return parsed.eventName === 'JobFunded';
          } catch { return false; }
        });
        if (!fundEvent) throw new Error('JobFunded event not found in fundJob receipt');
        onchainJobId = fundEvent.args.jobId.toString();
        state.job.onchainJobId = onchainJobId;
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
      // SHA-256 over workflow + acceptance test bundle fetched from baseCommit
      // (same combined scheme used at evaluate time — this is the tamper baseline)
      baselineHash: state.trustedWorkflow.workflowHash,
      baseCommit: state.trustedWorkflow.baseCommit,
      baselineSource: `github:${repo}@${baseCommit}`,
    });
  } catch (err) {
    console.error('Funding failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/submitCommit', async (req, res) => {
  let { commitSha, prUrl, agent } = req.body;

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
    agent = getAddress(agent);
    // Assign the agent before submitting (job starts as 'open' with no agent)
    const assignResult = assignAgent(state.job, agent);
    if (!assignResult.ok) {
      return res.status(400).json({ error: assignResult.reason });
    }

    const submitResult = submitPR(state.job, {
      prUrl: prUrl || '', // never fabricate a pull-request link
      commitHash: commitSha,
      agentAddress: agent,
    });
    if (!submitResult.ok) return res.status(400).json({ error: submitResult.reason });

    state.selectedCommit = commitSha;

    // On-chain submitCommit when wallet is configured. NOTE the contract
    // requires msg.sender == capability agent (here: KORIN escrow job
    // agent). The evaluator server can only submit when evaluator == agent;
    // otherwise return an UNSIGNED agent transaction payload instead of
    // attempting a doomed evaluator send or claiming on-chain submission.
    let onchainSubmitError = null;
    let onchainSubmitTx = null;
    let onchainSubmitPrepared = null;
    if (escrowWriter && walletClient) {
      try {
        const contractJobId = state.job.onchainJobId;
        if (contractJobId != null) {
          const args = [
            BigInt(contractJobId).toString(),
            toBytes32Hex(commitSha, 'commitSha'),
            state.job.prUrl || '',
          ];
          if (EVALUATOR_ADDRESS === agent) {
            const tx = await escrowWriter.write.submitCommit(
              BigInt(contractJobId),
              args[1],
              args[2],
            );
            const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
            if (receipt.status === 'reverted') throw new Error('submitCommit transaction reverted');
            onchainSubmitTx = receipt.transactionHash;
            log('tx', `Commit submitted on-chain · tx ${tx.slice(0, 16)}…`);
          } else {
            // The agent itself must sign this transaction from `agent`.
            onchainSubmitPrepared = {
              from: agent,
              to: CONTRACT_ADDRESS,
              chainId: 42220,
              functionName: 'submitCommit',
              args,
              value: '0',
              signed: false,
              sent: false,
              requires: `Contract requires msg.sender == job.agent (${agent}); evaluator server cannot relay it.`,
            };
            log('info', `On-chain submitCommit requires the agent itself to sign for ${agent}`);
          }
        } else {
          onchainSubmitPrepared = null;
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
      onchainSubmitTx,
      onchainSubmitPrepared,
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
        ciLogUrl: null, // local evaluator runs are not hosted CI; never fabricate a CI link
        ciLogSource: 'KORIN local evaluator log (returned in ciLog)',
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
      ciLogUrl: null, // local evaluator runs are not hosted CI; never fabricate a CI link
      ciLogSource: 'KORIN local evaluator log (returned in ciLog)',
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
        if (receipt2.status === 'reverted') throw new Error('recordVerdictAndSettle transaction reverted');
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
        if (receipt.status === 'reverted') throw new Error('refund transaction reverted');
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
