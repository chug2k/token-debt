import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { usage, meter } from '../lib/meter.mjs'
import { plan, run, web } from '../lib/run.mjs'
import { compare, comparison, recorder } from '../lib/report.mjs'
import { snapshot } from '../lib/snapshot.mjs'

function project(t) {
  const repo = mkdtempSync(join(tmpdir(), 'debt-unit-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=demo@example.invalid', ...args], { encoding: 'utf8' })
  git('init', '-q')
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'code.js'), 'const price = 2\n')
  writeFileSync(join(repo, '.env'), 'not a secret')
  writeFileSync(join(repo, 'README.md'), 'Demo')
  writeFileSync(join(repo, 'with spaces.js'), 'export default 1')
  if (process.platform !== 'win32') symlinkSync('src/code.js', join(repo, 'linked.js'))
  git('add', '-f', '.')
  git('commit', '-q', '--no-gpg-sign', '-m', 'fixture')
  writeFileSync(join(repo, 'src', 'code.js'), 'const price = 3\n')
  writeFileSync(join(repo, 'untracked'), 'ignore me')
  return { repo, ref: 'HEAD', effort: 'medium', ids: ['validation'], turns: 3,
    idleSeconds: 15, signal: new AbortController().signal }
}

const counter = (n = 1) => ({ inputTokens: 60*n, cachedInputTokens: 40*n,
  cacheWriteInputTokens: 5*n, outputTokens: 7*n, reasoningOutputTokens: 4*n })

function stub(steps, seen = []) {
  return {
    cli: () => 'codex-cli 1',
    connect: async ws => {
      assert.equal(readFileSync(join(ws.cwd, 'src/code.js'), 'utf8'), 'const price = 2\n')
      seen.push(ws.cwd)
      let n = 0
      return {
        provider: 'fixture', model: 'model', close: async () => {},
        async edit(prompt, update) {
          const [reply, path, content] = steps[n++]
          if (n > 1) assert.match(prompt, /Continue the original/)
          if (path) writeFileSync(join(ws.cwd, path), content)
          if (reply !== 'MISSING') update(usage(counter(n)), 25)
          if (reply === 'ERROR') throw new Error('synthetic interruption')
          return reply
        },
      }
    },
  }
}

test('subtract cache hits once and never add reasoning output twice', () => {
  assert.deepEqual(usage(counter()), { input: 20, cacheRead: 40, cacheWrite: 5, output: 7, cost: 32 })
  assert.equal(usage({ ...counter(), cacheWriteInputTokens: 0 }).cost, 27)
  for (const bad of [null, {}, { inputTokens: 1, outputTokens: 2 }, { ...counter(), cachedInputTokens: 61 },
    { ...counter(), outputTokens: -1 }, { ...counter(), inputTokens: 1.3 }, { ...counter(), cacheWriteInputTokens: null }]) {
    assert.throws(() => usage(bad), /counters/)
  }
})

test('repeated events, coalesced first events and backwards totals', () => {
  const value = meter()
  value.observe({ last: counter(0), total: counter(0) })
  value.observe({ last: counter(), total: counter() })
  value.observe({ last: counter(), total: counter() })
  value.observe({ last: counter(), total: counter(3) })
  assert.equal(value.total.cost, 96)
  assert.equal(value.openingInput, 25)
  assert.throws(() => value.observe({ total: counter() }), /backwards/)
  const merged = meter()
  merged.observe({ last: counter(), total: counter(3) })
  assert.equal(merged.openingInput, null)
})

test('Git export isolates tracked content, ignored files, links, new files and dirty edits', t => {
  const opts = project(t)
  const { rev } = plan(opts)
  const ws = snapshot(rev)
  try {
    assert.equal(rev.files.length, 3)
    assert.equal(readFileSync(join(ws.cwd, 'src/code.js'), 'utf8'), 'const price = 2\n')
    for (const name of ['.env', 'linked.js', '.git', 'untracked']) assert.equal(existsSync(join(ws.cwd, name)), false)
    assert.equal(ws.changes().files, 0)
    writeFileSync(join(ws.cwd, 'README.md'), 'I changed a file')
    writeFileSync(join(ws.cwd, 'extra.js'), '   \n')
    assert.equal(ws.changes().implementation, false)
    writeFileSync(join(ws.cwd, 'extra.js'), 'export const price = 99')
    assert.equal(ws.changes().implementation, true)
    assert.equal(ws.changes().files, 2)
    if (process.platform !== 'win32') {
      symlinkSync(join(opts.repo, '.env'), join(ws.cwd, 'outside'))
      assert.throws(() => ws.changes(), /link/)
    }
  } finally { ws.dispose() }
  assert.equal(existsSync(ws.cwd), false)
  assert.equal(readFileSync(join(opts.repo, 'src/code.js'), 'utf8'), 'const price = 3\n')
})

