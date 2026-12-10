/** One file a turn changed. */
export type TurnChangesFile = {
  path: string
  /** A created, M modified, D deleted, T type changed (file <-> link). */
  status: 'A' | 'M' | 'D' | 'T'
  /** Lines added and removed; null for a binary file. */
  added: number | null
  removed: number | null
}

/** One main-loop turn: the message that started it and what it changed. */
export type TurnChangesTurn = {
  turnId: string
  /** The transcript row id of the prompt, when it was seen being stored. */
  promptId: string | null
  /** The prompt's text, cut to 300 characters. */
  prompt: string
  startedAt: number
  endedAt: number | null
  status: 'running' | 'done' | 'failed'
  /** Snapshot trees in the shadow repository, before and after the turn. */
  before: string | null
  after: string | null
  /** Up to MAX_FILES_KEPT files; fileCount is the real total. */
  files: TurnChangesFile[]
  fileCount: number
  /** Why the changes could not be worked out (status 'failed'). */
  error: string | null
  /** A warning that did not stop tracking (some files could not be read). */
  note: string | null
  /** The Claude Code session the message was sent in; absent on older records. */
  sessionId?: string | null
}

export type TurnChangesDiffFile = {
  path: string
  status: TurnChangesFile['status']
  /** Unified-diff hunks, or null when there is nothing to draw as a diff. */
  patch: string | null
  /** Why no patch is drawn, or that it was cut. */
  note: string | null
}

/** What the diff pane shows. */
export type TurnChangesDiff = {
  turnId: string
  prompt: string
  files: TurnChangesDiffFile[]
  /** Files left out of the pane to stay within what one drawing holds. */
  hidden: number
  error: string | null
}

export type TurnChangesSetup =
  | { ok: true; root: string; gitDir: string; dataDir: string }
  | { ok: false; reason: string }

declare module 'claude-code' {
  interface PluginState {
    'turn-changes': {
      turns: Shaped<TurnChangesTurn[]>
      diff: TurnChangesDiff | null
      setup: TurnChangesSetup | null
      isBandHidden: boolean
      /** This session's id ($.session.id()), so the band and the pane list its messages alone. */
      sessionId: string | null
      /** What the sidebar shows: every message of the session, or one message's diff. */
      paneMode: 'session' | 'turn'
    }
  }
}
