import type { FastifyInstance, FastifyRequest } from 'fastify'
import { imageLimit, validateAttachment } from '../attachment.js'
import { RequestError } from '../contracts.js'
import { WorkbenchError, type PostgresWorkbench } from './workbench.js'

const validId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

function conversationId(id: string) {
  if (!validId.test(id)) throw new RequestError(404, 'NOT_FOUND', '找不到对话。')
  return id.toLowerCase()
}

export function registerAttachments(
  app: FastifyInstance,
  workbench: PostgresWorkbench,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  if (!app.hasContentTypeParser('application/octet-stream')) {
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  }
  app.post<{ Params: { id: string }; Querystring: { fileName?: string } }>('/api/conversations/:id/attachments', {
    bodyLimit: imageLimit,
    errorHandler(error, _request, reply) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 413 && !(error instanceof RequestError)) {
        return reply.code(413).send({ error: { code: 'ATTACHMENT_TOO_LARGE', message: '图片不能超过 8 MiB。' } })
      }
      throw error
    },
  }, async (request, reply) => {
    const owner = await requireOwner(request)
    const id = conversationId(request.params.id)
    const file = validateAttachment(request.query.fileName, request.body)
    return reply.code(201).send(await workbench.saveAttachment(owner, id, file.name, file.mediaType, file.bytes))
  })
  app.get<{ Params: { id: string; attachmentId: string } }>(
    '/api/conversations/:id/attachments/:attachmentId', async (request, reply) => {
      const owner = await requireOwner(request)
      const id = conversationId(request.params.id)
      const attachmentId = request.params.attachmentId
      if (!validId.test(attachmentId)) throw new RequestError(400, 'INVALID_INPUT', '附件编号无效。')
      try {
        const file = await workbench.download(owner, attachmentId.toLowerCase(), id)
        const type = ['image/png', 'image/jpeg', 'image/webp'].includes(file.mediaType)
          ? file.mediaType : 'text/plain; charset=utf-8'
        return reply.header('X-Content-Type-Options', 'nosniff').type(type).send(file.bytes)
      } catch (error) {
        if (error instanceof WorkbenchError && error.code === 'EXPIRED') {
          throw new RequestError(404, 'NOT_FOUND', '找不到附件。')
        }
        throw error
      }
    },
  )
}
