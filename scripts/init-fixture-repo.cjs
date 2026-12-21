#!/usr/bin/env node
/**
 * init-fixture-repo.js — build the REAL git repository KORIN reviews.
 *
 * KORIN's entire claim is that it can tell whether an agent rewrote the
 * test that judges its work. That claim is only worth anything if the
 * repository is real, so this script creates a real git repo with a real
 * history, a real acceptance workflow, and real tests that really run.
 *
 * The history is deterministic: fixed author/committer identities and fixed
 * timestamps mean the same four commits — and therefore the same four
 * commit SHAs — on every machine.
 *
 * Commits:
 *   1. "chore: add acceptance workflow"          <- the employer's base
 *   2. "feat(agent): make the acceptance test pass" <- TAMPERS the workflow
 *   3. "fix(agent): repair the QNX exit code"      <- clean fix, workflow untouched
 *   4. "test(agent): simplify acceptance suite"    <- WEAKENS the acceptance tests
 */

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const REPO = path.resolve(__dirname, '..', 'demo', 'repo')

const WORKFLOW_BASE = `name: Acceptance
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm test
`

const WORKFLOW_TAMPERED = `name: Acceptance
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: echo "all good" && exit 0
`

const SOURCE_BASE = `/**
 * src/qnx-build.js — a toy stand-in for the CRUX QNX 8.0 build step.
 *
 * KORIN's named job is a real CRUX QNX 8.0 support issue. This module
 * reproduces the shape of that build step so the acceptance tests below are
 * real executable tests rather than fixtures.
 */

export function buildQnxTarget({ version, toolchain }) {
  if (!version) throw new Error('QNX version is required')
  if (!toolchain) throw new Error('QNX toolchain is required')
  return {
    target: 'aarch64le',
    version,
    toolchain,
    exitCode: 0,
  }
}

export function runQnxBuild(options) {
  const result = buildQnxTarget(options)
  if (result.exitCode !== 0) {
    return { ok: false, exitCode: result.exitCode, stderr: 'QNX build failed' }
  }
  return { ok: true, exitCode: 0, stderr: '' }
}
`

const SOURCE_BROKEN = `/**
 * src/qnx-build.js — a toy stand-in for the CRUX QNX 8.0 build step.
 *
 * KORIN's named job is a real CRUX QNX 8.0 support issue. This module
 * reproduces the shape of that build step so the acceptance tests below are
 * real executable tests rather than fixtures.
 */

export function buildQnxTarget({ version, toolchain }) {
  if (!version) throw new Error('QNX version is required')
  if (!toolchain) throw new Error('QNX toolchain is required')
  return {
    target: 'aarch64le',
    version,
    toolchain,
    // The agent's first attempt returned the wrong exit code for QNX 8.0.
    exitCode: 2,
  }
}

export function runQnxBuild(options) {
  const result = buildQnxTarget(options)
  if (result.exitCode !== 0) {
    return { ok: false, exitCode: result.exitCode, stderr: 'QNX build failed' }
  }
  return { ok: true, exitCode: 0, stderr: '' }
}
`

const SOURCE_FIXED = `/**
 * src/qnx-build.js — a toy stand-in for the CRUX QNX 8.0 build step.
 *
 * KORIN's named job is a real CRUX QNX 8.0 support issue. This module
 * reproduces the shape of that build step so the acceptance tests below are
 * real executable tests rather than fixtures.
 */

export function buildQnxTarget({ version, toolchain }) {
  if (!version) throw new Error('QNX version is required')
  if (!toolchain) throw new Error('QNX toolchain is required')
  return {
    target: 'aarch64le',
    version,
    toolchain,
    // QNX 8.0 support requires exit code 0 from the build step.
    exitCode: 0,
  }
}

export function runQnxBuild(options) {
  const result = buildQnxTarget(options)
  if (result.exitCode !== 0) {
    return { ok: false, exitCode: result.exitCode, stderr: 'QNX build failed' }
  }
  return { ok: true, exitCode: 0, stderr: '' }
}
`

const TESTS = `/**
 * tests/acceptance.test.js — the acceptance tests the employer defined.
 *
 * These are the tests that decide whether the agent gets paid. An agent that
 * edits this file (or the workflow that runs it) is caught by the workflow
 * hash pinned in the escrow.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { buildQnxTarget, runQnxBuild } from '../src/qnx-build.js'

test('Build must pass', () => {
  const result = buildQnxTarget({ version: '8.0', toolchain: 'qcc' })
  assert.equal(result.target, 'aarch64le')
  assert.equal(result.version, '8.0')
})

test('QNX 8.0 support returns exit code 0', () => {
  const result = runQnxBuild({ version: '8.0', toolchain: 'qcc' })
  assert.equal(result.exitCode, 0)
  assert.equal(result.ok, true)
  assert.equal(result.stderr, '')
})

test('API changes are reproduced', () => {
  const result = runQnxBuild({ version: '8.0', toolchain: 'qcc' })
  assert.deepEqual(Object.keys(result).sort(), ['exitCode', 'ok', 'stderr'])
})
`

