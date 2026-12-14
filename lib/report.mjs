import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, lstatSync, writeFileSync, unlinkSync } from 'node:fs'
import { reading } from './run.mjs'

const num = n => n == null ? '—' : n.toLocaleString('en-US')
const pad = (n, width) => num(n).padStart(width)
const short = id => id.slice(0, 10)
const actual = r => r.usage?.cost ?? null
const later = r => r.openingInput == null ? null : actual(r) - r.openingInput

export function describe(report) {
  const { settings, rows, totals } = report
  const lines = [
    'Token Debt   ' + short(report.commit) + '   ' + (settings.model || 'Codex') + ' / ' + settings.effort,
    report.files + ' committed files · ' + report.omitted + ' omitted',
    '',
    'Request          Outcome             Tokens    Opening       Rest   Turns   Files',
  ]
  for (const r of rows) {
    lines.push(r.id.padEnd(17) + r.status.padEnd(16) + pad(actual(r), 10) + pad(r.openingInput, 11) +
      pad(later(r), 11) + pad(r.turns, 8) + pad(r.filesChanged, 8))
    if (r.reason) lines.push('  ' + r.reason)
  }
  lines.push('', totals.measured + '/' + rows.length + ' measured' +
    (totals.measured ? '  ·  ' + num(totals.measuredTokens) + ' tokens on measured proposals' : ''))
  if (totals.measured !== rows.length) {
    lines.push(num(totals.knownTokens) + ' known tokens spent across all attempts. Only measured proposals have a score.')
  }
  if (!totals.usageComplete) lines.push('Usage is incomplete. Recorded spending is a lower bound.')
  lines.push('Tokens = uncached input + cache writes + output. Opening counts the first input only.')
  return lines.join('\n')
}

// Claim a new path exclusively. Replace checkpoints atomically without ever
// following an output symlink or overwriting a pre-existing experiment.
export function recorder(path) {
  let owned
  return report => {
    const text = JSON.stringify(report, null, 2) + '\n'
    const write = file => writeFileSync(file, text, { flag: 'wx', mode: 0o600, flush: true })
    if (!owned) {
      try { write(path) } catch (err) {
        if (err.code === 'EEXIST') throw new Error('The report already exists. Choose a new --out path.')
        throw err
      }
    } else {
      const next = path + '.' + randomUUID() + '.tmp'
      write(next)
      try {
        const current = lstatSync(path)
        if (current.ino !== owned.ino || current.dev !== owned.dev) throw new Error('Report replaced while running.')
        renameSync(next, path)
      } catch (error) {
        unlinkSync(next)
        throw error
      }
    }
    owned = lstatSync(path)
  }
}

export function load(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error('Cannot read a JSON report at ' + path) }
}

function index(report) {
  if (report?.format !== 'token-debt/1' || !/^[a-f0-9]{40,64}$/.test(report.commit) ||
      !Array.isArray(report.rows) || !report.rows.length) throw new Error('Invalid Token Debt report.')
  const map = new Map()
  for (const r of report.rows) {
    if (!/^[a-z0-9-]+$/.test(r.id) || map.has(r.id) || !/^[a-f0-9]{64}$/.test(r.promptHash)) {
      throw new Error('Invalid or duplicate probe.')
    }
    map.set(r.id, r)
  }
  return map
}

export function compare(before, after) {
  const left = index(before), right = index(after)
  const keys = ['codex', 'model', 'provider', 'effort', 'turns', 'idleSeconds']
  if (before.version !== after.version || keys.some(k => !before.settings?.[k] || before.settings[k] !== after.settings?.[k])) {
    throw new Error('Different or missing editor, CLI or stopping settings. Measure again with the same configuration.')
  }
  if (left.size !== right.size || [...left].some(([k, v]) => right.get(k)?.promptHash !== v.promptHash)) {
    throw new Error('Different probes or prompt wording. Use the same requests for both revisions.')
  }
  const rows = []
  for (const [id, a] of left) {
    const b = right.get(id)
    const x = reading(a), y = reading(b)
    if (x === null || y === null) {
      rows.push({ id, matched: false, statuses: [a.status, b.status] })
      continue
    }
    for (const r of [a,b]) {
      if (r.openingInput !== null && (!Number.isSafeInteger(r.openingInput) || r.openingInput < 0 ||
          r.openingInput > r.usage.input + r.usage.cacheWrite)) throw new Error('Invalid opening input.')
    }
    rows.push({ id, matched: true, before: x, after: y, change: y-x,
      withoutOpeningBefore: later(a), withoutOpeningAfter: later(b) })
  }
  const paired = rows.filter(r => r.matched)
  const total = key => paired.length && paired.every(r => r[key] !== null)
    ? paired.reduce((sum, r) => sum + r[key], 0) : null
  return {
    before: before.commit, after: after.commit, rows, matched: paired.length,
    totals: { before: total('before'), after: total('after'), change: total('change'),
      withoutOpeningBefore: total('withoutOpeningBefore'), withoutOpeningAfter: total('withoutOpeningAfter') },
  }
}

export function comparison(result) {
  const delta = (x, y) => {
    const n = y-x, sign = n > 0 ? '+' : ''
    return sign + num(n) + (x ? ' (' + sign + (n/x*100).toFixed(1) + '%)' : '')
  }
  const line = (label, x, y) => label.padEnd(17) + pad(x, 12) + pad(y, 12) + '    ' + delta(x,y)
  const text = ['Token Debt   ' + short(result.before) + ' → ' + short(result.after), '',
    'Request                Before       After    Change in tokens']
  for (const r of result.rows) {
    text.push(r.matched ? line(r.id, r.before, r.after) :
      r.id.padEnd(17) + '   skipped (' + r.statuses.join(' → ') + ')')
  }
  const t = result.totals
  text.push('', result.matched + '/' + result.rows.length + ' requests measured on both revisions')
  if (result.matched) {
    text.push(line('Matched total', t.before, t.after))
    if (t.withoutOpeningBefore !== null && t.withoutOpeningAfter !== null) {
      text.push(line('Without opening', t.withoutOpeningBefore, t.withoutOpeningAfter))
      if (Math.sign(t.change) !== Math.sign(t.withoutOpeningAfter-t.withoutOpeningBefore)) {
        text.push('The direction changes when the first input is excluded. Check startup conditions.')
      }
    } else text.push('First input unavailable. The startup comparison is omitted.')
  } else text.push('No comparable costs.')
  return text.join('\n')
}
