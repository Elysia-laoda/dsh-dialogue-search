import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatch, previewRequestSchema, searchRequestSchema, timelineRequestSchema } from '../src/rpc.js'
import type { DialogueSearchRpc } from '../src/protocol.js'

function fakeHandlers(overrides: Partial<DialogueSearchRpc> = {}): DialogueSearchRpc & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {}
  const record = (method: string) => (args: unknown) => {
    calls[method] = calls[method] ?? []
    calls[method].push(args)
    return { echoed: args }
  }
  return {
    search: record('search') as DialogueSearchRpc['search'],
    timeline: record('timeline') as DialogueSearchRpc['timeline'],
    preview: record('preview') as DialogueSearchRpc['preview'],
    indexStatus: record('indexStatus') as DialogueSearchRpc['indexStatus'],
    sync: record('sync') as DialogueSearchRpc['sync'],
    healthCheck: record('healthCheck') as DialogueSearchRpc['healthCheck'],
    rebuild: record('rebuild') as DialogueSearchRpc['rebuild'],
    ...overrides,
    calls,
  }
}

test('dispatch routes search with valid args', async () => {
  const handlers = fakeHandlers()
  const result = await dispatch(handlers, 'search', { query: '重构', kinds: ['user'], sort: 'relevance', limit: 10 })
  assert.ok(result.ok)
  assert.deepEqual(handlers.calls.search, [{ query: '重构', kinds: ['user'], sort: 'relevance', limit: 10 }])
})

test('dispatch rejects empty queries, invalid limits and non-dialogue kinds', async () => {
  const handlers = fakeHandlers()
  for (const payload of [{ query: '' }, { query: 'x', limit: -1 }, { query: 'x', kinds: ['tool'] }, { query: 'x', kinds: ['steering'] }]) {
    const result = await dispatch(handlers, 'search', payload)
    assert.ok(!result.ok)
    if (!result.ok) assert.equal(result.error.code, 'bad-request')
  }
  assert.equal(handlers.calls.search, undefined)
})

test('dispatch routes timeline, sync and health check', async () => {
  const handlers = fakeHandlers()
  assert.ok((await dispatch(handlers, 'timeline', undefined)).ok)
  assert.ok((await dispatch(handlers, 'sync', {})).ok)
  assert.ok((await dispatch(handlers, 'healthCheck', {})).ok)
  assert.deepEqual(handlers.calls.timeline, [{}])
})

test('dispatch validates preview and rejects unknown methods', async () => {
  const handlers = fakeHandlers()
  assert.ok((await dispatch(handlers, 'preview', { sessionId: 's1', seq: 5, before: 2 })).ok)
  assert.ok(!(await dispatch(handlers, 'preview', { sessionId: 's1', seq: -1 })).ok)
  const unknown = await dispatch(handlers, 'nope', {})
  assert.ok(!unknown.ok)
  if (!unknown.ok) assert.match(unknown.error.message, /unknown method/)
})

test('handler exceptions become result packages', async () => {
  const handlers = fakeHandlers({ search: async () => { throw new Error('boom') } })
  const result = await dispatch(handlers, 'search', { query: 'x' })
  assert.ok(!result.ok)
  if (!result.ok) assert.match(result.error.message, /boom/)
})

test('schema bounds match the UI contract', () => {
  assert.ok(searchRequestSchema.safeParse({ query: 'x', limit: 200 }).success)
  assert.ok(!searchRequestSchema.safeParse({ query: 'x', limit: 201 }).success)
  assert.ok(previewRequestSchema.safeParse({ sessionId: 's', seq: 1, before: 100 }).success)
  assert.ok(!previewRequestSchema.safeParse({ sessionId: 's', seq: 1, before: 101 }).success)
  assert.ok(timelineRequestSchema.safeParse({ limit: 200 }).success)
  assert.ok(!timelineRequestSchema.safeParse({ limit: 201 }).success)
})
