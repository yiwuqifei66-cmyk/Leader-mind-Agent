import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Run } from '../contracts.js'

// The database sequence is authoritative, including writes from a different worker.
// Reconnection sends a fresh snapshot and never schedules a second answer.
export function registerRunEvents(
  app: FastifyInstance,
  ownerOf: (request: FastifyRequest) => Promise<string>,
  verifiedRun: (owner: string, id: string) => Promise<Run>,
) {
  const streams = new Set<() => void>()
  let closing = false
  app.addHook('preClose', async () => {
    closing = true
    for (const close of streams) close()
  })

  app.get<{ Params: { id: string } }>('/api/runs/:id/events', async (request, reply) => {
    const owner = await ownerOf(request)
    let previous = await verifiedRun(owner, request.params.id)
    if (closing) return reply.code(503).send()
    const output = reply.hijack().raw
    output.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    })
    let timer: NodeJS.Timeout | undefined
    let closed = false
    let lastWrite = Date.now()
    function close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      streams.delete(close)
      if (!output.writableEnded && !output.destroyed) output.end()
    }
    function write(event: string, value: Pick<Run, 'text' | 'sequence'>) {
      lastWrite = Date.now()
      if (!output.write(`id: ${value.sequence}\nevent: ${event}\ndata: ${JSON.stringify(value)}\n\n`)) close()
    }
    async function poll() {
      try {
        if (closed || await ownerOf(request) !== owner) return close()
        const next = await verifiedRun(owner, request.params.id)
        if (closed) return
        if (next.status !== 'running') {
          write(next.status === 'completed' ? 'final' : 'failed', next)
          return close()
        }
        if (next.thinkingSequence !== previous.thinkingSequence || next.trace?.length !== previous.trace?.length) {
          write('snapshot', next)
          previous = next
        } else if (next.sequence !== previous.sequence) {
          if (next.sequence === previous.sequence + 1 && next.text.startsWith(previous.text)) {
            write('delta', { sequence: next.sequence, text: next.text.slice(previous.text.length) })
          } else {
            write('snapshot', next)
          }
          previous = next
        } else if (Date.now() - lastWrite >= 15000) {
          if (!output.write(': keep-alive\n\n')) return close()
          lastWrite = Date.now()
        }
        if (!closed) timer = setTimeout(poll, 250)
      } catch {
        close()
      }
    }
    streams.add(close)
    output.once('close', close)
    output.once('error', close)
    write('snapshot', previous)
    if (previous.status !== 'running') return close()
    if (!closed) timer = setTimeout(poll, 250)
  })
}
