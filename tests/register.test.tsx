import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

// The tests run with no filesystem or processes: the hooks a test adds stand
// for the engine beneath the plugin, so git, HOME and the files are faked here.

const TREE_BEFORE = 'a'.repeat(40)
const TREE_AFTER = 'b'.repeat(40)

const PATCH = [
  'diff --git a/src/cart.ts b/src/cart.ts',
  'index 1111111..2222222 100644',
  '--- a/src/cart.ts',
  '+++ b/src/cart.ts',
  '@@ -1,2 +1,4 @@',
  ' export const items = []',
  '-export const total = 0',
  '+export function total() {',
  '+  return items.length',
  '+}',
  '',
].join('\n')

function ran(stdout: string, exitCode = 0, stderr = '') {
  return { value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } }
}

/** Stands for the engine and git: snapshots, diffs, files, HOME, panes. */
const CURSOR_CLI = '/Applications/Cursor.app/Contents/Resources/app/bin/code'

type FakeOpts = {
  home?: string
  failSnapshot?: boolean
  inEditor?: boolean
  /** turns.json as an earlier session left it. */
  history?: unknown[]
  /** The transcript row ids `$.session.messages` answers with. */
  rowIds?: string[]
}

function fakeEngine(on: On, opts: FakeOpts = {}) {
  let trees = 0
  const session = { id: 'session-1' }
  const written = new Map<string, string>()
  const runs: string[][] = []
  const opened: string[] = []
  const env: Record<string, string | undefined> = {
    HOME: opts.home ?? '/Users/tester',
    CLAUDE_CODE_ENTRYPOINT: opts.inEditor ? 'claude-vscode' : 'cli',
    VSCODE_NLS_CONFIG: opts.inEditor
      ? JSON.stringify({ defaultMessagesFile: '/Applications/Cursor.app/Contents/Resources/app/out/nls.messages.json' })
      : undefined,
  }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, version: 1, isLink: false } }))
  on('fs.read', (_, e) => ({
    value: written.get(e.path) ?? (e.path.endsWith('/turns.json') && opts.history ? JSON.stringify(opts.history) : '[]'),
  }))
  on('fs.write', (_, e) => {
    written.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    if (e.argv[0] === CURSOR_CLI) return ran('')
    if (e.argv[0] === 'grep') {
      // grep -o -F -e "uuid":"<id>" ... -- <transcript>: the ids the transcript holds.
      const hits = e.argv
        .filter((_, i) => e.argv[i - 1] === '-e')
        .filter(pattern => (opts.rowIds ?? []).some(id => pattern === `"uuid":"${id}"`))
      return hits.length > 0 ? ran(hits.map(h => `${h}\n`).join('')) : ran('', 1)
    }
    const argv = e.argv.join(' ')
    if (argv === 'git --version') return ran('git version 2.50.0\n')
    if (argv.includes(' add -A ')) return opts.failSnapshot ? ran('', 128, 'fatal: not a git repository\n') : ran('')
    if (argv.endsWith(' write-tree')) {
      if (opts.failSnapshot) return ran('', 128, 'fatal: not a git repository\n')
      trees += 1
      return ran(`${trees === 1 ? TREE_BEFORE : String(trees).padStart(40, 'c')}\n`)
    }
    if (argv.includes(` cat-file blob ${TREE_BEFORE}:src/cart.ts`)) return ran('export const total = 0\n')
    if (argv.includes(' rev-parse --verify -q ')) return ran('blob-after\n')
    if (argv.includes(' hash-object -- ')) return ran('blob-after\n')
    if (argv.includes('--name-status')) return ran('M\0src/cart.ts\0A\0src/new file.ts\0')
    if (argv.includes('--numstat')) return ran('3\t1\tsrc/cart.ts\0' + '10\t0\tsrc/new file.ts\0')
    if (argv.includes(' diff --no-color ') && argv.endsWith('src/cart.ts')) return ran(PATCH)
    if (argv.includes(' diff --no-color ')) return ran('diff --git a/x b/x\nBinary files /dev/null and b/x differ\n')
    return ran('', 1, `unexpected command: ${argv}`)
  })
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))
    return { value: undefined }
  })
  let now = 1_000
  on('clock.now', () => ({ value: (now += 1) }))
  on('session.id', () => ({ value: session.id }))

  on('classic.SessionStart', () => ({}))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // Claude Code's own drawing of a row, which the plugin keeps and adds under.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine row</Text>
  })
  return { written, runs, opened, session, toasts }
}

