/** SessionEvent → 纯净对话。工具、系统注入与压缩事件在此层即被丢弃。 */

import type { IndexableMessage } from './protocol.js'

interface ContentBlock {
  type?: unknown
  text?: unknown
  reasoning?: unknown
  thinking?: unknown
  content?: unknown
}
interface RawMessage {
  role?: string
  source?: { kind?: string; plugin?: string }
  content?: ContentBlock[]
  reasoning?: unknown
}
interface RawEvent {
  type?: string
  seq?: number
  time?: number
  data?: {
    turn?: number
    title?: string
    role?: string
    source?: { kind?: string; plugin?: string }
    content?: ContentBlock[]
    message?: RawMessage
    [key: string]: unknown
  }
  surfaceOp?: 'append' | { op: 'replace'; start: number; end: number }
}

function stringsOf(content: unknown, wanted: 'main' | 'reasoning'): string[] {
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const value of content) {
    if (!value || typeof value !== 'object') continue
    const block = value as ContentBlock
    const type = typeof block.type === 'string' ? block.type.toLowerCase() : ''
    const isReasoning = type === 'reasoning' || type === 'thinking' || type === 'analysis'
    if (wanted === 'main' && type === 'text' && typeof block.text === 'string') parts.push(block.text)
    if (wanted === 'reasoning' && isReasoning) {
      const text = [block.text, block.reasoning, block.thinking, block.content]
        .find((candidate): candidate is string => typeof candidate === 'string')
      if (text) parts.push(text)
    }
  }
  return parts
}

export function textOf(content: unknown): string {
  return stringsOf(content, 'main').join('\n').trim()
}

export function reasoningOf(content: unknown): string {
  return stringsOf(content, 'reasoning').join('\n').trim()
}

function isReplacement(event: RawEvent): boolean {
  return typeof event.surfaceOp === 'object' && event.surfaceOp?.op === 'replace'
}

function isRealUser(event: RawEvent): boolean {
  const data = event.data
  if (!data || isReplacement(event)) return false
  const sourceKind = data.source?.kind
  if (sourceKind) return sourceKind === 'user'
  // 兼容早期日志：没有 source 时要求显式 user role；插件消息通常带 source，仍会被排除。
  return data.role === 'user'
}

function isRealAssistant(message: RawMessage | undefined): boolean {
  if (!message) return false
  if (message.role && message.role !== 'assistant') return false
  const sourceKind = message.source?.kind
  return !sourceKind || sourceKind === 'assistant' || sourceKind === 'model' || sourceKind === 'ai'
}

export interface FoldResult {
  messages: IndexableMessage[]
  stats: {
    messageCount: number
    reasoningCount: number
    firstTime: number | null
    lastTime: number | null
  }
}

export function foldSession(sessionId: string, events: RawEvent[]): FoldResult {
  const messages: IndexableMessage[] = []
  let turn: number | null = null
  let lastTime: number | null = null
  let reasoningCount = 0

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const seq = event.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
    const time: number = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : (lastTime ?? 0)
    lastTime = time
    const data = event.data ?? {}
    if (typeof data.turn === 'number') turn = data.turn
    if (event.type === 'turn/start') {
      turn = data.turn ?? null
      continue
    }

    let message: IndexableMessage | null = null
    if (event.type === 'user/message' && isRealUser(event)) {
      const textMain = textOf(data.content)
      if (textMain) message = { sessionId, seq, kind: 'user', time, turn, textMain, textReasoning: '' }
    } else if (event.type === 'assistant/message' && !isReplacement(event) && isRealAssistant(data.message)) {
      const content = data.message?.content
      const textMain = textOf(content)
      const embeddedReasoning = reasoningOf(content)
      const textReasoning = embeddedReasoning || (typeof data.message?.reasoning === 'string' ? data.message.reasoning.trim() : '')
      if (textMain || textReasoning) {
        message = { sessionId, seq, kind: 'assistant', time, turn, textMain, textReasoning }
      }
    }
    if (!message) continue
    messages.push(message)
    if (message.textReasoning) reasoningCount++
  }

  return {
    messages,
    stats: {
      messageCount: messages.length,
      reasoningCount,
      firstTime: messages.length ? Math.min(...messages.map((item) => item.time)) : null,
      lastTime: messages.length ? Math.max(...messages.map((item) => item.time)) : null,
    },
  }
}

export function foldTitle(events: RawEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
      return event.data.title.trim()
    }
  }
  return null
}

/** 支持空白分隔的 AND 关键词与英文双引号短语。 */
export function parseSearchTerms(query: string): string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  const pattern = /"([^"]+)"|(\S+)/gu
  for (const match of query.matchAll(pattern)) {
    const term = (match[1] ?? match[2] ?? '').trim()
    const key = term.toLocaleLowerCase()
    if (!term || seen.has(key)) continue
    seen.add(key)
    terms.push(term)
    if (terms.length >= 12) break
  }
  return terms
}

export function makeSnippet(text: string, query: string | string[], radius = 72): string {
  const source = text.trim()
  if (!source) return ''
  const terms = (Array.isArray(query) ? query : parseSearchTerms(query)).filter(Boolean)
  const lower = source.toLocaleLowerCase()
  let hitIndex = -1
  let hitLength = 0
  for (const term of terms) {
    const index = lower.indexOf(term.toLocaleLowerCase())
    if (index >= 0 && (hitIndex < 0 || index < hitIndex)) {
      hitIndex = index
      hitLength = term.length
    }
  }
  if (hitIndex < 0) return source.length <= radius * 2 ? source : source.slice(0, radius * 2) + '…'
  const start = Math.max(0, hitIndex - radius)
  const end = Math.min(source.length, hitIndex + hitLength + radius)
  return (start > 0 ? '…' : '') + source.slice(start, end) + (end < source.length ? '…' : '')
}
