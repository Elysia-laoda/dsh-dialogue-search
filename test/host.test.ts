import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { isAutomatedReviewSession, listDiskSessionIds, listSessionIds } from '../src/index.js'

test('listSessionIds reads snapshot headers and alternate id fields', async () => {
  const ids = await listSessionIds({
    listSnapshots: async () => [
      { header: { id: 'one' }, revision: '1' },
      { header: { sessionId: 'two' }, revision: '2' },
      { header: {}, id: 'three', revision: '3' },
      { header: {}, sessionId: 'four', revision: '4' },
    ],
  })
  assert.deepEqual(ids, ['one', 'two', 'three', 'four'])
})

test('listSessionIds falls back to headers when snapshots are empty', async () => {
  const ids = await listSessionIds({
    listSnapshots: async () => [],
    list: async () => [{ id: 'one' }, { sessionId: 'two' }],
  })
  assert.deepEqual(ids, ['one', 'two'])
})

test('listSessionIds falls back after a recoverable snapshot failure and deduplicates', async () => {
  const ids = await listSessionIds({
    listSnapshots: async () => { throw new Error('snapshot projection not ready') },
    list: async () => [{ id: 'one' }, { id: 'one' }],
  })
  assert.deepEqual(ids, ['one'])
})

test('disk fallback reads real session headers and ignores trash', () => {
  const root = mkdtempSync(join(tmpdir(), 'dgs-host-'))
  try {
    const id = '60033641-5d69-4d20-8cf3-52b7b9b5cb3e'
    const session = join(root, '--D-project--', `slug-${id}`)
    mkdirSync(session, { recursive: true })
    writeFileSync(join(session, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify({ type: 'session', id, cwd: 'D:\\project' }) + '\n'))
    const otherId = '70033641-5d69-4d20-8cf3-52b7b9b5cb3e'
    const other = join(root, '--D-project--', otherId)
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'session.v4.jsonl.zst'), 'not a frame; uuid suffix still works')
    const trash = join(root, '.trash', '--D-project--', '80033641-5d69-4d20-8cf3-52b7b9b5cb3e')
    mkdirSync(trash, { recursive: true })
    writeFileSync(join(trash, 'session.v4.jsonl.zstd'), 'ignored')
    assert.deepEqual(listDiskSessionIds(root), [id, otherId].sort())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('automated Mnemon review sessions never enter the conversation index', async () => {
  const ids = await listSessionIds({
    listSnapshots: async () => [
      { header: { id: 'mnemon-review-v1-60033641-5d69-4d20-8cf3-52b7b9b5cb3e' }, revision: '1' },
      { header: { id: 'real-user-session' }, revision: '2' },
    ],
  })
  assert.deepEqual(ids, ['real-user-session'])
  assert.equal(isAutomatedReviewSession('ordinary-id', 'Mnemon · Idle review'), true)
  assert.equal(isAutomatedReviewSession('ordinary-id', 'Mnemon idle checkpoint review'), true)
  assert.equal(isAutomatedReviewSession('ordinary-id', '[dsh-mnemon:delegated review] Bounded context'), true)
  assert.equal(isAutomatedReviewSession('ordinary-id', '记忆插件评审讨论'), false)
  assert.equal(isAutomatedReviewSession('ordinary-id', '普通用户对话'), false)
})
