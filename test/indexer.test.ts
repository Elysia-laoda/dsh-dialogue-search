import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionIndex } from '../src/indexer.js'
import type { SessionMeta } from '../src/indexer.js'
import type { IndexableMessage, MessageKind, SessionKind } from '../src/protocol.js'

function message(seq: number, kind: MessageKind, textMain: string, textReasoning = ''): IndexableMessage {
  return { sessionId: 's1', seq, kind, time: 1700000000000 + seq * 1000, turn: seq, textMain, textReasoning }
}
function meta(sessionId: string, updatedAt = 1700000100000, kind: SessionKind = 'main'): SessionMeta {
  return {
    sessionId, title: `会话 ${sessionId}`, cwd: sessionId === 'other' ? 'D:\\other' : 'D:\\project',
    createdAt: 1700000000000, updatedAt, kind, parentSessionId: kind === 'child' ? 's1' : null,
  }
}
function withIndex(run: (index: SessionIndex) => void): void {
  const index = SessionIndex.open(':memory:')
  try { run(index) } finally { index.close() }
}

test('health check and dialogue-only schema invariant', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1'), [message(1, 'user', '真实问题'), message(2, 'assistant', '真实回答', '可见思考')])
    assert.equal(index.healthCheck().healthy, true)
    assert.equal(index.countMessages('s1'), 2)
    assert.throws(() => index.upsertSession(meta('bad'), [{ ...message(3, 'user', 'bad'), kind: 'tool' as MessageKind }]))
    assert.equal(index.countMessages('bad'), 0)
  })
})

test('Chinese trigram and short-term LIKE search both work', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1'), [message(1, 'user', '今天郑州天气怎么样'), message(2, 'assistant', '公园里有一只猫')])
    assert.equal(index.search('天气').items.length, 1)
    assert.equal(index.search('猫').items[0]?.snippet.includes('猫'), true)
    assert.equal(index.search('不存在').items.length, 0)
  })
})

test('multiple keywords use AND and quoted text uses phrase matching', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1'), [
      message(1, 'assistant', 'alpha beta gamma'),
      message(2, 'assistant', 'alpha only'),
      message(3, 'assistant', 'beta alpha gamma'),
    ])
    assert.equal(index.search('alpha beta').items.length, 2)
    assert.equal(index.search('"alpha beta"').items.length, 1)
    assert.equal(index.search('alpha missing').items.length, 0)
  })
})

test('role, field, time and workspace filters are effective', () => {
  withIndex((index) => {
    const rows = [
      message(10, 'user', 'shared user text'),
      message(20, 'assistant', 'shared assistant text', 'shared private visible reasoning'),
      message(30, 'assistant', 'another answer', 'another reasoning'),
    ]
    index.upsertSession(meta('s1'), rows)
    index.upsertSession(meta('other'), [{ ...message(40, 'user', 'shared other text'), sessionId: 'other' }])
    assert.ok(index.search('shared', { kinds: ['user'] }).items.every((hit) => hit.kind === 'user'))
    assert.equal(index.search('reasoning', { field: 'reasoning' }).items.length, 2)
    assert.equal(index.search('shared', { field: 'reasoning' }).items.length, 1)
    assert.equal(index.search('shared', { cwd: 'D:\\other' }).items.length, 1)
    assert.equal(index.search('shared', { to: rows[0].time }).items.length, 1)
    assert.equal(index.search('shared', { sort: 'relevance' }).items.length, 3)
  })
})

test('child sessions are opt-in and session filter is precise', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1'), [message(1, 'user', 'main unique')])
    index.upsertSession(meta('child', 1700000200000, 'child'), [{ ...message(2, 'assistant', 'child unique'), sessionId: 'child' }])
    assert.equal(index.search('unique').items.length, 1)
    assert.equal(index.search('unique', { includeChildren: true }).items.length, 2)
    assert.equal(index.search('unique', { includeChildren: true, sessionId: 'child' }).items[0]?.sessionId, 'child')
    assert.equal(index.timeline().length, 1)
    assert.equal(index.timeline({ includeChildren: true }).length, 2)
  })
})

test('fork dedupe selects the session with latest real update time', () => {
  withIndex((index) => {
    const shared = message(1, 'user', 'fork shared message')
    index.upsertSession(meta('s1', 1000), [shared])
    index.upsertSession(meta('other', 2000), [{ ...shared, sessionId: 'other' }])
    const result = index.search('fork shared')
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0]?.sessionId, 'other')
  })
})

test('preview returns clean adjacent messages and continuation flags', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1'), [
      message(1, 'user', 'one'), message(2, 'assistant', 'two'), message(3, 'user', 'three'),
      message(4, 'assistant', 'four'), message(5, 'user', 'five'),
    ])
    const page = index.preview('s1', 3, { before: 1, after: 1 })
    assert.ok(page)
    assert.equal(page.focus.seq, 3)
    assert.deepEqual(page.context.map((item) => item.seq), [2, 4])
    assert.equal(page.hasBefore, true)
    assert.equal(page.hasAfter, true)
    assert.ok(page.context.every((item) => item.kind === 'user' || item.kind === 'assistant'))
  })
})

test('pagination, timeline ordering, update and delete stay consistent', () => {
  withIndex((index) => {
    index.upsertSession(meta('s1', 1000), [message(1, 'user', 'repeat one'), message(2, 'assistant', 'repeat two')])
    index.upsertSession(meta('other', 2000), [{ ...message(3, 'user', 'repeat three'), sessionId: 'other' }])
    const first = index.search('repeat', { limit: 2 })
    assert.equal(first.items.length, 2)
    assert.equal(first.nextOffset, 2)
    const second = index.search('repeat', { limit: 2, offset: first.nextOffset ?? 0 })
    assert.equal(second.items.length, 1)
    assert.equal(second.nextOffset, null)
    assert.equal(index.timeline()[0]?.sessionId, 'other')

    index.upsertSession(meta('s1', 3000), [message(1, 'user', 'replacement only')])
    assert.equal(index.countMessages('s1'), 1)
    assert.equal(index.search('repeat one').items.length, 0)
    assert.equal(index.search('replacement').items.length, 1)
    index.deleteSession('s1')
    assert.equal(index.search('replacement').items.length, 0)
  })
})
