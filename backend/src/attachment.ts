import { RequestError } from './contracts.js'
import type { AttachmentMediaType } from './contracts.js'

export const imageLimit = 8 * 1024 * 1024
const textLimit = 256 * 1024
const mediaTypes: Readonly<Record<string, AttachmentMediaType | undefined>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', md: 'text/markdown', txt: 'text/plain',
}

function invalid(message: string): never {
  throw new RequestError(400, 'INVALID_ATTACHMENT', message)
}

export function decodeAttachmentText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/gu, '\n')
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

function validPng(data: Buffer): boolean {
  if (data.length < 45 || !data.subarray(0, 8).equals(pngSignature)
    || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR'
    || !data.readUInt32BE(16) || !data.readUInt32BE(20)) return false

  let hasImageData = false
  for (let offset = 33; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset)
    const chunk = data.toString('latin1', offset + 4, offset + 8)
    offset += size + 12
    if (offset > data.length) return false
    if (chunk === 'IDAT' && size > 0) hasImageData = true
    if (chunk === 'IEND') return hasImageData && size === 0 && offset === data.length
  }
  return false
}

function validJpeg(data: Buffer): boolean {
  const end = data.length - 2
  if (end < 8 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(end) !== 0xffd9) return false

  for (let offset = 2; offset + 4 <= end;) {
    if (data[offset++] !== 0xff) return false
    while (data[offset] === 0xff && offset < end) offset += 1
    const marker = data[offset++]
    if (marker === 0x01) continue
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || offset + 2 > end) return false
    const size = data.readUInt16BE(offset)
    if (size < 2 || offset + size > end) return false
    offset += size
    if (marker === 0xda) return size >= 6 && offset < end
  }
  return false
}

function validWebp(data: Buffer): boolean {
  if (data.length < 20 || data.toString('latin1', 0, 4) !== 'RIFF'
    || data.readUInt32LE(4) + 8 !== data.length || data.toString('latin1', 8, 12) !== 'WEBP') return false

  let hasImageData = false
  let offset = 12
  for (; offset + 8 <= data.length;) {
    const chunk = data.toString('latin1', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    if (offset === 12 && !['VP8 ', 'VP8L', 'VP8X'].includes(chunk)) return false
    if (chunk === 'VP8X' && size !== 10) return false
    if ((chunk === 'VP8 ' && size > 10) || (chunk === 'VP8L' && size > 5) || (chunk === 'ANMF' && size > 24)) {
      hasImageData = true
    }
    offset += 8 + size + (size % 2)
  }
  return hasImageData && offset === data.length
}

function validImage(data: Buffer, type: AttachmentMediaType): boolean {
  if (type === 'image/png') return validPng(data)
  if (type === 'image/jpeg') return validJpeg(data)
  return validWebp(data)
}

export function validateAttachment(name: unknown, bytes: unknown): { name: string; mediaType: AttachmentMediaType; bytes: Buffer } {
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\x00-\x1f\x7f/\\]/u.test(name)) {
    invalid('文件名无效，请重新选择附件。')
  }
  const extension = name.trim().toLowerCase().match(/\.([a-z]+)$/u)?.[1]
  const mediaType = extension && Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension] : undefined
  if (!mediaType || !Buffer.isBuffer(bytes) || !bytes.length) invalid('请选择 PNG、JPEG、WebP、Markdown 或 TXT 文件。')
  if (mediaType.startsWith('image/')) {
    if (bytes.length > imageLimit) throw new RequestError(413, 'ATTACHMENT_TOO_LARGE', '图片不能超过 8 MiB。')
    if (!validImage(bytes, mediaType)) invalid('图片内容与格式不符或文件不完整，请换一张图片。')
  } else {
    if (bytes.length > textLimit) throw new RequestError(413, 'ATTACHMENT_TOO_LARGE', 'Markdown 和 TXT 文件不能超过 256 KiB。')
    try {
      const text = decodeAttachmentText(bytes)
      if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new Error()
    } catch {
      invalid('文件为空或无法读取，请保存为 UTF-8 文本后重传。')
    }
  }
  return { name: name.trim(), mediaType, bytes }
}
