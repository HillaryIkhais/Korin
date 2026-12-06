# KORIN — payment for code work that actually passes

**Status: frozen.** KORIN is not being actively submitted to the Celo hackathon (deadline Dec 7, 2026). Resources have been concentrated on SLEW (Solana) and INTENTRA (Binance Agent ID). The code below is the last working state of the independent acceptance verifier; it is preserved for reference but is not being actively maintained.

---

You hire a coding agent to fix a bug or ship a feature. The agent submits a pull request and says it is done. You release payment. Then you run the tests and they fail — or worse, the agent changed the acceptance tests so they pass without fixing the problem.

You paid for persuasive completion, not working software.

## What is happening today

A maintainer opens a GitHub issue with acceptance criteria. A coding agent produces a patch. The agent claims the work is complete, payment releases, and the maintainer later discovers the code does not meet the original requirements — or the acceptance workflow itself was altered after funding so the agent graded its own exam. Reviewing incomplete work and chasing refunds costs time and money the maintainer does not have.

## Who experiences this

Software maintainers, small development teams, and businesses outsourcing routine code changes to autonomous agents. Anyone paying for code work without the capacity to verify every submission themselves.

## What it costs them

Payment for work that does not pass acceptance. Manual re-review of every agent submission. Payment disputes with no independent record of what was agreed, what ran, and whether it passed. The agent can rewrite the test that judges its own work, making verification impossible.

## What KORIN changes

KORIN makes payment conditional on independently verified acceptance of the exact submitted code against conditions established before work begins.

At funding time, the acceptance workflow file is read from the repository at its base commit and its SHA-256 hash is pinned. The agent cannot change that hash. When the agent submits a commit, an independent evaluator fetches the workflow at that commit from GitHub, computes its hash, and compares it against the pinned hash. If they differ — the agent rewrote the file that judges its work — payment is refused. If the hash matches and every acceptance test passes at the submitted commit, payment releases.

The mechanism is one comparison: the workflow hash observed at evaluation versus the workflow hash pinned at funding. Everything else follows from it.

## Why Celo

Celo provides the stablecoin settlement rail for the paid job. Payment is an actual economic outcome released onchain when verification passes, or refunded to the employer when it does not. Altana provides the agent's constrained spending authority: a session key with a spend cap, approved recipient, and expiry, enforced onchain by the wallet contract. Removing Celo removes the settlement that makes payment conditional; removing Altana removes the bounded authority that lets an agent spend only what it is permitted to.

## How the user experiences it

1. Open KORIN and fund a job tied to a GitHub issue. Paste the repository, the acceptance tests, and the acceptance workflow file.
2. KORIN reads the workflow at the base commit, hashes it, and pins the hash as the immutable funding-time record.
3. The agent works under a bounded Altana session and submits a pull request with a commit hash.
4. An independent evaluator fetches the workflow at the submitted commit, verifies its hash matches the pinned hash, and runs the acceptance tests for real against that commit.
5. All tests pass and the workflow is intact → payment releases to the agent. Workflow tampered or tests fail → payment is refused and the employer is refunded.
6. A signed acceptance receipt records the original repo, base commit, workflow hash pinned vs observed, submitted PR and head SHA, test results, evaluator signature, and receipt hash. Anyone can inspect it.

## What you can verify

The pinned workflow hash and the observed workflow hash are both visible side by side. Test results show how many passed and failed, with failure names. The acceptance receipt is signed by the evaluator and its hash can be recomputed by anyone. KORIN never claims a test ran when it did not, and never presents a simulated CI result as evidence.

## How to use it

Run locally:

```bash
npm install
npm run dev
```

Open http://localhost:5175. Fund a job, submit a commit, and run the independent evaluation. The demo repo (a CRUX QNX 8.0 build target) is included so you can run the full flow immediately: fund, submit the tampered commit, watch payment refused; submit the clean commit, watch payment released.
