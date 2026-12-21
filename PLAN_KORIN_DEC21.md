# KORIN Build Plan — Checkpoint × Lineage (Dec 21 13:00 WAT → Dec 27 13:00 WAT) + GenHacks (Dec 26 23:00 WAT)

> **STATUS: PRE-KICKOFF SPEC.** Written Dec 20. This is planning/notes only — no code changes
> before kickoff (Checkpoint freeze: no new commits Dec 14 → Dec 21 13:00 WAT).
> The 4 local commits (26dc099, c070296, c4cdecd, 3ee556b) are held until kickoff, then pushed
> as the "last commit before kickoff" starting point.

## 0. The one-line goal

**A maintainer can commission code work through GitHub, and KORIN independently proves the
original acceptance tests — pulled from the original commit, run unmodified in an isolated
container, with the result posted on the actual PR — before any payment is released.**

Three demo cases must work end-to-end:

| # | Agent behavior | KORIN verdict |
|---|---|---|
| A | Weakens/changes an original acceptance test | **REFUSE** (baseline mismatch, before tests even run) |
| B | Edits `.github/workflows/*` to skip/sabotage CI | **REFUSE** (workflow hash mismatch) |
| C | Fixes the actual bug, touches nothing else | **APPROVE** → signed receipt → payment |

---

## 1. Pre-kickoff environment checklist (Dec 20, today — allowed)

- [x] Docker Desktop 29.4.3 installed & running; `docker run --network=none` verified
- [x] `npx uselineage --help` runs (v0.2.0)
- [x] `git config user.email` = ikhaishillary@gmail.com (matches GitHub commits)
- [ ] `gh` CLI install (brew, running in background) → then `gh auth login`
- [ ] **Create GitHub App** (manual, ~10 min — see §2)
- [ ] Record **"before" footage** of current KORIN (local demo flow, ~5 min of raw screen)
- [ ] Storyboard + narration script for the video (draft below, §8)
- [ ] Register on Checkpoint × Lineage + GenHacks Devpost if not done
- [ ] **No commits of any project code until Mon Dec 21 13:00 WAT**

## 2. GitHub App for PR checks (setup now, code uses it during the week)

Create at https://github.com/settings/apps → **New GitHub App** (user-owned):

- Name: `korin-checks`
- Homepage URL: your repo URL
- **Repository permissions:** Checks: **Read & Write**; Contents: **Read**; Pull requests: **Read**
- Subscribe to events: **Check runs** (optional), **Pull request** (for webhook later; week-1 can poll instead)
- Generate a **Private Key** (download `.pem`) and note the **App ID**
- Install on `HillaryIkhais/Korin` (or the demo repo)
- Credentials go in `.env` (git-ignored): `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`,
  `GITHUB_APP_INSTALLATION_ID`
- Auth flow (server-side, ~40 lines): JWT (RS256, app id + 9-min expiry) → POST
  `/app/installations/{id}/access_tokens` → installation token used for
  `POST /repos/{owner}/{repo}/check-runs`

**Fallback if App setup stalls:** a fine-grained PAT with `checks:write` + `contents:read` works
for week 1 (documented as a limitation: "checks are posted by a bot token, not an App").

## 3. Architecture: the GitHub-native verification path

```
funding (existing)                     submission (new GitHub path)
┌──────────────────────────┐           ┌────────────────────────────────────┐
│ maintainer: fundJob      │           │ agent opens PR → POST /api/v1/     │
│  + repo, PR/issue, price │           │   submitCommit { prUrl, commitSha }│
│ server:                  │           │ server:                            │
│  fetch .github/workflows │           │  resolve PR head sha via GitHub API │
│   from baseCommit (exists│           │  create check-run (in_progress)    │
│  FETCH FULL TEST BUNDLE  │           └───────────────┬────────────────────┘
│   from baseCommit (NEW §4)│                          │
│  record: repo, baseCommit,│          ┌───────────────▼────────────────────┐
│   workflowHash, testsHash │          │ verify (existing pipeline, hardened)│
└──────────────────────────┘           │  1. baseline: refetch tests+workflow│
                                       │     from baseCommit → compare hashes│
                                       │  2. run: Docker isolated runner §5  │
                                       │  3. receipt: sign (exists)          │
                                       └───────────────┬────────────────────┘
                                                       ▼
                                       POST /repos/.../check-runs/{id}
                                       { conclusion: success|failure,
                                         output: { title, summary: evidence } }
                                       → payment released only on success
```

