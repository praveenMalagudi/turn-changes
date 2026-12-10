// turn-changes: under each message you send, the files that turn created,
// modified or deleted, whoever wrote them (Edit/Write tools, Bash, a
// formatter), with a diff pane. A band above the prompt sums up the last turn.
//
// How: a snapshot of the workspace when the prompt is submitted and another
// when the turn ends, both in a private shadow git repository (shadow.ts),
// diffed against each other.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { TurnChangesDiff, TurnChangesFile, TurnChangesTurn } from '../types'
import {
  MAX_FILES_KEPT,
  MAX_TURNS_KEPT,
  type Ready,
  changedFiles,
  diffPair,
  errorText,
  exists,
  loadHistory,
  saveHistory,
  setUp,
  snapshot,
  turnPatches,
} from './shadow'

type $T = EngineInterface

const PANE = 'turn-changes'
// Change the shape tag when a turn record's fields change: it declines what
// an earlier version stored, which outlives a reload.
const turns = atom({ plugin: 'turn-changes', key: 'turns' } as const, [], { shape: 'turns-1' })
const diff = atom({ plugin: 'turn-changes', key: 'diff' } as const, null)
const setup = atom({ plugin: 'turn-changes', key: 'setup' } as const, null)
// Hidden until the first turn of the session ends.
const isBandHidden = atom({ plugin: 'turn-changes', key: 'isBandHidden' } as const, true)
const currentSession = atom({ plugin: 'turn-changes', key: 'sessionId' } as const, null)
const paneMode = atom({ plugin: 'turn-changes', key: 'paneMode' } as const, 'session')
const PANE_TITLE = 'Session changes'

const SIGN: Record<TurnChangesFile['status'], string> = { A: '+', M: '~', D: '-', T: '~' }
const LABEL: Record<TurnChangesFile['status'], string> = {
  A: 'Created',
  M: 'Modified',
  D: 'Deleted',
  T: 'Type changed',
}
const COLOR: Record<TurnChangesFile['status'], 'success' | 'warning' | 'error'> = {
  A: 'success',
  M: 'warning',
  D: 'error',
  T: 'warning',
}

/** A prompt's snapshot, from its submission until its turn ends. */
type Pending = {
  before: string | null
  warning: string | null
  error: string | null
  text: string
  promptId: string | null
  turnId: string | null
}

/**
 * The prompt as the person wrote it: editors (Cursor, VS Code) put notes such
 * as <ide_opened_file> or <ide_selection> ahead of it in the same message.
 */
function cleanPrompt(text: string): string {
  return text
    .replace(/<(ide_[a-z_]+|system-reminder)>[\s\S]*?<\/\1>/g, '')
    .trim()
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/**
 * A message as one short line; a turn with no typed prompt says so. Cleaned
 * again here: 0.1.0 saved prompts with the editor's notes ahead of them.
 */
function promptLabel(prompt: string, max: number): string {
  const text = oneLine(cleanPrompt(prompt))
  return text === '' ? '(continued without a new message)' : clip(text, max)
}

/** What a turn changed, in a few words. */
function turnSummary(turn: TurnChangesTurn): string {
  if (turn.status === 'running') return 'tracking…'
  if (turn.status === 'failed') return 'changes not tracked'
  if (turn.fileCount === 0) return 'no file changes'
  return `${plural(turn.fileCount, 'file')} ${totals(turn)}`
}

function summaryColor(turn: TurnChangesTurn): 'error' | 'success' | undefined {
  if (turn.status === 'failed') return 'error'
  return turn.status === 'done' && turn.fileCount > 0 ? 'success' : undefined
}

/** The turns of one session, oldest first. */
function sessionTurns(list: readonly TurnChangesTurn[], sessionId: string | null): TurnChangesTurn[] {
  return sessionId === null ? [] : list.filter(t => t.sessionId === sessionId)
}

function changedPathCount(list: readonly TurnChangesTurn[]): number {
  return new Set(list.flatMap(t => t.files.map(f => f.path))).size
}
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

function lineCounts(f: TurnChangesFile): string {
  if (f.added === null || f.removed === null) return ' (binary)'
  const parts = [f.added > 0 ? `+${f.added}` : '', f.removed > 0 ? `-${f.removed}` : ''].filter(Boolean)
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

function totals(turn: TurnChangesTurn): string {
  let added = 0
  let removed = 0
  for (const f of turn.files) {
    added += f.added ?? 0
    removed += f.removed ?? 0
  }
  return `+${added} -${removed}`
}

function rowText(content: readonly unknown[]): string {
  return content
    .map(block =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : '',
    )
    .join('')
}

/** The turn a transcript row's prompt started: by row id, else by its text. */
function findTurn(
  list: readonly TurnChangesTurn[],
  rowId: string,
  text: string,
  mayMatchText: boolean,
): TurnChangesTurn | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]
    if (t && t.promptId === rowId) return t
  }
  if (!mayMatchText) return undefined
  const wanted = clip(cleanPrompt(text), 300)
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]
    if (t && t.prompt !== '' && t.prompt === wanted) return t
  }
  return undefined
}

