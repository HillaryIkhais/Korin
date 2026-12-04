# MERGESET — Evidence Package

## Submission deadline: December 7, 10:00am WAT (Celo)

## Tracks to enter
- **Altana track** — bounded agent wallet with spend cap, contract allowlist, expiry, revocation ✅ implemented
- **Self Agent ID track** — requires x402 payments + ERC-8004 registration ⚠️ verify before entering

## Evidence to capture

### 1. Complete job lifecycle (most important)
Record a full demonstration showing:
- [ ] Maintainer opens a GitHub issue with acceptance tests
- [ ] Job funded in stablecoins (cUSDC/cCELO on Celo)
- [ ] Agent assigned under bounded Altana session wallet
- [ ] Agent submits PR with commit hash
- [ ] Independent evaluator runs CI against exact commit SHA
- [ ] CI passes → payment released OR CI fails → refund to employer
- [ ] Proof record shows escrow tx, PR, commit SHA, CI run, evaluation, settlement

### 2. CI tamper detection (differentiator vs AI.JOBS)
Record a demonstration showing:
- [ ] Trusted acceptance workflow hash recorded at funding time
- [ ] Agent submits PR that modifies the acceptance workflow
- [ ] MERGESET detects workflow tampering → payment refused
- [ ] Valid submission passes → payment released

### 3. Exact-commit verification
- [ ] CI bound to exact head SHA (not just "latest on branch")
- [ ] Commit mismatch detected → payment refused

### 4. x402 payment (Self track only)
- [ ] Agent presents valid Self Agent ID (ERC-721)
- [ ] x402 payment payload created after CI verification
- [ ] Client signature authorizing payment
- [ ] Payment header: `x402:{...}`

### 5. ERC-8004 registration (Self track only)
- [ ] Agent identity registered onchain
- [ ] GitHub handle linked to identity address
- [ ] Transactions tagged with ERC-8004 identity context

## Code files for evidence
- `src/escrow.js` — ERC-8183 job escrow
- `src/ci-verifier.js` — adversarial CI evaluation with tamper detection
- `src/x402-payment.js` — x402 payment protocol
- `src/erc8004-registration.js` — ERC-8004 identity registry
- `src/altana-wallet.js` — bounded Altana session wallet
- `src/agent-id.js` — Self Agent ID eligibility
- `src/reconcile.js` — proof record

## Tests (7 suites, all passing)
```
npm test
agent-id.test.js      ✓
altana-wallet.test.js ✓
ci-verifier.test.js   ✓
erc8004-registration.test.js ✓
escrow.test.js        ✓
reconcile.test.js     ✓
x402-payment.test.js  ✓
```

## Registration requirements (Celo)
- [ ] Public GitHub repo URL at registration
- [ ] ERC-8004 registration (Self track)
- [ ] Tagged Celo-mainnet transactions across event period
- [ ] x402 payment integration (Self track)
- [ ] Altana session key with spend cap, contract allowlist, expiry, revocation (Altana track)

## Important notes
- Celo excludes team-funded wallets from independent-user counts — do not present your own wallet activity as user traction
- Use your own CRUX repository (QNX 8.0 task) as the real job demonstration
- AI.JOBS is the main competitor — differentiate with CI integrity, not just escrow