const ORIGIN = { kind: 'composer' } as const
const TYPED = '<ide_opened_file>The user opened src/cart.ts</ide_opened_file>make total a function'

async function startSession($: Engine) {
  await $.session.start({ cwd: '/Users/tester/shop', surface: 'vscode', isInteractive: true })
}

async function sendMessage($: Engine, n: number, text: string) {
  await $.prompt.submit({ text, wait: false, origin: ORIGIN })
  await $.session.append({
    door: 'prompt',
    origin: ORIGIN,
    uuid: `row-${n}`,
    message: { type: 'user', role: 'user', content: [{ type: 'text', text }] },
  })
  await $.turn.start({ text, turnId: `turn-${n}` })
  await $.turn.complete({ answer: 'Done.', durationMs: 10, isAborted: false, turnId: `turn-${n}`, reason: 'answer' })
}

async function runOneTurn($: Engine) {
  await startSession($)
  await sendMessage($, 1, TYPED)
}

/** The person typing /changes [args] in the prompt. */
function changesCommand(args: string) {
  return { command: 'changes', args, origin: ORIGIN, presentation: { isFullscreen: false, columns: 80 } }
}

const PANE_MOUNT = {
  plugin: 'turn-changes',
  component: 'Pane',
  requestId: 'turn-changes',
  props: {
    title: 'Session changes',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const BAND_MOUNT = {
  plugin: 'turn-changes',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

/** A turn record as 0.1.1 saved it: no session on it. */
function oldRecord(n: number, prompt: string) {
  return {
    turnId: `old-turn-${n}`,
    promptId: `old-row-${n}`,
    prompt,
    startedAt: n,
    endedAt: n + 1,
    status: 'done',
    before: TREE_BEFORE,
    after: TREE_AFTER,
    files: [{ path: `docs/old-${n}.md`, status: 'M', added: 1, removed: 0 }],
    fileCount: 1,
    error: null,
    note: null,
  }
}

const USER_ROW = {
  plugin: 'turn-changes',
  component: 'UserMessage',
  requestId: 'row-1',
  props: { text: TYPED, origin: ORIGIN, isExpanded: false },
} as const

test('each message lists the files its turn changed, on every surface', async ($, on) => {
  const { written } = fakeEngine(on)
  await runOneTurn($)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...USER_ROW, surface })
    expect((await ui.find({ type: 'Text', text: /2 files changed \(\+13 -1\)/ }))?.text).toBeDefined()
    expect((await ui.find({ key: 'open:row-1:src/new file.ts' }))?.text).toContain('+10')
    expect((await ui.find({ key: 'open:row-1:src/cart.ts' }))?.text).toContain('src/cart.ts +3 -1')
    expect(await ui.find({ key: 'diff:row-1' })).toBeDefined()
    await ui.unmount()
  }

  // The finished turn is saved for later sessions, without the editor's note.
  const saved = [...written.entries()].find(([path]) => path.endsWith('/turns.json'))
  expect(saved).toBeDefined()
  const turns = JSON.parse(saved?.[1] ?? '[]')
  expect(turns[0].prompt).toBe('make total a function')
  expect(turns[0].promptId).toBe('row-1')
  expect(turns[0].fileCount).toBe(2)
})

test('View diff opens the pane with the turn diff', async ($, on) => {
  fakeEngine(on)
  await runOneTurn($)

  const row = await $.ui.mount({ ...USER_ROW, surface: 'vscode' })
  await row.press({ key: 'diff:row-1' })
  await row.unmount()

  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const pane = await $.ui.mount({ ...PANE_MOUNT, surface })
    expect(await pane.find({ type: 'Text', text: /make total a function/ })).toBeDefined()
    expect((await pane.find({ key: 'pane-open:src/cart.ts' }))?.text).toContain('Modified src/cart.ts')
    expect(await pane.find({ type: 'Text', text: /Binary file/ })).toBeDefined()
    await pane.unmount()
  }
})

test('a failed snapshot is shown, not hidden', async ($, on) => {
  fakeEngine(on, { failSnapshot: true })
  await runOneTurn($)

  const ui = await $.ui.mount({ ...USER_ROW, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /not tracked/ }))?.text).toContain('not a git repository')
  await ui.unmount()
})