function merge(earlier: readonly TurnChangesTurn[], current: readonly TurnChangesTurn[]): TurnChangesTurn[] {
  const byId = new Map<string, TurnChangesTurn>()
  for (const t of earlier) byId.set(t.turnId, t)
  for (const t of current) byId.set(t.turnId, t)
  return [...byId.values()].sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_TURNS_KEPT)
}

// Module variables start over on a reload; what must survive is in $.state.
let ready: Ready | null = null
let queue: Promise<unknown> = Promise.resolve()
let pending: Pending | null = null
let live: Pending | null = null
let sessionKey: string | null = null
// The running session's transcript file, as the settings hooks' SessionStart names it.
let transcriptPath: string | null = null

/** git takes one lock on the shadow index: run snapshots one at a time. */
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work)
  queue = run.catch(() => undefined)
  return run
}

async function takeBefore($: $T, s: Ready, text: string): Promise<Pending> {
  try {
    const shot = await inOrder(() => snapshot($, s))
    return { before: shot.tree, warning: shot.warning, error: null, text, promptId: null, turnId: null }
  } catch (err) {
    return {
      before: null,
      warning: null,
      error: `the snapshot before the turn failed: ${errorText(err)}`,
      text,
      promptId: null,
      turnId: null,
    }
  }
}

/** Fills the diff pane with one turn and opens it; answers a problem or null. */
async function showDiff($: $T, turn: TurnChangesTurn): Promise<string | null> {
  const s = ready
  if (!s) return 'turn-changes is not set up in this session.'
  let value: TurnChangesDiff
  try {
    const { files, hidden } = await turnPatches($, s, turn)
    value = { turnId: turn.turnId, prompt: turn.prompt, files, hidden, error: null }
  } catch (err) {
    value = { turnId: turn.turnId, prompt: turn.prompt, files: [], hidden: 0, error: errorText(err) }
  }
  await update($, diff, () => value)
  await update($, paneMode, () => 'turn' as const)
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
  return opened.isPlaced ? null : `This window cannot show the diff pane (${opened.reason}).`
}

/** Opens the sidebar on every message of this session. */
async function openSessionPane($: $T): Promise<void> {
  await update($, paneMode, () => 'session' as const)
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
  if (!opened.isPlaced) $.ui.toast(`turn-changes: this window cannot show the sidebar (${opened.reason}).`)
}

async function backToSession($: $T): Promise<void> {
  await update($, paneMode, () => 'session' as const)
}

async function viewDiff($: $T, turnId: string): Promise<void> {
  const turn = (await read($, turns)).find(t => t.turnId === turnId)
  const problem = turn ? await showDiff($, turn) : 'That turn is no longer recorded.'
  if (problem) $.ui.toast(`turn-changes: ${problem}`)
}

/**
 * The command-line tool of the VS Code-family editor hosting this session
 * (VS Code, Cursor, ...): its app folder is named in VSCODE_NLS_CONFIG, and
 * `bin/code` there opens files in that editor (Cursor's `code` is Cursor's).
 * Null outside such an editor: the terminal, the desktop app.
 */
