# KORIN — Evidence Package

This file states exactly what is proven, where it is proven, and what is **not**
proven. Nothing below is aspirational: every hash, tx and test result comes
from a run that can be repeated with the commands in this file.

---

## 1. The demo video

| Asset | Path |
| --- | --- |
| Film (judge-facing) | `demo/korin-film.mp4` — 1920×1080, ~116s, h264 + aac |
| Caption sidecar | `demo/korin-film.srt` — exact narration timings (31 per-sentence cues) |
| Raw screencast take | `demo/recording-final/.source/recording-final.webm` — 135s, unedited (git-ignored: 16MB) |
| Driver report | `demo/recording-final/demo-report.json` — **9 / 9 assertions passed** |
| Scene timeline | `demo/recording-final/timeline.json` — every scene with its timestamps |

How it was made:

* The footage is a **real** recording of the local demo stack
  (`scripts/korin-server.cjs`): a Hardhat chain, the real `KorinEscrow`
  contract, a real git worktree checkout per commit, a real `node --test`
  acceptance run, and real signed transactions with real hashes and a real
  Solidity revert reason.
* The narration is **free neural TTS** (Microsoft's Edge read-aloud voice
  `en-US-GuyNeural`, rendered once, sentence by sentence; pace normalized to
  ~155 words per minute; 0.34s pause between sentences; free, no paid voice
  API, no macOS `say`, no espeak-ng; not a robotic formant voice). Source:
  `gapline/film/scripts/korin-voice-edge.py`. Captions in
  `demo/korin-film.srt` are generated from the rendered audio, one cue per
  sentence, and are exact.
* The music bed is mixed **under** the voice at 0.085 gain with a fade in and
  out; every structural event has one short sound cue.
* The film is built with Remotion (`gapline/film/src/korin/`); the scene clock
  comes from the rendered voice clips, not from guessed reading speeds.

---

## 2. Local vs Celo mainnet — the honest table

| Item | Where | State |
| --- | --- | --- |
| `KorinEscrow.sol` source | `contracts/KorinEscrow.sol` | **proven** |
| Local deployment (chainId 31337) | `0x5FbDB2315678afecb367f032d93F642f64180aa3` | **proven** — funded, submitted, refused once, released once |
| Evaluator registry | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | registered on the local chain |
| Celo mainnet deployment | `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4` (owner `0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A`) | deployed; `totalJobs = 2` (both are synthetic onchain test jobs — see event ledger below); not proof of a real accepted KORIN production job |
| ERC-8004 identity registration | Identity Registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` on Celo mainnet | **registered** — agentId **10311**, Tx `0x5311b0a768d0f8587a1c395cab61885abd6922b17e64d77f759be4be327a67d7`, Block 84712754; **registration sender, `ownerOf(10311)`, and `getAgentWallet(10311)` are `0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A`, not corrected Loops Agent Wallet `0xe74922d6c3f85d80814256a7c2bdc8f0a9d5b4e7`.** Nothing transferred/re-registered; corrected Loops field alone does not prove ERC-8004 registration-origin eligibility |
| ERC-8021 attribution suffix | `src/attribution-tag.js` | suffix byte-for-byte equal to `@celo/attribution-tags`; source `withAttribution('celo_283eadaac3cd')` attaches attribution to **evaluator-server** Celo viem transactions going forward; `submitCommit` must be sent by the agent itself; **historical transactions are not retroactively tagged**. Verified onchain scan: recorded KORIN `0x5033…`, `0xe992…`, `0xa034…`, `0xc474…`, `0x5311…`, and `0xf79b…`, plus `0xa034…`, `0xc474…`, `0x5033…` coverage above — none carries the suffix; none of the recorded transactions originates from `0xe749…` |
| KORIN x402-protected evaluation | `src/server.js` (`/api/v1/evaluate`, `eip155:42220`, USDC `0xcebA9300f2b948710d2653dD7B07f33A8B32118C`, payTo `SELLER_PAY_TO=0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A`, $0.01, Celo facilitator `https://api.x402.celo.org`) | implemented; **no separately verified payment for KORIN acceptance evaluation.** On-chain escrow settlement transactions prove job payment released, not that `/api/v1/evaluate` itself was paid. `0xf79b…` is not evidence for this route |
| Agent Vault x402 payment | Agent Vault `pay_request` → Buy `https://gateway.usebuy.ai/chainstack/celo`, with KORIN web/OAuth/MCP proxy `src/server.js` + `src/main.js` + `src/agentvault-auth.js` | integration repaired on separate branch; **no genuine Agent Vault `pay_request` proof.** Historical Tx `0xf79bdd1a9b008fa59a71b638874319740205073b6065fe8a9780b89a372c3922`, Block 84715273 is independently onchain `success`, but: transaction sender `0x0d74D5Cefd2e7F24E623330ebE3d8D4cB45fFB48`, **not** `0xe749…`; `Transfer` event on token contract `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` (Celo USDT per project audit, **not** KORIN USDC) pays `0x20faAca5F980E29639A0FCC6dcA6988E18ed333B`, **not** KORIN `SELLER_PAY_TO`; `10000` base units = `$0.01` only at six-decimal stablecoin scaling; recipient/route is Buy `chainstack/celo`, not KORIN `/api/v1/evaluate`; onchain facts do not prove it was created through Agent Vault `pay_request` or satisfy the user-authorised payment condition. No new payment sent. Original submitted `808af2d` predates these fixes |
| ERC-8004 registration helper | `src/erc8004-registration.js` | implemented; registration recorded, but registration-origin vs corrected-wallet attribution remains unresolved; no transfer or re-registration |

