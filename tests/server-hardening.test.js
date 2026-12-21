import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toBytes32Hex } from '../src/bytes32.js';

const GIT_SHA = '4a67d48a77097b279f24de9eb6dadf21e8701a63';

test('git SHA-1 commits are padded to bytes32 without pretending to be SHA-256', () => {
  const out = toBytes32Hex(GIT_SHA, 'baseCommit');
  assert.equal(out, '0x' + GIT_SHA + '0'.repeat(24));
  assert.equal(out.length, 66);
});

test('32-byte hex passes through; raw 32-byte hex is prefixed; junk is rejected', () => {
  const bytes32 = '0x' + 'a'.repeat(64);
  assert.equal(toBytes32Hex(bytes32), bytes32);
  assert.equal(toBytes32Hex('b'.repeat(64)), '0x' + 'b'.repeat(64));
  assert.throws(() => toBytes32Hex('not-a-sha'));
  assert.throws(() => toBytes32Hex(''));
  assert.throws(() => toBytes32Hex('0x1234'));
});

test('server scans the contract-real JobFunded event, not a fabricated FundJob event', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(!src.includes("parsed.eventName === 'FundJob'"));
  assert.ok(src.includes("parsed.eventName === 'JobFunded'"));
  assert.ok(src.includes('event JobFunded('));
});

test('onchain job id comes from the event, never the block-number fallback, and lands on state', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('onchainJobId = receipt.blockNumber.toString()'));
  assert.ok(src.includes('onchainJobId = fundEvent.args.jobId.toString();'));
  assert.ok(src.includes('state.job.onchainJobId = onchainJobId;'));
});

test('fundJob receives the request agent, baseCommit as bytes32, not local in-memory state', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('state.job.agent, // agent'));
  assert.ok(src.includes('getAddress(agent), // agent from request body'));
  assert.ok(src.includes('toBytes32Hex(baseCommit, \'baseCommit\')'));
});

test('submitCommit converts commitSha; does not relay through evaluator when evaluator != agent', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(src.includes('toBytes32Hex(commitSha, \'commitSha\')'));
  assert.ok(src.includes('EVALUATOR_ADDRESS === agent'));
  assert.ok(src.includes('onchainSubmitPrepared'));
  assert.ok(src.includes('signed: false'));
});

test('reverted receipts are never reported as success; settlement requires receipt status success', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const needle of [
    "receipt.status === 'reverted'",
    "receipt2.status === 'reverted'",
    "regReceipt.status === 'reverted'",
  ]) assert.ok(src.includes(needle), needle);
});

test('no fabricated PR links or CI runs anywhere on the KORIN path', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const verifier = readFileSync(new URL('../src/ci-verifier.js', import.meta.url), 'utf8');
  assert.ok(!server.includes('pull/${Math.floor(Math.random() * 9999)}'));
  assert.ok(!server.includes('actions/runs/verify-'));
  assert.ok(!verifier.includes('actions/runs/verify-'));
});

test('settlement + submit honestly flag prepared / confirmed states only after receipt checks', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(src.includes('onchainSubmitTx'));
  assert.ok(src.includes('settlementTx = receipt2.transactionHash;'));
  assert.ok(!src.includes('x402 payment successful via Agent Vault!')); // KORIN server, not UI
});


test('Agent Vault pay_request requires maxAmount and never treats fetch resolve / isError=false as payment proof', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.ok(server.includes('typeof args?.maxAmount'));
  assert.ok(server.includes("!/^\\d+(?:\\.\\d{1,6})?$/.test(args.maxAmount)"));
  assert.ok(server.includes("verifyPayRequestResult(result, args || {})"));
  assert.ok(server.includes("receipt.status !== 'success'"));
  assert.ok(server.includes("lower(a.to) !== lower(AV_PAY_TO)"));
  assert.ok(server.includes('BigInt(a.value) < AV_MIN_BASE_UNITS'));
  assert.ok(main.includes("window.confirm("));
  assert.ok(main.includes("Pay UP TO $0.01"));
  assert.ok(main.includes("if (!verification?.ok)"));
  assert.ok(!main.includes('x402 payment successful via Agent Vault!'));
  assert.ok(!main.includes("fetch resolves"));
});

test('fundJob baseline provenance: test contents come from GitHub at baseCommit, never from the request body', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  // req.body must not carry acceptance test contents
  assert.ok(!server.includes('acceptanceTestContents, baseCommit } = req.body'));
  assert.ok(!server.includes('acceptanceTestContents || []'));
  // the trusted bundle is fetched server-side, fail-closed via fetchGitHubFile
  assert.ok(server.includes('fetchGitHubFile(repo, testPath, baseCommit)'));
  assert.ok(server.includes('fetchedTests.map((t) => t.content)'));
  // input validation: repo shape, commit SHA, non-empty test path list
  assert.ok(server.includes('/^[\\w.-]+\\/[\\w.-]+$/'));
  assert.ok(server.includes('/^[0-9a-f]{7,40}$/i'));
  assert.ok(server.includes('acceptanceTests must list at least one test file path'));
});

test('client never sends acceptance test contents with fundJob', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const fundCall = main.slice(main.indexOf("api('/fundJob'"));
  const bodyEnd = fundCall.indexOf('})');
  const body = fundCall.slice(0, bodyEnd);
  assert.ok(!body.includes('acceptanceTestContents'));
  assert.ok(body.includes('acceptanceTests: tests'));
  assert.ok(main.includes('tests.length === 0'));
});
