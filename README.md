<p align="center">
  <img src="brand/korin-logo-dark.png" alt="KORIN — escrow for agent work" width="480" />
</p>

# KORIN — payment for code work that actually passes

You hire an AI coding agent to fix a bug or ship a feature. The agent submits a pull request and says it is done. You release payment. Then you run the tests and they fail — or worse, the agent changed the acceptance tests so they pass without fixing the problem.

You paid for persuasive completion, not working software.

## The demo video

`demo/korin-film.mp4` — ~2:10, 1920×1080. Narration is **free espeak-ng** TTS (GPL-3.0 license),
rendered locally; the footage is the real local stack (real contract, real git
checkout, real `node --test` run, real signed transactions, real signed
acceptance receipts). Captions: `demo/korin-film.srt` — 26 sentence cues at
centisecond precision.

The film is honest about its chain: every frame labels the run as
**LOCAL HARDHAT CHAIN (chainId 31337)**. The same contract is deployed on Celo
mainnet at `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4`; onchain event checks
show **two funded synthetic test jobs, one of which was submitted and settled**,
with verifiable transaction hashes. Neither is a real customer job.
See [`EVIDENCE.md`](EVIDENCE.md) for the full local-vs-mainnet table.


## What is happening today

A maintainer opens a GitHub issue with acceptance criteria. A coding agent produces a patch. The agent claims the work is complete, payment releases, and the maintainer later discovers the code does not meet the original requirements — or the acceptance workflow itself was altered after funding so the agent graded its own exam. Reviewing incomplete work and chasing refunds costs time and money the maintainer does not have.

## Who experiences this

Software maintainers, small development teams, and businesses outsourcing routine code changes to autonomous agents. Anyone paying for code work without the capacity to verify every submission themselves.

## What it costs them

Payment for work that does not pass acceptance. Manual re-review of every agent submission. Payment disputes with no independent record of what was agreed, what ran, and whether it passed. The agent can rewrite the test that judges its own work, making verification impossible.

## What KORIN changes

KORIN makes payment conditional on independently verified acceptance of the exact submitted code against conditions established before work begins.

At funding time, the acceptance workflow file and acceptance test files are read from the repository at its base commit, and their combined SHA-256 hash is pinned as the immutable funding-time record. The agent cannot change that hash without detection.

When the agent submits a commit, an independent evaluator fetches the workflow and acceptance test files at the submitted commit from GitHub, computes their hash, and compares it against the pinned hash. If they differ — the agent rewrote the file that judges its own work — payment is refused. If the hash matches and every acceptance test passes at the submitted commit, payment releases.

## Why Celo

Celo is the settlement rail: the escrow is an onchain contract, and the
payment is a real transfer released by that contract when verification passes
(or refunded to the employer when it does not). The backend already speaks
Celo mainnet — `https://forno.celo.org`, chainId 42220 — with the escrow
contract deployed at `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4`, an
x402-protected evaluation route (`eip155:42220`, Celo facilitator) and an
ERC-8004 agent registration route against the Celo Identity Registry
`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`.

What exists in code is not the same as what has been executed on mainnet, and
this README does not blur the two: the recorded demo runs on a local chain and
says so on screen. Mainnet escrow transactions, ERC-8004 registration, two
synthetic funded test jobs, one synthetic settlement, and a separate x402
payment **have been executed**; genuine Agent Vault `pay_request`, a paid
KORIN evaluation payment, corrected-wallet attribution, real customer use,
and ERC-8004 registration-origin attribution are **not proven**. See
[`EVIDENCE.md`](EVIDENCE.md).


## How the user experiences it

1. Open KORIN and fund a job tied to a GitHub issue. Paste the repository, the acceptance tests, and the acceptance workflow file.
2. KORIN reads the workflow and acceptance tests at the base commit, hashes them together, and pins the hash as the immutable funding-time record.
3. The agent works and submits a pull request with a commit hash.
4. An independent evaluator fetches the workflow and acceptance tests at the submitted commit, verifies their hash matches the pinned hash, and runs the acceptance tests for real against that commit.
5. All tests pass and the workflow is intact → payment releases to the agent. Workflow tampered or tests fail → payment is refused and the employer is refunded.
6. A signed acceptance receipt records the original repo, base commit, workflow hash pinned vs observed, submitted PR and head SHA, test results, evaluator signature, and receipt hash. Anyone can inspect it.

## What you can verify

The pinned acceptance bundle hash and the observed acceptance bundle hash are both visible side by side. Test results show how many passed and failed, with failure names. The acceptance receipt is signed by the evaluator and its hash can be recomputed by anyone. KORIN never claims a test ran when it did not, and never presents a simulated CI result as evidence.

## How to use it

Run the real demo stack locally (Hardhat chain + the deployed escrow + a real
git worktree per evaluation):

```bash
npm install
DEMO_PORT=5181 node scripts/korin-server.cjs
```

Open http://127.0.0.1:5181. The banner tells you which chain you are talking
to. Fund a job, submit the tampered commit, watch the payment refused; submit
the clean commit, watch the payment released.

The demo repository (`demo/repo`) is a stand-in for the CRUX QNX 8.0 build
target with real executable acceptance tests and real git commits, so the
whole flow runs immediately: fund → submit the tampered commit → payment
refused; submit the clean commit → payment released.

The Vite app (`npm run dev`) and the hosted backend (`src/server.js`) are the
product surfaces; the demo server above is the one the video uses.

