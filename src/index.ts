/**
 * dsh-dialogue-search Host 装配层。
 *
 * - 打开/初始化 ~/.dsh/storages/dialogue-search.sqlite（trigram FTS5 索引）
 * - RPC /dsh-dialogue-search（loopback）
 * - 事件同步：agent/turn-stopping 增量 + 启动对账 + 手动 rebuild
 * - 依赖全部可选（ctx.get），服务缺失时降级为可报告错误，不让插件加载失败
 */

import { join, dirname } from 'node:path'
import { mkdirSync, readdirSync, openSync, readSync, closeSync, type Dirent } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SessionIndex, type SessionMeta } from './indexer.js'
import { fingerprintOf } from './indexer.js'
import { foldSession, foldTitle } from './transcript.js'
import { dispatch } from './rpc.js'
import { readSessionEvents } from './session-log.js'
import type { DialogueSearchRpc, IndexHealth, IndexStatus, RebuildRequest, RebuildResponse, SyncResponse, SessionKind } from './protocol.js'

export const name = 'dsh-dialogue-search'

/** RPC 通道名（client 侧共用）。 */
export const CHANNEL = '/dsh-dialogue-search'

/** 索引库路径：~/.dsh/storages/dialogue-search.sqlite。 */
export function indexPath(): string {
  const storages = dshHomePath('storages')
  mkdirSync(storages, { recursive: true, mode: 0o700 })
  return join(storages, 'dialogue-search.sqlite')
}

interface EventLike {
  type?: string
  seq?: number
  time?: number
  data?: Record<string, unknown>
}
interface SessionEventLike { [key: string]: unknown }

interface SessionHeaderLike {
  id?: unknown
  sessionId?: unknown
  createdAt?: number
  updatedAt?: number
  cwd?: string
  origin?: unknown
  parentSession?: unknown
}

interface PersistenceLike {
  listSnapshots?: () => Promise<Array<{ header: SessionHeaderLike; revision?: unknown; id?: unknown; sessionId?: unknown }>>
  list?: () => Promise<SessionHeaderLike[]>
  inspect?: (id: string) => Promise<{ meta: SessionHeaderLike; events: SessionEventLike[] }>
}

/** sessionId → revision 映射（listSnapshots 轻量快照，O(1) 不读日志）。 */
async function listSnapshotRevisions(persistence: PersistenceLike | undefined): Promise<Map<string, string> | null> {
  if (!persistence?.listSnapshots) return null
  const snapshots = await persistence.listSnapshots()
  const map = new Map<string, string>()
  for (const snapshot of snapshots) {
    const id = headerIdOf(snapshot.header) ?? sessionIdOf(snapshot.id) ?? sessionIdOf(snapshot.sessionId)
    const rev = typeof snapshot.revision === 'string' ? snapshot.revision : String(snapshot.revision ?? '')
    if (id && rev) map.set(id, rev)
  }
  return map
}

interface SessionsLike {
  get?: (id: string) => { id?: unknown } | undefined
}

interface AgentLike {
  session?: { id?: unknown }
  ctx?: {
    on?: (event: string, listener: (payload?: unknown) => void) => () => void
    effect?: (dispose: () => unknown, label: string) => void
  }
}

interface AgentsLike {
  roots?: () => AgentLike[]
}

interface ConnectionLike {
  rpc?: {
    handle: (channel: string, handler: unknown, opts: { authority: string }) => () => void | unknown
  }
}

interface WebLike {
  connection?: ConnectionLike
}

interface CtxLike {
  get: (service: string) => unknown
  inject: (services: string[], fn: (web: WebLike) => void) => void
  effect: (dispose: () => unknown, label: string) => void
  on: (event: string, listener: (payload?: unknown) => void) => () => void
  logger?: { warn?: (msg: string) => void }
}

const sessionIdOf = (id: unknown): string | null => (typeof id === 'string' && id.length > 0 ? id : null)
const headerIdOf = (header: SessionHeaderLike | undefined): string | null => sessionIdOf(header?.id) ?? sessionIdOf(header?.sessionId)

export function isAutomatedReviewSession(sessionId: string, title?: string | null): boolean {
  if (/^mnemon-review-/i.test(sessionId)) return true
  const normalized = title?.trim().toLocaleLowerCase()
  if (normalized?.startsWith('[dsh-mnemon:')) return true
  const compact = normalized?.replace(/[\s_·—–-]+/g, '')
  return compact === 'mnemonidlereview' || compact === 'mnemonidlecheckpointreview'
}

