/** 独立 SQLite FTS5 trigram 读模型；只存 user/assistant 两类净对话。 */

import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import type {
  IndexableMessage,
  IndexStatus,
  MessageField,
  MessageHit,
  MessageKind,
  PreviewPage,
  SessionKind,
  SessionMessageSummary,
  SessionSummary,
} from './protocol.js'
import { makeSnippet, parseSearchTerms } from './transcript.js'

export const DB_APP_ID = 0x44475331 // 'DGS1'
export const DB_USER_VERSION = 1

export interface SessionMeta {
  sessionId: string
  title: string | null
  cwd: string | null
  createdAt: number
  updatedAt: number
  logFingerprint?: string | null
  logRevision?: string | null
  kind?: SessionKind
  parentSessionId?: string | null
}

export interface SearchOptions {
  kinds?: MessageKind[]
  field?: MessageField
  sort?: 'recent' | 'relevance'
  from?: number
  to?: number
  cwd?: string
  sessionId?: string
  includeChildren?: boolean
  limit?: number
  offset?: number
}

export interface TimelineOptions {
  query?: string
  cwd?: string
  sessionId?: string
  includeChildren?: boolean
  limit?: number
}

export interface PreviewOptions { before?: number; after?: number }

function djb2(text: string): number {
  let hash = 5381
  for (let index = 0; index < text.length; index++) hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0
  return hash >>> 0
}

