import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { meter } from './meter.mjs'

const settings = [
  'web_search="disabled"', 'project_doc_max_bytes=0', 'shell_environment_policy.inherit="core"',
  'sandbox_workspace_write.network_access=false', 'sandbox_workspace_write.exclude_slash_tmp=true',
  'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.writable_roots=[]',
  ...['hooks', 'apps', 'plugins', 'multi_agent', 'multi_agent_v2', 'image_generation'].map(f => 'features.' + f + '=false'),
]

export function version() {
  try {
    const v = execFileSync('codex', ['--version'], {
      stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 10000,
    }).trim()
    if (/^codex[- ]cli [\w.+-]+$/i.test(v)) return v
  } catch {}
  throw new Error('Install the Codex CLI, sign in and check that codex --version works.')
}

// Keep local authentication with Codex. Do not pass the host's full environment
// to its shell or retain model text, command output or provider logs in reports.
function environment(home) {
  const keep = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'SSL_CERT_FILE', 'HTTPS_PROXY', 'HTTP_PROXY',
    'NO_PROXY', 'TMPDIR', 'SYSTEMROOT', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC']
  const env = Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]]))
  return { ...env, HOME: home, USERPROFILE: home, CODEX_HOME: resolve(process.env.CODEX_HOME || join(homedir(), '.codex')) }
}

function failure(error) {
  const text = String(error?.message || '')
  if (/quota|usage limit|rate.limit|429/i.test(text)) return 'Codex usage limit reached.'
  if (/auth|sign.?in|log.?in|401/i.test(text)) return 'Sign in with codex login and try again.'
  if (/model/i.test(text)) return 'Codex rejected the model or its settings. Check --model and --effort.'
  return 'Codex could not complete the request. Check your Codex setup and connection.'
}

function transport(ws, { effort, signal, idleSeconds }) {
  const flags = [...settings, 'model_reasoning_effort=' + JSON.stringify(effort)]
  const child = spawn('codex', ['app-server', ...flags.flatMap(v => ['-c', v])], {
    cwd: ws.cwd, env: environment(ws.home), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const closed = new Promise(done => child.once('close', done))
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  let serial = 0
  function kill() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      if (process.platform === 'win32') child.kill('SIGKILL')
      else process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
  signal.addEventListener('abort', kill, { once: true })
  async function send(msg) {
    signal.throwIfAborted()
    if (!child.stdin.writable) throw new Error('Codex stopped responding.')
    if (!child.stdin.write(JSON.stringify(msg) + '\n')) await once(child.stdin, 'drain', { signal })
  }
  async function read() {
    signal.throwIfAborted()
    let timer
    try {
      const line = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No Codex event before the idle limit.')), idleSeconds * 1000)
      })])
      signal.throwIfAborted()
      if (line.done) throw new Error('Codex exited unexpectedly. Check codex app-server and your login.')
      let msg
      try { msg = JSON.parse(line.value) } catch { throw new Error('Invalid Codex protocol message.') }
      if (msg?.method && msg.id !== undefined) {
        // Never approve an extra action or ask a human to unblock a benchmark.
        throw new Error('Codex requested interaction or additional permissions.')
      }
      return msg
    } finally { clearTimeout(timer) }
  }
  async function request(method, params) {
    const id = ++serial
    await send({ id, method, params })
    for (;;) {
      const msg = await read()
      if (msg.id !== id) continue
      if (msg.error) throw new Error(failure(msg.error))
      return msg.result
    }
  }
  async function close() {
    signal.removeEventListener('abort', kill)
    reader.close()
    child.stdin.end()
    const timer = setTimeout(kill, 1500)
    await closed
    clearTimeout(timer)
  }
  return { read, send, request, close }
}

export async function openCodex(ws, options) {
  const wire = transport(ws, options)
  const counts = meter()
  let threadId
  async function edit(text, onUsage) {
    const previous = counts.total
    const { turn } = await wire.request('turn/start', {
      threadId, input: [{ type: 'text', text, text_elements: [] }], effort: options.effort,
    })
    if (!turn?.id) throw new Error('Codex did not start an editing turn.')
    let reply = ''
    for (;;) {
      const { method, params: p } = await wire.read()
      if (p?.threadId !== threadId) continue
      if (method === 'model/rerouted') throw new Error('The editor model changed during measurement.')
      if (method === 'turn/completed' && p.turn?.id === turn.id) {
        if (p.turn.status !== 'completed') throw new Error(failure(p.turn.error))
        if (!counts.total || counts.total.output <= (previous?.output ?? 0)) {
          throw new Error('Missing usage for this editing turn.')
        }
        return reply.trim()
      }
      if (p.turnId !== turn.id) continue
      if (method === 'thread/tokenUsage/updated') {
        counts.observe(p.tokenUsage)
        if (counts.total) onUsage(counts.total, counts.openingInput)
      }
      if (method === 'item/completed' && p.item?.type === 'agentMessage') reply = String(p.item.text ?? '')
    }
  }
  try {
    await wire.request('initialize', { clientInfo: { name: 'token_debt', title: 'Token Debt', version: options.version } })
    await wire.send({ method: 'initialized', params: {} })
    const { config } = await wire.request('config/read', { cwd: ws.cwd, includeLayers: false })
    const servers = Object.keys(config.mcp_servers ?? {})
    const overrides = Object.fromEntries(servers.map(k => [k, { enabled: false }]))
    const info = await wire.request('thread/start', {
      cwd: ws.cwd, ephemeral: true, sandbox: 'workspace-write', approvalPolicy: 'never',
      model: options.model, config: { mcp_servers: overrides },
    })
    threadId = info.thread?.id
    const s = info.sandbox
    if (!threadId || !info.thread.ephemeral || info.cwd !== ws.cwd || info.approvalPolicy !== 'never' ||
        s?.type !== 'workspaceWrite' || s.networkAccess !== false ||
        !s.excludeSlashTmp || !s.excludeTmpdirEnvVar || s.writableRoots?.some(r => r !== ws.cwd)) {
      throw new Error('Codex did not confirm the isolated workspace settings. Check your CLI version and policies.')
    }
    if (!info.model || !info.modelProvider || (options.model && info.model !== options.model) ||
        info.reasoningEffort !== options.effort) throw new Error('Codex did not confirm the requested model and effort.')
    if (servers.length) {
      const status = await wire.request('mcpServerStatus/list', { threadId })
      if (status.nextCursor || status.data.some(server => server.runtimeStatus !== 'disabled')) {
        throw new Error('A Codex integration may still be enabled. Use a clean Codex profile.')
      }
    }
    return { model: info.model, provider: info.modelProvider, edit, close: wire.close }
  } catch (err) {
    await wire.close()
    throw err
  }
}
