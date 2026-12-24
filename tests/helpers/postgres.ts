import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MIGRATIONS = join(__dirname, '../../supabase/migrations');

/** Just enough of Supabase's own schemas for the migrations to run. */
const SUPABASE_STUBS = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE EXTENSION pgcrypto;
  CREATE SCHEMA auth; CREATE SCHEMA storage; CREATE SCHEMA extensions;
  CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, phone TEXT, raw_user_meta_data JSONB DEFAULT '{}');
  CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$ SELECT NULL::UUID $$;
  CREATE FUNCTION auth.role() RETURNS TEXT LANGUAGE sql STABLE AS $$ SELECT NULL::TEXT $$;
  CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN, file_size_limit BIGINT, allowed_mime_types TEXT[]);
  CREATE TABLE storage.objects (id UUID, bucket_id TEXT, name TEXT, owner UUID);
  CREATE FUNCTION storage.foldername(name TEXT) RETURNS TEXT[] LANGUAGE sql AS $$ SELECT string_to_array(name, '/') $$;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`;

function findBinDir() {
  const candidates = [
    process.env.PG_BIN,
    ...(process.env.PATH || '').split(':'),
    ...[17, 16, 15].flatMap((v) => [
      `/usr/local/opt/postgresql@${v}/bin`,
      `/opt/homebrew/opt/postgresql@${v}/bin`,
      `/usr/lib/postgresql/${v}/bin`,
    ]),
  ];
  return candidates.find((dir) => dir && existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'psql')));
}

export type TestDatabase = {
  /** Runs SQL in one transaction and returns its output. */
  sql(text: string): string;
  /** Rows of a query, as objects. */
  rows<T = Record<string, unknown>>(query: string): T[];
  /** Runs SQL in its own process, for concurrency tests. */
  background(text: string): Promise<void>;
  stop(): void;
};

/** A throwaway Postgres with every migration applied, or null when Postgres is not installed. */
export function startTestDatabase(): TestDatabase | null {
  const bin = findBinDir();
  if (!bin) return null;

  const dir = mkdtempSync(join(tmpdir(), 'bv-pg-'));
  const env = { ...process.env, PGHOST: dir, PGUSER: 'postgres', PGDATABASE: 'postgres', LC_ALL: 'C' };
  const args = ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-1', '-f', '-'];
  const sql = (text: string) =>
    execFileSync(join(bin, 'psql'), args, { env, input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const stop = () => {
    try {
      execFileSync(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { env, stdio: 'ignore' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'], { env, stdio: 'ignore' });
  // Socket only: nothing listens on the network.
  execFileSync(
    join(bin, 'pg_ctl'),
    ['-D', join(dir, 'data'), '-w', '-l', join(dir, 'log'), '-o', `-k ${dir} -c listen_addresses='' -c fsync=off`, 'start'],
    { env, stdio: 'ignore' }
  );

  try {
    sql(SUPABASE_STUBS);
    for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
      try {
        sql(readFileSync(join(MIGRATIONS, file), 'utf8'));
      } catch (error) {
        throw new Error(`Migration ${file} failed: ${(error as { stderr?: string }).stderr}`);
      }
    }
  } catch (error) {
    stop();
    throw error;
  }

  return {
    sql,
    rows: <T>(query: string) =>
      JSON.parse(sql(`SELECT COALESCE(json_agg(t), '[]') FROM (${query}) t;`)) as T[],
    background: (text) =>
      new Promise((resolve, reject) => {
        const child = spawn(join(bin, 'psql'), args, { env, stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
        child.stdin.end(text);
      }),
    stop,
  };
}