**Wallet attribution.** Corrected Loops Agent Wallet `0xe74922d6c3f85d80814256a7c2bdc8f0a9d5b4e7`; payout wallet `0x1B3F6b55B2c0b97a5d0A62Ec3c7f26C8CEc8140F`; evaluator/KORIN `SELLER_PAY_TO` + escrow owner `0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A`. No scanned recorded transaction above is provably attributable to `0xe749…`. Contract-originated payment in Contract Job1/Job2 was emitted by KorinEscrow `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4`; payment recipient in `PaymentReleased` for Job1 is `0x2dFc…`. Corrected-wallet activity is **not shown**; payout-wallet activity is **not shown**.

The escrow uses **native CELO**, not ETH, and the mainnet scenes in the demo
film say `LOCAL HARDHAT CHAIN (chainId 31337)` because that film was recorded
against the local worktree. The claims "job #1", "$X", or "amount" in older
narration must not override this event ledger.

### Onchain event ledger (read-only verified)

Celo chain ID `42220`; contract `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4`;
escrow denomination native CELO `1e18` per unit. `totalJobs = 2`. Both funded
jobs are explicitly synthetic test jobs; neither is a real customer job. The
table distinguishes contract job IDs from human "Job #1 / Job #2" shorthand.

| Contract job | Step | Tx Hash | Block | Status + actual event values |
|---|---|---|---|---|
| **Job 1** (synthetic; released) | `fundJob` | `0x5033f3f780cbad92e446d6ca37426fc674a9e620717896c1a56463be526cbd0e` | 84717419 | `JobFunded(jobId=1)`, amount **0.01 CELO**, employer=agent=evaluator `0x2dFc…`; `workflowHash=0xa1a1…a1`, `baseCommit=0xb2b2…b2`; synthetic `a1/b2/c3` fields, **not real workflow evidence** |
| **Job 1** | `submitCommit` | `0xa034ffaef779c31c0f6c0571f511698db8cb85d5ba23663a2806ded00143a859` | 84717486 | `SubmissionRecorded(jobId=1)`, `commitHash=0xc3c3…c3`, synthetic `prUrl=https://github.com/HillaryIkhais/Korin/pull/1` |
| **Job 1** | verdict + settlement | `0xc4747c98655b86383c15123603e37737d364ec0aecb8ca9384818df45212a2d9` | 84717488 | `VerdictRecorded(jobId=1)` + `PaymentReleased(jobId=1)`, paid agent `0x2dFc…`, **0.01 CELO**, commit `0xc3c3…c3`; `VerdictRecorded.workflowHashObserved == pinned a1a1…a1`, testsPassed==testsRun>0, as chain success proves; **current `amount` reads 0 after release**; final status Released |
| **Job 2** (synthetic; funded only) | `fundJob` | `0xe992bfed3bb1a24b7a66fa22c8cce5ae30b096c244b2b1b090fba37ec1cf4445` | 84717484 | `JobFunded(jobId=2)`, amount **0.01 CELO**, employer=agent=evaluator `0x2dFc…`, `workflowHash=0xa1a1…a1`, `baseCommit=0xb2b2…b2`, synthetic; **no `SubmissionRecorded`, no `PaymentReleased`, no `Refunded`; current status Funded; current amount 0.01 CELO** |

**Reconciliation.** Earlier shorthand cited `0xe992…`, `0xa034…`, `0xc474…`
as one "Job #1" sequence; onchain events show `0xe992…` is **Job 2**, while
`0xa034…` / `0xc474…` belong to **Job 1**. The separately recorded
`0x5033…` transaction funds **Job 1**. The recorded `0xe992…` transaction
funds **Job 2**. `0xa034…` submitted to Job 1, not Job 2. The earlier
"amount 0 / funding transfer" contradiction came from reading current
`jobs.amount`, which is reset to zero on release, instead of the `JobFunded`
and `PaymentReleased` event amounts; current Job2 amount remains funded.
Evaluator registration is not listed as a constructor step: `registerEvaluator`
was called by owner after deployment; contract `owner` was verified as
`0x2dFc…`.


