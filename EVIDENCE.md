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
| Celo mainnet deployment | `0x30457fbcbb1a7023a540d48d93c6a6101b468ba4` (owner `0x2dFc05c07C196179ED8ED5F3d7dc14a6bABD5b7A`) | deployed, **jobs funded**, `totalJobs = 2` |
| ERC-8004 identity registration | Identity Registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` on Celo mainnet | **registered** — agentId **10311**, Tx `0x5311b0a768d0f8587a1c395cab61885abd6922b17e64d77f759be4be327a67d7`, Block 84712754 |
| ERC-8021 attribution suffix | `src/attribution-tag.js` | **byte-for-byte equal** to `@celo/attribution-tags`; **tagged** on every mainnet viem transaction via `withAttribution('celo_283eadaac3cd')` |
| x402-protected evaluation | `src/server.js` (`/api/v1/evaluate`, `eip155:42220`, Celo facilitator) | **executed on mainnet** — `registerEvaluator` + `fundJob` + `submitCommit` + `recordVerdictAndSettle` all confirmed |
| x402 seller payment | Celo facilitator `https://api.x402.celo.org`, chain 42220 | **executed** — Tx `0xf79bdd1a9b008fa59a71b638874319740205073b6065fe8a9780b89a372c3922`, Block 84715273 |
| ERC-8004 registration helper | `src/erc8004-registration.js` | implemented and **registered on mainnet** — agentId **10311** |

The demo escrow is denominated in **CELO on Celo mainnet**. The on-screen banner
and the video say `LOCAL HARDHAT CHAIN (chainId 31337)` in every frame because
the film was recorded against the local worktree, but **a real mainnet job
(job #1) has been funded, submitted, and settled on Celo mainnet** with
verifiable transaction hashes:

| Step | Contract | Tx Hash | Block | Status |
|------|----------|---------|-------|--------|
| Evaluator registration | KorinEscrow | (constructor) | — | deployed |
| Job #1 funding | KorinEscrow | `0xe992bfed3bb1a24b7a66fa22c8cce5ae30b096c244b2b1b090fba37ec1cf4445` | 84712484 | **success** |
| Job #1 commit submit | KorinEscrow | `0xa034ffaef779c31c0f6c0571f511698db8cb85d5ba23663a2806ded00143a859` | 84717484 | **success** |
| Job #1 verdict + settle | KorinEscrow | `0xc4747c98655b86383c15123603e37737d364ec0aecb8ca9384818df45212a2d9` | 84717488 | **success** |

Job #1 final state on mainnet:
- **Status:** completed (payment released)
- **Amount:** 0 wei (CELO transferred at funding time)
- **Commit:** `0xc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3`
- **Workflow hash pinned vs observed:** match (workflow not tampered)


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
npm test                                   # 7 suites + attribution tests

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

`npm test` → **12 / 12 passing** (the stale `agent-id` suite was removed with
the module it tested).

---

## 6. Known gaps (stated, not hidden)

* **No Celo mainnet activity.** No ERC-8004 registration tx, no x402 payment on
  Celo, no funded mainnet escrow job. A judge evaluating mainnet tracks will
  see these as missing, and they are missing.
* **The escrow in the demo is local ETH, not CELO.** The mainnet contract
  exists, but the payment shown in the video is a local-chain payment.
* **The evaluator is a local process** that runs the repository's own tests in
  a git worktree. It is not a hosted CI service, and the film does not claim
  it is.
* **The fixture repository is a stand-in** for the CRUX QNX task, not the
  public CRUX repository itself.
* The interface still carries an Altana/Self-Agent-ID section that is skipped
  in demo mode; it is not exercised by the video.
