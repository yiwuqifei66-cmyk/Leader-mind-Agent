import { profile } from './profile.js';
import { localAddress, productionAddress, rehearsalAddress, workbenchHosts } from './address.js';
import { inspectPostgresJobs } from './jobs.js';
import { registerScriptRoutes } from './script-routes.js';
import Fastify, { type FastifyRequest, type InjectOptions } from 'fastify';
import cookie from '@fastify/cookie';
import { registerWorkbenchRoutes, type AppOptions } from '../app.js';
import { registerWikiReviewRoutes } from '../wiki-routes.js';
import { createStaticHosting } from '../static-hosting.js';
import { postgresReader } from '../integration/knowledge.js';
import { createStatelessAcademicAnswerRunner } from '../integration/academic-answer.js';
import { parseGrants, registerAcademicAnswerRoute, registerKnowledgeTools } from '../integration/routes.js';
import { registerRemainingWorkbenchRoutes, workspaceTransaction } from './workbench-routes.js';
import { registerCanonicalRoutes } from './canonical-routes.js';
import { registerDocumentRoutes } from './document-routes.js';
import { executeLocalRun } from './local-run.js';
import { registerRunEvents } from './run-events.js';
import { registerAttachments } from './attachments.js';
import { ModelCatalog } from '../model-catalog.js';
import type { SubmitResult } from './workbench.js';
import type { AttachmentMediaType } from '../contracts.js';
import { openPostgresRehearsal } from './connection.js';
import { registrationInfo } from '../account-access.js';
import { registerSecurityRoutes } from '../account-security-routes.js';
import { credentialTransport } from '../credential-transport.js';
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

export type PostgresAppOptions = Pick<AppOptions, 'wikiEnabled' | 'wikiReviewerIds' | 'staticDir'> & {
  autoReview?: boolean;
  reviewModel?: AppOptions['model'];
  models?: AppOptions['models'];
  webSearch?: AppOptions['webSearch'];
  teamKnowledge?: AppOptions['teamKnowledge'];
};