export function fingerprintOf(messages: IndexableMessage[]): string {
  if (!messages.length) return '0:0:0:0'
  let contentHash = 5381
  let lastSeq = 0
  let lastTime = 0
  for (const message of messages) {
    for (const value of [message.kind, String(message.seq), String(message.turn ?? ''), message.textMain, message.textReasoning]) {
      contentHash = ((contentHash << 5) + contentHash + djb2(value)) | 0
    }
    if (message.seq > lastSeq) {
      lastSeq = message.seq
      lastTime = message.time
    }
  }
  return `${messages.length}:${lastSeq}:${lastTime}:${contentHash >>> 0}`
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT,
    cwd TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    reasoning_count INTEGER NOT NULL DEFAULT 0,
    parent_session_id TEXT,
    subagent_kind TEXT NOT NULL DEFAULT 'main',
    indexed_at INTEGER NOT NULL,
    log_fingerprint TEXT,
    log_revision TEXT,
    error TEXT
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS messages (
    content_id INTEGER PRIMARY KEY,
    content_key TEXT NOT NULL UNIQUE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('user', 'assistant')),
    time INTEGER NOT NULL,
    turn INTEGER,
    text_main TEXT NOT NULL DEFAULT '',
    text_reasoning TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS session_messages (
    session_id TEXT NOT NULL,
    content_id INTEGER NOT NULL,
    PRIMARY KEY (session_id, content_id)
  ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS idx_session_messages_content ON session_messages(content_id)',
  'CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(time)',
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text_main, text_reasoning,
    content='messages', content_rowid='rowid', tokenize='trigram'
  )`,
]

function contentKeyOf(message: IndexableMessage): string {
  return `${message.seq}:${message.kind}:${message.textMain}\u0000${message.textReasoning}`
}

function cleanTime(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

export class SessionIndex {
  private db: DatabaseSync
  readonly path: string

  private constructor(db: DatabaseSync, path: string) {
    this.db = db
    this.path = path
  }

  static open(path: string): SessionIndex {
    const existed = fs.existsSync(path) && path !== ':memory:'
    const db = new DatabaseSync(path)
    try {
      const appId = Number((db.prepare('PRAGMA application_id').get() as { application_id: number }).application_id)
      const userVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      if (existed && (appId !== DB_APP_ID || userVersion !== DB_USER_VERSION)) {
        throw new Error(`refusing foreign or incompatible dialogue index: ${path}`)
      }
      db.exec(`PRAGMA application_id = ${DB_APP_ID}`)
      db.exec(`PRAGMA user_version = ${DB_USER_VERSION}`)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      for (const statement of SCHEMA) db.exec(statement)
      const index = new SessionIndex(db, path)
      index.chmod()
      return index
    } catch (error) {
      try { db.close() } catch { /* already closed */ }
      throw error
    }
  }

  private chmod(): void {
    if (this.path === ':memory:') return
    for (const suffix of ['', '-wal', '-shm']) {
      const file = this.path + suffix
      if (fs.existsSync(file)) {
        try { fs.chmodSync(file, 0o600) } catch { /* Windows / best effort */ }
      }
    }
  }

  close(): void { this.db.close() }

  static quoteQuery(raw: string): string { return '"' + raw.replaceAll('"', '""') + '"' }
  static escapeLike(raw: string): string { return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_') }

  upsertSession(meta: SessionMeta, messages: IndexableMessage[]): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.removeOrphans(meta.sessionId)
      this.db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(meta.sessionId)

      const insertMessage = this.db.prepare(`INSERT INTO messages(content_key, seq, kind, time, turn, text_main, text_reasoning)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_key) DO NOTHING`)
      const findId = this.db.prepare('SELECT content_id FROM messages WHERE content_key = ?')
      const insertFts = this.db.prepare('INSERT INTO messages_fts(rowid, text_main, text_reasoning) VALUES (?, ?, ?)')
      const linkMessage = this.db.prepare('INSERT OR IGNORE INTO session_messages(session_id, content_id) VALUES (?, ?)')
      let reasoningCount = 0
      for (const message of messages) {
        if (message.kind !== 'user' && message.kind !== 'assistant') throw new Error('unsupported message kind')
        const key = contentKeyOf(message)
        const result = insertMessage.run(key, message.seq, message.kind, cleanTime(message.time), message.turn, message.textMain, message.textReasoning)
        const row = findId.get(key) as { content_id: number }
        linkMessage.run(meta.sessionId, row.content_id)
        if (Number(result.changes) > 0) insertFts.run(row.content_id, message.textMain, message.textReasoning)
        if (message.textReasoning) reasoningCount++
      }

      this.db.prepare(`INSERT INTO sessions(
          session_id, title, cwd, created_at, updated_at, message_count, reasoning_count,
          parent_session_id, subagent_kind, indexed_at, log_fingerprint, log_revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          title=excluded.title, cwd=excluded.cwd, created_at=excluded.created_at, updated_at=excluded.updated_at,
          message_count=excluded.message_count, reasoning_count=excluded.reasoning_count,
          parent_session_id=excluded.parent_session_id, subagent_kind=excluded.subagent_kind,
          indexed_at=excluded.indexed_at, log_fingerprint=excluded.log_fingerprint,
          log_revision=excluded.log_revision, error=NULL`)
        .run(meta.sessionId, meta.title, meta.cwd, cleanTime(meta.createdAt), cleanTime(meta.updatedAt), messages.length,
          reasoningCount, meta.parentSessionId ?? null, meta.kind ?? 'main', Date.now(), meta.logFingerprint ?? null, meta.logRevision ?? null)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private removeOrphans(sessionId: string): void {
    const orphans = this.db.prepare(`SELECT m.content_id, m.text_main, m.text_reasoning FROM messages m
      WHERE m.content_id IN (SELECT content_id FROM session_messages WHERE session_id = ?)
        AND NOT EXISTS (SELECT 1 FROM session_messages other
          WHERE other.content_id = m.content_id AND other.session_id != ?)`).all(sessionId, sessionId) as Array<{
            content_id: number; text_main: string; text_reasoning: string
          }>
    const deleteFts = this.db.prepare(`INSERT INTO messages_fts(messages_fts, rowid, text_main, text_reasoning)
      VALUES ('delete', ?, ?, ?)`)
    const deleteMessage = this.db.prepare('DELETE FROM messages WHERE content_id = ?')
    for (const orphan of orphans) {
      deleteFts.run(orphan.content_id, orphan.text_main, orphan.text_reasoning)
      deleteMessage.run(orphan.content_id)
    }
  }

  deleteSession(sessionId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.removeOrphans(sessionId)
      this.db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(sessionId)
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  search(query: string, options: SearchOptions = {}): { items: MessageHit[]; nextOffset: number | null } {
    const terms = parseSearchTerms(query)
    if (!terms.length) return { items: [], nextOffset: null }
    const limit = Math.min(Math.max(options.limit ?? 40, 1), 200)
    const offset = Math.max(options.offset ?? 0, 0)
    const field = options.field ?? 'all'
    const columns = field === 'reasoning' ? ['text_reasoning'] : field === 'main' ? ['text_main'] : ['text_main', 'text_reasoning']
    const useLike = terms.some((term) => [...term].length < 3)
    const matchParams: string[] = []
    let matchedSql: string

    if (useLike) {
      const groups = terms.map((term) => {
        const pattern = `%${SessionIndex.escapeLike(term)}%`
        const expression = columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')
        for (let index = 0; index < columns.length; index++) matchParams.push(pattern)
        return `(${expression})`
      })
      matchedSql = `SELECT rowid AS content_id, 0.0 AS rank FROM messages WHERE ${groups.join(' AND ')}`
    } else {
      const ftsTerms = terms.map((term) => {
        const quoted = SessionIndex.quoteQuery(term)
        return field === 'all' ? quoted : columns.map((column) => `${column}:${quoted}`).join(' OR ')
      })
      matchedSql = `SELECT rowid AS content_id, bm25(messages_fts, 10.0, 4.0) AS rank
        FROM messages_fts WHERE messages_fts MATCH ?`
      matchParams.push(ftsTerms.join(' AND '))
    }

    const where: string[] = []
    const filterParams: Array<string | number> = []
    const kinds = options.kinds?.filter((kind) => kind === 'user' || kind === 'assistant') ?? []
    if (kinds.length) {
      where.push(`m.kind IN (${kinds.map(() => '?').join(',')})`)
      filterParams.push(...kinds)
    }
    if (field === 'reasoning') where.push("m.text_reasoning <> ''")
    if (field === 'main') where.push("m.text_main <> ''")
    if (typeof options.from === 'number') { where.push('m.time >= ?'); filterParams.push(cleanTime(options.from)) }
    if (typeof options.to === 'number') { where.push('m.time <= ?'); filterParams.push(cleanTime(options.to)) }
    if (options.cwd) { where.push('s.cwd = ?'); filterParams.push(options.cwd) }
    if (options.sessionId) { where.push('s.session_id = ?'); filterParams.push(options.sessionId) }
    if (options.includeChildren !== true) where.push("s.subagent_kind = 'main'")

    const order = options.sort === 'relevance' && !useLike ? 'rank ASC, time DESC, seq DESC' : 'time DESC, seq DESC'
    const rows = this.db.prepare(`WITH matched AS (${matchedSql}), scoped AS (
        SELECT sm.session_id, m.seq, m.kind, m.time, m.turn, m.text_main, m.text_reasoning,
          s.title, s.cwd, s.subagent_kind, s.parent_session_id, matched.rank,
          ROW_NUMBER() OVER (PARTITION BY m.content_id
            ORDER BY s.updated_at DESC, s.indexed_at DESC, s.title IS NULL, sm.session_id) AS rn
        FROM matched
        JOIN messages m ON m.content_id = matched.content_id
        JOIN session_messages sm ON sm.content_id = m.content_id
        JOIN sessions s ON s.session_id = sm.session_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ) SELECT * FROM scoped WHERE rn = 1 ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...matchParams, ...filterParams, limit + 1, offset) as Array<Record<string, unknown>>

    const page = rows.slice(0, limit)
    const items = page.map((row): MessageHit => {
      const textMain = String(row.text_main ?? '')
      const textReasoning = String(row.text_reasoning ?? '')
      const mainHit = field === 'main' || (field === 'all' && terms.some((term) => textMain.toLocaleLowerCase().includes(term.toLocaleLowerCase())))
      const hitField: 'main' | 'reasoning' = mainHit ? 'main' : 'reasoning'
      return {
        sessionId: String(row.session_id),
        seq: Number(row.seq),
        kind: row.kind as MessageKind,
        time: Number(row.time),
        turn: row.turn == null ? null : Number(row.turn),
        sessionTitle: row.title == null ? null : String(row.title),
        cwd: row.cwd == null ? null : String(row.cwd),
        snippet: makeSnippet(hitField === 'main' ? textMain : textReasoning, terms),
        hitField,
        child: row.subagent_kind === 'child',
        parentSessionId: row.parent_session_id == null ? null : String(row.parent_session_id),
      }
    })
    return { items, nextOffset: rows.length > limit ? offset + limit : null }
  }

  timeline(options: TimelineOptions = {}): SessionSummary[] {
    const limit = Math.min(Math.max(options.limit ?? 60, 1), 200)
    const where: string[] = ['error IS NULL']
    const params: Array<string | number> = []
    if (options.includeChildren !== true) where.push("subagent_kind = 'main'")
    if (options.cwd) { where.push('cwd = ?'); params.push(options.cwd) }
    if (options.sessionId) { where.push('session_id = ?'); params.push(options.sessionId) }
    const query = options.query?.trim()
    if (query) {
      const like = `%${SessionIndex.escapeLike(query)}%`
      where.push("(COALESCE(title, '') LIKE ? ESCAPE '\\' OR COALESCE(cwd, '') LIKE ? ESCAPE '\\')")
      params.push(like, like)
    }
    const rows = this.db.prepare(`SELECT * FROM sessions WHERE ${where.join(' AND ')}
      ORDER BY updated_at DESC, created_at DESC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>
    return rows.map((row) => this.sessionSummary(row))
  }

  private sessionSummary(row: Record<string, unknown>): SessionSummary {
    const sessionId = String(row.session_id)
    const latest = this.db.prepare(`SELECT m.seq, m.kind, m.time, m.turn, m.text_main, m.text_reasoning
      FROM session_messages sm JOIN messages m ON m.content_id = sm.content_id
      WHERE sm.session_id = ? ORDER BY m.time DESC, m.seq DESC LIMIT 1`).get(sessionId) as Record<string, unknown> | undefined
    const summary: SessionMessageSummary | null = latest ? {
      seq: Number(latest.seq), kind: latest.kind as MessageKind, time: Number(latest.time),
      turn: latest.turn == null ? null : Number(latest.turn),
      text: String(latest.text_main || latest.text_reasoning || '').slice(0, 220),
    } : null
    return {
      sessionId,
      title: row.title == null ? null : String(row.title),
      cwd: row.cwd == null ? null : String(row.cwd),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      messageCount: Number(row.message_count), reasoningCount: Number(row.reasoning_count),
      kind: row.subagent_kind === 'child' ? 'child' : 'main',
      parentSessionId: row.parent_session_id == null ? null : String(row.parent_session_id),
      latestMessage: summary,
    }
  }

  preview(sessionId: string, seq: number, options: PreviewOptions = {}): PreviewPage | null {
    const before = Math.min(Math.max(options.before ?? 10, 0), 100)
    const after = Math.min(Math.max(options.after ?? 10, 0), 100)
    const select = `m.seq, m.kind, m.time, m.turn, m.text_main, m.text_reasoning`
    const focus = this.db.prepare(`SELECT ${select} FROM session_messages sm JOIN messages m ON m.content_id = sm.content_id
      WHERE sm.session_id = ? AND m.seq = ?`).get(sessionId, seq) as Record<string, unknown> | undefined
    if (!focus) return null
    const beforeRows = this.db.prepare(`SELECT ${select} FROM session_messages sm JOIN messages m ON m.content_id = sm.content_id
      WHERE sm.session_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`).all(sessionId, seq, before + 1) as Array<Record<string, unknown>>
    const afterRows = this.db.prepare(`SELECT ${select} FROM session_messages sm JOIN messages m ON m.content_id = sm.content_id
      WHERE sm.session_id = ? AND m.seq > ? ORDER BY m.seq ASC LIMIT ?`).all(sessionId, seq, after + 1) as Array<Record<string, unknown>>
    const session = this.db.prepare('SELECT title, cwd, subagent_kind, parent_session_id FROM sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined
    const toMessage = (row: Record<string, unknown>): IndexableMessage => ({
      sessionId, seq: Number(row.seq), kind: row.kind as MessageKind, time: Number(row.time),
      turn: row.turn == null ? null : Number(row.turn), textMain: String(row.text_main ?? ''),
      textReasoning: String(row.text_reasoning ?? ''),
    })
    return {
      sessionId,
      sessionTitle: session?.title == null ? null : String(session.title),
      cwd: session?.cwd == null ? null : String(session.cwd),
      child: session?.subagent_kind === 'child',
      parentSessionId: session?.parent_session_id == null ? null : String(session.parent_session_id),
      focus: toMessage(focus),
      context: [...beforeRows.slice(0, before).reverse(), ...afterRows.slice(0, after)].map(toMessage),
      hasBefore: beforeRows.length > before,
      hasAfter: afterRows.length > after,
    }
  }

  indexStatus(knownSessionIds: string[]): IndexStatus {
    const rows = this.db.prepare('SELECT session_id, indexed_at, message_count, error FROM sessions').all() as Array<Record<string, unknown>>
    const known = new Set(knownSessionIds)
    const indexedOk = new Set<string>()
    const failedIds = new Set<string>()
    let totalMessages = 0
    let lastSyncAt: number | null = null
    for (const row of rows) {
      const id = String(row.session_id)
      if (row.error != null) failedIds.add(id)
      else {
        indexedOk.add(id)
        if (known.has(id)) totalMessages += Number(row.message_count)
      }
      const indexedAt = Number(row.indexed_at)
      if (lastSyncAt === null || indexedAt > lastSyncAt) lastSyncAt = indexedAt
    }
    return {
      totalSessions: knownSessionIds.length,
      indexedSessions: knownSessionIds.filter((id) => indexedOk.has(id)).length,
      staleSessions: knownSessionIds.filter((id) => !indexedOk.has(id) && !failedIds.has(id)).length,
      failedSessions: failedIds.size,
      totalMessages,
      lastSyncAt,
      ghostSessions: rows.filter((row) => !known.has(String(row.session_id))).length,
    }
  }

  countMessages(sessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM session_messages WHERE session_id = ?').get(sessionId) as { count: number }
    return Number(row.count)
  }

  sessionMeta(sessionId: string): { indexedAt: number; messageCount: number } | null {
    const row = this.db.prepare('SELECT indexed_at, message_count FROM sessions WHERE session_id = ?').get(sessionId) as Record<string, unknown> | undefined
    return row ? { indexedAt: Number(row.indexed_at), messageCount: Number(row.message_count) } : null
  }

  markFailed(sessionId: string, error: string): void {
    this.db.prepare(`INSERT INTO sessions(session_id, title, cwd, created_at, updated_at, message_count, reasoning_count, indexed_at, error)
      VALUES (?, NULL, NULL, 0, 0, 0, 0, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET error=excluded.error, indexed_at=excluded.indexed_at`)
      .run(sessionId, Date.now(), error)
  }

  listFingerprints(): Map<string, string | null> { return this.listColumn('log_fingerprint') }
  listRevisions(): Map<string, string | null> { return this.listColumn('log_revision') }
  private listColumn(column: 'log_fingerprint' | 'log_revision'): Map<string, string | null> {
    const rows = this.db.prepare(`SELECT session_id, ${column} AS value FROM sessions`).all() as Array<Record<string, unknown>>
    return new Map(rows.map((row) => [String(row.session_id), row.value == null ? null : String(row.value)]))
  }

  healthCheck(): { healthy: boolean; problems: string[] } {
    const problems: string[] = []
    try {
      const integrity = this.db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>
      if (!integrity.every((row) => String(row.integrity_check) === 'ok')) problems.push('integrity_check failed')
      const forbidden = this.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE kind NOT IN ('user', 'assistant')").get() as { count: number }
      if (Number(forbidden.count) > 0) problems.push('non-dialogue rows detected')
      this.db.prepare('SELECT COUNT(*) FROM messages_fts').get()
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
    return { healthy: !problems.length, problems }
  }

  reset(): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`INSERT INTO messages_fts(messages_fts, rowid, text_main, text_reasoning)
        SELECT 'delete', rowid, text_main, text_reasoning FROM messages`)
      this.db.exec('DELETE FROM session_messages')
      this.db.exec('DELETE FROM messages')
      this.db.exec('DELETE FROM sessions')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  maintain(): { optimized: boolean; checkpointed: boolean } {
    let optimized = false
    let checkpointed = false
    try { this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')"); optimized = true } catch { /* best effort */ }
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); checkpointed = true } catch { /* best effort */ }
    return { optimized, checkpointed }
  }
}
