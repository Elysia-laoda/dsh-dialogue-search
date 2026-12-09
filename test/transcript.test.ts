import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSession, foldTitle, makeSnippet, parseSearchTerms, reasoningOf, textOf } from '../src/transcript.js'

const user = (seq: number, text: string, sourceKind = 'user') => ({
  type: 'user/message', seq, time: 1000 + seq,
  data: { role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] },
})
const assistant = (seq: number, content: unknown[], sourceKind?: string) => ({
  type: 'assistant/message', seq, time: 1000 + seq,
  data: { message: { role: 'assistant', source: sourceKind ? { kind: sourceKind } : undefined, content } },
})

test('foldSession keeps only genuine user and assistant dialogue', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 4 } },
    user(2, '请分析这个问题'),
    user(3, '这是面板注入', 'plugin'),
    user(4, '这是技能调用', 'skill-invocation'),
    assistant(5, [{ type: 'reasoning', text: '先梳理约束' }, { type: 'text', text: '可以，先看约束。' }]),
    { type: 'tool/call', seq: 6, time: 1006, data: { name: 'read', arguments: '{"path":"x"}' } },
    { type: 'tool/result', seq: 7, time: 1007, data: { message: { content: [{ type: 'text', text: 'secret tool output' }] } } },
    { type: 'compaction/summary', seq: 8, time: 1008, data: { summary: [{ type: 'text', text: '压缩摘要' }] } },
    assistant(9, [{ type: 'text', text: '插件生成内容' }], 'plugin'),
    user(10, '下一条真实消息'),
  ]
  const result = foldSession('s1', events)
  assert.equal(result.messages.length, 3)
  assert.deepEqual(result.messages.map((message) => message.seq), [2, 5, 10])
  assert.equal(result.messages[0].turn, 4)
  assert.equal(result.messages[1].textMain, '可以，先看约束。')
  assert.equal(result.messages[1].textReasoning, '先梳理约束')
  assert.equal(result.stats.reasoningCount, 1)
  assert.ok(!JSON.stringify(result.messages).includes('注入'))
  assert.ok(!JSON.stringify(result.messages).includes('tool output'))
  assert.ok(!JSON.stringify(result.messages).includes('压缩摘要'))
})

test('replacement checkpoints and tool-only assistant messages are dropped', () => {
  const result = foldSession('s1', [
    { ...user(1, '被压缩的用户消息'), surfaceOp: { op: 'replace', start: 0, end: 2 } },
    assistant(2, [{ type: 'tool_use', name: 'read', input: {} }]),
    assistant(3, []),
  ])
  assert.equal(result.messages.length, 0)
})

test('legacy real user messages require an explicit user role when source is absent', () => {
  const result = foldSession('s1', [
    { type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: '旧日志消息' }] } },
    { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: '来源不明' }] } },
  ])
  assert.deepEqual(result.messages.map((message) => message.textMain), ['旧日志消息'])
})

test('content extraction separates main text from visible reasoning', () => {
  const content = [
    { type: 'text', text: '正文一' }, { type: 'thinking', thinking: '思考一' },
    { type: 'analysis', content: '思考二' }, { type: 'image', url: 'not indexed' },
  ]
  assert.equal(textOf(content), '正文一')
  assert.equal(reasoningOf(content), '思考一\n思考二')
})

test('title folding is latest-wins', () => {
  assert.equal(foldTitle([
    { type: 'session/title', data: { title: '旧标题' } },
    { type: 'session/title', data: { title: '新标题' } },
  ]), '新标题')
})

test('query parser supports AND terms, phrases and deduplication', () => {
  assert.deepEqual(parseSearchTerms('alpha "beta gamma" alpha 中文'), ['alpha', 'beta gamma', '中文'])
  assert.ok(parseSearchTerms('a b c d e f g h i j k l m n').length <= 12)
  assert.match(makeSnippet('前面的内容'.repeat(20) + '命中词' + '后面的内容'.repeat(20), '命中词'), /命中词/)
})
