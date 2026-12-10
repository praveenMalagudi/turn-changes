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
  errorText,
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
  const opened = await $.ui.open({ id: PANE, title: 'Turn changes' })
  return opened.isPlaced ? null : `This window cannot show the diff pane (${opened.reason}).`
}

async function viewDiff($: $T, turnId: string): Promise<void> {
  const turn = (await read($, turns)).find(t => t.turnId === turnId)
  const problem = turn ? await showDiff($, turn) : 'That turn is no longer recorded.'
  if (problem) $.ui.toast(`turn-changes: ${problem}`)
}

async function hideBand($: $T): Promise<void> {
  await update($, isBandHidden, () => true)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'changes',
      description: 'Show the file changes of the last turn that changed files, as a diff',
      argumentHint: '[n: the nth-last such turn]',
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
    return next(e)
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
    const changed = (await read($, turns)).filter(t => t.status === 'done' && t.fileCount > 0)
    const back = Number.parseInt(e.args.trim(), 10)
    const turn = changed[changed.length - (Number.isFinite(back) && back > 0 ? back : 1)]
    if (!turn) return { text: 'No recorded turn has changed files yet.', isTextDisplayOnly: true }
    const problem = await showDiff($, turn)
    return {
      text: problem ?? `Showing ${plural(turn.fileCount, 'changed file')} from "${clip(turn.prompt, 80)}".`,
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
            <Text>
              <Text color={COLOR[f.status]}>{SIGN[f.status]}</Text> {f.path}
              <Text dimColor>{lineCounts(f)}</Text>
            </Text>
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

  // Above the prompt: the last turn at a glance, or why tracking is off.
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
    const list = await read($, turns)
    const last = [...list].reverse().find(t => t.status !== 'running')
    if (!last) return next(e)
    const hide = <Button key="hide" label="Hide" onPress={() => hideBand($)} />
    if (last.status === 'failed') {
      return (
        <Box>
          <Text color="error">Last turn's file changes were not tracked: {last.error ?? 'unknown error'} </Text>
          {hide}
        </Box>
      )
    }
    if (last.fileCount === 0) {
      return (
        <Box>
          <Text dimColor>Last turn changed no files </Text>
          {hide}
        </Box>
      )
    }
    const lastId = last.turnId
    return (
      <Box>
        <Text dimColor>
          Last turn changed {plural(last.fileCount, 'file')} ({totals(last)}){' '}
        </Text>
        <Button key="view" label="View diff" onPress={() => viewDiff($, lastId)} />
        <Text> </Text>
        {hide}
      </Box>
    )
  })

  // The diff pane.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Code } = $.ui.resolve(e)
    const d = await read($, diff)
    if (!d) return <Text dimColor>Press "View diff" under a message, or run /changes.</Text>
    return (
      <Box flexDirection="column">
        <Text bold>{d.prompt === '' ? '(a turn with no typed prompt)' : clip(d.prompt, 200)}</Text>
        {d.error && <Text color="error">Could not read the diff: {d.error}</Text>}
        <Box flexDirection="column">
          {d.files.map(f => (
            <Box flexDirection="column" marginTop={1}>
              <Text>
                <Text color={COLOR[f.status]}>{LABEL[f.status]}</Text> {f.path}
              </Text>
              {f.patch !== null && <Code source={f.patch} format="diff" path={f.path} />}
              {f.note !== null && <Text dimColor>{f.note}</Text>}
            </Box>
          ))}
          {d.hidden > 0 && <Text dimColor>…and {plural(d.hidden, 'more file')} not shown here.</Text>}
        </Box>
      </Box>
    )
  })
}
