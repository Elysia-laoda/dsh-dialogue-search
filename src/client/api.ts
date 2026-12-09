import type {
  DialogueSearchRpc,
  IndexHealth,
  IndexStatus,
  PreviewPage,
  PreviewRequest,
  RebuildResponse,
  SearchRequest,
  SearchResponse,
  SessionSummary,
  SyncResponse,
  TimelineRequest,
} from '../protocol.js'

interface RpcEnvelope<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
  message?: string
}

export interface DialogueClient {
  search(request: SearchRequest): Promise<SearchResponse>
  timeline(request?: TimelineRequest): Promise<SessionSummary[]>
  preview(request: PreviewRequest): Promise<PreviewPage | null>
  indexStatus(): Promise<IndexStatus>
  sync(): Promise<SyncResponse>
  healthCheck(): Promise<IndexHealth>
  rebuild(mode: 'incremental' | 'full'): Promise<RebuildResponse>
}

export function createDialogueClient(connection: unknown, channel: string): DialogueClient {
  const rpc = (connection as { rpc?: { call?: (channel: string, method: string, payload: unknown) => Promise<unknown> } })?.rpc
  if (!rpc?.call) throw new Error('connection.rpc.call is unavailable')
  const call = async <T,>(method: string, payload: unknown = {}): Promise<T> => {
    const response = await rpc.call!(channel, method, payload) as RpcEnvelope<T>
    if (response && typeof response === 'object' && 'ok' in response) {
      if (!response.ok) throw new Error(response.error?.message ?? response.message ?? response.error?.code ?? 'RPC failed')
      return response.value as T
    }
    return response as T
  }
  return {
    search: (request) => call('search', request),
    timeline: (request = {}) => call('timeline', request),
    preview: (request) => call('preview', request),
    indexStatus: () => call('indexStatus'),
    sync: () => call('sync'),
    healthCheck: () => call('healthCheck'),
    rebuild: (mode) => call('rebuild', { mode }),
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type { DialogueSearchRpc }
