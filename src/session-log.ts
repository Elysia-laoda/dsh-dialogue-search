/** DSH 会话日志的连续 zstd frame 读取（只读，无持久化服务依赖）。 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50

function u24le(buffer: Buffer, offset: number): number {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
}

/** 返回从 offset 开始的完整 frame 字节数。 */
export function zstdFrameLength(buffer: Buffer, offset = 0): number {
  if (offset < 0 || offset + 7 > buffer.length) throw new Error('truncated zstd frame header')
  const magic = buffer.readUInt32LE(offset)
  if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC) {
    const size = buffer.readUInt32LE(offset + 4)
    const length = 8 + size
    if (offset + length > buffer.length) throw new Error('truncated skippable zstd frame')
    return length
  }
  if (magic !== ZSTD_MAGIC) throw new Error('invalid zstd frame magic')
  let cursor = offset + 4
  const descriptor = buffer[cursor++]
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  if (!singleSegment) cursor++ // Window descriptor
  cursor += [0, 1, 2, 4][dictionaryFlag]
  cursor += contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : contentSizeFlag === 1 ? 2 : contentSizeFlag === 2 ? 4 : 8
  if (cursor + 3 > buffer.length) throw new Error('truncated zstd frame header')

  let last = false
  while (!last) {
    if (cursor + 3 > buffer.length) throw new Error('truncated zstd block header')
    const header = u24le(buffer, cursor)
    cursor += 3
    last = (header & 1) === 1
    const type = (header >>> 1) & 0x03
    const size = header >>> 3
    if (type === 3) throw new Error('reserved zstd block type')
    cursor += type === 1 ? 1 : size // raw/compressed: size bytes; RLE: one byte
    if (cursor > buffer.length) throw new Error('truncated zstd block')
  }
  if (checksum) cursor += 4
  if (cursor > buffer.length) throw new Error('truncated zstd checksum')
  return cursor - offset
}

export function decompressZstdFrames(buffer: Buffer): string {
  const chunks: string[] = []
  let offset = 0
  while (offset < buffer.length) {
    const length = zstdFrameLength(buffer, offset)
    const magic = buffer.readUInt32LE(offset)
    if ((magic & SKIPPABLE_MAGIC_MASK) !== SKIPPABLE_MAGIC) {
      chunks.push(zstdDecompressSync(buffer.subarray(offset, offset + length)).toString('utf8'))
    }
    offset += length
  }
  return chunks.join('')
}

export function readSessionEvents(file: string): unknown[] {
  const raw = readFileSync(file)
  const text = /\.(?:zstd|zst)$/i.test(file) ? decompressZstdFrames(raw) : raw.toString('utf8')
  const events: unknown[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    events.push(JSON.parse(line))
  }
  return events
}
