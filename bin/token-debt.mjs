#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { plan, probes, run, version, web } from '../lib/run.mjs'
import { compare, comparison, describe, load, recorder } from '../lib/report.mjs'

const help = 'Token Debt ' + version + '  ·  How expensive is this code to change?\n' + [
  '',
  '  token-debt list',
  '  token-debt run validation --dry-run',
  '  token-debt run validation dark-mode --out before.json',
  '  token-debt run --task "Add a timeout to every outbound request."',
  '  token-debt compare before.json after.json',
  '',
  'Run options',
  '  --repo PATH       Local Git project (default: current directory)',
  '  --ref REF         Committed revision (default: HEAD, ignores working changes)',
  '  --task TEXT       Your own request, instead of a named probe',
  '  --web             All 24 web requests, each in a fresh copy and session',
  '  --model ID        Codex model (default: let Codex choose and record it)',
  '  --effort LEVEL    low, medium (default), or high',
  '  --turns N         Maximum editing turns per request (default: 3)',
  '  --idle-seconds N  Stop after this many seconds without a Codex event (default: 300)',
  '  --out FILE        Checkpoint a new JSON report. Never overwrite an old run.',
  '  --dry-run         Preview the snapshot and exact prompts without using Codex',
  '',
  'Use --json for machine-readable output. A live run spends tokens.',
  'Use trusted repositories only. Codex sends context to your provider.',
].join('\n')

const flag = { type: 'boolean' }, string = { type: 'string' }
const shared = { json: flag, help: { ...flag, short: 'h' }, version: { ...flag, short: 'v' } }
const runOptions = { repo: string, ref: string, task: string, web: flag, model: string,
  effort: string, turns: string, 'idle-seconds': string, out: string, 'dry-run': flag }

function integer(value, name, max) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new Error('--' + name + ' must be from 1 to ' + max + '.')
  return Number(value)
}

function options(args, ids, signal) {
  const task = args.task?.trim()
  if (Number(Boolean(ids.length)) + Number(args.task !== undefined) + Number(Boolean(args.web)) !== 1) {
    throw new Error('Choose named requests, one --task or --web. Try token-debt list.')
  }
  for (const id of ids) if (!Object.hasOwn(probes, id)) throw new Error('Unknown probe ' + id + '. Try token-debt list.')
  if (new Set(ids).size !== ids.length) throw new Error('Use each request once per run.')
  if (args.task !== undefined && !task) throw new Error('Supply a non-empty --task.')
  const effort = args.effort ?? 'medium'
  if (!['low', 'medium', 'high'].includes(effort)) throw new Error('Choose low, medium or high effort.')
  if (args.model !== undefined && !args.model.trim()) throw new Error('Supply a model ID.')
  if (args.out !== undefined && (!args.out || args['dry-run'])) throw new Error('Use --out FILE only for measurements.')
  return {
    ids: task ? ['custom'] : args.web ? web : ids, task, repo: args.repo ?? '.', ref: args.ref ?? 'HEAD',
    model: args.model, effort, turns: integer(args.turns ?? '3', 'turns', 100),
    idleSeconds: integer(args['idle-seconds'] ?? '300', 'idle-seconds', 86400), signal,
  }
}

async function main(argv) {
  const command = argv[0]
  if (!command || ['--help', '-h', 'help'].includes(command)) return console.log(help)
  if (['--version', '-v'].includes(command)) return console.log(version)
  if (!['list', 'run', 'compare'].includes(command)) throw new Error('Use token-debt list, run or compare. See --help.')
  const { values, positionals } = parseArgs({ args: argv.slice(1), allowPositionals: true,
    options: command === 'run' ? { ...shared, ...runOptions } : shared })
  if (values.help) return console.log(help)
  if (values.version) return console.log(version)
  const print = (object, human) => console.log(values.json ? JSON.stringify(object, null, 2) : human)
  if (command === 'list') {
    if (positionals.length) throw new Error('Usage: token-debt list [--json]')
    const lines = Object.entries(probes).map(([id, body]) => {
      const sentence = body.split(/\.\s/)[id === 'time-zone' || id === 'multi-tenant' ? 1 : 0]
      return id.padEnd(17) + sentence.replace(/\s+/g, ' ') + '.'
    })
    return print(probes, lines.join('\n'))
  }
  if (command === 'compare') {
    if (positionals.length !== 2) throw new Error('Usage: token-debt compare before.json after.json')
    const diff = compare(...positionals.map(load))
    print(diff, comparison(diff))
    if (!diff.matched) process.exitCode = 1
    return
  }
  const controller = new AbortController()
  const opts = options(values, positionals, controller.signal)
  if (values['dry-run']) {
    const { rev, jobs } = plan(opts)
    const preview = { commit: rev.commit, files: rev.files.length, omitted: rev.omitted, jobs }
    return print(preview, ['Preview only · No agent calls', rev.commit + ' · ' + preview.files +
      ' committed files · ' + rev.omitted + ' omitted', ...jobs.map(j => '\n[' + j.id + ']\n' + j.text)].join('\n'))
  }
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const report = await run(opts, {
      save: values.out ? recorder(values.out) : undefined,
      progress: (row, i, n) => console.error('[' + (i+1) + '/' + n + '] ' + row.id + ' · disposable copy'),
    })
    print(report, describe(report))
    if (controller.signal.aborted) process.exitCode = 130
    else if (report.rows.some(r => !['measured', 'not_applicable'].includes(r.status))) process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

main(process.argv.slice(2)).catch(err => {
  console.error('token-debt: ' + err.message)
  process.exitCode = 2
})
