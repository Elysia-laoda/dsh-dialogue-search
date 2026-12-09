import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  IndexableMessage,
  IndexStatus,
  MessageHit,
  MessageKind,
  PreviewPage,
  SearchRequest,
  SessionSummary,
} from '../protocol.js'
import { parseSearchTerms } from '../transcript.js'
import type { DialogueClient } from './api.js'
import { errorText } from './api.js'
import { jumpToSession, probeFromSnippet } from './jump.js'
import type { JumpSessionsLike } from './jump.js'
import { HaloField } from './HaloField.js'

const zh = {
  title: '对话净搜', subtitle: 'DIALOGUE / CLEAN SEARCH', placeholder: '搜索你说过的、AI 回答过的…',
  allRoles: '全部', user: '用户', assistant: 'AI', reasoning: '思考',
  allSessions: '全部会话', currentWorkspace: '当前工作区', currentSession: '当前会话',
  allTime: '全部时间', sevenDays: '近 7 天', thirtyDays: '近 30 天',
  recent: '最新优先', relevance: '相关度优先', refresh: '同步新消息', refreshing: '正在同步…',
  recentTitle: '最近对话', recentHint: '输入关键词，或直接翻开一段对话。',
  results: '条结果', matchesInView: '条已加载', loadMore: '加载更多结果', loading: '正在检索…',
  empty: '没有找到匹配的对话', emptyHint: '换个关键词，或放宽角色、时间和会话范围。',
  searchHint: '支持多关键词 AND 与 “精确短语”，中文短词也可以搜。',
  messages: '条净对话', openOriginal: '在原会话中打开', back: '返回搜索结果',
  earlier: '加载更早的对话', later: '加载更晚的对话', previewLoading: '正在展开净对话…',
  thought: '思考过程', noPreview: '这条消息不在当前索引中，请先同步。',
  synced: '索引已同步', syncFailed: '同步失败：', loadFailed: '检索失败：',
  notInList: '无法打开：该会话不在当前列表中，可能已归档或删除。',
  openFailed: '打开会话失败：', unsupported: '无法跳转：当前 DSH 版本没有向插件开放会话切换接口。', localOnly: '本地索引 · 工具调用与注入消息不入库',
  sessions: '个会话', clear: '清空搜索', noMessages: '这段会话还没有可显示的净对话。',
  mainOnly: '主会话', copied: '已复制', copy: '复制消息', jump: '跳回',
}
const en: typeof zh = {
  title: 'Dialogue Search', subtitle: 'DIALOGUE / CLEAN SEARCH', placeholder: 'Search what you asked and AI answered…',
  allRoles: 'All', user: 'User', assistant: 'AI', reasoning: 'Thought',
  allSessions: 'All sessions', currentWorkspace: 'This workspace', currentSession: 'This session',
  allTime: 'Any time', sevenDays: 'Last 7 days', thirtyDays: 'Last 30 days',
  recent: 'Most recent', relevance: 'Most relevant', refresh: 'Sync new messages', refreshing: 'Syncing…',
  recentTitle: 'Recent conversations', recentHint: 'Type a keyword, or open a conversation directly.',
  results: 'results', matchesInView: 'loaded', loadMore: 'Load more results', loading: 'Searching…',
  empty: 'No matching dialogue', emptyHint: 'Try another keyword or broaden the filters.',
  searchHint: 'AND keywords, “exact phrases” and short CJK queries are supported.',
  messages: 'clean messages', openOriginal: 'Open in original session', back: 'Back to results',
  earlier: 'Load earlier dialogue', later: 'Load later dialogue', previewLoading: 'Opening clean dialogue…',
  thought: 'Thought process', noPreview: 'This message is not in the index yet. Try syncing.',
  synced: 'Index synchronized', syncFailed: 'Sync failed: ', loadFailed: 'Search failed: ',
  notInList: 'Cannot open: this session is not in the current list.',
  openFailed: 'Failed to open session: ', unsupported: 'Cannot jump: this DSH version exposes no session-switching API to plugins.', localOnly: 'Local index · Tool calls and injections are never stored',
  sessions: 'sessions', clear: 'Clear search', noMessages: 'No clean dialogue to show in this session.',
  mainOnly: 'Main sessions', copied: 'Copied', copy: 'Copy message', jump: 'Jump',
}

type TextKey = keyof typeof zh
type Language = keyof typeof messages
const messages = { zh, en }
type RoleFilter = 'all' | MessageKind | 'reasoning'
type ScopeFilter = 'all' | 'cwd' | 'session'
type TimeFilter = 'all' | '7' | '30'

