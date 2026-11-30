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

function validImage(data: Buffer, type: AttachmentMediaType): boolean {
  if (type === 'image/png') {
    return data.length >= 45 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      && data.toString('ascii', 12, 16) === 'IHDR' && data.toString('ascii', data.length - 8, data.length - 4) === 'IEND'
  }
  if (type === 'image/jpeg') return data.length > 4 && data[0] === 255 && data[1] === 216
    && data[2] === 255 && data[data.length - 2] === 255 && data[data.length - 1] === 217
  return data.length >= 20 && data.toString('ascii', 0, 4) === 'RIFF'
    && data.readUInt32LE(4) + 8 === data.length && data.toString('ascii', 8, 12) === 'WEBP'
    && ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('ascii', 12, 16))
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
