import Fastify, { type InjectOptions } from 'fastify';
import cookie from '@fastify/cookie';
import pg from 'pg';
import { accountCookie, accountSessionSeconds, legacyCookie } from '../account-auth.js';
import { RequestError, type Conversation } from '../contracts.js';
import { PostgresAccountAuth } from './auth.js';
import { validatePgTestUrl } from './migration-cli.js';
import { PostgresWorkbench, WorkbenchError } from './workbench.js';

const EXPECTED_HOST = '127.0.0.1';
const EXPECTED_PORT = 56547;
const EXPECTED_DATABASE = 'leader_pg_test';
const PILOT_SCHEMA_RE = /^leader_test_[a-z0-9_]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parsePilotPoolConfig(rawUrl: string | undefined): pg.PoolConfig {
  if (!rawUrl) {
    throw new Error('WORKBENCH_PG_TEST_URL is required');
  }
  const validated = validatePgTestUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(validated);
  } catch {
    throw new Error('Invalid postgres pilot connection URL');
  }
  if (
    (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') ||
    parsed.hostname !== EXPECTED_HOST ||
    parsed.port !== String(EXPECTED_PORT) ||
    parsed.pathname !== `/${EXPECTED_DATABASE}` ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Postgres pilot URL must target 127.0.0.1:56547/leader_pg_test');
  }
  return {
    host: EXPECTED_HOST,
    port: EXPECTED_PORT,
    database: EXPECTED_DATABASE,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: false,
  };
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
  if (!PILOT_SCHEMA_RE.test(schema)) {
    throw new Error('Invalid postgres pilot schema name');
  }

  const poolConfig = parsePilotPoolConfig(process.env.WORKBENCH_PG_TEST_URL);
  const pool = new pg.Pool(poolConfig);
  let poolClosed = false;
  const closePool = async () => {
    if (!poolClosed) {
      poolClosed = true;
      await pool.end();
    }
  };

  try {
    const verification = await pool.query<{
      db: string | null;
      port: number | string | null;
      addr: string | null;
      schema_exists: boolean;
    }>(
      `SELECT current_database() AS db,
              inet_server_port() AS port,
              host(inet_server_addr()) AS addr,
              EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS schema_exists`,
      [schema],
    );

    const row = verification.rows[0];
    if (
      !row ||
      row.db !== EXPECTED_DATABASE ||
      Number(row.port) !== EXPECTED_PORT ||
      row.addr !== EXPECTED_HOST ||
      !row.schema_exists
    ) {
      throw new Error('Postgres pilot database or schema verification failed');
    }

    const accounts = await PostgresAccountAuth.create(pool, schema, '', 'member');
    const workbench = new PostgresWorkbench(pool, schema);

    const app = Fastify({ logger: false });
    await app.register(cookie);

    app.addHook('onClose', async () => {
      await closePool();
    });

    app.addHook('onSend', async (_request, reply, payload) => {
      reply.header('cache-control', 'no-store');
      return payload;
    });

    app.addHook('onRequest', async (request) => {
      if (request.method !== 'POST') {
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

    app.get<{ Params: { id: string } }>('/api/conversations/:id', async (request) => {
      const session = await accounts.current(request.cookies[accountCookie]);
      if (!session) {
        throw new RequestError(401, 'AUTH_REQUIRED', 'Authentication required');
      }

      const rawAccountHeader = request.headers['x-workbench-account'];
      if (rawAccountHeader !== undefined) {
        const accountHeader = singleHeader(rawAccountHeader);
        if (accountHeader !== session.user.id) {
          throw new RequestError(401, 'AUTH_REQUIRED', 'Account mismatch');
        }
      }

      const conversationId = request.params.id;
      if (!UUID_RE.test(conversationId)) {
        throw new RequestError(404, 'NOT_FOUND', 'Conversation not found');
      }

      const history = await workbench.history(session.ownerId, conversationId);
      if (history.conversation.ownerId !== session.ownerId) {
        throw new RequestError(404, 'NOT_FOUND', 'Conversation not found');
      }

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
    });

    await app.ready();

    return {
      inject: (options: InjectOptions) => app.inject(options),
      close: () => app.close(),
    };
  } catch (error) {
    await closePool().catch(() => {});
    throw error;
  }
}