/** 主代理 / 子代理分类：origin === 'subagent' 优先，其次 parentSession 有值。 */
function kindOf(header: SessionHeaderLike): SessionKind {
  if (header.origin === 'subagent') return 'child'
  if (typeof header.parentSession === 'string' && header.parentSession.length > 0) return 'child'
  return 'main'
}


/** 同步一个会话的最新日志。 */
async function syncSession(index: SessionIndex, persistence: PersistenceLike | undefined, sessionId: string, revision?: string | null, onExclusion?: (id: string, excluded: boolean) => void): Promise<boolean> {
  if (isAutomatedReviewSession(sessionId)) {
    onExclusion?.(sessionId, true)
    index.deleteSession(sessionId)
    return true
  }
  let inspection: { meta: SessionHeaderLike; events: SessionEventLike[] } | null = null
  let serviceError: unknown
  if (persistence?.inspect) {
    try { inspection = await persistence.inspect(sessionId) } catch (error) { serviceError = error }
  }
  if (!inspection) inspection = inspectDiskSession(sessionId)
  if (!inspection) {
    if (serviceError) throw serviceError
    return false
  }
  const events = (inspection.events ?? []) as SessionEventLike[]
  const folded = foldSession(sessionId, events as never[])
  const title = foldTitle(events as never[])
  if (isAutomatedReviewSession(sessionId, title)) {
    onExclusion?.(sessionId, true)
    index.deleteSession(sessionId)
    return true
  }
  const meta: SessionMeta = {
    sessionId,
    title,
    cwd: typeof inspection.meta?.cwd === 'string' ? inspection.meta.cwd : null,
    createdAt: typeof inspection.meta?.createdAt === 'number' ? inspection.meta.createdAt : 0,
    updatedAt: typeof inspection.meta?.updatedAt === 'number'
      ? inspection.meta.updatedAt
      : (folded.stats.lastTime ?? (typeof inspection.meta?.createdAt === 'number' ? inspection.meta.createdAt : Date.now())),
    kind: kindOf(inspection.meta ?? {}),
    parentSessionId: typeof inspection.meta?.parentSession === 'string' ? inspection.meta.parentSession : null,
    logFingerprint: fingerprintOf(folded.messages),
    logRevision: revision ?? null,
  }
  index.upsertSession(meta, folded.messages)
  onExclusion?.(sessionId, false)
  return true
}

interface DiskSessionRecord { path: string; header: SessionHeaderLike | null }
const diskCatalogs = new Map<string, Map<string, DiskSessionRecord>>()

function inspectDiskSession(sessionId: string): { meta: SessionHeaderLike; events: SessionEventLike[] } | null {
  const root = dshHomePath('sessions')
  let catalog = diskCatalogs.get(root)
  if (!catalog) {
    listDiskSessionIds(root)
    catalog = diskCatalogs.get(root)
  }
  const record = catalog?.get(sessionId)
  if (!record) return null
  const events = readSessionEvents(record.path) as SessionEventLike[]
  const sessionEvent = events.find((event) => event?.type === 'session') as SessionHeaderLike | undefined
  const meta: SessionHeaderLike = { ...(sessionEvent ?? {}), ...(record.header ?? {}), id: sessionId }
  const lastTime = events.reduce((latest, event) => {
    const value = (event as EventLike).time
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(latest, value) : latest
  }, 0)
  if (typeof meta.updatedAt !== 'number') meta.updatedAt = lastTime || meta.createdAt || 0
  return { meta, events }
}