interface LocaleLike {
  subscribe?: (listener: () => void) => () => void
  getSnapshot?: () => { active?: string }
}
interface SessionScope { cwd?: string; sessionId?: string }
interface PreviewState {
  sessionId: string
  title: string | null
  cwd: string | null
  child: boolean
  parentSessionId: string | null
  focusSeq: number
  messages: IndexableMessage[]
  hasBefore: boolean
  hasAfter: boolean
}
interface PreviewMeta {
  title?: string | null
  cwd?: string | null
  child?: boolean
  parentSessionId?: string | null
}
export interface DialoguePanelProps {
  client: DialogueClient
  sessions?: JumpSessionsLike
  locale?: LocaleLike
  scope?: SessionScope
  visible?: boolean
}

function languageOf(locale?: LocaleLike): Language {
  const active = locale?.getSnapshot?.()?.active ?? (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
  return active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

type VisualPreset = 'dark' | 'light'
function initialVisualPreset(): VisualPreset {
  try { return localStorage.getItem('dsh-dialogue-search:preset') === 'light' ? 'light' : 'dark' } catch { return 'dark' }
}
function useVisualPreset(): [VisualPreset, (preset: VisualPreset) => void] {
  const [preset, setPreset] = useState<VisualPreset>(initialVisualPreset)
  const update = (next: VisualPreset) => {
    setPreset(next)
    try { localStorage.setItem('dsh-dialogue-search:preset', next) } catch { /* private mode */ }
  }
  return [preset, update]
}

function pathBase(path: string | null | undefined): string {
  if (!path) return ''
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

function sessionTitle(title: string | null, cwd: string | null, sessionId: string): string {
  return title?.trim() || pathBase(cwd) || sessionId.slice(0, 12)
}

function messageKey(message: Pick<IndexableMessage, 'sessionId' | 'seq' | 'kind'>): string {
  return `${message.sessionId}:${message.seq}:${message.kind}`
}

function mergeMessages(...groups: IndexableMessage[][]): IndexableMessage[] {
  const map = new Map<string, IndexableMessage>()
  for (const group of groups) for (const message of group) map.set(messageKey(message), message)
  return [...map.values()].sort((left, right) => left.seq - right.seq)
}

function formatTime(time: number, language: Language): string {
  if (!time) return '—'
  return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-US', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(time))
}

function formatDay(time: number, language: Language): string {
  if (!time) return '—'
  return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(time))
}

function relativeTime(time: number, language: Language): string {
  if (!time) return '—'
  const diff = Date.now() - time
  const minute = 60000
  const hour = 3600000
  const day = 86400000
  if (diff < minute) return language === 'zh' ? '刚刚' : 'just now'
  if (diff < hour) return language === 'zh' ? `${Math.floor(diff / minute)} 分钟前` : `${Math.floor(diff / minute)}m ago`
  if (diff < day) return language === 'zh' ? `${Math.floor(diff / hour)} 小时前` : `${Math.floor(diff / hour)}h ago`
  if (diff < day * 30) return language === 'zh' ? `${Math.floor(diff / day)} 天前` : `${Math.floor(diff / day)}d ago`
  return formatDay(time, language)
}

export function DialogueSearchIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h12a2.5 2.5 0 0 1 2.5 2.5v8A2.5 2.5 0 0 1 18 17H9.5L4.5 20.5v-11Z" />
    <circle cx="10.6" cy="10.4" r="2.6" />
    <path d="m13 12.8 2.4 2.4M16.6 7.4h2.9" />
  </svg>
}

type IconName = 'search' | 'refresh' | 'clear' | 'back' | 'external' | 'user' | 'ai' | 'thought' | 'clock' | 'copy' | 'sun' | 'moon' | 'chevron'
function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  let body: ReactNode
  switch (name) {
    case 'search': body = <><circle cx="10.8" cy="10.8" r="6.3" /><path d="m16 16 4 4" /></>; break
    case 'refresh': body = <><path d="M20 7v5h-5" /><path d="M18.2 17a8 8 0 1 1 1.5-8.4L20 12" /></>; break
    case 'clear': body = <><path d="m7 7 10 10M17 7 7 17" /></>; break
    case 'back': body = <><path d="m14 5-7 7 7 7" /><path d="M7 12h13" /></>; break
    case 'chevron': body = <><path d="m9 5 7 7-7 7" /></>; break
    case 'external': body = <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 13v6H5V6h6" /></>; break
    case 'user': body = <><circle cx="12" cy="8" r="3.5" /><path d="M5 21c.5-5 3-7 7-7s6.5 2 7 7" /></>; break
    case 'thought': body = <><path d="M8 4.5A4 4 0 0 1 15 3a4 4 0 0 1 4 5 4 4 0 0 1 .5 7A4.5 4.5 0 0 1 15 21a4 4 0 0 1-7-2" /><path d="M12 7v10M8 11h4M12 15h4" /></>; break
    case 'clock': body = <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>; break
    case 'copy': body = <><rect x="8" y="8" width="11" height="12" rx="2" /><path d="M16 8V4H5v12h3" /></>; break
    case 'sun': body = <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19" /></>; break
    case 'moon': body = <><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" /></>; break
    case 'ai': body = <><path d="m12 3 1.5 5.5L19 10l-5.5 1.5L12 17l-1.5-5.5L5 10l5.5-1.5L12 3Z" /><path d="m19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16Z" /></>; break
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{body}</svg>
}

function Highlight({ text, query }: { text: string; query: string }) {
  const terms = parseSearchTerms(query).sort((left, right) => right.length - left.length)
  if (!terms.length || !text) return <>{text}</>
  const nodes: ReactNode[] = []
  const lower = text.toLocaleLowerCase()
  let cursor = 0
  let key = 0
  while (cursor < text.length) {
    let index = -1
    let matched = ''
    for (const term of terms) {
      const candidate = lower.indexOf(term.toLocaleLowerCase(), cursor)
      if (candidate >= 0 && (index < 0 || candidate < index || (candidate === index && term.length > matched.length))) {
        index = candidate
        matched = term
      }
    }
    if (index < 0) {
      nodes.push(text.slice(cursor))
      break
    }
    if (index > cursor) nodes.push(text.slice(cursor, index))
    nodes.push(<mark key={key++}>{text.slice(index, index + matched.length)}</mark>)
    cursor = index + matched.length
  }
  return <>{nodes}</>
}

function RoleBadge({ kind, reasoning, label }: { kind: MessageKind; reasoning?: boolean; label: string }) {
  const icon = kind === 'user' ? 'user' : reasoning ? 'thought' : 'ai'
  return <span className={`dgs-role dgs-role-${kind}${reasoning ? ' dgs-role-thought' : ''}`}>
    <Icon name={icon} size={12} />{label}
  </span>
}

function MessageCard({ message, query, focus, language, thoughtLabel, copyLabel, copiedLabel }: {
  message: IndexableMessage
  query: string
  focus: boolean
  language: Language
  thoughtLabel: string
  copyLabel: string
  copiedLabel: string
}) {
  const [copied, setCopied] = useState(false)
  const isUser = message.kind === 'user'
  const reasoningHits = message.textReasoning ? parseSearchTerms(query).some((term) => message.textReasoning.toLocaleLowerCase().includes(term.toLocaleLowerCase())) : false
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(message.textMain || message.textReasoning)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch { /* clipboard is optional */ }
  }
  return <article id={`dgs-message-${message.seq}`} className={`dgs-message dgs-message-${message.kind}${focus ? ' dgs-message-focus' : ''}`} data-mseq={message.seq}>
    <header className="dgs-message-head">
      <RoleBadge kind={message.kind} label={isUser ? tOrUserLabel(isUser, language) : 'AI'} />
      <time title={new Date(message.time).toLocaleString()}>{relativeTime(message.time, language)}</time>
      {message.turn !== null && <span className="dgs-turn">T{message.turn}</span>}
      <button type="button" className="dgs-icon-button dgs-copy" onClick={() => void copy()} title={copyLabel} aria-label={copyLabel}>
        {copied ? <span className="dgs-copied">{copiedLabel}</span> : <Icon name="copy" size={12} />}
      </button>
    </header>
    {message.textReasoning && <details className="dgs-reasoning" open={Boolean(focus && reasoningHits)}>
      <summary><Icon name="thought" size={12} /><span>{thoughtLabel}</span><i /></summary>
      <div className="dgs-message-text dgs-reasoning-text"><Highlight text={message.textReasoning} query={query} /></div>
    </details>}
    {message.textMain && <div className="dgs-message-text"><Highlight text={message.textMain} query={query} /></div>}
  </article>
}

