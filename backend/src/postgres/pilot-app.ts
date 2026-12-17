import Fastify, { type FastifyRequest, type InjectOptions } from 'fastify';
import cookie from '@fastify/cookie';
import { openPostgresRehearsal } from './connection.js';
import { accountCookie, accountSessionSeconds, legacyCookie } from '../account-auth.js';
import { RequestError, type Conversation } from '../contracts.js';
import { WorkbenchError, type ConversationHistory } from './workbench.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function inputText(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new RequestError(400, 'INVALID_INPUT', '输入内容无效。');
  }
  return value.trim();
}

function optionalFlag(value: unknown) {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new RequestError(400, 'INVALID_INPUT', '设置须为布尔值。');
}

function cookieBaseOptions(protocol: string) {
  return {
    path: '/api',
    sameSite: 'strict' as const,
    httpOnly: true,
    secure: protocol === 'https',
  };
}

function toPublicUser(user: { id: string; username: string; role: string }) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
  };
}

export async function createPostgresPilot(schema: string) {
  const store = await openPostgresRehearsal(schema);
  const { auth: accounts, workbench, personal } = store;
  async function requireOwner(request: FastifyRequest) {
    const session = await accounts.current(request.cookies[accountCookie]);
    const expected = request.headers['x-workbench-account'];
    if (!session || (expected !== undefined && expected !== session.user.id)) {
      throw new RequestError(401, 'AUTH_REQUIRED', '请先登录当前账号。');
    }
    return session.ownerId;
  }
  try {
    const app = Fastify({ logger: false });
    await app.register(cookie);

    app.addHook('onClose', async () => {
      await store.close();
    });

    app.addHook('onSend', async (_request, reply, payload) => {
      reply.header('cache-control', 'no-store');
      return payload;
    });

    app.addHook('onRequest', async (request) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return;
      }
      const secFetchSite = singleHeader(request.headers['sec-fetch-site']);
      if (secFetchSite?.toLowerCase() === 'cross-site') {
        throw new RequestError(403, 'ORIGIN_FORBIDDEN', 'Cross-site request rejected');
      }
      const rawOrigin = request.headers.origin;
      if (rawOrigin !== undefined) {
        const origin = singleHeader(rawOrigin);
        const host = singleHeader(request.headers.host);
        if (!origin || !host) {
          throw new RequestError(403, 'ORIGIN_FORBIDDEN', 'Origin mismatch');
        }
        let providedOrigin: string;
        let expectedOrigin: string;
        try {
          providedOrigin = new URL(origin).origin;
          expectedOrigin = new URL(`${request.protocol}://${host}`).origin;
        } catch {
          throw new RequestError(403, 'ORIGIN_FORBIDDEN', 'Origin mismatch');
        }
        if (providedOrigin.toLowerCase() !== expectedOrigin.toLowerCase()) {
          throw new RequestError(403, 'ORIGIN_FORBIDDEN', 'Origin mismatch');
        }
      }
    });

    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof RequestError) {
        return reply.code(error.statusCode).send({
          error: {
            code: error.code,
            message: error.message,
          },
        });
      }
      if (error instanceof WorkbenchError && error.code === 'NOT_FOUND') {
        return reply.code(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Resource not found',
          },
        });
      }
      if (error instanceof WorkbenchError && error.code === 'CONFLICT') {
        return reply.code(409).send({ error: { code: 'REQUEST_CONFLICT', message: '请求与已有记录冲突。' } });
      }
      if (isRecord(error) && error.statusCode === 400) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Invalid request body',
          },
        });
      }
      return reply.code(500).send({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      });
    });

    app.post('/api/auth/login', async (request, reply) => {
      accounts.limit('login:' + request.ip, 12);
      if (
        !isRecord(request.body) ||
        typeof request.body.username !== 'string' ||
        typeof request.body.password !== 'string'
      ) {
        throw new RequestError(400, 'INVALID_REQUEST', 'Username and password are required');
      }

      const { user, token } = await accounts.login(
        request.body.username,
        request.body.password,
        request.cookies[accountCookie],
      );

      reply.setCookie(accountCookie, token, {
        ...cookieBaseOptions(request.protocol),
        maxAge: accountSessionSeconds,
      });

      return {
        authenticationRequired: true,
        user: toPublicUser(user),
        legacyAvailable: false,
      };
    });

    app.get('/api/auth/me', async (request) => {
      const session = await accounts.current(request.cookies[accountCookie]);
      const legacyAvailable =
        !session && Boolean(await accounts.legacyOwner(request.cookies[legacyCookie]));
      return {
        authenticationRequired: true,
        user: session ? toPublicUser(session.user) : null,
        legacyAvailable,
      };
    });

    app.post('/api/auth/logout', async (request, reply) => {
      await accounts.revoke(request.cookies[accountCookie]);
      reply.clearCookie(accountCookie, cookieBaseOptions(request.protocol));
      const legacyAvailable = Boolean(await accounts.legacyOwner(request.cookies[legacyCookie]));
      return {
        authenticationRequired: true,
        user: null,
        legacyAvailable,
      };
    });

    function visibleHistory(history: ConversationHistory) {
      const exchanges = history.items.map((item) => {
        if (!item.latestRun) {
          throw new RequestError(500, 'INTERNAL_ERROR', 'Incomplete conversation history');
        }
        return {
          id: item.messageId,
          question: item.question,
          run: {
            id: item.latestRun.id,
            conversationId: history.conversation.id,
            messageId: item.messageId,
            status: item.latestRun.status,
            sequence: item.latestRun.sequence,
            text: item.latestRun.text,
          },
        };
      });

      // Pilot intentionally omits optional answer, attachments, thinking, and errors
      // because production reference visibility is not yet integrated.
      const conversation: Conversation = {
        id: history.conversation.id,
        title: history.conversation.title,
        updatedAt: history.conversation.updatedAt,
        ...(history.conversation.temporary ? { temporary: true } : {}),
        exchanges,
      };

      return conversation;
    }

    app.post('/api/workbench/session', async request => {
      await requireOwner(request);
      return { ok: true };
    });
    app.get('/api/conversations', async request => ({
      conversations: await workbench.listConversations(await requireOwner(request)),
    }));
    app.post('/api/conversations', async request => {
      const owner = await requireOwner(request);
      const body = isRecord(request.body) ? request.body : {};
      const id = inputText(body.id, 36).toLowerCase();
      if (!UUID_RE.test(id)) throw new RequestError(400, 'INVALID_INPUT', '对话编号无效。');
      await workbench.ensureConversation(owner, id, optionalFlag(body.temporary));
      return visibleHistory(await workbench.history(owner, id));
    });
    app.get<{ Params: { id: string } }>('/api/conversations/:id', async request => {
      const owner = await requireOwner(request);
      if (!UUID_RE.test(request.params.id)) throw new RequestError(404, 'NOT_FOUND', '找不到对话。');
      return visibleHistory(await workbench.history(owner, request.params.id.toLowerCase()));
    });
    app.get('/api/feedback', async request => ({
      items: await workbench.listFeedback(await requireOwner(request)),
    }));
    app.get('/api/knowledge/search', async request => {
      const owner = await requireOwner(request);
      const query = isRecord(request.query) ? request.query : {};
      if (query.scope !== undefined && query.scope !== 'all') {
        throw new RequestError(400, 'INVALID_INPUT', '本次演练仅支持综合检索。');
      }
      const { passages } = await store.search(owner, inputText(query.q, 500));
      return { matches: passages };
    });
    app.get('/api/memory/settings', async request => personal.settings(await requireOwner(request)));
    app.patch('/api/memory/settings', async request => {
      const owner = await requireOwner(request);
      const body = isRecord(request.body) ? request.body : {};
      const enabled = optionalFlag(body.enabled);
      const autoExtract = optionalFlag(body.autoExtract);
      if (enabled === undefined && autoExtract === undefined) {
        throw new RequestError(400, 'INVALID_INPUT', '请选择要修改的设置。');
      }
      return personal.updateSettings(owner, {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(autoExtract !== undefined ? { autoExtract } : {}),
      });
    });
    app.get('/api/memory/items', async request => personal.list(await requireOwner(request)));
    app.post('/api/memory/items', async (request, reply) => {
      const owner = await requireOwner(request);
      const body = isRecord(request.body) ? request.body : {};
      const kind = body.kind ?? 'preference';
      if (kind !== 'preference' && kind !== 'fact') throw new RequestError(400, 'INVALID_INPUT', '记忆类型无效。');
      const item = await personal.remember(owner, {
        kind, scope: body.scope === undefined ? '通用' : inputText(body.scope, 120),
        text: inputText(body.text, 600),
      });
      return reply.code(201).send(item);
    });
    app.delete<{ Params: { id: string } }>('/api/memory/items/:id', async request =>
      personal.remove(await requireOwner(request), request.params.id));

    await app.ready();

    return {
      inject: (options: InjectOptions) => app.inject(options),
      close: () => app.close(),
    };
  } catch (error) {
    await store.close().catch(() => {});
    throw error;
  }
}