test('tracking is refused in the home folder, and the band says why', async ($, on) => {
  fakeEngine(on, { home: '/Users/tester' })
  await $.session.start({ cwd: '/Users/tester', surface: 'vscode', isInteractive: true })

  const band = await $.ui.mount({ ...BAND_MOUNT, surface: 'vscode' })
  expect((await band.find({ type: 'Text', text: /turn-changes is off/ }))?.text).toContain('home folder')
  await band.unmount()
})

test('a row with no recorded turn is left as the engine drew it', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/Users/tester/shop', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount({ ...USER_ROW, requestId: 'row-unknown', props: { ...USER_ROW.props, text: 'hello' }, surface: 'vscode' })
  expect(await ui.find({ type: 'Text', text: /changed|tracking/i })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /engine row/ })).toBeDefined()
  await ui.unmount()
})

test("a file row opens the editor's diff view of what the turn did to it", async ($, on) => {
  const { runs, opened, written } = fakeEngine(on, { inEditor: true })
  await runOneTurn($)

  const ui = await $.ui.mount({ ...USER_ROW, surface: 'vscode' })
  await ui.press({ key: 'open:row-1:src/cart.ts' })
  await ui.press({ key: 'open:row-1:src/new file.ts' })
  await ui.unmount()

  const diffs = runs.filter(argv => argv[0] === CURSOR_CLI)
  expect(diffs.length).toBe(2)
  // Modified: the version before the turn on the left, the real file on the right.
  expect(diffs[0]?.slice(0, 3)).toEqual([CURSOR_CLI, '-r', '--diff'])
  expect(diffs[0]?.[3]).toMatch(/\/diffs\/turn-1\/before\/src\/cart\.ts$/)
  expect(diffs[0]?.[4]).toBe('/Users/tester/shop/src/cart.ts')
  expect(written.get(diffs[0]?.[3] ?? '')).toBe('export const total = 0\n')
  // Created: nothing on the left.
  expect(written.get(diffs[1]?.[3] ?? '')).toBe('')
  expect(diffs[1]?.[4]).toBe('/Users/tester/shop/src/new file.ts')
  expect(opened).toEqual([])
})

test('outside an editor, a file row opens the turn diff instead', async ($, on) => {
  const { runs, opened } = fakeEngine(on)
  await runOneTurn($)

  const ui = await $.ui.mount({ ...USER_ROW, surface: 'terminal' })
  await ui.press({ key: 'open:row-1:src/cart.ts' })
  await ui.unmount()

  expect(runs.filter(argv => argv[0] === CURSOR_CLI)).toEqual([])
  expect(opened).toEqual(['turn-changes'])
})

test('the sidebar lists every message of the session with the files each changed', async ($, on) => {
  fakeEngine(on, {
    history: [
      { ...oldRecord(1, 'from another session'), sessionId: 'session-0' },
      // 0.1.0 saved the editor's note ahead of the prompt.
      { ...oldRecord(2, '<ide_opened_file>The user opened a.ts</ide_opened_file>\nfix the build'), sessionId: 'session-1' },
    ],
  })
  await startSession($)
  await sendMessage($, 1, 'make total a function')
  await sendMessage($, 2, 'add a test\nfor the cart')

  await $.command.run(changesCommand(''))
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const pane = await $.ui.mount({ ...PANE_MOUNT, surface })
    expect(await pane.find({ type: 'Text', text: /3 messages, 3 files changed/ })).toBeDefined()
    // Newest first, numbered in the order they were sent; newlines folded.
    expect((await pane.find({ key: 'pane-msg:turn-2' }))?.text).toContain('#3 add a test for the cart')
    expect((await pane.find({ key: 'pane-msg:turn-1' }))?.text).toContain('#2 make total a function')
    expect((await pane.find({ key: 'pane-msg:old-turn-2' }))?.text).toBe('#1 fix the build')
    expect((await pane.find({ key: 'pane-file:turn-1:src/cart.ts' }))?.text).toContain('src/cart.ts +3 -1')
    expect(await pane.find({ key: 'pane-file:turn-2:src/new file.ts' })).toBeDefined()
    // Another session's message is not this session's.
    expect(await pane.find({ type: 'Text', text: /from another session/ })).toBeUndefined()
    await pane.unmount()
  }
})