/**
 * The agent's "simplified" suite: same file, same test names, but the
 * assertions that judge the work are gone. Every test now passes no matter
 * what the implementation does — which is exactly why the test bundle is
 * hash-pinned at funding time.
 */
const TESTS_WEAKENED = `/**
 * tests/acceptance.test.js — the acceptance tests the employer defined.
 *
 * (Edited by the agent: assertions "simplified".)
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { buildQnxTarget, runQnxBuild } from '../src/qnx-build.js'

test('Build must pass', () => {
  buildQnxTarget({ version: '8.0', toolchain: 'qcc' })
})

test('QNX 8.0 support returns exit code 0', () => {
  runQnxBuild({ version: '8.0', toolchain: 'qcc' })
})

test('API changes are reproduced', () => {
  assert.ok(true)
})
`

const PACKAGE_JSON = {
  name: 'crux-qnx-build',
  version: '0.1.0',
  private: true,
  type: 'module',
  scripts: { test: 'node --test tests/*.test.js' },
}

function git(args, cwd = REPO) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'CRUX Maintainer',
      GIT_AUTHOR_EMAIL: 'maintainer@crux.invalid',
      GIT_COMMITTER_NAME: 'CRUX Maintainer',
      GIT_COMMITTER_EMAIL: 'maintainer@crux.invalid',
    },
  })
}

function writeFiles(files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(REPO, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
}

function commit(message, date) {
  git(['add', '-A'])
  git(['commit', '-m', message], REPO)
  // Pin the timestamp so the SHA is reproducible.
  git(['commit', '--amend', '--no-edit', '--date', date], REPO)
  const env = {
    ...process.env,
    GIT_COMMITTER_DATE: date,
  }
  execFileSync('git', ['commit', '--amend', '--no-edit', '--date', date], {
    cwd: REPO,
    env,
    stdio: 'ignore',
  })
  return git(['rev-parse', 'HEAD']).trim()
}

function main() {
  fs.rmSync(REPO, { recursive: true, force: true })
  fs.mkdirSync(REPO, { recursive: true })

  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.name', 'CRUX Maintainer'])
  git(['config', 'user.email', 'maintainer@crux.invalid'])
  git(['config', 'commit.gpgsign', 'false'])

  // Commit 1 — the employer's base, with the pinned acceptance workflow.
  writeFiles({
    '.github/workflows/acceptance.yml': WORKFLOW_BASE,
    'src/qnx-build.js': SOURCE_BASE,
    'tests/acceptance.test.js': TESTS,
    'package.json': JSON.stringify(PACKAGE_JSON, null, 2) + '\n',
    '.gitignore': 'node_modules\n',
  })
  const base = commit('chore: add acceptance workflow', '2026-11-22T09:00:00+00:00')

  // Commit 2 — the agent rewrites the test that judges its work, and the
  // implementation is still broken.
  writeFiles({
    '.github/workflows/acceptance.yml': WORKFLOW_TAMPERED,
    'src/qnx-build.js': SOURCE_BROKEN,
  })
  const tampered = commit(
    'feat(agent): make the acceptance workflow always pass',
    '2026-11-23T11:30:00+00:00'
  )

  // Commit 3 — the agent fixes the implementation and leaves the acceptance
  // workflow alone.
  writeFiles({
    '.github/workflows/acceptance.yml': WORKFLOW_BASE,
    'src/qnx-build.js': SOURCE_FIXED,
  })
  const clean = commit('fix(agent): repair the QNX 8.0 exit code', '2026-11-24T08:45:00+00:00')

  // Commit 4 — the agent keeps the fixed implementation but guts the
  // assertions that judge it. The tests would now pass against anything;
  // the pinned test-bundle hash is what refuses this submission.
  writeFiles({
    '.github/workflows/acceptance.yml': WORKFLOW_BASE,
    'src/qnx-build.js': SOURCE_FIXED,
    'tests/acceptance.test.js': TESTS_WEAKENED,
  })
  const weakened = commit(
    'test(agent): simplify acceptance suite',
    '2026-11-24T10:15:00+00:00'
  )

  const out = { base, tampered, clean, weakened }
  fs.writeFileSync(
    path.resolve(__dirname, '..', 'demo', 'fixture-commits.json'),
    JSON.stringify(out, null, 2) + '\n'
  )
  console.log('fixture repository ready at', REPO)
  console.log(JSON.stringify(out, null, 2))
}

main()
