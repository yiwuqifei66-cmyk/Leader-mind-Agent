import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { openDatabase } from '../src/database.js';
import { WorkbenchStore } from '../src/workbench-store.js';
import { AccountAuth, accountCookie } from '../src/account-auth.js';
import { validatePgTestUrl } from '../src/postgres/migration-cli.js';
import { migrateSqliteToPostgres, verifyMigration } from '../src/postgres/migration.js';
import { createPostgresPilot } from '../src/postgres/pilot-app.js';
import { createApp } from '../src/app.js';

const EXPECTED_HOST = '127.0.0.1';
const EXPECTED_PORT = 56547;
const EXPECTED_DATABASE = 'leader_pg_test';
const PILOT_SCHEMA_RE = /^leader_test_[a-z0-9_]{1,40}$/;

function parseClientConfig(rawUrl: string): pg.ClientConfig {
  const validated = validatePgTestUrl(rawUrl);
  const parsed = new URL(validated);
  assert.ok(parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:');
  assert.equal(parsed.hostname, EXPECTED_HOST);
  assert.equal(parsed.port, String(EXPECTED_PORT));
  assert.equal(parsed.pathname, `/${EXPECTED_DATABASE}`);
  assert.equal(parsed.search, '');
  assert.equal(parsed.hash, '');
  return {
    host: EXPECTED_HOST,
    port: EXPECTED_PORT,
    database: EXPECTED_DATABASE,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: false,
  };
}

test('createPostgresPilot rejects invalid schema names without PG', async () => {
  await assert.rejects(() => createPostgresPilot('public'));
  await assert.rejects(() => createPostgresPilot('leader_test_INVALID!'));
  await assert.rejects(() => createPostgresPilot(''));
});

test(
  'postgres pilot auth and conversation history rehearsal',
  { skip: !process.env.WORKBENCH_PG_TEST_URL },
  async () => {
    const rawUrl = process.env.WORKBENCH_PG_TEST_URL;
    assert.ok(rawUrl);

    const client = new pg.Client(parseClientConfig(rawUrl));
    const source = openDatabase(':memory:');
    const fixture = createApp({ db: source, wikiEnabled: true, wikiMaintenanceEnabled: false });
    const schema = 'leader_test_' + randomUUID().replace(/-/g, '');
    assert.match(schema, PILOT_SCHEMA_RE);

    let clientConnected = false;
    let schemaOwned = false;
    let pilot: Awaited<ReturnType<typeof createPostgresPilot>> | undefined;

    try {
      await client.connect();
      clientConnected = true;

      const store = new WorkbenchStore(source);
      const auth = new AccountAuth(source, '', 'member');

      const userOneName = 'pilot_a_' + randomUUID().slice(0, 8);
      const userOnePass = 'Training PilotPass12!';
      const userTwoName = 'pilot_b_' + randomUUID().slice(0, 8);
      const userTwoPass = 'Training SecondPw123!';

      const reg1 = await auth.register(userOneName, userOnePass, false, undefined, undefined);
      const reg2 = await auth.register(userTwoName, userTwoPass, false, undefined, undefined);
      const session1 = auth.current(reg1.token);
      assert.ok(session1);

      const conversationId = randomUUID();
      const question = '试听退费流程如何核对？';
      store.createConversation(session1.ownerId, conversationId);
      const { submission } = store.submit(
        session1.ownerId,
        conversationId,
        randomUUID(),
        question,
      );
      store.append(submission.runId, '合成片段', 1);

      const report = await migrateSqliteToPostgres(source, client, schema, { apply: true, withSearch: true });
      if (report.applied) {
        schemaOwned = true;
      }
      assert.equal(report.applied, true);

      assert.equal((await verifyMigration(source, client, schema, { withSearch: true })).ok, true);
      assert.equal((await verifyMigration(source, client, schema)).ok, false);
      pilot = await createPostgresPilot(schema);

      // Migrated SQLite session cookie is accepted
      const migratedMe = await pilot.inject({
        method: 'GET',
        url: '/api/auth/me',
        cookies: { [accountCookie]: reg1.token },
      });
      assert.equal(migratedMe.statusCode, 200);
      assert.equal(migratedMe.headers['cache-control'], 'no-store');
      const migratedMeBody = migratedMe.json<{
        authenticationRequired: boolean;
        user: { id: string; username: string; role: string } | null;
      }>();
      assert.equal(migratedMeBody.authenticationRequired, true);
      assert.equal(migratedMeBody.user?.id, reg1.user.id);
      assert.equal(migratedMeBody.user?.username, userOneName);

      // Bad password rejected with 401
      const badLogin = await pilot.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: userOneName, password: 'WrongPass12!' },
      });
      assert.equal(badLogin.statusCode, 401);

      // Cross-site login rejected with 403
      const crossSiteLogin = await pilot.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'sec-fetch-site': 'cross-site' },
        payload: { username: userOneName, password: userOnePass },
      });
      assert.equal(crossSiteLogin.statusCode, 403);
      assert.equal(
        crossSiteLogin.json<{ error: { code: string } }>().error.code,
        'ORIGIN_FORBIDDEN',
      );

      // Unauthenticated history rejected with 401
      const unauthHistory = await pilot.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}`,
      });
      assert.equal(unauthHistory.statusCode, 401);
      assert.equal(
        unauthHistory.json<{ error: { code: string } }>().error.code,
        'AUTH_REQUIRED',
      );

      // Valid new login sets HttpOnly cookie and never leaks token or ownerId
      const loginRes = await pilot.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: userOneName, password: userOnePass },
      });
      assert.equal(loginRes.statusCode, 200);
      const sessionCookie = loginRes.cookies.find((c) => c.name === accountCookie);
      assert.ok(sessionCookie);
      assert.equal(sessionCookie.httpOnly, true);
      assert.equal(loginRes.body.includes(sessionCookie.value), false);
      assert.equal(loginRes.body.includes(session1.ownerId), false);
      const loginBody = loginRes.json<{
        authenticationRequired: boolean;
        user: { id: string; username: string; role: string };
        legacyAvailable: boolean;
      }>();
      assert.equal(loginBody.authenticationRequired, true);
      assert.equal(loginBody.user.id, reg1.user.id);
      assert.equal(loginBody.legacyAvailable, false);
      assert.equal('token' in loginBody, false);
      assert.equal('ownerId' in loginBody, false);

      const authCookies = { [accountCookie]: sessionCookie.value };

      // /api/auth/me returns authenticated user
      const meRes = await pilot.inject({
        method: 'GET',
        url: '/api/auth/me',
        cookies: authCookies,
      });
      assert.equal(meRes.statusCode, 200);
      const meBody = meRes.json<{
        authenticationRequired: boolean;
        user: { id: string; username: string; role: string } | null;
      }>();
      assert.equal(meBody.user?.id, reg1.user.id);
      assert.equal(meBody.user?.username, userOneName);

      // Conversation history matches seeded data
      const historyRes = await pilot.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}`,
        cookies: authCookies,
        headers: { 'x-workbench-account': reg1.user.id },
      });
      assert.equal(historyRes.statusCode, 200);
      assert.equal(historyRes.body.includes(session1.ownerId), false);
      const historyBody = historyRes.json<{
        id: string;
        title: string;
        updatedAt: string;
        exchanges: Array<{
          id: string;
          question: string;
          run: {
            id: string;
            conversationId: string;
            messageId: string;
            status: string;
            sequence: number;
            text: string;
          };
        }>;
      }>();
      assert.equal(historyBody.id, conversationId);
      assert.equal(typeof historyBody.title, 'string');
      assert.ok(historyBody.title.length > 0);
      assert.equal(historyBody.exchanges.length, 1);
      const exchange = historyBody.exchanges[0];
      assert.ok(exchange);
      assert.equal(exchange.id, submission.messageId);
      assert.equal(exchange.question, question);
      assert.equal(exchange.run.id, submission.runId);
      assert.equal(exchange.run.conversationId, conversationId);
      assert.equal(exchange.run.messageId, submission.messageId);
      assert.equal(exchange.run.text, '合成片段');

      // Wrong x-workbench-account header rejected with 401
      const wrongAccountRes = await pilot.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}`,
        cookies: authCookies,
        headers: { 'x-workbench-account': reg2.user.id },
      });
      assert.equal(wrongAccountRes.statusCode, 401);
      assert.equal(
        wrongAccountRes.json<{ error: { code: string } }>().error.code,
        'AUTH_REQUIRED',
      );

      // Second account cannot access first account history even with forged owner query
      const otherUserHistory = await pilot.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}?ownerId=${encodeURIComponent(session1.ownerId)}`,
        cookies: { [accountCookie]: reg2.token },
      });
      assert.equal(otherUserHistory.statusCode, 404);
      assert.equal(
        otherUserHistory.json<{ error: { code: string } }>().error.code,
        'NOT_FOUND',
      );

      const otherCookies = { [accountCookie]: reg2.token };
      const list = await pilot.inject({ method: 'GET', url: '/api/conversations', cookies: authCookies });
      assert.deepEqual(list.json().conversations.map((c: { id: string }) => c.id), [conversationId]);
      const fresh = { id: randomUUID(), temporary: true };
      const create = (cookies: Record<string, string>, temporary: boolean) => pilot!.inject({
        method: 'POST', url: '/api/conversations', cookies, payload: { ...fresh, temporary },
      });
      assert.equal((await create(authCookies, true)).json().id, fresh.id);
      assert.equal((await create(authCookies, true)).json().temporary, true);
      assert.equal((await create(authCookies, false)).statusCode, 409);
      assert.equal((await create(otherCookies, true)).statusCode, 404);
      const search = await pilot.inject({ method: 'GET', url: '/api/knowledge/search?q=example', cookies: authCookies });
      assert.deepEqual(search.json(), { matches: [] });
      const settingsUrl = '/api/memory/settings';
      const changed = await pilot.inject({ method: 'PATCH', url: settingsUrl, cookies: authCookies, payload: { enabled: true } });
      assert.equal(changed.json().enabled, true);
      const otherSettings = await pilot.inject({ method: 'GET', url: settingsUrl, cookies: otherCookies });
      assert.equal(otherSettings.json().enabled, false);
      const memory = await pilot.inject({
        method: 'POST', url: '/api/memory/items', cookies: authCookies, payload: { text: '演练时只展示两条摘要' },
      });
      assert.equal(memory.statusCode, 201);
      const memoryUrl = '/api/memory/items/' + memory.json().id;
      assert.equal((await pilot.inject({ method: 'DELETE', url: memoryUrl, cookies: otherCookies })).statusCode, 404);
      assert.equal((await pilot.inject({ method: 'DELETE', url: memoryUrl, cookies: authCookies })).statusCode, 200);
      assert.equal((await pilot.inject({ method: 'GET', url: '/api/feedback', cookies: authCookies })).statusCode, 200);

      // Logout revokes cookie and subsequent requests fail
      const logoutRes = await pilot.inject({
        method: 'POST',
        url: '/api/auth/logout',
        cookies: authCookies,
      });
      assert.equal(logoutRes.statusCode, 200);
      assert.equal(logoutRes.json<{ user: unknown }>().user, null);

      const postLogoutMe = await pilot.inject({
        method: 'GET',
        url: '/api/auth/me',
        cookies: authCookies,
      });
      assert.equal(postLogoutMe.statusCode, 200);
      assert.equal(postLogoutMe.json<{ user: unknown }>().user, null);

      const postLogoutHistory = await pilot.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}`,
        cookies: authCookies,
      });
      assert.equal(postLogoutHistory.statusCode, 401);
      assert.equal(
        postLogoutHistory.json<{ error: { code: string } }>().error.code,
        'AUTH_REQUIRED',
      );
    } finally {
      if (pilot) {
        await pilot.close().catch(() => {});
      }
      if (schemaOwned && clientConnected) {
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      }
      if (clientConnected) {
        await client.end().catch(() => {});
      }
      await fixture.close();
      if (source.isOpen) source.close();
    }
  },
);