export async function createPostgresPilot(schema: string, options: PostgresAppOptions = {}) {
  const store = await openPostgresRehearsal(schema, options.reviewModel, options.teamKnowledge);
  const { auth: accounts, workbench, personal } = store;
  let releaseLease: (() => void) | undefined;
  async function requireAccount(request: FastifyRequest) {
    const session = await accounts.current(request.cookies[accountCookie]);
    const expected = request.headers['x-workbench-account'];
    if (!session || (expected !== undefined && expected !== session.user.id)) {
      throw new RequestError(401, 'AUTH_REQUIRED', '请先登录当前账号。');
    }
    return session;
  }
  async function requireOwner(request: FastifyRequest) {
    return (await requireAccount(request)).ownerId;
  }
  try {
    const transport = credentialTransport(process.env.WORKBENCH_STORAGE === 'postgres-production');
    const app = Fastify({ logger: false, trustProxy: transport.trustProxy });
    await app.register(cookie);

    const address = profile.production ? productionAddress(process.env)
      : profile.local ? localAddress(process.env) : rehearsalAddress(process.env);
    const configuredHosts = (process.env.WORKBENCH_ALLOWED_HOSTS ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(item => /^[a-z0-9.-]+(?::\d{1,5})?$/iu.test(item));
    const allowedHosts = profile.production
      ? new Set(['jiaowu.luisclaw.cloud', '127.0.0.1:3001', ...configuredHosts])
      : workbenchHosts(address.port, process.env);
    const pending = new Set<Promise<void>>();
    const active = new Map<string, { owner: string; conversationId: string; controller: AbortController }>();
    app.addHook('onClose', async () => {
      await Promise.allSettled([...pending]);
      releaseLease?.();
      await store.close();
    });

    app.addHook('onSend', async (_request, reply, payload) => {
      reply.header('cache-control', 'no-store');
      return payload;
    });

    app.addHook('onRequest', async (request) => {
      transport.requireSecure(request);
      if (request.raw.socket.localPort === address.port && !allowedHosts.has(request.headers.host ?? '')) {
        throw new RequestError(403, 'ORIGIN_FORBIDDEN', '请通过本机工作台地址访问。');
      }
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
      if (error instanceof WorkbenchError && (error.code === 'NOT_FOUND' || error.code === 'EXPIRED')) {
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
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
      if (/^(?:08|57P0[123]|53300|ECONN|ETIMEDOUT|EPIPE)/.test(code)) {
        return reply.code(503).send({ error: { code: 'STORAGE_UNAVAILABLE', message: '数据库暂不可用，请稍后重试。' } });
      }
      return reply.code(500).send({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      });
    });

    registerSecurityRoutes(app, accounts, requireAccount);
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
        ...registrationInfo(accounts.registration),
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
        ...registrationInfo(accounts.registration),
        legacyAvailable,
      };
    });

    async function verifiedRun(owner: string, id: string, history = false) {
      const run = await workbench.ownedRun(owner, id);
      const retired = new Set<string>();
      if (run.answer) {
        for (const citation of run.answer.citations) {
          const display = await store.evidence.displayReference(owner, run.id, citation, history);
          if (!display.isCurrent) retired.add(citation.documentId);
        }
        if (retired.size) {
          run.answer.notices = ['本次历史回答引用了已换版的待核样例，仅供回看。办理前请重新核实。', ...(run.answer.notices ?? [])];
        }
      }
      if (run.answer?.usedMemories) {
        const valid = [];
        for (const item of run.answer.usedMemories) {
          if (await personal.stillCurrent(owner, item)) valid.push(item);
        }
        run.answer.usedMemories = valid.length ? valid : undefined;
      }
      return store.knowledge.visibleRun(owner, run, retired);
    }

    async function visibleHistory(owner: string, history: ConversationHistory) {
      const exchanges: Conversation['exchanges'] = [];
      for (const item of history.items) {
        if (!item.latestRun) {
          throw new RequestError(500, 'INTERNAL_ERROR', 'Incomplete conversation history');
        }
        const run = {
          id: item.latestRun.id,
          conversationId: history.conversation.id,
          messageId: item.messageId,
          status: item.latestRun.status,
          sequence: item.latestRun.sequence,
          text: item.latestRun.text,
        };
        const attachment = item.attachment && item.attachmentSize !== null
          ? { attachmentId: item.attachment.id, name: item.attachment.name,
              size: Number(item.attachmentSize), mediaType: item.attachment.mediaType as AttachmentMediaType }
          : undefined;
        try {
          exchanges.push({
            ...(attachment ? { attachment } : {}),
            id: item.messageId,
            question: item.question,
            run: item.latestRun.answer || run.status === 'failed' ? await verifiedRun(owner, run.id, true) : {
              ...run,
              modelId: item.latestRun.modelId,
              trace: item.latestRun.trace,
              thinking: item.latestRun.thinking,
              thinkingSequence: item.latestRun.thinkingSequence,
            },
          });
        } catch (error) {
          if (!(error instanceof RequestError && [404, 409].includes(error.statusCode))) throw error;
          exchanges.push({ id: item.messageId, question: item.question,
            run: { ...run, text: '原引用已失效或不可用，请重新核实。' } });
        }
      }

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
    const local = options.models ?? new ModelCatalog();
    registerWorkbenchRoutes(app, {
      health: async () => {
        try {
          await store.pool.query(`SELECT 1 FROM "${schema}".sessions LIMIT 1`);
          return true;
        } catch { return false; }
      },
      owner: requireOwner,
      models: () => ({ ...local.describe(), webSearchAvailable: Boolean(options.webSearch) }),
      list: owner => workbench.listConversations(owner),
      create: async (owner, id, temporary) => {
        await workbench.ensureConversation(owner, id, temporary);
        const conversation = await visibleHistory(owner, await workbench.history(owner, id));
        if (!conversation.temporary && !conversation.exchanges.length) await store.memoryJobs.enqueueRecent(owner, id);
        return conversation;
      },
      history: async (owner, id) => visibleHistory(owner, await workbench.history(owner, id)),
      memory: personal,
      jobs: store.memoryJobs,
      upload: (owner, name, bytes) => {
        if (typeof name !== 'string' || !Buffer.isBuffer(bytes)) throw new RequestError(400, 'INVALID_INPUT', '请选择有效文件。');
        return personal.upload(owner, name, bytes);
      },
      removeUpload: (owner, id) => personal.removeUpload(owner, id),
    });
    registerAttachments(app, workbench, requireOwner);
    registerScriptRoutes(app, store, schema, requireAccount, local.resolve().client);
    registerRemainingWorkbenchRoutes(app, store, schema, requireAccount, (owner, id) => {
      for (const run of active.values()) {
        if (run.owner === owner && run.conversationId === id) {
          run.controller.abort(new RequestError(404, 'CONVERSATION_DELETED', '对话已删除。'));
        }
      }
    });
    registerRunEvents(app, requireOwner, verifiedRun);

    function scheduleLocal(owner: string, submission: SubmitResult) {
      const { runId, messageId } = submission;
      if (!submission.deduplicated) {
        const controller = new AbortController();
        active.set(runId, { owner, conversationId: submission.conversationId, controller });
        const task = executeLocalRun(store, owner, submission, local, wikiEnabled, options.webSearch, controller.signal);
        pending.add(task);
        void task.catch(() => console.warn('演练回答状态未能保存，请检查数据库连接。'))
          .finally(() => { pending.delete(task); active.delete(runId); });
      }
      return { runId, messageId };
    }
    app.post<{ Params: { id: string } }>('/api/runs/:id/retry', async (request, reply) => {
      const owner = await requireOwner(request);
      const submission = await store.retry(owner, request.params.id);
      return reply.code(202).send(scheduleLocal(owner, submission));
    });
    app.post<{ Params: { id: string } }>('/api/conversations/:id/messages', async (request, reply) => {
      const owner = await requireOwner(request);
      const body = isRecord(request.body) ? request.body : {};
      const requestId = inputText(body.requestId, 36);
      const webSearch = optionalFlag(body.webSearch) ?? false;
      if (!UUID_RE.test(requestId) || !UUID_RE.test(request.params.id) || (webSearch && !options.webSearch)) {
        throw new RequestError(400, 'INVALID_INPUT', '请检查联网设置、对话和发送编号。');
      }
      const model = local.resolve(body.modelId === undefined ? undefined : inputText(body.modelId, 120));
      const attachment = body.attachmentId === undefined ? undefined : inputText(body.attachmentId, 36).toLowerCase();
      if (attachment && !UUID_RE.test(attachment)) throw new RequestError(400, 'INVALID_INPUT', '附件编号无效。');
      const empty = body.question === undefined || (typeof body.question === 'string' &&
        body.question.length <= 6000 && !body.question.trim());
      const question = attachment && empty ? '' : inputText(body.question, 6000);
      const submission = await workbench.submit(owner, request.params.id.toLowerCase(),
        requestId.toLowerCase(), question, attachment, model.id, webSearch, model.client?.supportsImage === true);
      return reply.code(202).send(scheduleLocal(owner, submission));
    });
    app.get<{ Params: { id: string } }>('/api/runs/:id', async request => {
      return verifiedRun(await requireOwner(request), request.params.id);
    });
    const canonical = registerCanonicalRoutes(app, store.pool, schema, requireAccount);
    app.get<{ Params: { id: string } }>('/api/knowledge/:id/preview', async request => {
      const owner = await requireOwner(request);
      const query = isRecord(request.query) ? request.query : {};
      const key = { documentId: inputText(request.params.id, 200), version: inputText(query.version, 200),
        passageId: inputText(query.passageId, 200) };
      const runId = await workbench.latestPublishedRun(owner, key);
      const { passage: preview, isCurrent } = await store.evidence.displayReference(owner, runId, key, true);
      const linked = !isCurrent || preview.visibility === 'personal' || preview.category === 'leader_script'
        ? undefined : await canonical.preview(key.documentId, preview.section);
      return {
        ...preview,
        isCurrent,
        scope: preview.scope ?? { campus: { kind: 'unknown' }, format: 'unknown' },
        ...(linked ? { canonical: linked } : {}),
      };
    });
    app.get('/api/feedback', async request => ({
      items: await workbench.listFeedback(await requireOwner(request)),
    }));
    registerDocumentRoutes(app, store.pool, schema, requireOwner, store, requireAccount, canonical.search);
    const integrationGrants = parseGrants(process.env.WORKBENCH_KNOWLEDGE_GRANTS);
    const wikiEnabled = options.wikiEnabled ?? process.env.WORKBENCH_WIKI_ENABLED === 'true';
    registerKnowledgeTools(app, postgresReader(workspaceTransaction(store, schema)), integrationGrants);
    registerAcademicAnswerRoute(app, integrationGrants, createStatelessAcademicAnswerRunner({
      store,
      schema,
      models: local,
      wikiEnabled,
      webSearch: options.webSearch,
    }));
    const autoReview = wikiEnabled && (options.autoReview ?? process.env.WORKBENCH_WIKI_AUTO_REVIEW === 'true');
    const reviewers = new Set(options.wikiReviewerIds ?? (process.env.WORKBENCH_WIKI_REVIEWER_IDS ?? '')
      .split(',').map(id => id.trim()).filter(Boolean));
    registerWikiReviewRoutes(app, wikiEnabled ? {
      reviewers,
      model: options.reviewModel,
      accountId: async request => (await requireAccount(request)).user.id,
      dashboard: () => store.wiki.dashboard(),
      drafts: (write, action) => store.wiki.drafts(write, action),
      history: id => store.wiki.history(id),
      withdraw: (id, version, actor) => store.wiki.withdraw(id, version, actor),
      retry: autoReview ? () => store.wiki.run(true) : undefined,
    } : undefined);
    const hosting = createStaticHosting(options.staticDir);
    app.setNotFoundHandler((request, reply) => {
      if (hosting?.serve(request, reply)) return;
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '找不到这条记录。' } });
    });
    if (profile.local || profile.production) {
      // A session-level lock prevents a second server from interrupting a live run.
      const lease = await store.pool.connect();
      try {
        const { rows } = await lease.query('SELECT pg_try_advisory_lock(hashtextextended($1, 1)) AS acquired', [schema]);
        if (!rows[0]?.acquired) throw new Error('工作库已有服务在运行。');
        await inspectPostgresJobs(lease, schema, { apply: true, writersPaused: true });
      } catch (error) {
        lease.release(true);
        throw error;
      }
      lease.on('error', () => { void app.close(); });
      releaseLease = () => lease.release(true);
    }
    app.addHook('onListen', async () => { await store.memoryJobs.recover(); });
    if (autoReview) await store.watchImports();
    await app.ready();

    return {
      listen: (expected: { host: string; port: number }) => {
        if (address.host !== expected.host || address.port !== expected.port) {
          throw new Error('Invalid rehearsal address');
        }
        return app.listen({ host: address.host, port: address.port });
      },
      inject: (options: InjectOptions) => app.inject(options),
      close: () => app.close(),
    };
  } catch (error) {
    releaseLease?.();
    await store.close().catch(() => {});
    throw error;
  }
}
