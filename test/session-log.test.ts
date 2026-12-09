import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { decompressZstdFrames, readSessionEvents, zstdFrameLength } from '../src/session-log.js'

test('continuous zstd frames and skippable frames are read in order', () => {
  const one = zstdCompressSync('one\n')
  const two = zstdCompressSync('two\n')
  const skip = Buffer.alloc(12)
  skip.writeUInt32LE(0x184d2a50, 0)
  skip.writeUInt32LE(4, 4)
  skip.write('skip', 8)
  const joined = Buffer.concat([one, skip, two])
  assert.equal(zstdFrameLength(joined, 0), one.length)
  assert.equal(zstdFrameLength(joined, one.length), skip.length)
  assert.equal(decompressZstdFrames(joined), 'one\ntwo\n')
})

test('readSessionEvents parses all JSONL events from disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'dgs-zstd-'))
  try {
    const file = join(root, 'session.v4.jsonl.zstd')
    const frames = Buffer.concat([
      zstdCompressSync(JSON.stringify({ type: 'session', id: 's1' }) + '\n'),
      zstdCompressSync(JSON.stringify({ type: 'user/message', seq: 1 }) + '\n'),
      zstdCompressSync(JSON.stringify({ type: 'assistant/message', seq: 2 }) + '\n'),
    ])
    writeFileSync(file, frames)
    const events = readSessionEvents(file) as Array<{ type: string }>
    assert.deepEqual(events.map((event) => event.type), ['session', 'user/message', 'assistant/message'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('truncated frames fail explicitly instead of returning partial data', () => {
  const compressed = zstdCompressSync('content')
  assert.throws(() => decompressZstdFrames(compressed.subarray(0, compressed.length - 1)))
})
