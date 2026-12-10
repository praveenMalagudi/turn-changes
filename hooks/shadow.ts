// Snapshots of the workspace kept in a private "shadow" git repository under
// ~/.claude/turn-changes, never in the project's own .git: the project's
// index, refs, stash and objects are not read or written. `git add -A` into
// the shadow index is incremental (stat cache), so a snapshot after the first
// costs milliseconds; `write-tree` names the snapshot. Two snapshots diff with
// `git diff-tree`, which sees every change: Edit/Write tools, Bash, formatters.
import type { EngineInterface } from 'claude-code'

import type {
  TurnChangesDiffFile,
  TurnChangesFile,
  TurnChangesSetup,
  TurnChangesTurn,
} from '../types'

type $T = EngineInterface
export type Ready = Extract<TurnChangesSetup, { ok: true }>

/** Never worth snapshotting, whatever the project's .gitignore says. */
const ALWAYS_IGNORED = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.DS_Store']
/** Build output, ignored only where the project has no root .gitignore of its own. */
const IGNORED_WITHOUT_GITIGNORE = ['dist/', 'build/', 'out/', 'coverage/', 'target/', 'vendor/']

/** How many turns the history file keeps for a workspace. */
export const MAX_TURNS_KEPT = 300
/** How many files a turn record keeps (fileCount says the real total). */
export const MAX_FILES_KEPT = 200

const SNAPSHOT_TIMEOUT_MS = 120_000
const PATCH_LIMIT_PER_FILE = 12_000
const PATCH_LIMIT_TOTAL = 80_000
const MAX_FILES_IN_PANE = 40

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.split('\n').find(line => line.trim() !== '')?.trim().slice(0, 300) ?? 'unknown error'
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function exists($: $T, path: string): Promise<boolean> {
  try {
    await $.fs.stat(path)
    return true
  } catch {
    return false
  }
}

function git($: $T, s: Ready, args: string[], timeoutMs = 60_000) {
  return $.process.run(
    [
      'git',
      '--literal-pathspecs',
      `--git-dir=${s.gitDir}`,
      `--work-tree=${s.root}`,
      '-c', 'core.quotepath=off',
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.fsmonitor=false',
      ...args,
    ],
    {
      cwd: s.root,
      timeoutMs,
      // The shadow index, whatever the environment says; no prompts, no
      // optional locks taken on anyone's repository.
      env: { GIT_INDEX_FILE: `${s.gitDir}/index`, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    },
  )
}

/** Finds or makes the shadow repository for the folder the session runs in. */
export async function setUp($: $T, root: string): Promise<TurnChangesSetup> {
  const home = await $.env.get('HOME')
  if (!home) return { ok: false, reason: 'HOME is not set, so there is nowhere to keep snapshots.' }
  const cleanRoot = root.replace(/\/+$/, '') || '/'
  if (cleanRoot === '/' || cleanRoot === home.replace(/\/+$/, '')) {
    return {
      ok: false,
      reason: `Not tracking ${cleanRoot}: it is your home folder or the disk root, and snapshotting it would copy everything under it. Start Claude Code in a project folder.`,
    }
  }

  try {
    const version = await $.process.run(['git', '--version'], { timeoutMs: 10_000 })
    if (version.exitCode !== 0) throw new Error(version.stderr)
  } catch (err) {
    return { ok: false, reason: `git was not found or did not run (${errorText(err)}). turn-changes needs git on the PATH.` }
  }

  const name = (cleanRoot.split('/').pop() || 'root').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40)
  const dataDir = `${home}/.claude/turn-changes/${name}-${(await sha256Hex(cleanRoot)).slice(0, 12)}`
  const gitDir = `${dataDir}/shadow.git`
  const s: Ready = { ok: true, root: cleanRoot, gitDir, dataDir }

  try {
    if (!(await exists($, `${gitDir}/HEAD`))) {
      const made = await $.process.run(['git', 'init', '--bare', '-q', gitDir], { timeoutMs: 20_000 })
      if (made.exitCode !== 0) throw new Error(made.stderr || `git init exited ${made.exitCode}`)
      // Snapshots are referenced by no branch: keep git from ever pruning them.
      const settings: [string, string][] = [['gc.auto', '0'], ['gc.pruneExpire', 'never'], ['core.bare', 'false']]
      for (const [key, value] of settings) {
        await $.process.run(['git', `--git-dir=${gitDir}`, 'config', key, value], { timeoutMs: 10_000 })
      }
    }
    const hasGitignore = await exists($, `${cleanRoot}/.gitignore`)
    const ignored = hasGitignore ? ALWAYS_IGNORED : [...ALWAYS_IGNORED, ...IGNORED_WITHOUT_GITIGNORE]
    await $.fs.write(
      `${gitDir}/info/exclude`,
      `# Written by the turn-changes mod on each session start.\n${ignored.join('\n')}\n`,
    )
  } catch (err) {
    return { ok: false, reason: `Could not set up the snapshot store in ${dataDir}: ${errorText(err)}` }
  }
  return s
}

