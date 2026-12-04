# MERGESET — code work that only gets paid when it passes

**Hackathon:** Celo Agents Open for Business  
**Deadline:** December 7, 10:00am WAT  
**Prize pool:** $5,000 in CELO  
**Status:** Build first (per cross-competition register priority #1)

## The problem

How does someone pay an AI coding agent for completed software work without blindly trusting its claim that the job is done?

Maintainers already pay agents via bounties, but there's no mechanism to ensure the work actually passes acceptance criteria before payment releases. The agent says "done," the maintainer pays, and the tests still fail.

## What MERGESET does

1. **Maintainer opens a GitHub issue** and defines acceptance tests.
2. **Job is funded** in stablecoins (cUSDC/cCELO on Celo) via an ERC-8183-style job escrow.
3. **A coding agent works** under a bounded Altana session wallet — spending cap, approved recipient, expiry.
4. **Agent submits a PR** with commit hash.
5. **Independent evaluator runs CI** against the acceptance tests.
6. **Passing checks release payment.** Failed or expired work triggers a refund to the employer.

This combines onchain job escrow (ERC-8183), reproducible software testing, agent identity (Self Agent ID) and bounded spending (Altana).

## Real user, real job

Use your own CRUX repository. The known missing QNX 8.0 support can become the first job. The demonstration shows a real maintainer creating a task, an agent producing a patch, tests running, and payment being settled against the result. No imaginary business partner required.

## Two-track submission

- **Altana track:** bounded agent wallet and execution
- **Self Agent ID track:** restrict the paid repair service to human-backed agents

Celo permits one project to enter multiple tracks and win up to two. The judging puts substantial weight on actual use and a named user completing a real job.

## Project structure

```
mergeset/
├── package.json          # Vite
├── vite.config.js
├── index.html
├── src/
│   ├── main.js           # App orchestration + UI
│   ├── style.css
│   ├── escrow.js         # ERC-8183 job escrow (create, assign, submit PR, evaluate, pay, refund)
│   ├── ci-verifier.js    # Independent CI evaluation + release/refund decision
│   ├── altana-wallet.js  # Bounded Altana session wallet (cap, recipient, expiry)
│   ├── agent-id.js       # Self Agent ID eligibility registry
│   └── reconcile.js      # Payment reconciliation + proof record
└── tests/
    ├── escrow.test.js
    ├── ci-verifier.test.js
    ├── altana-wallet.test.js
    ├── agent-id.test.js
    └── reconcile.test.js
```

## Getting started

```bash
cd /Users/ikhaisoshuare/Downloads/HOBBY/mergeset
npm install
npm run dev
```

Open http://localhost:5175. Default mode is **mock** (deterministic fixtures, no mainnet).

```bash
npm test        # 5 test files, all passing
npm run build   # Production build succeeds
npm run preview # Preview production build
```

## Test results

```
✓ tests/escrow.test.js      — create, assign, submit PR, evaluate, pay, refund, expiry, validation
✓ tests/ci-verifier.test.js — CI simulation, release/refund decision, evaluation record
✓ tests/altana-wallet.test.js — bounded wallet, spend authorization, cap enforcement, revocation, expiry
✓ tests/agent-id.test.js    — Agent ID holder registry, eligibility validation
✓ tests/reconcile.test.js   — proof record for paid and refunded jobs, verification checks
```

All 5 test files pass (0 failures).

## Live mainnet wiring (before submitting)

1. Obtain Celo credentials (wallet + RPC).
2. Deploy the ERC-8183 job escrow contract to Celo mainnet or Alfajores testnet.
3. Configure Altana bounded session wallets for agents.
4. Integrate Self Agent ID ERC-721 for agent eligibility.
5. Switch to live mode with real credentials.

Until credentials exist, mock mode throws on any mainnet call — MERGESET never silently sends fake transactions.

## Key constraints from the register

- **Celo requires a real external user with a real job completed** — CRUX provides this via QNX 8.0 support as the first job.
- **SPUR / ALIBI / VERITY** — Celo entries predating the Nov 20 build start are not eligible. MERGESET is a fresh build, so this doesn't apply.
- **Judging rewards real jobs completed for named users, actual tagged transactions, and practical value** — MERGESET's proof record delivers all three.
