# turn-changes

A Claude Code plugin that shows, under each message you send, which files that
turn created, modified or deleted, with a diff one click away.

```
> make total a function
  2 files changed (+13 -1)  [ View diff ]
  ~ src/cart.ts +3 -1
  + src/new-file.ts +10
```

It counts every change made during the turn, not only Claude's Edit and Write
tool calls: files changed by Bash commands, formatters, code generators and
build steps show up too. Claude Code's built-in `/rewind` misses changes that
were made only by shell commands.

## What you get

- **Under each message:** how many files the turn changed, with line counts,
  and the first few files (`+` created, `~` modified, `-` deleted).
- **View diff:** opens a pane with the turn's diff, file by file.
- **Above the prompt box:** a one-line summary of the last turn, with View diff
  and Hide buttons.
- **`/changes`:** opens the diff of the last turn that changed files.
  `/changes 2` opens the one before it, and so on.
- **Failures are shown:** if a turn could not be tracked, the line under the
  message says why, in red. If tracking is off for the session (no `git`, or
  Claude Code was started in your home folder), the line above the prompt box
  says so.

It works in the terminal, the desktop app and the VS Code / Cursor extension.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install turn-changes --marketplace praveenMalagudi/turn-changes
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it work
in every project).

From a shell:

```
claude plugin install turn-changes --marketplace praveenMalagudi/turn-changes
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, then
**Add marketplace** with `praveenMalagudi/turn-changes`, then **Add plugin**.

### Requirements

- Claude Code CLI 2.1.287 or later, or the VS Code / Cursor extension 2.1.299
  or later.
- `git` on your PATH. The plugin uses git as its snapshot engine; your project
  does not need to be a git repository.
- macOS or Linux. Windows has not been tested.

## How it works

When you send a message, the plugin takes a snapshot of the folder Claude Code
runs in. When the turn ends it takes another one and compares the two.

Snapshots are kept in a private git store under
`~/.claude/turn-changes/<folder>-<hash>/`. **Your project's own `.git` is never
read or written:** its index, branches, stash and history stay exactly as they
were. The store respects your `.gitignore` files. It always leaves out
`node_modules`, `.venv`, `venv`, `__pycache__`, `.next` and `.DS_Store`. If the
folder has no root `.gitignore`, it also leaves out `dist`, `build`, `out`,
`coverage`, `target` and `vendor`.

The first snapshot in a large project can take a few seconds. Later snapshots
only re-read files that changed, which usually takes milliseconds.

The list of turns is saved in `turns.json` in the same folder, so messages from
earlier sessions still show their changes when you resume them.

**Nothing leaves your machine.** The only programs the plugin runs are `git`
commands against its own store.

## Limits

- It tracks the folder Claude Code was started in. Files outside it are not
  tracked.
- It records what changed in the folder during the turn, not who changed it.
  If you edit a file yourself while Claude is working, or a background process
  writes one, that change is counted in the turn.
- Changes inside nested git repositories (submodules, cloned repositories inside
  the project) are not tracked.
- It refuses to track your home folder or `/`, because a snapshot would copy
  everything under it.
- The store keeps every snapshot and is never pruned automatically. Large
  binary files that change often make it grow. To reclaim the space, delete
  `~/.claude/turn-changes/` (you lose the history of earlier turns).
- Nothing is drawn under `claude -p` or the Agent SDK, because plugins do not
  draw there.
- In the terminal, a very long diff may be cut off at the bottom of the pane.

## Uninstall

```
/plugin uninstall turn-changes
```

Then delete `~/.claude/turn-changes/` if you don't want to keep the snapshots.

## License

MIT