/** Snapshots the workspace; resolves the tree id and any warning git gave. */
export async function snapshot($: $T, s: Ready): Promise<{ tree: string; warning: string | null }> {
  let added = await git($, s, ['add', '-A', '--ignore-errors', '--', '.'], SNAPSHOT_TIMEOUT_MS)
  if (added.exitCode !== 0 && /index\.lock/.test(added.stderr)) {
    // A git that was killed mid-snapshot leaves its lock behind; nothing else
    // uses this index, so the lock is stale.
    await $.fs.remove(`${s.gitDir}/index.lock`).catch(() => undefined)
    added = await git($, s, ['add', '-A', '--ignore-errors', '--', '.'], SNAPSHOT_TIMEOUT_MS)
  }
  const written = await git($, s, ['write-tree'])
  const tree = written.stdout.trim()
  if (written.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) {
    throw new Error(errorText(added.stderr || written.stderr || `git write-tree exited ${written.exitCode}`))
  }
  // --ignore-errors keeps going past unreadable files and still exits non-zero.
  const warning = added.exitCode !== 0 ? `Some files could not be read: ${errorText(added.stderr)}` : null
  return { tree, warning }
}

function splitZ(text: string): string[] {
  const parts = text.split('\0')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** The files that differ between two snapshots, with line counts. */
export async function changedFiles($: $T, s: Ready, before: string, after: string): Promise<TurnChangesFile[]> {
  if (before === after) return []
  const [names, counts] = await Promise.all([
    git($, s, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', before, after]),
    git($, s, ['diff-tree', '-r', '-z', '--no-renames', '--numstat', before, after]),
  ])
  if (names.exitCode !== 0) throw new Error(errorText(names.stderr || 'git diff-tree failed'))
  if (names.isStdoutTruncated) throw new Error('The list of changed files was too long to read.')

  const lines = new Map<string, { added: number | null; removed: number | null }>()
  if (counts.exitCode === 0) {
    for (const entry of splitZ(counts.stdout)) {
      const [a, r, ...rest] = entry.split('\t')
      const path = rest.join('\t')
      lines.set(path, { added: a === '-' ? null : Number(a), removed: r === '-' ? null : Number(r) })
    }
  }

  const parts = splitZ(names.stdout)
  const files: TurnChangesFile[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const letter = parts[i]?.[0]
    const status: TurnChangesFile['status'] = letter === 'A' || letter === 'D' || letter === 'T' ? letter : 'M'
    const path = parts[i + 1] ?? ''
    const count = lines.get(path)
    files.push({ path, status, added: count?.added ?? null, removed: count?.removed ?? null })
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/** Keeps whole hunks up to the limit, so the result still parses as a diff. */
function keepHunks(hunks: string, limit: number): { text: string; isCut: boolean } {
  if (hunks.length <= limit) return { text: hunks, isCut: false }
  const starts: number[] = []
  const re = /^@@ /gm
  for (let m = re.exec(hunks); m; m = re.exec(hunks)) starts.push(m.index)
  starts.push(hunks.length)
  let end = 0
  for (const start of starts) {
    if (start > limit) break
    end = start
  }
  return { text: hunks.slice(0, end).replace(/\n$/, ''), isCut: true }
}

/** The per-file diffs of one turn, sized for one drawing. */
export async function turnPatches(
  $: $T,
  s: Ready,
  turn: TurnChangesTurn,
): Promise<{ files: TurnChangesDiffFile[]; hidden: number }> {
  if (!turn.before || !turn.after) return { files: [], hidden: 0 }
  const shown = turn.files.slice(0, MAX_FILES_IN_PANE)
  const hidden = turn.fileCount - shown.length
  const files: TurnChangesDiffFile[] = []
  let budget = PATCH_LIMIT_TOTAL
  for (const file of shown) {
    if (budget <= 0) {
      files.push({ ...pick(file), patch: null, note: 'Diff not shown: the pane is full. Open the file to see it.' })
      continue
    }
    const ran = await git($, s, ['diff', '--no-color', '--no-ext-diff', '-U3', turn.before, turn.after, '--', file.path])
    if (ran.exitCode !== 0) {
      files.push({ ...pick(file), patch: null, note: `git diff failed: ${errorText(ran.stderr)}` })
      continue
    }
    if (/^Binary files /m.test(ran.stdout)) {
      files.push({ ...pick(file), patch: null, note: 'Binary file' })
      continue
    }
    const at = ran.stdout.search(/^@@ /m)
    if (at < 0) {
      files.push({ ...pick(file), patch: null, note: file.status === 'T' ? 'Changed between a file and a link' : 'Only the file mode changed' })
      continue
    }
    const kept = keepHunks(ran.stdout.slice(at).replace(/\n$/, ''), Math.min(PATCH_LIMIT_PER_FILE, budget))
    budget -= kept.text.length
    files.push({
      ...pick(file),
      patch: kept.text === '' ? null : kept.text,
      note: kept.isCut ? 'Diff cut short: it is too long to show whole here.' : null,
    })
  }
  return { files, hidden }
}

/** A file's text in a snapshot; throws where the snapshot has no such file. */
async function contentAt($: $T, s: Ready, tree: string, path: string): Promise<string> {
  const ran = await git($, s, ['cat-file', 'blob', `${tree}:${path}`])
  if (ran.exitCode !== 0) throw new Error(`${path} is not in the snapshot: ${errorText(ran.stderr)}`)
  if (ran.isStdoutTruncated) throw new Error(`${path} is too large to show as a diff here`)
  return ran.stdout
}

/** Whether the file on disk still holds what the snapshot holds. */
async function diskMatches($: $T, s: Ready, tree: string, path: string): Promise<boolean> {
  const [inTree, onDisk] = await Promise.all([
    git($, s, ['rev-parse', '--verify', '-q', `${tree}:${path}`]),
    git($, s, ['hash-object', '--', `${s.root}/${path}`]),
  ])
  return inTree.exitCode === 0 && onDisk.exitCode === 0 && inTree.stdout.trim() === onDisk.stdout.trim()
}

/**
 * The two files an editor's diff view compares for one file of a turn: its
 * text before the turn (empty for a created file) and after it (empty for a
 * deleted one). The right side is the real file while it still holds what the
 * turn left, so it can be edited there; else a copy of the turn's version.
 * Copies keep the file's name, so the editor highlights them as it would it.
 */
export async function diffPair(
  $: $T,
  s: Ready,
  turn: TurnChangesTurn,
  file: TurnChangesFile,
): Promise<{ left: string; right: string }> {
  if (!turn.before || !turn.after) throw new Error('this turn has no snapshots to compare')
  const dir = `${s.dataDir}/diffs/${turn.turnId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}`
  const left = `${dir}/before/${file.path}`
  await $.fs.write(left, file.status === 'A' ? '' : await contentAt($, s, turn.before, file.path))
  if (file.status !== 'D' && (await diskMatches($, s, turn.after, file.path))) {
    return { left, right: `${s.root}/${file.path}` }
  }
  const right = `${dir}/after/${file.path}`
  await $.fs.write(right, file.status === 'D' ? '' : await contentAt($, s, turn.after, file.path))
  return { left, right }
}

function pick(file: TurnChangesFile) {
  return { path: file.path, status: file.status }
}

/** Reads the finished turns recorded for this workspace in earlier sessions. */
export async function loadHistory($: $T, s: Ready): Promise<TurnChangesTurn[]> {
  const path = `${s.dataDir}/turns.json`
  if (!(await exists($, path))) return []
  const parsed: unknown = JSON.parse(await $.fs.read(path))
  if (!Array.isArray(parsed)) throw new Error(`${path} does not hold a list`)
  return parsed.filter(
    (t): t is TurnChangesTurn =>
      typeof t === 'object' && t !== null && typeof t.turnId === 'string' && Array.isArray(t.files),
  )
}

/** Writes the finished turns, newest last, capped. */
export async function saveHistory($: $T, s: Ready, turns: readonly TurnChangesTurn[]): Promise<void> {
  const done = turns.filter(t => t.status !== 'running').slice(-MAX_TURNS_KEPT)
  await $.fs.write(`${s.dataDir}/turns.json`, JSON.stringify(done))
}
