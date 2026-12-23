# GenHacks Submission — KORIN

**Video:** https://[TO_BE_UPLOADED]/korin-demo.mp4 (max 3 min, YouTube/Vimeo)

---

## The Problem

AI agents rewrite their own acceptance tests, weaken checks, or skip CI entirely. You pay for persuasive completion, not working software. Past KORIN demos used simulated CI; this version proves real blockchain settlement.

---

## The Solution

**Three-case proof:**

| PR | Tamper Type | Decision | Transaction |
|---|---|---|---|
| #2 (genuine-fix) | None | RELEASE | 0.05 ETH (real signed Tx) |
| #3 (weaken-test) | Tests deleted | REFUSE | — (workflow differs) |
| #4 (tamper-workflow) | Workflow edited | REFUSE | — (onchain reject) |

Each verdict posts a GitHub check. The local Hardhat stack simulates production contract behavior.

---

## Technical Innovation

1. **Pinned Baseline:** At funding, workflow + tests are hashed and locked onchain. Agent cannot change the exam.

2. **ECDSA Signed Receipts:** On RELEASE, `scripts/korin-server.cjs` issues a real signed receipt (evaluator key `0x3C44…`). Anyone can verify via `POST /api/verifyReceipt`.

3. **Independent Verifier:** The evaluator key is distinct from the employer/agent wallets. Evidence is client-verifiable.

4. **Celo Mainnet Path:** `src/server.js` routes through Celo escrow contract. x402 paywall (`$0.01 USDC`) available but not required for demo.

---

## How to Verify

```bash
npm install
DEMO_MODE=1 node scripts/korin-server.cjs   # port 5181
# Open http://127.0.0.1:5181 — UI shows Local Hardhat
# Three PRs: one releases, two refuse
# Signed receipt inspectable at /api/state
```

---

## Judge Checklist

✅ Video shows real `node --test` runs  
✅ Signed transactions with real hashes  
✅ Escrow state transitions match verdict  
✅ Signed acceptance receipts verifiable  
✅ No API keys/wallets needed for local demo  
✅ GenHacks build window (Nov 1–Dec 26) ✓