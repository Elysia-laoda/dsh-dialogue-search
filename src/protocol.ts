/** Host 与 Client 共享的数据契约。索引中只允许真实用户与 AI 消息。 */

export type MessageKind = 'user' | 'assistant'
export type MessageField = 'all' | 'main' | 'reasoning'
export type SearchSort = 'recent' | 'relevance'
export type SessionKind = 'main' | 'child'

export interface IndexableMessage {
  sessionId: string
  seq: number
  kind: MessageKind
  time: number
  turn: number | null
  textMain: string
  textReasoning: string
}

export interface MessageHit {
  sessionId: string
  seq: number
  kind: MessageKind
  time: number
  turn: number | null
  sessionTitle: string | null
  cwd: string | null
  snippet: string
  hitField: Exclude<MessageField, 'all'>
  child: boolean
  parentSessionId: string | null
}

export interface SessionMessageSummary {
  seq: number
  kind: MessageKind
  time: number
  turn: number | null
  text: string
}

export interface SessionSummary {
  sessionId: string
  title: string | null
  cwd: string | null
  createdAt: number
  updatedAt: number
  messageCount: number
  reasoningCount: number
  kind: SessionKind
  parentSessionId: string | null
  latestMessage: SessionMessageSummary | null
}

export interface PreviewPage {
  sessionId: string
  sessionTitle: string | null
  cwd: string | null
  child: boolean
  parentSessionId: string | null
  focus: IndexableMessage
  context: IndexableMessage[]
  hasBefore: boolean
  hasAfter: boolean
}

export interface IndexStatus {
  totalSessions: number
  indexedSessions: number
  staleSessions: number
  failedSessions: number
  totalMessages: number
  lastSyncAt: number | null
  ghostSessions: number
}

export interface SearchRequest {
  query: string
  kinds?: MessageKind[]
  field?: MessageField
  sort?: SearchSort
  from?: number
  to?: number
  cwd?: string
  sessionId?: string
  includeChildren?: boolean
  limit?: number
  offset?: number
}

export interface SearchResponse {
  items: MessageHit[]
  nextOffset: number | null
}

export interface TimelineRequest {
  query?: string
  cwd?: string
  sessionId?: string
  includeChildren?: boolean
  limit?: number
}

export interface PreviewRequest {
  sessionId: string
  seq: number
  before?: number
  after?: number
}

export interface SyncResponse {
  synced: number
  failed: number
}

export type RebuildMode = 'incremental' | 'full'
export interface RebuildRequest { mode: RebuildMode }
export interface SessionIndexOutcome {
  sessionId: string
  indexed: boolean
  error?: string
}
export interface RebuildResponse {
  mode: RebuildMode
  total: number
  added: number
  removed: number
  refreshed: number
  skipped: number
  succeeded: number
  failed: number
  failures: SessionIndexOutcome[]
}
export interface IndexHealth {
  healthy: boolean
  problems: string[]
}

export interface DialogueSearchRpc {
  search(request: SearchRequest): Promise<SearchResponse>
  timeline(request?: TimelineRequest): Promise<SessionSummary[]>
  preview(request: PreviewRequest): Promise<PreviewPage | null>
  indexStatus(): Promise<IndexStatus>
  sync(): Promise<SyncResponse>
  healthCheck(): Promise<IndexHealth>
  rebuild(request: RebuildRequest): Promise<RebuildResponse>
}