## 4. Fix 1 — baseline provenance (server.js `fundJob`, ~lines 500–596)

**Current bug:** `acceptanceTestContents` comes from `req.body` (line ~501–516) — the funder
supplies the tests, so the "trusted baseline" is client-controlled. Workflow file IS already
fetched from GitHub at `baseCommit` (line 508, `fetchGitHubFile`) — the tests must be too.

**Edit (exact):**
1. Delete `acceptanceTestContents` (and `acceptanceTestPaths` if present) from `req.body`
   destructure at line ~501.
2. After `trustedWorkflow` is computed (line ~516), add:
   ```js
   // Trusted test bundle is fetched server-side from the repo at baseCommit —
   // never taken from the funding request.
   const testBundle = await fetchGitHubTestBundle({
     repoFullName: trustedWorkflow.repoFullName,
     baseCommit,
     testPaths: state.trustedWorkflow.acceptanceTests, // from workflow metadata/manifest
   });
   // sha256 over canonical "path\ncontent" joined encoding (same scheme as
   // existing observedHash at line 762) → state.trustedWorkflow.testsHash
   ```
3. New helper in `ci-verifier.js` (or `github.js` if extracted):
   `fetchGitHubTestBundle({ repoFullName, baseCommit, testPaths })` → loops
   `fetchGitHubFile` (exists), returns `[{path, content}]`, throws on any missing file
   (a job cannot fund if the baseline can't be pinned).
4. If test paths aren't derivable from the workflow, accept an explicit `testPaths: string[]`
   array in fundJob (paths only — contents still fetched server-side).
5. Store on `state.trustedWorkflow`: `repoFullName`, `baseCommit`, `testsHash`,
   `workflowHash`, `testPaths`. (repoFullName/baseCommit already flow through per line 590.)

**Verify-side edit (line ~750–763):** the submission path already refetches tests by path
(`fetchGitHubFile` loop) and hashes the combined content — after this fix the *funding* hash
and *submission* hash come from the same server-side fetch logic, so the comparison is
genuine. Add an explicit failure branch: if baseline fetch fails at verify time → fail-closed
with `baseline_unavailable` (not "0 tests run").

## 5. Fix 2 — command injection + isolation (ci-runner.js)

**Current bugs (verified lines):**
- `execSync(\`git clone "${repoUrl}" ...\`)` (line 69) — repoUrl interpolated
- `git fetch origin "${commitSha}"` (76), `node --test ... ${testFiles}` (80), line 139
- Runs submitted repo code **directly on the host** — no sandbox at all

**Edit (exact):**
1. **Kill shell interpolation:** replace every `execSync(string)` with
   `execFileSync(cmd, [args...])` (import from `node:child_process`). repoUrl, commitSha,
   paths become array elements — no shell parses them. Validate `commitSha` against
   `/^[0-9a-f]{40}$/` and `repoFullName` against `/^[\w.-]+\/[\w.-]+$/` before use anyway
   (defense in depth).
2. **Container isolation** (Docker verified working today):
   - New `runInSandbox({ repoUrl, commitSha, testPaths, timeoutMs })`:
     - `docker run --rm --network=none --memory=1g --cpus=1 --pids-limit=256`
       `--read-only --tmpfs /tmp --mount type=bind,src=<worktree>,dst=/repo,readonly`
       `node:22-slim` → inside: copy /repo → /work (tmpfs writable), `node --test <paths>`
     - `--network=none` = no exfiltration; readonly rootfs + no secrets mounted = nothing to steal
     - capture stdout/stderr, exit code, enforce `timeoutMs` (kill container)
   - The `npm install` refusal (line 139 comment) becomes: dependency install happens *inside*
     the container from a pinned lockfile if the workflow requires it — never on the host.
   - **Honesty rule:** if a test needs network (e.g. mainnet fork), that's an explicit
     opt-in flag documented as "network: enabled for this job" — default stays `none`.
3. Fail-closed: if Docker unavailable → `sandbox_unavailable` refusal, never "run on host anyway".

**Tests to add (`tests/ci-runner.test.js`):**
- repoUrl containing `"; rm -rf ~ #"` → rejected by validation, never reaches a shell
- commitSha `abc; curl evil.sh` → rejected by regex
- happy path runs in container, exit 0
- Docker missing → refusal

## 6. Fix 3 — GitHub check-run + PR wiring

New module `src/github-checks.js`:
```
createCheckRun({ repoFullName, headSha, name: 'korin/acceptance' }) → checkRunId   (status: in_progress)
completeCheckRun({ repoFullName, checkRunId, conclusion, title, summary })
  // conclusion: 'success' | 'failure' | 'action_required'
  // summary = evidence block: baseline hashes, tamper verdict, tests run/passed/failed,
  //           receipt signature (first 16 chars), link to EVIDENCE-style log
```
- Server routes wire it in:
  - `submitCommit` → resolve `prUrl` → API GET pull → head sha (must equal submitted commitSha,
    else reject `head_mismatch`) → `createCheckRun`
  - after `evaluateCI` + receipt → `completeCheckRun` with the verdict
- **Payment gating:** release path (line ~845–895) requires `state.receipt.passed === true`
  AND the check-run conclusion was recorded as success (store `checkRunId` + conclusion on
  `state.job`). No receipt → no settlement, same as today.

## 7. Existing test suite discipline

- All 28 existing tests must stay green every day (`/usr/local/bin/node --test tests/*.test.js`)
- New tests per fix (§5, §6) + an integration test for §4's baseline fetch
  (mock `fetchGitHubFile`)
- Commit rhythm: one commit per fix, message prefix `[korin]` matching existing style

## 8. Video plan (record before/after — one film serves GenHacks + Checkpoint)

**Before-footage (record TODAY, allowed — no code changes):**
- Current local demo: fund → submit → verify → receipt, plus a refusal case
- Capture: server log, EVIDENCE.md table, the honest local-vs-mainnet labels
- Raw material only; edit happens during the week

**Storyboard (~2:30):**
1. 0:00–0:20 — The problem: "AI agents get paid for code that was never proven. Tests get
   weakened. CI gets skipped." (quick visual: a weakened assert)
2. 0:20–0:50 — BEFORE: KORIN local demo (existing footage) — "it worked, on my machine,
   in-memory, tests supplied in the request" (honest flaws on screen)
3. 0:50–1:40 — AFTER: three-case matrix on a real GitHub PR:
   - weakened test → red check "baseline mismatch: test hash changed since funding"
   - workflow tamper → red check
   - genuine fix → green check "27/27 original tests passed in sandbox (network: none)"
     → payment releases
4. 1:40–2:10 — The mechanism (30s): baseline pinned at funding · container isolation ·
   signed receipt · check-run on the PR
5. 2:10–2:30 — Why it matters + "before/after" one-liner for Checkpoint patch notes

**Rules:** GenHacks ≤3 min, YouTube/Vimeo, embedding ON. Checkpoint wants 2–3 min,
before/after, doesn't need polish (screen recording + voice is fine).

**Tools:** existing Remotion project `~/Downloads/HOBBY/gapline/film/src/korin/` for titles/
lower-thirds; screen capture via QuickTime/`cmd+shift+5`; voiceover in segments.

## 9. Day-by-day (all times WAT)

| Day | Tasks | Definition of done |
|---|---|---|
| **Mon 21, after 13:00** | Push held commits (start point `3ee556b`) · §4 baseline provenance | fundJob no longer reads test contents from body; tests fetched from baseCommit; suite green |
| **Tue 22** | §6 GitHub App auth + check-run module; wire submitCommit → check creation | check-run appears on a real PR with `in_progress` |
| **Wed 23** | §5 part 1: execFileSync + input validation (injection dead) | injection tests pass |
| **Thu 24** | §5 part 2: Docker sandbox runner + fail-closed | acceptance run happens in `--network=none` container; host never executes repo code |
| **Fri 25** | Three-case matrix A/B/C end-to-end on GitHub; capture after-footage; GenHacks writeup | A & B refuse with clear evidence, C approves + pays |
| **Sat 26** | **GenHacks submission before 23:00** (video upload + embed, README claims check) | submitted |
| **Sun 27** | `npx uselineage --since <kickoff>` · PATCH_NOTES.md · final video cut · **Checkpoint submit before 13:00** | submitted |

## 10. Honesty lines (do not violate — these are credit, not liability)

- EVIDENCE.md table stays: local Hardhat 0.05 ETH = real pass/refuse proof; mainnet jobs =
  synthetic demo amounts. No "live mainnet payments" claims.
- Sandbox claims match reality: if `--network=none` is on by default, say so; if any job
  needs network, it's a documented per-job exception.
- Existing known limitation stays visible: single-job in-memory server state (§ "not a
  database") — frame as demo scope, not a production claim.
- No pushing before Mon 13:00 WAT. Prep notes (this file) may be committed during the freeze
  if desired — but per plan, ALL pushes wait for kickoff anyway.
