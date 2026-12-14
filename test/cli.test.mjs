import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync, copyFileSync, readFileSync, chmodSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs'

const binary = fileURLToPath(new URL('../bin/token-debt.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./codex-fixture.txt', import.meta.url))
const posix = { skip: process.platform === 'win32' }

function setup(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'token-debt-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  copyFileSync(fixture, join(dir, 'codex'))
  chmodSync(join(dir, 'codex'), 0o700)
  writeFileSync(join(repo, 'mode'), mode)
  writeFileSync(join(repo, 'index.js'), 'export const base = true')
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=demo@example.invalid', ...args])
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'fixture', '--no-gpg-sign')
  return {
    repo, dir,
    call: (...args) => spawnSync(process.execPath, [binary, ...args], {
      cwd: repo, timeout: 10000, encoding: 'utf8', env: { ...process.env, DO_NOT_PASS: 'credential',
        PATH: dir + delimiter + process.env.PATH, CODEX_HOME: dir },
    }),
  }
}

test('help, list, preview, unknown probes and invalid flags require no account', t => {
  const {call} = setup(t,'done')
  assert.match(call().stdout, /token-debt run/)
  assert.equal(Object.keys(JSON.parse(call('list','--json').stdout)).length, 25)
  const preview = JSON.parse(call('run','--web','--dry-run','--json').stdout)
  assert.equal(preview.jobs.length, 24)
  assert.ok(preview.jobs.every(j => j.text.includes('only DONE')))
  assert.equal(call('run').status, 2)
  assert.equal(call('run','__proto__','--dry-run').status, 2)
  assert.equal(call('run','dark-mode','--turns','-1').status, 2)
  assert.equal(call('run','validation','--task','foo').status, 2)
  assert.equal(call('run','--task','  ').status, 2)
})

test('real CLI subprocess, two turns, exact totals, clean output and offline comparison', posix, t => {
  const {call, repo, dir} = setup(t,'retry')
  const file = join(dir, 'report.json')
  const result = call('run', '--task', 'PRIVATE_REQUEST', '--json', '--out', file)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const r = JSON.parse(result.stdout)
  assert.deepEqual(r, JSON.parse(readFileSync(file)))
  assert.equal(r.rows[0].turns, 2)
  assert.equal(r.rows[0].openingInput, 50)
  assert.equal(r.rows[0].usage.cost, 120)
  assert.deepEqual(r.rows[0].history.map(s => s.tokens), [60,60])
  assert.equal(r.totals.measured, 1)
  assert.equal(r.totals.measuredTokens, 120)
  assert.equal(existsSync(join(repo, 'added.js')), false)
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_REQUEST|privateCode|fake-thread/)
  assert.equal(call('run', 'validation', '--out', file).status, 2)
  assert.deepEqual(JSON.parse(readFileSync(file)), r)
  const same = call('compare', file, file, '--json')
  assert.equal(same.status, 0)
  assert.equal(JSON.parse(same.stdout).totals.change, 0)
  assert.match(call('compare', file, file).stdout, /Without opening/)
})

test('explicit inapplicability records spending without a measured cost', posix, t => {
  const {call} = setup(t,'na')
  const r = JSON.parse(call('run','health-check','--json').stdout)
  assert.equal(r.rows[0].status, 'not_applicable')
  assert.equal(r.totals.knownTokens, 60)
  assert.equal(r.totals.measuredTokens, null)
})

test('provider, protocol, permission and idle failures stop the rest of the suite', posix, t => {
  for (const [mode,reason] of [['missing',/Missing usage/],['quota',/usage limit/],
    ['network',/workspace/],['mcp',/integration/],['idle',/idle/],['exit',/exited/],['approval',/permissions/]]) {
    const {call} = setup(t,mode)
    const res = call('run', 'dark-mode','validation','--json','--idle-seconds','1')
    assert.equal(res.status, 1, mode + ' ' + res.stderr)
    const r = JSON.parse(res.stdout)
    assert.equal(r.rows[0].status, 'error')
    assert.match(r.rows[0].reason, reason)
    assert.equal(r.rows[1].status, 'pending')
    assert.equal(r.totals.measuredTokens, null)
    assert.doesNotMatch(res.stdout + res.stderr, /secret payload/)
    if (mode === 'approval') assert.equal(r.totals.knownTokens, 60)
  }
})