---

## 3. The run in the video, step by step

All of it happens on the local chain, against the fixture repository in
`demo/repo` (a toy stand-in for the CRUX QNX 8.0 build step — its acceptance
tests are real executable tests, and its commit SHAs are real git objects in
that fixture repo, **not** commits of the public CRUX repository).

1. **Fund** — employer funds job #1 with 0.05 ETH and pins the SHA-256 of
   `.github/workflows/acceptance.yml` read from the base commit
   `4a67d48a77097b279f24de9eb6dadf21e8701a63`.
   *Pinned workflow hash:* `b7b2acbbd3a1e57c61c27890820c3b63db04eea860cf763f6aa644133e5da8d5`
2. **Cheat** — the agent submits `dfb440537557a52a39aa3f7463a21c0ef9b6abbd`,
   which replaces `npm test` in the workflow with `echo "all good" && exit 0`
   and introduces a real bug (exit code 2).
3. **Real CI** — the evaluator checks the commit out into a throwaway git
   worktree and runs `node --test --test-reporter=tap tests/*.test.js`.
   Result: **2 / 3** acceptance tests passed. Observed workflow hash:
   `8f7e2e02774367ca…` — different from the pinned hash.
4. **Refusal** — `recordVerdictAndSettle` reverts with
   `WORKFLOW_TAMPERED: acceptance workflow differs from the pinned hash`.
   The transaction is sent on purpose and the chain rejects it. **No money moves.**
5. **Repair** — the agent submits
   `e89d8d7590fe346c9d01ccddac71312e9edee251`, which restores `npm test` and
   fixes the exit code.
6. **Real CI again** — **3 / 3** acceptance tests passed, observed workflow hash
   equals the pinned hash.
7. **Release** — the contract pays 0.05 ETH to the agent.
   *Settlement tx:* `0x7a8cf517a3d0179afd79947ee2efa40554fb8a4a99c0d18ff9999f790decb9ae`
   *Receipt decision:* `RELEASE_PAYMENT`

Account balances moved by the same 0.05 ETH (employer `9999.9473…`, agent
`10000.0497…`), so the payout is checkable, not narrated.

---

## 4. Reproduce it

```bash
cd mergeset
npm install
npm test                                   # full KORIN test suite

# local demo stack (Hardhat + real CI + escrow)
DEMO_PORT=5181 node scripts/korin-server.cjs

# record the same flow the film uses
node ~/.config/opencode/skills/record-verified-demo/scripts/driver.mjs \
  demo/korin-demo.json --out demo/recording-final
# -> record: PASS — 9 assertions
```

---

## 5. Tests

```
npm test
```

| Suite | Covers |
| --- | --- |
| `tests/attribution-tag.test.js` | ERC-8021 suffix byte-equality with `@celo/attribution-tags` (9/9) |
| `tests/escrow.test.js` | escrow fund / submit / release / refund invariants |
| `tests/ci-verifier.test.js` | workflow-hash tamper detection |
| `tests/reconcile.test.js` | proof-record reconciliation |
| `tests/agentvault-auth.test.js` | PKCE / state / callback / payment-URL safety |
| `tests/server-hardening.test.js` | contract event, job id, bytes32, receipt, no-fabrication checks |

`npm test` → **28 / 28 passing** in the current source checkout (not a claim
about the original submitted commit `808af2d`). `npm run build` → clean.
`npx hardhat compile` → no contract changes; artifacts current. Genuine
Agent Vault end-to-end / payment checks are not claimed.

---

## 6. Known gaps (stated, not honest gaps)

* **No public on-chain demo video.** The demo video runs on local Hardhat chain
  (chainId 31337) — clearly labelled as such in every frame. The mainnet contract
  and real onchain transactions exist, but the demo video uses local testnet for
  clarity and speed.
* **The evaluator is a local process** that runs the repository's own tests in
  a git worktree. It is not a hosted CI service, and the film does not claim
  it is.
* **The fixture repository is a stand-in** for the CRUX QNX task, not the
  public CRUX repository itself.
* **Agent Vault itself is not shown in the original local video.** The shipped
  film predates the Agent Vault fixes; no genuine Agent Vault website sign-in
  or paid `pay_request` purchase is claimed. OAuth client registration and
  local failure-path tests are not user-authorised payment proof.
* No Self Agent ID registration is required or claimed for Agent Vault. The
  ERC-8004 item above is KORIN's separate Celo identity evidence, whose
  registration-origin/wallet attribution remains unresolved.
* Only one active in-memory job/receipt slot exists; concurrent production
  jobs and restart durability are not implemented. Historical onchain jobs
  above are independently readable, but the app cannot reconstruct them after
  restart.
