import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'

export const digest = value => createHash('sha256').update(value).digest('hex')
const excluded = /(^|\/)(\.git|\.codex|\.agents|\.claude|\.ssh|node_modules|\.npmrc|\.netrc|\.env(?:\.(?!example$|sample$|template$).*)?|[^/]+\.(pem|key|p12|pfx))(\/|$)/i
const supporting = /(^|\/)(docs?|tests?|__tests__|spec|\.github)(\/|$)|\.(mdx?|rst|txt|lock|map)$|(^|\/)(readme|license|changelog|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|[.\/](test|spec)\.[^/]+$/i

function git(cwd, args, options = {}) {
  // Read objects directly. No checkout, hooks, smudge filters, remotes or worktree changes.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' })
  try {
    return execFileSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 ** 2, ...options,
    })
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Git or the repository directory was not found.')
    throw new Error('Cannot read that Git revision. Check --repo, --ref and that the commit is available locally.')
  }
}

export function revision(repo, ref) {
  // A command issued in a nested source directory still measures the entire project.
  repo = git(repo, ['rev-parse', '--show-toplevel']).toString().replace(/\r?\n$/, '')
  const commit = git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim()
  const tree = git(repo, ['ls-tree', '-rlz', '--full-tree', commit])
  if (!Buffer.from(tree.toString()).equals(tree)) throw new Error('The snapshot requires UTF-8 file names.')
  const files = []
  let omitted = 0
  for (const line of tree.toString().split('\0')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    const [mode, type, id, size] = line.slice(0, tab).split(/ +/)
    const name = line.slice(tab + 1)
    if (tab < 0 || name.includes('\\') || name.split('/').some(s => !s || s === '.' || s === '..' || s.includes(':'))) {
      throw new Error('Cannot safely export a path in this repository.')
    }
    if (type !== 'blob' || !['100755', '100644'].includes(mode) || excluded.test(name)) {
      omitted++
      continue
    }
    if (!Number.isSafeInteger(Number(size))) throw new Error('Missing blob. Make the commit available locally.')
    files.push({ name, id, size: Number(size), executable: mode === '100755' })
  }
  if (!files.length) throw new Error('No regular committed files to measure.')
  return { commit, files, omitted, repo }
}

function exportFiles(rev, dir) {
  // Bound intermediate buffers by reading a few MiB of blobs at a time.
  for (let i = 0; i < rev.files.length;) {
    const first = i
    let length = 0
    while (i < rev.files.length && length < 8 * 1024 ** 2) length += rev.files[i++].size + 100
    const batch = rev.files.slice(first, i)
    const data = git(rev.repo, ['cat-file', '--batch'], {
      input: batch.map(f => f.id + '\n').join(''), maxBuffer: length + 4096,
    })
    let start = 0
    for (const file of batch) {
      const end = data.indexOf(10, start)
      if (end < 0 || data.toString('ascii', start, end) !== file.id + ' blob ' + file.size ||
          data[end + 1 + file.size] !== 10) throw new Error('Missing or corrupt Git blob.')
      const path = join(dir, file.name)
      mkdirSync(dirname(path), { recursive: true })
      try {
        writeFileSync(path, data.subarray(end + 1, end + 1 + file.size), {
          flag: 'wx', mode: file.executable ? 0o700 : 0o600,
        })
      } catch (e) {
        if (e.code === 'EEXIST') throw new Error('File names collide on this filesystem. Use a case-sensitive temporary volume.')
        throw e
      }
      start = end + 2 + file.size
    }
  }
}

function state(dir) {
  const files = new Map()
  function visit(folder, prefix) {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const name = prefix + item.name
      if (item.isDirectory()) visit(join(folder, item.name), name + '/')
      else if (item.isFile()) {
        const bytes = readFileSync(join(folder, item.name))
        const text = !bytes.includes(0) && !supporting.test(name) && !excluded.test(name)
        const value = text ? bytes.toString().trim().replace(/\r\n/g, '\n') : ''
        files.set(name, { raw: digest(bytes), implementation: value ? digest(value) : null })
      } else {
        throw new Error('The editor introduced a link or special file. Stopped without following it.')
      }
    }
  }
  visit(dir, '')
  return files
}

export function snapshot(rev) {
  const temp = realpathSync(tmpdir())
  const repo = realpathSync(rev.repo)
  const rel = relative(repo, temp)
  if (rel !== '..' && !rel.startsWith('..' + sep) && !/^[A-Za-z]:/.test(rel)) {
    throw new Error('Choose a temporary directory outside the source repository.')
  }
  const root = mkdtempSync(join(temp, 'token-debt-'))
  const cwd = join(root, 'project'), home = join(root, 'home')
  const dispose = () => rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  try {
    mkdirSync(cwd)
    mkdirSync(home)
    exportFiles(rev, cwd)
    const base = state(cwd)
    if (base.size !== rev.files.length) throw new Error('Incomplete Git snapshot.')
    return {
      cwd, home, dispose,
      changes() {
        if (realpathSync(cwd) !== cwd) throw new Error('The disposable directory changed unexpectedly.')
        const now = state(cwd)
        let implementation = false
        const changed = []
        for (const name of [...new Set([...base.keys(), ...now.keys()])].sort()) {
          const a = base.get(name), b = now.get(name)
          if (a?.raw === b?.raw) continue
          changed.push([name, b?.raw])
          if ((a?.implementation ?? null) !== (b?.implementation ?? null)) implementation = true
        }
        return { files: changed.length, implementation, fingerprint: digest(JSON.stringify(changed)) }
      },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