async function editorCli($: $T): Promise<string | null> {
  if ((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) !== 'claude-vscode') return null
  const nls = await $.env.get('VSCODE_NLS_CONFIG')
  if (!nls) return null
  let messages: unknown
  try {
    messages = (JSON.parse(nls) as { defaultMessagesFile?: unknown }).defaultMessagesFile
  } catch {
    return null
  }
  if (typeof messages !== 'string') return null
  const appRoot = messages.replace(/\/out\/[^/]+$/, '')
  if (appRoot === messages) return null
  // macOS keeps bin/ inside the app folder; Linux packages keep it two levels up.
  for (const cli of [`${appRoot}/bin/code`, `${appRoot}/../../bin/code`]) {
    try {
      await $.fs.stat(cli)
      return cli
    } catch {
      // try the next place
    }
  }
  return null
}

/**
 * Shows what a turn did to one file: the editor's own diff view (before the
 * turn | after it) where the session runs in VS Code or Cursor, else the
 * turn's diff pane (the terminal, the desktop app, a binary file).
 */
async function openChanged($: $T, turnId: string, path: string): Promise<void> {
  const s = ready
  const turn = (await read($, turns)).find(t => t.turnId === turnId)
  if (!s || !turn) {
    $.ui.toast('turn-changes: that turn is no longer recorded.')
    return
  }
  const file = turn.files.find(f => f.path === path)
  const cli = await editorCli($)
  if (cli && file && file.added !== null) {
    try {
      const { left, right } = await diffPair($, s, turn, file)
      const ran = await $.process.run([cli, '-r', '--diff', left, right], { timeoutMs: 15_000 })
      if (ran.exitCode === 0) return
      $.ui.toast(`turn-changes: the editor could not show the diff of ${path}: ${errorText(ran.stderr || `exit ${ran.exitCode}`)}`)
    } catch (err) {
      $.ui.toast(`turn-changes: could not show the diff of ${path}: ${errorText(err)}`)
    }
  }
  const problem = await showDiff($, turn)
  if (problem) $.ui.toast(`turn-changes: ${problem}`)
}

async function hideBand($: $T): Promise<void> {
  await update($, isBandHidden, () => true)
}

/**
 * The running session's transcript file: as SessionStart named it, else as
 * $.session.info() does (Claude Code 2.1.341 has it, 2.1.308 does not).
 */
async function transcriptFile($: $T): Promise<string | null> {
  if (transcriptPath) return transcriptPath
  try {
    return (await $.session.info()).transcriptPath || null
  } catch (err) {
    // An engine with no $.session.info (2.1.308): SessionStart names the file there.
    if (err instanceof TypeError) return null
    throw err
  }
}

/**
 * Which of these prompt row ids the running session's transcript holds.
 * $.session.messages() carries no row ids in every version, and a transcript
 * can pass $.fs.read's 4 MiB, so grep looks for the ids alone.
 */
async function idsInTranscript($: $T, wanted: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>()
  const file = await transcriptFile($)
  if (!file || !(await exists($, file))) return found
  const patterns = wanted.flatMap(id => ['-e', `"uuid":"${id}"`])
  const ran = await $.process.run(['grep', '-o', '-F', ...patterns, '--', file], { timeoutMs: 15_000 })
  if (ran.exitCode !== 0 && ran.exitCode !== 1) {
    throw new Error(ran.stderr.trim() || `grep exited with ${ran.exitCode}`)
  }
  for (const m of ran.stdout.matchAll(/"uuid":"([^"]+)"/g)) if (m[1]) found.add(m[1])
  return found
}

/**
 * Points the band and the sidebar at a session. Turns saved before records
 * carried their session (0.1.1 and earlier) are claimed by it when their
 * prompt row is in its transcript.
 */