function readDiskSessionHeader(file: string): SessionHeaderLike | null {
  let fd: ReturnType<typeof openSync> | null = null
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(64 * 1024)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    const text = zstdDecompressSync(buffer.subarray(0, bytes)).toString('utf8')
    const firstLine = text.split(/\r?\n/, 1)[0]
    const header = JSON.parse(firstLine) as SessionHeaderLike & { type?: string }
    return header.type === 'session' && headerIdOf(header) ? header : null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** 只读磁盘降级：服务列表为空时从会话头/目录后缀恢复真实 session id。 */
export function listDiskSessionIds(root: string): string[] {
  const ids = new Set<string>()
  const catalog = new Map<string, DiskSessionRecord>()
  diskCatalogs.set(root, catalog)
  let workspaces: Dirent<string>[]
  try { workspaces = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue
    const workspacePath = join(root, workspace.name)
    let entries: Dirent<string>[]
    try { entries = readdirSync(workspacePath, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const sessionPath = join(workspacePath, entry.name)
      let logName: string | undefined
      try {
        logName = readdirSync(sessionPath).find((name) => /^session\.v\d+\.jsonl\.(?:zstd|zst)$/.test(name))
      } catch { continue }
      if (!logName) continue
      const header = readDiskSessionHeader(join(sessionPath, logName))
      const headerId = headerIdOf(header ?? {})
      const suffix = entry.name.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0]
      const id = headerId ?? suffix ?? null
      if (id) {
        ids.add(id)
        catalog.set(id, { path: join(sessionPath, logName), header })
      }
    }
  }
  return [...ids].sort()
}

/** 列出所有已知会话 id（快照 → header 列表 → 只读磁盘降级）。 */
export async function listSessionIds(persistence: PersistenceLike = {}): Promise<string[]> {
  const ids = new Set<string>()
  let snapshotError: unknown
  if (persistence.listSnapshots) {
    try {
      const snapshots = await persistence.listSnapshots()
      for (const snapshot of snapshots) {
        const id = headerIdOf(snapshot.header) ?? sessionIdOf(snapshot.id) ?? sessionIdOf(snapshot.sessionId)
        if (id) ids.add(id)
      }
    } catch (error) {
      if (!persistence.list) throw error
      snapshotError = error
    }
  }
  // 某些 DSH 版本的快照投影尚未建立时会一直返回空表，但 header 列表已可用。
  if (!ids.size && persistence.list) {
    try {
      const headers = await persistence.list()
      for (const header of headers) {
        const id = headerIdOf(header)
        if (id) ids.add(id)
      }
    } catch (error) {
      if (snapshotError) throw snapshotError
      throw error
    }
  }
  if (!ids.size) {
    for (const id of listDiskSessionIds(dshHomePath('sessions'))) ids.add(id)
  }
  return [...ids].filter((id) => !isAutomatedReviewSession(id))
}

function errorOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function apply(ctx: CtxLike) {
  let index: SessionIndex | null = null
  let disposed = false
  let syncing: Promise<void> | null = null
  const warned: string[] = []
  const excludedSessionIds = new Set<string>()
  const noteExclusion = (id: string, excluded: boolean) => {
    if (excluded) excludedSessionIds.add(id)
    else excludedSessionIds.delete(id)
  }

  const warnOnce = (key: string, message: string) => {
    if (!warned.includes(key)) {
      warned.push(key)
      ctx.logger?.warn?.('[dsh-dialogue-search] ' + message)
    }
  }

  // 实时获取 persistence：cordis 树并发装配下，本 entry apply 执行时
  // session-persistence-jsonl 可能尚未 mount（alpha.4+ 装配时序变化）；
  // closure 快照会把 undefined 永久捕获，导致 sync 静默失效、rebuild 报错。
  const persistenceOf = (): PersistenceLike | undefined =>
    ctx.get('sessionPersistence') as PersistenceLike | undefined
  const agentsOf = () => (ctx.get('agents') as AgentsLike | undefined)?.roots?.() ?? []

  try {
    index = SessionIndex.open(indexPath())
  } catch (error) {
    ctx.logger?.warn?.('[dsh-dialogue-search] index unavailable: ' + errorOf(error))
    index = null
  }

  // 面板打开时同步：live 会话 + 从未索引的新会话（串行，量小安全）。
  const syncNow = async (): Promise<SyncResponse> => {
    const persistence = persistenceOf()
    const targets = new Set<string>()
    for (const agent of agentsOf()) {
      const id = sessionIdOf(agent.session?.id)
      if (id !== null) targets.add(id)
    }
    try {
      for (const id of await listSessionIds(persistence)) {
        const snap = index?.sessionMeta(id)
        if (!snap || snap.indexedAt === 0) targets.add(id)
      }
    } catch (error) {
      warnOnce('sync-list', 'sync session listing failed: ' + errorOf(error))
    }
    let synced = 0
    let failed = 0
    const revisions = await listSnapshotRevisions(persistence)
    for (const id of targets) {
      try {
        await syncSession(index!, persistence, id, revisions?.get(id) ?? null, noteExclusion)
        synced++
      } catch (error) {
        failed++
        const message = errorOf(error)
        warnOnce('sync-' + id, 'sync failed for ' + id + ': ' + message)
        try { index?.markFailed(id, message) } catch { /* 记录失败尽力而为 */ }
      }
    }
    return { synced, failed }
  }

  const handlers: DialogueSearchRpc = {
    search: async (request) => {
      if (!index) throw new Error('index unavailable')
      return index.search(request.query, request)
    },
    timeline: async (request) => {
      if (!index) throw new Error('index unavailable')
      return index.timeline(request ?? {})
    },
    preview: async (request) => {
      if (!index) throw new Error('index unavailable')
      return index.preview(request.sessionId, request.seq, request)
    },
    indexStatus: async (): Promise<IndexStatus> => {
      if (!index) throw new Error('index unavailable')
      const persistence = persistenceOf()
      const ids = (await listSessionIds(persistence)).filter((id) => !excludedSessionIds.has(id))
      return index.indexStatus(ids)
    },
    sync: async (): Promise<SyncResponse> => {
      if (!index) throw new Error('index unavailable')
      return syncNow()
    },
    healthCheck: async (): Promise<IndexHealth> => {
      if (!index) throw new Error('index unavailable')
      return index.healthCheck()
    },
    rebuild: async (request: RebuildRequest): Promise<RebuildResponse> => {
      if (!index) throw new Error('index unavailable')
      const persistence = persistenceOf()
      const ids = await listSessionIds(persistence)
      const failures: RebuildResponse['failures'] = []
      const mode = request.mode
      let added = 0
      let removed = 0
      let refreshed = 0
      let skipped = 0
      let succeeded = 0
      let failed = 0

      const rebuildOne = async (id: string, revision?: string | null): Promise<void> => {
        try {
          if (await syncSession(index!, persistence, id, revision, noteExclusion)) succeeded++
          else failed++
        } catch (error) {
          failed++
          const message = errorOf(error)
          failures.push({ sessionId: id, indexed: false, error: message })
          try { index!.markFailed(id, message) } catch { /* 记录失败尽力而为 */ }
        }
      }

      if (mode === 'full') {
        // 全量：清库后逐会话重建（严格串行，一次只驻留一个会话内存，防 OOM）
        index.reset()
        const revisions = await listSnapshotRevisions(persistence)
        for (const id of ids) {
          if (disposed) break
          await rebuildOne(id, revisions?.get(id) ?? null)
        }
        added = succeeded
      } else {
        // 增量：revision 快速 diff（O(1)）+ 幽灵清理 + 变化会话重刷（严格串行）
        const known = new Set(ids)
        const revisions = await listSnapshotRevisions(persistence)
        const storedRevisions = index.listRevisions()
        const storedFingerprints = index.listFingerprints()
        // 1) 幽灵：索引有但磁盘无 → 删除
        for (const id of storedRevisions.keys()) {
          if (!known.has(id)) {
            try {
              index.deleteSession(id)
              removed++
            } catch (error) {
              failures.push({ sessionId: id, indexed: false, error: 'ghost delete failed: ' + errorOf(error) })
            }
          }
        }
        // 2) 逐会话：revision 相同 → 跳过（不 inspect）；不同/缺失 → 重刷
        for (const id of ids) {
          if (disposed) break
          const currentRev = revisions?.get(id) ?? null
          const storedRev = storedRevisions.get(id)
          const storedFp = storedFingerprints.get(id)
          // 已索引过，且有 revision 且与当前一致 → 直接跳过（快速路径）
          if (storedRev !== undefined && storedRev !== null && currentRev !== null && storedRev === currentRev) {
            skipped++
            continue
          }
          // 其余情况：未索引 / revision 变化 / revision 缺失（老库）→ 重刷
          try {
            const currentPersistence = persistenceOf()
            let inspection = currentPersistence?.inspect ? await currentPersistence.inspect(id) : null
            if (!inspection) inspection = inspectDiskSession(id)
            if (!inspection) throw new Error('session log not found')
            const events = (inspection.events ?? []) as SessionEventLike[]
            const folded = foldSession(id, events as never[])
            const title = foldTitle(events as never[])
            if (isAutomatedReviewSession(id, title)) {
              noteExclusion(id, true)
              index!.deleteSession(id)
              removed++
              succeeded++
              continue
            }
            const currentFp = fingerprintOf(folded.messages)
            const meta: SessionMeta = {
              sessionId: id,
              title,
              cwd: typeof inspection.meta?.cwd === 'string' ? inspection.meta.cwd : null,
              createdAt: typeof inspection.meta?.createdAt === 'number' ? inspection.meta.createdAt : 0,
              updatedAt: typeof inspection.meta?.updatedAt === 'number'
      ? inspection.meta.updatedAt
      : (folded.stats.lastTime ?? (typeof inspection.meta?.createdAt === 'number' ? inspection.meta.createdAt : Date.now())),
              kind: kindOf(inspection.meta ?? {}),
              parentSessionId: typeof inspection.meta?.parentSession === 'string' ? inspection.meta.parentSession : null,
              logFingerprint: currentFp,
              logRevision: currentRev,
            }
            index!.upsertSession(meta, folded.messages)
            noteExclusion(id, false)
            if (storedRev === undefined || storedFp === undefined) added++
            else refreshed++
            succeeded++
          } catch (error) {
            failed++
            const message = errorOf(error)
            failures.push({ sessionId: id, indexed: false, error: message })
            try { index!.markFailed(id, message) } catch { /* 尽力而为 */ }
          }
        }
      }
      // 重建后做一次 FTS optimize + WAL 截断（大事务写入后回收膨胀）
      try { index.maintain() } catch { /* 维护尽力而为 */ }
      return { mode, total: ids.length, added, removed, refreshed, skipped, succeeded, failed, failures }
    },
  }

  const onTurnStopping = (payload?: unknown) => {
    const persistence = persistenceOf()
    if (!index || syncing) return
    const agent = payload as AgentLike | undefined
    const id = sessionIdOf(agent?.session?.id)
    if (!id) return
    const run = syncSession(index, persistence, id, null, noteExclusion)
      .then(() => {})
      .catch((error) => warnOnce('sync-' + id, 'incremental sync failed for ' + id + ': ' + errorOf(error)))
      .finally(() => {
        syncing = null
      })
    syncing = run
  }

  const attachAgent = (agent: AgentLike) => {
    const agentCtx = agent.ctx
    if (!agentCtx?.on || !agentCtx?.effect) return
    const id = sessionIdOf(agent.session?.id)
    if (!id) return
    agentCtx.effect(() => {
      const stopTurn = agentCtx.on!('agent/turn-stopping', onTurnStopping)
      const stopStatus = agentCtx.on!('agent/status', onTurnStopping)
      return () => {
        stopTurn()
        stopStatus()
      }
    }, 'dsh-dialogue-search.turn(' + id + ')')
  }

  const stopCreated = ctx.on('agent/created', (payload) => {
    const agent = (payload as { agent?: AgentLike } | undefined)?.agent
    if (agent) attachAgent(agent)
  })

  // 启动期 persistence 可能晚于本 entry mount：给一轮有限等待。
  const waitForPersistence = async (deadlineMs: number): Promise<PersistenceLike | undefined> => {
    if (persistenceOf()?.inspect) return persistenceOf()
    const started = Date.now()
    while (Date.now() - started < deadlineMs && !disposed) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      if (persistenceOf()?.inspect) return persistenceOf()
    }
    return persistenceOf()
  }

  // 首个 persistence 就绪后补挂既有 roots 的事件监听（apply 时可能还没就绪）。
  void (async () => {
    const persistence = await waitForPersistence(10_000)
    if (!persistence?.inspect || disposed) return
    for (const agent of (ctx.get('agents') as AgentsLike | undefined)?.roots?.() ?? []) attachAgent(agent)
  })()

  // 启动对账：把新出现的会话索引起来（失败不阻塞；等 persistence 就绪再跑）。
  void (async () => {
    if (!index) return
    const persistence = await waitForPersistence(10_000)
    if (!persistence?.inspect) {
      warnOnce('persistence', 'sessionPersistence not mounted; using read-only disk indexing')
    }
    try {
      const ids = await listSessionIds(persistence)
      for (const id of ids) {
        if (disposed) return
        const snap = index.sessionMeta(id)
        if (snap && snap.indexedAt > 0) continue // 已索引；过期以 turn-stopping 增量纠正
        try {
          await syncSession(index, persistence, id, null, noteExclusion)
        } catch (error) {
          warnOnce('reconcile-' + id, 'reconciliation failed for ' + id + ': ' + errorOf(error))
        }
      }
    } catch (error) {
      warnOnce('reconcile', 'reconciliation failed: ' + errorOf(error))
    }
  })()

  let disposeRpc: (() => void) | null = null
  ctx.inject(['connection'], (web) => {
    const rpc = web.connection?.rpc
    if (!rpc) return
    const handler = async (endpoint: string, payload: unknown) => {
      return dispatch(handlers, endpoint, payload)
    }
    const dispose = rpc.handle(CHANNEL, handler, { authority: 'loopback' })
    if (typeof dispose === 'function') disposeRpc = dispose
  })

  return async () => {
    disposed = true
    stopCreated()
    disposeRpc?.()
    if (syncing) await syncing.catch(() => {})
    index?.close()
    index = null
  }
}
