# turn-changes

A Claude Code plugin that shows, under each message you send, which files that
turn created, modified or deleted, with a diff one click away. A sidebar lists
every message of the session with the files each one changed.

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
- **Click a file:** in VS Code or Cursor, opens the editor's own diff view of
  that file: before the turn on the left, after it on the right. Created files
  have an empty left side and deleted files an empty right side. In the
  terminal and the desktop app, a click opens the diff pane instead.
- **View diff:** opens the sidebar on that message's diff, file by file.
- **Session sidebar** (*Session changes*): every message you sent in this
  session, newest first, numbered in the order you sent them, each with the
  files it changed. Click a message to see its diff; **← All messages** goes
  back to the list. Click a file to open its diff as above.

  ```
  This session
  3 messages, 4 files changed.
  #3 add a test for the cart
       2 files +13 -1
       ~ src/cart.ts +3 -1
       + src/cart.test.ts +10
  #2 explain the checkout flow
       no file changes
  #1 make total a function
       ...
  ```
- **Above the prompt box:** the session in one line (messages, files changed)
  with **All changes** and **Hide** buttons, then your latest messages (as many
  as fit, up to four), each with what it changed. Click one to open its diff.
- **`/changes`:** opens the session sidebar. `/changes 1` opens the diff of
  your last message, `/changes 2` the one before it, and so on.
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

- Claude Code 2.1.308 or later, in the terminal, the desktop app or the
  VS Code / Cursor extension. Tested on 2.1.308 and 2.1.341.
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

When you open a file's diff in the editor, the version from before the turn
is written to `diffs/` in the same folder, so the editor has a file to compare.
The right side is your real file while it still matches what the turn left,
so you can keep editing it there.

The list of turns is saved in `turns.json` in the same folder, each turn with
the id of the session it was in. Messages from earlier sessions still show their
changes when you resume them, and the sidebar lists only the session you are in.
After `/clear` it starts over with the new session.

**Nothing leaves your machine.** The plugin runs only these programs: `git`
against its own store; your editor's `code --diff` when you click a file in VS
Code or Cursor; and, while turns saved by 0.1.x are still in the history,
`grep` over the session's own transcript file when a session starts, to find
which of those turns belong to it.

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
- Turns recorded by 0.1.x did not note their session. They join a session's
  list when the plugin starts with that session (at startup, `/resume` or
  `/clear`). If you turn the plugin on in the middle of a session on Claude
  Code 2.1.308 or older, that session's earlier turns appear under their
  messages but not in the sidebar.
- After `/rewind`, the messages it removed stay in the sidebar list.

## Uninstall

```
/plugin uninstall turn-changes
```

Then delete `~/.claude/turn-changes/` if you don't want to keep the snapshots.

## License

MIT
