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
function fakeEngine(on: On, opts: { home?: string; failSnapshot?: boolean } = {}) {
  let trees = 0
  const written = new Map<string, string>()
  on('env.get', () => ({ value: opts.home ?? '/Users/tester' }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, version: 1, isLink: false } }))
  on('fs.read', (_, e) => ({ value: written.get(e.path) ?? '[]' }))
  on('fs.write', (_, e) => {
    written.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    const argv = e.argv.join(' ')
    if (argv === 'git --version') return ran('git version 2.50.0\n')
    if (argv.includes(' add -A ')) return opts.failSnapshot ? ran('', 128, 'fatal: not a git repository\n') : ran('')
    if (argv.endsWith(' write-tree')) {
      if (opts.failSnapshot) return ran('', 128, 'fatal: not a git repository\n')
      trees += 1
      return ran(`${trees === 1 ? TREE_BEFORE : TREE_AFTER}\n`)
    }
    if (argv.includes('--name-status')) return ran('M\0src/cart.ts\0A\0src/new file.ts\0')
    if (argv.includes('--numstat')) return ran('3\t1\tsrc/cart.ts\0' + '10\t0\tsrc/new file.ts\0')
    if (argv.includes(' diff --no-color ') && argv.endsWith('src/cart.ts')) return ran(PATCH)
    if (argv.includes(' diff --no-color ')) return ran('diff --git a/x b/x\nBinary files /dev/null and b/x differ\n')
    return ran('', 1, `unexpected command: ${argv}`)
  })
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1_000 }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // Claude Code's own drawing of a row, which the plugin keeps and adds under.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine row</Text>
  })
  return written
}

const ORIGIN = { kind: 'composer' } as const
const TYPED = '<ide_opened_file>The user opened src/cart.ts</ide_opened_file>make total a function'

async function runOneTurn($: Engine) {
  await $.session.start({ cwd: '/Users/tester/shop', surface: 'vscode', isInteractive: true })
  await $.prompt.submit({ text: TYPED, wait: false, origin: ORIGIN })
  await $.session.append({
    door: 'prompt',
    origin: ORIGIN,
    uuid: 'row-1',
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: TYPED }] },
  })
  await $.turn.start({ text: TYPED, turnId: 'turn-1' })
  await $.turn.complete({ answer: 'Done.', durationMs: 10, isAborted: false, turnId: 'turn-1', reason: 'answer' })
}

const USER_ROW = {
  plugin: 'turn-changes',
  component: 'UserMessage',
  requestId: 'row-1',
  props: { text: TYPED, origin: ORIGIN, isExpanded: false },
} as const

test('each message lists the files its turn changed, on every surface', async ($, on) => {
  const written = fakeEngine(on)
  await runOneTurn($)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...USER_ROW, surface })
    expect((await ui.find({ type: 'Text', text: /2 files changed \(\+13 -1\)/ }))?.text).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /src\/new file\.ts/ }))?.text).toContain('+10')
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
    const pane = await $.ui.mount({
      plugin: 'turn-changes',
      component: 'Pane',
      requestId: 'turn-changes',
      surface,
      props: {
        title: 'Turn changes',
        isFocused: false,
        bodyColumns: 80,
        placement: 'dock',
        scroll: { offset: 0, bodyRows: 30 },
        view: {},
      },
    })
    expect(await pane.find({ type: 'Text', text: /make total a function/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /Modified src\/cart\.ts/ })).toBeDefined()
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

  const band = await $.ui.mount({
    plugin: 'turn-changes',
    component: 'AbovePrompt',
    surface: 'vscode',
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 3,
      bodyColumns: 80,
      scroll: { offset: 0, bodyRows: 3 },
      view: {},
    },
  })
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
