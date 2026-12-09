import { z } from 'zod'
import type {
  DialogueSearchRpc,
  MessageKind,
  PreviewRequest,
  RebuildRequest,
  SearchRequest,
  TimelineRequest,
} from './protocol.js'

export interface RpcError { code: string; message: string; details: Record<string, unknown> }
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcError }

export async function toResult<T>(run: () => Promise<T> | T): Promise<RpcResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return {
      ok: false,
      error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} },
    }
  }
}

const messageKindSchema = z.enum(['user', 'assistant'])
const optionalTime = z.number().int().nonnegative().optional()

export const searchRequestSchema = z.object({
  query: z.string().trim().min(1).max(500),
  kinds: z.array(messageKindSchema).min(1).max(2).optional(),
  field: z.enum(['all', 'main', 'reasoning']).optional(),
  sort: z.enum(['recent', 'relevance']).optional(),
  from: optionalTime,
  to: optionalTime,
  cwd: z.string().max(2000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  includeChildren: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().nonnegative().max(100000).optional(),
})

export const timelineRequestSchema = z.object({
  query: z.string().max(500).optional(),
  cwd: z.string().max(2000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  includeChildren: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
})

export const previewRequestSchema = z.object({
  sessionId: z.string().min(1).max(200),
  seq: z.number().int().nonnegative(),
  before: z.number().int().min(0).max(100).optional(),
  after: z.number().int().min(0).max(100).optional(),
})

export const rebuildRequestSchema = z.object({ mode: z.enum(['incremental', 'full']) })

function fail(message: string): RpcResult<unknown> {
  return { ok: false, error: { code: 'bad-request', message, details: {} } }
}

function validate<T>(schema: z.ZodType<T>, input: unknown): T | { message: string } {
  const parsed = schema.safeParse(input)
  if (parsed.success) return parsed.data
  const first = parsed.error.issues[0]
  return { message: first ? (first.path.join('.') || 'request') + ': ' + first.message : 'invalid request' }
}

export async function dispatch(handlers: DialogueSearchRpc, method: string, rawArgs: unknown): Promise<RpcResult<unknown>> {
  const args = rawArgs ?? {}
  switch (method) {
    case 'search': {
      const parsed = validate(searchRequestSchema, args)
      if ('message' in parsed) return fail(parsed.message)
      return toResult(() => handlers.search(parsed as SearchRequest))
    }
    case 'timeline': {
      const parsed = validate(timelineRequestSchema, args)
      if ('message' in parsed) return fail(parsed.message)
      return toResult(() => handlers.timeline(parsed as TimelineRequest))
    }
    case 'preview': {
      const parsed = validate(previewRequestSchema, args)
      if ('message' in parsed) return fail(parsed.message)
      return toResult(() => handlers.preview(parsed as PreviewRequest))
    }
    case 'indexStatus': return toResult(() => handlers.indexStatus())
    case 'sync': return toResult(() => handlers.sync())
    case 'healthCheck': return toResult(() => handlers.healthCheck())
    case 'rebuild': {
      const parsed = validate(rebuildRequestSchema, args)
      if ('message' in parsed) return fail(parsed.message)
      return toResult(() => handlers.rebuild(parsed as RebuildRequest))
    }
    default: return fail('unknown method: ' + method)
  }
}

export const MESSAGE_KINDS: MessageKind[] = ['user', 'assistant']