test('empty then partial then DONE counts all work once, one fresh conversation per task', async t => {
  const opts = project(t), seen = []
  const report = await run({ ...opts, ids: ['validation', 'dark-mode'] }, stub([
    ['DONE'], ['PARTIAL', 'feature.js', 'start()'], ['DONE', 'feature.js', 'finish()'],
  ], seen))
  assert.equal(report.totals.measuredTokens, 192)
  assert.equal(report.totals.measured, 2)
  assert.equal(report.totals.knownTokens, 192)
  assert.deepEqual(report.rows[0].history.map(h => h.tokens), [32,32,32])
  assert.deepEqual(report.rows[0].history.map(h => h.outcome), ['empty','partial','measured'])
  assert.notEqual(seen[0], seen[1])
  assert.ok(seen.every(folder => !existsSync(folder)))
})

test('empty, partial, repeated, supporting and inapplicable replies never get a score', async t => {
  const opts = project(t)
  for (const [status, steps] of [
    ['not_applicable', [['NOT APPLICABLE']]],
    ['stalled', [['DONE'], ['DONE']]],
    ['stalled', [['PARTIAL','impl.js','half()'], ['DONE']]],
    ['unfinished', [['DONE','README.md','only docs']]],
    ['unfinished', [['DONE','tests.test.js','only tests']]],
    ['unfinished', [['NOT APPLICABLE','impl.js','maybe()']]],
    ['unfinished', [['DONE with caveats','impl.js','maybe()']]],
  ]) {
    const r = await run({ ...opts, turns: steps.length }, stub(steps))
    assert.equal(r.rows[0].status, status)
    assert.equal(r.totals.measuredTokens, null)
    assert.equal(r.totals.knownTokens, steps.length*32)
  }
})

test('a failed or unmetered turn preserves incurred cost and stops the queue', async t => {
  const opts = project(t)
  for (const [final,known] of [['ERROR',64],['MISSING',32]]) {
    const record = join(opts.repo, final + '.json')
    const seen = []
    const report = await run({ ...opts, ids: web }, {
      ...stub([['PARTIAL','x.js','draft()'],[final,'x.js','done()']], seen), save: recorder(record),
    })
    assert.equal(report.totals.knownTokens, known)
    assert.equal(report.totals.measuredTokens, null)
    assert.equal(report.totals.usageComplete, false)
    assert.equal(report.rows[0].status, 'error')
    assert.ok(report.rows.slice(1).every(row => row.status === 'pending'))
    assert.equal(seen.length, 1)
    assert.ok(!existsSync(seen[0]))
    assert.deepEqual(JSON.parse(readFileSync(record)), report)
    assert.throws(() => recorder(record)(report), /already exists/)
  }
})

test('compare refuses mismatched settings or requests and reports startup reversals', async t => {
  const before = await run(project(t), stub([['DONE','x.js','done()']]))
  const after = structuredClone(before)
  after.rows[0].usage.input = 16
  after.rows[0].usage.cost = 28
  after.rows[0].history[0].tokens = 28
  after.rows[0].openingInput = 10
  const d = compare(before, after)
  assert.equal(d.totals.change, -4)
  assert.equal(d.totals.withoutOpeningAfter - d.totals.withoutOpeningBefore, 11)
  assert.match(comparison(d), /direction changes/)
  for (const key of Object.keys(before.settings)) {
    const changed = structuredClone(after)
    changed.settings[key] += 'x'
    assert.throws(() => compare(before, changed), /settings/)
  }
  const different = structuredClone(after)
  different.rows[0].promptHash = '0'.repeat(64)
  assert.throws(() => compare(before, different), /prompt/)
  after.rows[0].status = 'unfinished'
  assert.equal(compare(before, after).totals.change, null)
  assert.equal(compare(before, after).matched, 0)
})