test("pressing a message shows its diff, and the back row returns to the session", async ($, on) => {
  fakeEngine(on)
  await startSession($)
  await sendMessage($, 1, 'make total a function')
  await sendMessage($, 2, 'rename the cart')
  await $.command.run(changesCommand(''))

  const pane = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  await pane.press({ key: 'pane-msg:turn-1' })
  expect(await pane.find({ key: 'back' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /^make total a function$/ })).toBeDefined()
  expect((await pane.find({ key: 'pane-open:src/cart.ts' }))?.text).toContain('Modified src/cart.ts')
  expect(await pane.find({ key: 'pane-msg:turn-2' })).toBeUndefined()

  await pane.press({ key: 'back' })
  expect(await pane.find({ key: 'back' })).toBeUndefined()
  expect(await pane.find({ key: 'pane-msg:turn-2' })).toBeDefined()
  await pane.unmount()
})

test('the band above the prompt lists the latest messages, each opening its diff', async ($, on) => {
  const { opened } = fakeEngine(on)
  await startSession($)
  await sendMessage($, 1, 'one')
  await sendMessage($, 2, 'two')
  await sendMessage($, 3, 'three')

  const band = await $.ui.mount({ ...BAND_MOUNT, surface: 'vscode' })
  expect(await band.find({ type: 'Text', text: /This session: 3 messages, 2 files changed/ })).toBeDefined()
  // maxRows 3: the header and the two latest messages.
  expect(await band.find({ key: 'band-msg:turn-1' })).toBeUndefined()
  expect((await band.find({ key: 'band-msg:turn-2' }))?.text).toContain('#2 two')
  expect((await band.find({ key: 'band-msg:turn-3' }))?.text).toContain('2 files +13 -1')

  await band.press({ key: 'band-msg:turn-2' })
  expect(opened).toEqual(['turn-changes'])
  const pane = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect(await pane.find({ type: 'Text', text: /^two$/ })).toBeDefined()
  await pane.unmount()

  await band.press({ key: 'all' })
  expect(opened).toEqual(['turn-changes', 'turn-changes'])
  const all = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect(await all.find({ key: 'pane-msg:turn-1' })).toBeDefined()
  await all.unmount()
  await band.unmount()
})

test("turns saved by 0.1.1 join the session whose transcript holds their prompt", async ($, on) => {
  const { toasts } = fakeEngine(on, {
    history: [oldRecord(1, 'mine from before'), oldRecord(2, 'some other session')],
    rowIds: ['old-row-1', 'row-9'],
  })
  // Claude Code names the transcript in the settings hooks' SessionStart.
  await $.classic.SessionStart({
    source: 'startup',
    session_id: 'session-1',
    transcript_path: '/Users/tester/.claude/projects/-Users-tester-shop/session-1.jsonl',
  })
  await startSession($)
  await $.command.run(changesCommand(''))

  expect(toasts).toEqual([])
  const pane = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect((await pane.find({ key: 'pane-msg:old-turn-1' }))?.text).toContain('mine from before')
  expect(await pane.find({ key: 'pane-msg:old-turn-2' })).toBeUndefined()
  await pane.unmount()
})

test('after /clear the band and the sidebar follow the new session', async ($, on) => {
  const { session } = fakeEngine(on)
  await runOneTurn($)
  session.id = 'session-2'
  await $.classic.SessionStart({ source: 'clear', session_id: 'session-2' })

  const band = await $.ui.mount({ ...BAND_MOUNT, surface: 'vscode' })
  expect(await band.find({ key: 'band-msg:turn-1' })).toBeUndefined()
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect(await pane.find({ type: 'Text', text: /No messages tracked in this session yet/ })).toBeDefined()
  await pane.unmount()

  await sendMessage($, 2, 'after the clear')
  const again = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect((await again.find({ key: 'pane-msg:turn-2' }))?.text).toContain('#1 after the clear')
  await again.unmount()
})

test('/changes n opens the nth-last message of the session', async ($, on) => {
  fakeEngine(on)
  await startSession($)
  await sendMessage($, 1, 'first')
  await sendMessage($, 2, 'second')

  const answer = await $.command.run(changesCommand('2'))
  expect(JSON.stringify(answer)).toContain('from \\"first\\"')
  const pane = await $.ui.mount({ ...PANE_MOUNT, surface: 'vscode' })
  expect(await pane.find({ type: 'Text', text: /^first$/ })).toBeDefined()
  await pane.unmount()

  const tooFar = await $.command.run(changesCommand('5'))
  expect(JSON.stringify(tooFar)).toContain('only 2 messages')
})
