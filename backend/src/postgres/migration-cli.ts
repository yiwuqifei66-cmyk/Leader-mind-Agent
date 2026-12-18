import { connectionUrl, profile } from './profile.js'
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  MigrationError,
  REQUIRED_PG_DATABASE,
  migrateSqliteToPostgres,
  validateSchemaName,
  verifyMigration,
} from './migration.js';

export interface ParsedCliArgs {
  source: string;
  schema: string;
  apply: boolean;
  verify: boolean;
  withSearch?: boolean;
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown migration error.';

  return raw
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"`]+/gi, '[REDACTED_PG_URL]')
    .replace(/(password|passwd|secret|token|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function validatePgTestUrl(
  rawUrl: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  if (nodeEnv === 'production') {
    throw new MigrationError(
      'PRODUCTION_FORBIDDEN',
      'Migration CLI cannot run when NODE_ENV is production.',
    );
  }

  if (!rawUrl || rawUrl.trim().length === 0) {
    throw new MigrationError(
      'MISSING_PG_URL',
      'Environment variable WORKBENCH_PG_TEST_URL is required.',
    );
  }

  const trimmed = rawUrl.trim();
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new MigrationError(
      'INVALID_PG_URL',
      'WORKBENCH_PG_TEST_URL must not contain query parameters or hash fragments.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MigrationError(
      'INVALID_PG_URL',
      'WORKBENCH_PG_TEST_URL is not a valid URL.',
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new MigrationError(
      'INVALID_PG_URL',
      'WORKBENCH_PG_TEST_URL must use postgresql:// or postgres:// protocol.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new MigrationError(
      'INVALID_PG_URL',
      'WORKBENCH_PG_TEST_URL host must be 127.0.0.1 or localhost.',
    );
  }

  if (parsed.pathname !== `/${REQUIRED_PG_DATABASE}`) {
    throw new MigrationError(
      'INVALID_PG_URL',
      `WORKBENCH_PG_TEST_URL database must be ${REQUIRED_PG_DATABASE}.`,
    );
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new MigrationError(
      'INVALID_PG_URL',
      'WORKBENCH_PG_TEST_URL must not contain query parameters or hash fragments.',
    );
  }

  return trimmed;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let source: string | undefined;
  let schema: string | undefined;
  let apply = false;
  let verify = false;
  let withSearch = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    if (arg === '--source') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new MigrationError('INVALID_ARGS', 'Missing value for --source.');
      }
      source = next;
      i += 1;
      continue;
    }

    if (arg.startsWith('--source=')) {
      const val = arg.slice('--source='.length);
      if (!val) {
        throw new MigrationError('INVALID_ARGS', 'Missing value for --source.');
      }
      source = val;
      continue;
    }

    if (arg === '--schema') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new MigrationError('INVALID_ARGS', 'Missing value for --schema.');
      }
      schema = next;
      i += 1;
      continue;
    }

    if (arg.startsWith('--schema=')) {
      const val = arg.slice('--schema='.length);
      if (!val) {
        throw new MigrationError('INVALID_ARGS', 'Missing value for --schema.');
      }
      schema = val;
      continue;
    }

    if (arg === '--with-search') {
      withSearch = true;
      continue;
    }

    if (arg === '--apply') {
      apply = true;
      continue;
    }

    if (arg === '--verify') {
      verify = true;
      continue;
    }

    throw new MigrationError('INVALID_ARGS', `Unknown or unexpected CLI argument: ${arg}.`);
  }

  if (!source) {
    throw new MigrationError('INVALID_ARGS', 'Explicit --source <file> argument is required.');
  }

  if (!schema) {
    throw new MigrationError('INVALID_ARGS', 'Explicit --schema <name> argument is required.');
  }

  if (apply && verify) {
    throw new MigrationError(
      'INVALID_ARGS',
      'Flags --apply and --verify are mutually exclusive.',
    );
  }

  validateSchemaName(schema);

  return { source, schema, apply, verify, ...(withSearch ? { withSearch } : {}) };
}

function assertReadableSourceFile(sourcePath: string): string {
  const resolved = resolve(sourcePath);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new MigrationError('SOURCE_NOT_FOUND', 'Explicit SQLite source file does not exist or is unreadable.');
  }
  if (!stats.isFile()) {
    throw new MigrationError('INVALID_SOURCE', 'Explicit SQLite source path must be a regular file.');
  }
  return resolved;
}

export async function runMigrationCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  // Validate everything BEFORE opening SQLite or connecting to PostgreSQL
  const parsedArgs = parseCliArgs(argv);
  const pgUrl = validatePgTestUrl(connectionUrl(env), env.NODE_ENV);
  const target = new URL(pgUrl);
  if (target.hostname !== '127.0.0.1' || target.port !== String(profile.port)) {
    throw new MigrationError('INVALID_PG_URL', 'Use the dedicated local PostgreSQL rehearsal service.');
  }
  const sourcePath = assertReadableSourceFile(parsedArgs.source);

  let source: DatabaseSync | undefined;
  let client: pg.Client | undefined;

  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
    client = new pg.Client({ connectionString: pgUrl });
    await client.connect();

    if (parsedArgs.verify) {
      const report = await verifyMigration(source, client, parsedArgs.schema, parsedArgs);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }

    const report = await migrateSqliteToPostgres(source, client, parsedArgs.schema, {
      apply: parsedArgs.apply,
      withSearch: parsedArgs.withSearch === true,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore close error
      }
    }
    if (source) {
      try {
        source.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  runMigrationCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      if (error instanceof MigrationError) {
        process.stderr.write(`[${error.code}] Migration failed.\n`);
      } else {
        const rawCode =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        const safeCode =
          typeof rawCode === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(rawCode)
            ? rawCode
            : null;
        process.stderr.write(
          safeCode ? `Migration failed (${safeCode}).\n` : 'Migration failed.\n',
        );
      }
      process.exitCode = 1;
    });
}