function tOrUserLabel(isUser: boolean, language: Language): string {
  return isUser ? (language === 'zh' ? '你' : 'YOU') : 'AI'
}

export function DialoguePanel({ client, sessions, locale, scope, visible = true }: DialoguePanelProps) {
  const [preset, setPreset] = useVisualPreset()
  const [language, setLanguage] = useState<Language>(() => languageOf(locale))
  const [query, setQuery] = useState('')
  const [role, setRole] = useState<RoleFilter>('all')
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [sort, setSort] = useState<'recent' | 'relevance'>('recent')
  const [items, setItems] = useState<MessageHit[]>([])
  const [sessionRows, setSessionRows] = useState<SessionSummary[]>([])
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [pulse, setPulse] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLElement>(null)
  const resultScrollRef = useRef<HTMLDivElement>(null)
  const requestVersion = useRef(0)
  const previewVersion = useRef(0)
  const t = useCallback((key: TextKey): string => messages[language][key], [language])

  useEffect(() => {
    const update = (): void => setLanguage(languageOf(locale))
    update()
    return locale?.subscribe?.(update)
  }, [locale])

  const scoped = useCallback((): Pick<SearchRequest, 'cwd' | 'sessionId'> => ({
    cwd: scopeFilter === 'cwd' ? scope?.cwd : undefined,
    sessionId: scopeFilter === 'session' ? scope?.sessionId : undefined,
  }), [scopeFilter, scope?.cwd, scope?.sessionId])
  const from = useMemo(() => timeFilter === 'all' ? undefined : Date.now() - Number(timeFilter) * 86400000, [timeFilter, revision])
  const searchRequest = useCallback((offset = 0): SearchRequest => ({
    query: query.trim(),
    kinds: role === 'all' || role === 'reasoning' ? (role === 'reasoning' ? ['assistant'] : undefined) : [role],
    field: role === 'reasoning' ? 'reasoning' : 'all',
    sort,
    from,
    ...scoped(),
    includeChildren: false,
    limit: 40,
    offset,
  }), [query, role, sort, from, scoped])

  const loadStatus = useCallback(async (): Promise<void> => {
    try { setStatus(await client.indexStatus()) } catch { /* search remains usable */ }
  }, [client])

  useEffect(() => {
    if (!visible) return
    let active = true
    void client.sync().then(async () => {
      await loadStatus()
      if (active) setRevision((value) => value + 1)
    }).catch(() => { /* initial sync is best effort; errors surface on manual refresh */ })
    void loadStatus()
    return () => { active = false }
  }, [client, loadStatus, visible])

  useEffect(() => {
    if (!visible) return
    const version = ++requestVersion.current
    setLoading(true)
    setError('')
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          if (query.trim()) {
            const response = await client.search(searchRequest(0))
            if (version !== requestVersion.current) return
            setItems(response.items)
            setNextOffset(response.nextOffset)
            setPulse((value) => value + 1)
          } else {
            const rows = await client.timeline({ ...scoped(), includeChildren: false, limit: 60 })
            if (version !== requestVersion.current) return
            setSessionRows(rows)
            setItems([])
            setNextOffset(null)
            setPulse((value) => value + 1)
          }
        } catch (cause) {
          if (version === requestVersion.current) setError(t('loadFailed') + errorText(cause))
        } finally {
          if (version === requestVersion.current) setLoading(false)
        }
      })()
    }, query.trim() ? 220 : 0)
    return () => window.clearTimeout(timer)
  }, [client, query, role, scopeFilter, timeFilter, sort, revision, visible, searchRequest, scoped, t])

  useEffect(() => {
    if (preview) resultScrollRef.current?.scrollTo({ top: 0 })
  }, [preview?.sessionId, preview?.focusSeq])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!visible || !rootRef.current?.contains(document.activeElement)) return
      if (((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') || event.key === '/') {
        event.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      }
      if (event.key === 'Escape') {
        if (preview) setPreview(null)
        else if (query) setQuery('')
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [visible, preview, query])

  const loadMore = async (): Promise<void> => {
    if (nextOffset === null || loadingMore) return
    const version = ++requestVersion.current
    setLoadingMore(true)
    try {
      const response = await client.search(searchRequest(nextOffset))
      if (version !== requestVersion.current) return
      setItems((current) => {
        const map = new Map(current.map((item) => [`${item.sessionId}:${item.seq}:${item.kind}`, item]))
        for (const item of response.items) map.set(`${item.sessionId}:${item.seq}:${item.kind}`, item)
        return [...map.values()]
      })
      setNextOffset(response.nextOffset)
    } catch (cause) { setError(t('loadFailed') + errorText(cause)) }
    finally { if (version === requestVersion.current) setLoadingMore(false) }
  }

  const refresh = async (): Promise<void> => {
    if (refreshing) return
    setRefreshing(true)
    setNotice('')
    try {
      const report = await client.rebuild('incremental')
      await loadStatus()
      setRevision((value) => value + 1)
      setNotice(`${t('synced')} · ${report.refreshed + report.added} ↓`)
    } catch (cause) { setNotice(t('syncFailed') + errorText(cause)) }
    finally { setRefreshing(false) }
  }

  const openPreview = async (sessionId: string, seq: number, meta: PreviewMeta = {}, latest = false): Promise<void> => {
    const version = ++previewVersion.current
    setPreview({
      sessionId, title: meta.title ?? null, cwd: meta.cwd ?? null, child: meta.child ?? false,
      parentSessionId: meta.parentSessionId ?? null, focusSeq: seq, messages: [], hasBefore: false, hasAfter: false,
    })
    setPreviewLoading(true)
    try {
      const page = await client.preview({ sessionId, seq, before: latest ? 30 : 10, after: latest ? 0 : 10 })
      if (version !== previewVersion.current) return
      if (!page) {
        setPreview(null)
        setNotice(t('noPreview'))
        return
      }
      setPreview(previewState(page))
      setPulse((value) => value + 1)
    } catch (cause) { if (version === previewVersion.current) setNotice(errorText(cause)) }
    finally { if (version === previewVersion.current) setPreviewLoading(false) }
  }

  const loadContext = async (direction: 'before' | 'after'): Promise<void> => {
    if (!preview || previewLoading || !preview.messages.length) return
    const anchor = direction === 'before' ? preview.messages[0] : preview.messages[preview.messages.length - 1]
    const version = ++previewVersion.current
    setPreviewLoading(true)
    try {
      const page = await client.preview({
        sessionId: preview.sessionId, seq: anchor.seq,
        before: direction === 'before' ? 20 : 0, after: direction === 'after' ? 20 : 0,
      })
      if (!page || version !== previewVersion.current) return
      const additions = page.context.filter((message) => direction === 'before' ? message.seq < anchor.seq : message.seq > anchor.seq)
      setPreview((current) => current ? {
        ...current,
        messages: mergeMessages(direction === 'before' ? additions : [], current.messages, direction === 'after' ? additions : []),
        hasBefore: direction === 'before' ? page.hasBefore : current.hasBefore,
        hasAfter: direction === 'after' ? page.hasAfter : current.hasAfter,
      } : null)
    } catch (cause) { setNotice(errorText(cause)) }
    finally { if (version === previewVersion.current) setPreviewLoading(false) }
  }

  const openOriginal = async (request: {
    sessionId: string; seq: number; turn: number | null; snippet?: string
    child?: boolean; parentSessionId?: string | null
  }): Promise<void> => {
    if (!sessions) {
      setNotice(t('notInList'))
      return
    }
    await jumpToSession(sessions, {
      sessionId: request.sessionId,
      child: request.child,
      parentSessionId: request.parentSessionId,
      target: { seq: request.seq, turn: request.turn, probe: request.snippet ? probeFromSnippet(request.snippet) : undefined },
    }, {
      messages: { notInList: t('notInList'), openFailed: t('openFailed'), unsupported: t('unsupported') },
      onNotice: setNotice,
    })
  }

  const groups = useMemo(() => {
    const map = new Map<string, { sessionId: string; title: string | null; cwd: string | null; items: MessageHit[] }>()
    for (const item of items) {
      let group = map.get(item.sessionId)
      if (!group) {
        group = { sessionId: item.sessionId, title: item.sessionTitle, cwd: item.cwd, items: [] }
        map.set(item.sessionId, group)
      }
      group.items.push(item)
    }
    return [...map.values()]
  }, [items])

  const renderHit = (hit: MessageHit): ReactNode => <div className="dgs-hit-wrap" key={`${hit.sessionId}:${hit.seq}:${hit.kind}:${hit.hitField}`}>
    <button type="button" className="dgs-hit" onClick={() => void openPreview(hit.sessionId, hit.seq, {
      title: hit.sessionTitle, cwd: hit.cwd, child: hit.child, parentSessionId: hit.parentSessionId,
    })}>
      <span className="dgs-hit-meta">
        <RoleBadge kind={hit.kind} reasoning={hit.hitField === 'reasoning'} label={hit.hitField === 'reasoning' ? t('reasoning') : hit.kind === 'user' ? t('user') : t('assistant')} />
        <time>{formatTime(hit.time, language)}</time>
      </span>
      <span className="dgs-snippet"><Highlight text={hit.snippet} query={query} /></span>
    </button>
    <button type="button" className="dgs-icon-button dgs-hit-open" title={t('openOriginal')} aria-label={t('openOriginal')}
      onClick={() => void openOriginal({ ...hit })}><Icon name="external" size={13} /></button>
  </div>

  const renderResults = (): ReactNode => {
    if (!query.trim()) return <div className="dgs-recent">
      <div className="dgs-section-heading"><span>{t('recentTitle')}</span><small>{sessionRows.length} {t('sessions')}</small></div>
      <p className="dgs-muted">{t('recentHint')}</p>
      {!loading && !sessionRows.length && <div className="dgs-empty"><DialogueSearchIcon size={26} /><strong>{t('noMessages')}</strong></div>}
      <div className="dgs-recent-grid">
        {sessionRows.map((session, index) => <button type="button" className="dgs-session-card" key={session.sessionId}
          style={{ animationDelay: `${Math.min(index, 12) * 22}ms` }}
          onClick={() => session.latestMessage && void openPreview(session.sessionId, session.latestMessage.seq, {
            title: session.title, cwd: session.cwd, child: session.kind === 'child', parentSessionId: session.parentSessionId,
          }, true)}>
          <span className="dgs-session-top">
            <span className="dgs-session-index">{String(index + 1).padStart(2, '0')}</span>
            <strong>{sessionTitle(session.title, session.cwd, session.sessionId)}</strong>
            <time>{relativeTime(session.updatedAt, language)}</time>
          </span>
          <span className="dgs-session-preview">{session.latestMessage?.text || t('noMessages')}</span>
          <span className="dgs-session-meta">
            <span className="dgs-session-path">{pathBase(session.cwd) || t('mainOnly')}</span>
            <span>{session.messageCount} {t('messages')}</span>
            <span className="dgs-session-arrow"><Icon name="chevron" size={11} /></span>
          </span>
        </button>)}
      </div>
    </div>
    if (!loading && !items.length) return <div className="dgs-empty dgs-empty-search">
      <span className="dgs-empty-frame" aria-hidden="true" />
      <Icon name="search" size={26} /><strong>{t('empty')}</strong><p>{t('emptyHint')}</p>
    </div>
    return <div className="dgs-results">
      <div className="dgs-section-heading"><span>{groups.length} {t('sessions')}</span><small>{items.length} {t('matchesInView')}</small></div>
      {groups.map((group) => <section className="dgs-group" key={group.sessionId}>
        <header className="dgs-group-title">
          <span className="dgs-group-mark" aria-hidden="true" />
          <strong>{sessionTitle(group.title, group.cwd, group.sessionId)}</strong>
          {pathBase(group.cwd) && <span className="dgs-group-path">{pathBase(group.cwd)}</span>}
          <span className="dgs-group-count">{group.items.length}</span>
        </header>
        <div className="dgs-group-hits">{group.items.map(renderHit)}</div>
      </section>)}
      {nextOffset !== null && <button type="button" className="dgs-load-more" disabled={loadingMore} onClick={() => void loadMore()}>
        {loadingMore ? t('loading') : t('loadMore')}<span aria-hidden="true">＋</span>
      </button>}
    </div>
  }

  const renderPreview = (): ReactNode => {
    if (!preview) return null
    const focus = preview.messages.find((message) => message.seq === preview.focusSeq) ?? preview.messages[0]
    return <div className="dgs-preview">
      <div className="dgs-preview-header">
        <button type="button" className="dgs-icon-button dgs-preview-back" onClick={() => { previewVersion.current++; setPreview(null) }} title={t('back')} aria-label={t('back')}><Icon name="back" /></button>
        <div className="dgs-preview-title">
          <strong>{sessionTitle(preview.title, preview.cwd, preview.sessionId)}</strong>
          <span>{pathBase(preview.cwd) || t('mainOnly')}{preview.messages.length ? ` · ${preview.messages.length} ${t('messages')}` : ''}</span>
        </div>
        <button type="button" className="dgs-preview-jump" disabled={!focus} title={t('openOriginal')}
          onClick={() => focus && void openOriginal({
            sessionId: preview.sessionId, seq: focus.seq, turn: focus.turn, snippet: focus.textMain || focus.textReasoning,
            child: preview.child, parentSessionId: preview.parentSessionId,
          })}><span>{t('jump')}</span><Icon name="external" size={13} /></button>
      </div>
      {preview.hasBefore && <button type="button" className="dgs-context-button" disabled={previewLoading} onClick={() => void loadContext('before')}><span>↑</span>{t('earlier')}</button>}
      {previewLoading && !preview.messages.length && <div className="dgs-preview-loading"><span className="dgs-spinner" />{t('previewLoading')}</div>}
      {!previewLoading && !preview.messages.length && <div className="dgs-empty"><p>{t('noMessages')}</p></div>}
      <div className="dgs-flow">
        {preview.messages.map((message) => <MessageCard key={messageKey(message)} message={message} query={query} focus={message.seq === preview.focusSeq}
          language={language} thoughtLabel={t('thought')} copyLabel={t('copy')} copiedLabel={t('copied')} />)}
      </div>
      {preview.hasAfter && <button type="button" className="dgs-context-button" disabled={previewLoading} onClick={() => void loadContext('after')}><span>↓</span>{t('later')}</button>}
    </div>
  }

  const activeMode = Boolean(query.trim() || preview)
  const tokens = useMemo(() => {
    const list: string[] = []
    if (query.trim()) list.push(...parseSearchTerms(query).slice(0, 4))
    for (const session of sessionRows.slice(0, 4)) {
      const base = pathBase(session.cwd)
      if (base) list.push(base)
    }
    return list.slice(0, 8)
  }, [query, sessionRows])

  const loadedCount = query.trim() ? items.length : sessionRows.length
  const kpi = [
    { key: 'SESSIONS', value: status ? String(status.indexedSessions) : '—', tone: '' },
    { key: query.trim() ? 'HITS' : 'RECENT', value: String(loadedCount), tone: 'pink' },
    { key: 'MESSAGES', value: status ? status.totalMessages.toLocaleString() : '—', tone: 'teal' },
  ]

  return <section ref={rootRef} className={`dgs-root${activeMode ? ' dgs-active-mode' : ''}${preview ? ' dgs-preview-mode' : ''}`} data-dgs-theme={preset} data-dsh-plugin="dsh-dialogue-search" aria-label={t('title')}>
    <header className="dgs-header">
      <div className="dgs-brand">
        <span className="dgs-brand-icon"><DialogueSearchIcon size={18} /></span>
        <div className="dgs-brand-text">
          <strong>DIALOGUE / NET</strong>
          <span>LOCAL CONVERSATION INTELLIGENCE</span>
        </div>
      </div>
      <div className="dgs-metrics" aria-label="Index telemetry">
        {kpi.map((cell) => <div key={cell.key} className={`dgs-metric ${cell.tone ? 'dgs-metric-' + cell.tone : ''}`}>
          <span className="dgs-metric-key">{cell.key}</span>
          <strong className="dgs-metric-value">{cell.value}</strong>
          <i className="dgs-metric-seg" aria-hidden="true"><b style={{ width: cell.value === '—' ? '0%' : '100%' }} /></i>
        </div>)}
      </div>
      <div className="dgs-header-actions">
        <button type="button" className="dgs-preset-button" onClick={() => setPreset(preset === 'dark' ? 'light' : 'dark')}
          title={preset === 'dark' ? '切换到预设 B · 亮线' : '切换到预设 A · 暗底'} aria-label={preset === 'dark' ? '切换到亮线预设' : '切换到暗底预设'}>
          <Icon name={preset === 'dark' ? 'sun' : 'moon'} size={13} />
          <span>{preset === 'dark' ? 'B / BRIGHT' : 'A / DARK'}</span>
        </button>
        <button type="button" className={`dgs-icon-button dgs-refresh${refreshing ? ' dgs-spinning' : ''}`} disabled={refreshing}
          onClick={() => void refresh()} title={refreshing ? t('refreshing') : t('refresh')} aria-label={t('refresh')}><Icon name="refresh" size={15} /></button>
      </div>
    </header>

    <section className="dgs-hero" aria-label={t('title')}>
      <HaloField theme={preset} pulse={pulse} tokens={tokens} />
      <div className="dgs-hero-grid" aria-hidden="true" />
      <div className="dgs-hero-copy">
        <span className="dgs-eyebrow">SEARCH PROTOCOL / 01</span>
        <h1>{t('title')}</h1>
        <p className="dgs-hero-sub">{t('subtitle')}</p>
        <div className="dgs-hero-status">
          <i className={status?.staleSessions ? 'dgs-stale' : ''} />
          <span>{status ? 'INDEX ONLINE' : 'INDEX BOOTING'}</span>
          <b>{status ? `${status.indexedSessions}/${status.totalSessions}` : '—'}</b>
          {status && status.staleSessions > 0 && <em>{status.staleSessions} STALE</em>}
        </div>
      </div>
      <div className="dgs-hero-side" aria-hidden="true">
        <div className="dgs-hero-card">
          <b>CLEAN STREAM</b>
          <span>Σ USER + AI + THOUGHT</span>
        </div>
        <div className="dgs-hero-card dgs-hero-card-dim">
          <b>SKIPPED</b>
          <span>TOOL · INJECT · COMPACTION</span>
        </div>
      </div>
      <div className="dgs-hero-tag" aria-hidden="true">
        <i /><b>CLEAN FOLD</b>
        <span>{status ? status.totalMessages.toLocaleString() : '—'} MSG · TOOL 0 · INJECT 0</span>
      </div>
      <span className="dgs-corner dgs-corner-tl" aria-hidden="true" />
      <span className="dgs-corner dgs-corner-br" aria-hidden="true" />
    </section>

    <section className="dgs-command-deck" aria-label="Search controls">
      <div className="dgs-search-box">
        <Icon name="search" size={17} />
        <input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)}
          placeholder={t('placeholder')} aria-label={t('placeholder')} autoFocus spellCheck={false} />
        {query && <button type="button" className="dgs-icon-button dgs-search-clear" onClick={() => { setQuery(''); inputRef.current?.focus() }} title={t('clear')} aria-label={t('clear')}><Icon name="clear" size={13} /></button>}
        <kbd>Ctrl F</kbd>
      </div>
      <div className="dgs-role-tabs" role="group" aria-label={t('allRoles')}>
        {(['all', 'user', 'assistant', 'reasoning'] as RoleFilter[]).map((value, index) => <button type="button" key={value} className={role === value ? 'dgs-active' : ''}
          onClick={() => setRole(value)}><span className="dgs-role-num">{String(index + 1).padStart(2, '0')}</span>{t(value === 'all' ? 'allRoles' : value)}</button>)}
      </div>
      <div className="dgs-filters">
        <label><span>SCOPE</span><select value={scopeFilter} onChange={(event) => setScopeFilter(event.target.value as ScopeFilter)} aria-label={t('allSessions')}>
          <option value="all">{t('allSessions')}</option><option value="cwd" disabled={!scope?.cwd}>{t('currentWorkspace')}</option><option value="session" disabled={!scope?.sessionId}>{t('currentSession')}</option>
        </select></label>
        <label><span>WINDOW</span><select value={timeFilter} onChange={(event) => setTimeFilter(event.target.value as TimeFilter)} aria-label={t('allTime')}>
          <option value="all">{t('allTime')}</option><option value="7">{t('sevenDays')}</option><option value="30">{t('thirtyDays')}</option>
        </select></label>
        <label><span>ORDER</span><select value={sort} onChange={(event) => setSort(event.target.value as 'recent' | 'relevance')} aria-label={t('recent')}>
          <option value="recent">{t('recent')}</option><option value="relevance">{t('relevance')}</option>
        </select></label>
        <div className="dgs-hint">{t('searchHint')}</div>
      </div>
    </section>

    {(error || notice) && <div className={`dgs-notice${error ? ' dgs-notice-error' : ''}`}><span>{error || notice}</span><button type="button" onClick={() => { setError(''); setNotice('') }} aria-label="dismiss"><Icon name="clear" size={12} /></button></div>}

    <div className="dgs-status-line">
      <span className="dgs-status-left"><i className={status?.staleSessions ? 'dgs-stale' : ''} />{status ? `${status.indexedSessions}/${status.totalSessions} ${t('sessions')}` : t('loading')}</span>
      <span className="dgs-status-right">{loading ? t('loading') : query.trim() ? `${items.length} ${t('results')}` : `${sessionRows.length} ${t('sessions')}`}</span>
    </div>

    <div className="dgs-content" ref={resultScrollRef}>{preview ? renderPreview() : renderResults()}</div>

    <footer className="dgs-footer">
      <span>{t('localOnly')}</span>
      <a href="https://github.com/Ryder191/haloflux" target="_blank" rel="noreferrer">HALOFLUX / Ryder191</a>
      {status && <span className="dgs-footer-msg">{status.totalMessages.toLocaleString()} MSG</span>}
    </footer>
  </section>
}

function previewState(page: PreviewPage): PreviewState {
  return {
    sessionId: page.sessionId, title: page.sessionTitle, cwd: page.cwd, child: page.child,
    parentSessionId: page.parentSessionId, focusSeq: page.focus.seq,
    messages: mergeMessages(page.context, [page.focus]), hasBefore: page.hasBefore, hasAfter: page.hasAfter,
  }
}