async function bindSession($: $T, sid: string): Promise<void> {
  sessionKey = sid
  await update($, currentSession, () => sid)
  const untagged = (await read($, turns))
    .filter(t => t.sessionId == null && t.promptId !== null)
    .map(t => t.promptId as string)
  if (untagged.length === 0) return
  try {
    const ids = await idsInTranscript($, untagged)
    if (ids.size === 0) return
    await update($, turns, list =>
      list.map(t => (t.sessionId == null && t.promptId !== null && ids.has(t.promptId) ? { ...t, sessionId: sid } : t)),
    )
  } catch (err) {
    $.ui.toast(`turn-changes: could not match earlier turns to this session: ${errorText(err)}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'changes',
      description: "Show this session's messages and the files each changed; /changes n opens the nth-last message's diff",
      argumentHint: '[n]',
    })
    const s = await setUp($, e.cwd)
    await update($, setup, () => s)
    ready = s.ok ? s : null
    if (s.ok) {
      try {
        const earlier = await loadHistory($, s)
        await update($, turns, list => merge(earlier, list))
      } catch (err) {
        $.ui.toast(`turn-changes: could not read earlier turns: ${errorText(err)}`)
      }
    }
    try {
      await bindSession($, await $.session.id())
    } catch (err) {
      $.ui.toast(`turn-changes: could not tell which session this is, so the session list is empty: ${errorText(err)}`)
    }
    return next(e)
  })

  // The settings hooks' SessionStart fires (with or without any configured)
  // at startup and where /clear, /resume or a fork swaps the conversation,
  // which raise no session.start: follow the session it names.
  on('classic.SessionStart', async ($, e, next) => {
    const answer = await next(e)
    if (e.source === 'compact') return answer
    const swapped = sessionKey !== null && e.session_id !== sessionKey
    transcriptPath = e.transcript_path || null
    try {
      await bindSession($, e.session_id)
      if (swapped) await update($, paneMode, () => 'session' as const)
    } catch (err) {
      $.ui.toast(`turn-changes: could not follow the new session: ${errorText(err)}`)
    }
    return answer
  })

  // The snapshot before a prompt's turn. Taken here, before `next`, so it is
  // in place before the model can touch a file. A prompt typed while a turn
  // runs (`turnId`) waits its turn: `turn.start` snapshots for it then.
  on('prompt.submit', async ($, e, next) => {
    if (ready && !e.command && e.turnId === undefined) pending = await takeBefore($, ready, cleanPrompt(e.text))
    const result = await next(e)
    if ('drop' in result && pending && pending.turnId === null) pending = null
    return result
  })

  // Learn the transcript row id of the prompt, so its row can be found to draw under.
  on('session.append', { door: 'prompt' }, async ($, e, next) => {
    const stored = await next(e)
    if (e.agentId !== undefined || stored.deny !== undefined) return stored
    const text = cleanPrompt(rowText(e.message.content))
    const target =
      pending && pending.promptId === null
        ? pending
        : live && live.promptId === null && clip(live.text, 300) === clip(text, 300)
          ? live
          : null
    if (target) {
      target.promptId = stored.uuid
      const turnId = target.turnId
      if (turnId) {
        await update($, turns, list => list.map(t => (t.turnId === turnId ? { ...t, promptId: stored.uuid } : t)))
      }
    }
    return stored
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined || !ready) return next(e)
    // Catches a session swap no event told this plugin about.
    try {
      const sid = await $.session.id()
      if (sid !== sessionKey) await bindSession($, sid)
    } catch (err) {
      $.ui.toast(`turn-changes: could not tell which session this message is in: ${errorText(err)}`)
    }
    const p = pending ?? (await takeBefore($, ready, cleanPrompt(e.text)))
    pending = null
    p.turnId = e.turnId
    if (p.text === '') p.text = cleanPrompt(e.text)
    live = p
    const turn: TurnChangesTurn = {
      turnId: e.turnId,
      promptId: p.promptId,
      prompt: clip(p.text, 300),
      startedAt: await $.clock.now(),
      endedAt: null,
      status: p.before ? 'running' : 'failed',
      before: p.before,
      after: null,
      files: [],
      fileCount: 0,
      error: p.error,
      note: p.warning,
      sessionId: sessionKey,
    }
    await update($, turns, list => [...list.filter(t => t.turnId !== turn.turnId), turn].slice(-MAX_TURNS_KEPT))
    return next(e)
  })

  // The snapshot after the turn, and the diff. Read from the turn's record,
  // not a module variable, so a reload mid-turn still finishes the turn.
  on('turn.complete', async ($, e, next) => {
    const answer = await next(e)
    if (e.agentId !== undefined || !ready) return answer
    if (live?.turnId === e.turnId) live = null
    const s = ready
    const turn = (await read($, turns)).find(t => t.turnId === e.turnId)
    if (!turn || turn.status !== 'running' || !turn.before) return answer
    const before = turn.before

    let change: Partial<TurnChangesTurn>
    try {
      const shot = await inOrder(() => snapshot($, s))
      const files = await changedFiles($, s, before, shot.tree)
      change = {
        status: 'done',
        after: shot.tree,
        files: files.slice(0, MAX_FILES_KEPT),
        fileCount: files.length,
        note: turn.note ?? shot.warning,
      }
    } catch (err) {
      change = { status: 'failed', error: `working out the changes failed: ${errorText(err)}` }
    }
    change.endedAt = await $.clock.now()
    const list = await update($, turns, all => all.map(t => (t.turnId === e.turnId ? { ...t, ...change } : t)))
    await update($, isBandHidden, () => false)
    try {
      await saveHistory($, s, list)
    } catch (err) {
      $.ui.toast(`turn-changes: could not save the turn history: ${errorText(err)}`)
    }
    return answer
  })

  on('command.run', { command: 'changes' }, async ($, e) => {
    if (!ready) {
      const st = await read($, setup)
      return {
        text: `turn-changes is off: ${st && !st.ok ? st.reason : 'it is not set up in this session.'}`,
        isTextDisplayOnly: true,
      }
    }
    const back = Number.parseInt(e.args.trim(), 10)
    if (!Number.isFinite(back) || back < 1) {
      await openSessionPane($)
      return { text: "Opened this session's changes.", isTextDisplayOnly: true }
    }
    const mine = sessionTurns(await read($, turns), await read($, currentSession))
    const turn = mine[mine.length - back]
    if (!turn) return { text: `This session has only ${plural(mine.length, 'message')}.`, isTextDisplayOnly: true }
    const problem = await showDiff($, turn)
    return {
      text: problem ?? `Showing ${plural(turn.fileCount, 'changed file')} from "${promptLabel(turn.prompt, 80)}".`,
      isTextDisplayOnly: true,
    }
  })

  // Under each prompt: what its turn changed.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const row = await next(e)
    const kind = e.props.origin.kind
    const mayMatchText = kind === 'composer' || kind === 'sdk' || kind === 'bridge'
    const turn = findTurn(await read($, turns), e.requestId, e.props.text, mayMatchText)
    if (!turn) return row

    const { Box, Text, Button } = $.ui.resolve(e)
    const turnId = turn.turnId
    let summary
    if (turn.status === 'running') {
      summary = <Text dimColor>Tracking file changes…</Text>
    } else if (turn.status === 'failed') {
      summary = <Text color="error">File changes not tracked: {turn.error ?? 'unknown error'}</Text>
    } else if (turn.fileCount === 0) {
      summary = <Text dimColor>No files changed</Text>
    } else {
      const shown = turn.files.slice(0, 6)
      summary = (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Text dimColor>
              {plural(turn.fileCount, 'file')} changed ({totals(turn)}){' '}
            </Text>
            <Button key={`diff:${e.requestId}`} label="View diff" onPress={() => viewDiff($, turnId)} />
          </Box>
          {shown.map(f => (
            <Button key={`open:${e.requestId}:${f.path}`} plain onPress={() => openChanged($, turnId, f.path)}>
              <Text color={COLOR[f.status]}>{SIGN[f.status]}</Text> {f.path}
              <Text dimColor>{lineCounts(f)}</Text>
            </Button>
          ))}
          {turn.fileCount > shown.length && <Text dimColor>…and {turn.fileCount - shown.length} more</Text>}
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="column" paddingLeft={2}>
          {summary}
          {turn.note && <Text color="warning">{turn.note}</Text>}
        </Box>
      </Box>
    )
  })

  // Above the prompt: this session's messages and what each changed, or why tracking is off.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const st = await read($, setup)
    if (st && !st.ok) {
      return (
        <Box>
          <Text color="error">turn-changes is off: {st.reason}</Text>
        </Box>
      )
    }
    if (await read($, isBandHidden)) return next(e)
    const mine = sessionTurns(await read($, turns), await read($, currentSession))
    if (mine.length === 0) return next(e)
    const room = Math.max(1, Math.min(4, e.props.maxRows - 1))
    const recent = mine.slice(-room)
    const first = mine.length - recent.length
    return (
      <Box flexDirection="column">
        <Box>
          <Text dimColor>
            This session: {plural(mine.length, 'message')}, {plural(changedPathCount(mine), 'file')} changed{' '}
          </Text>
          <Button key="all" label="All changes" onPress={() => openSessionPane($)} />
          <Text> </Text>
          <Button key="hide" label="Hide" onPress={() => hideBand($)} />
        </Box>
        {recent.map((t, i) => (
          <Button key={`band-msg:${t.turnId}`} plain onPress={() => viewDiff($, t.turnId)}>
            <Text dimColor>#{first + i + 1}</Text> {promptLabel(t.prompt, 50)} <Text color={summaryColor(t)} dimColor={summaryColor(t) === undefined}>{turnSummary(t)}</Text>
          </Button>
        ))}
      </Box>
    )
  })

  // The sidebar: every message of the session with its files, or one message's diff.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Code, Button } = $.ui.resolve(e)
    const list = await read($, turns)
    const d = await read($, diff)

    if ((await read($, paneMode)) === 'turn' && d) {
      const turn = list.find(t => t.turnId === d.turnId)
      return (
        <Box flexDirection="column">
          <Button key="back" plain onPress={() => backToSession($)}>
            <Text dimColor>← All messages</Text>
          </Button>
          <Text bold>{promptLabel(d.prompt, 200)}</Text>
          {turn?.status === 'failed' && <Text color="error">File changes not tracked: {turn.error ?? 'unknown error'}</Text>}
          {d.error && <Text color="error">Could not read the diff: {d.error}</Text>}
          {d.files.length === 0 && !d.error && turn?.status !== 'failed' && (
            <Text dimColor>This message changed no files.</Text>
          )}
          <Box flexDirection="column">
            {d.files.map(f => (
              <Box flexDirection="column" marginTop={1}>
                <Button key={`pane-open:${f.path}`} plain onPress={() => openChanged($, d.turnId, f.path)}>
                  <Text color={COLOR[f.status]}>{LABEL[f.status]}</Text> {f.path}
                </Button>
                {f.patch !== null && <Code source={f.patch} format="diff" path={f.path} />}
                {f.note !== null && <Text dimColor>{f.note}</Text>}
              </Box>
            ))}
            {d.hidden > 0 && <Text dimColor>…and {plural(d.hidden, 'more file')} not shown here.</Text>}
          </Box>
        </Box>
      )
    }

    const mine = sessionTurns(list, await read($, currentSession))
    if (mine.length === 0) return <Text dimColor>No messages tracked in this session yet.</Text>
    return (
      <Box flexDirection="column">
        <Text bold>This session</Text>
        <Text dimColor>
          {plural(mine.length, 'message')}, {plural(changedPathCount(mine), 'file')} changed. Click a message to see
          its diff, or a file to open it in the editor's diff view.
        </Text>
        {[...mine].reverse().map((t, i) => (
          <Box flexDirection="column" marginTop={1}>
            <Button key={`pane-msg:${t.turnId}`} plain onPress={() => viewDiff($, t.turnId)}>
              <Text bold>
                #{mine.length - i} {promptLabel(t.prompt, 80)}
              </Text>
            </Button>
            <Box flexDirection="column" paddingLeft={2}>
              <Text color={summaryColor(t)} dimColor={summaryColor(t) === undefined}>
                {t.status === 'failed' ? `changes not tracked: ${t.error ?? 'unknown error'}` : turnSummary(t)}
              </Text>
              {t.files.slice(0, 8).map(f => (
                <Button key={`pane-file:${t.turnId}:${f.path}`} plain onPress={() => openChanged($, t.turnId, f.path)}>
                  <Text color={COLOR[f.status]}>{SIGN[f.status]}</Text> {f.path}
                  <Text dimColor>{lineCounts(f)}</Text>
                </Button>
              ))}
              {t.fileCount > 8 && <Text dimColor>…and {t.fileCount - 8} more</Text>}
            </Box>
          </Box>
        ))}
      </Box>
    )
  })
}
