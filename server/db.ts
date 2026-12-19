/**
 * Database access for TEKA's auth, sessions and audit tables.
 *
 *  - DATABASE_URL set          -> real PostgreSQL (Supabase "Session pooler" string works)
 *  - no DATABASE_URL, dev/test -> in-memory PGlite (a real Postgres in WASM, nothing persists)
 *  - no DATABASE_URL, production -> startup fails on purpose
 */
import dns from 'node:dns';
import net from 'node:net';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
  close(): Promise<void>;
}

let db: Db | null = null;

export function getDb(): Db {
  if (!db) throw new Error('Database has not been initialised');
  return db;
}

const MIGRATIONS: string[] = [
  `create table if not exists accounts (
     id            text primary key,
     email         text,
     password_hash text,
     profile_id    text not null unique,
     role          text not null default 'member'
                   check (role in ('member','creator','moderator','admin')),
     phone         text,
     supabase_user_id text,
     created_at    timestamptz not null default now(),
     disabled_at   timestamptz
   )`,
  // Accounts from Google or phone sign-in have no local password and may have no email.
  `alter table accounts alter column email drop not null`,
  `alter table accounts alter column password_hash drop not null`,
  `alter table accounts add column if not exists phone text`,
  `alter table accounts add column if not exists supabase_user_id text`,
  `create unique index if not exists accounts_email_lower_idx on accounts (lower(email))`,
  `create unique index if not exists accounts_supabase_user_idx on accounts (supabase_user_id) where supabase_user_id is not null`,
  `create unique index if not exists accounts_phone_idx on accounts (phone) where phone is not null`,
  `create table if not exists sessions (
     token_hash   text primary key,
     account_id   text not null references accounts(id) on delete cascade,
     created_at   timestamptz not null default now(),
     expires_at   timestamptz not null,
     last_seen_at timestamptz not null default now()
   )`,
  `create index if not exists sessions_account_idx on sessions (account_id)`,
  `create index if not exists sessions_expires_idx on sessions (expires_at)`,
  `create table if not exists audit_log (
     id               bigserial primary key,
     at               timestamptz not null default now(),
     actor_account_id text,
     action           text not null,
     target           text,
     outcome          text not null,
     meta             jsonb
   )`,
];

export async function initDb(): Promise<Db> {
  if (db) return db;
  const url = process.env.DATABASE_URL;
  const env = process.env.NODE_ENV;

  if (url && env !== 'test') {
    const { Pool } = await import('pg');
    // Some networks (IPv6/NAT64 mobile and home ISPs) stall on IPv6 addresses. Prefer IPv4 and
    // skip the happy-eyeballs race, matching: --dns-result-order=ipv4first --no-network-family-autoselection
    dns.setDefaultResultOrder('ipv4first');
    net.setDefaultAutoSelectFamily(false);
    const ssl = process.env.DATABASE_SSL === 'disable'
      ? false
      : { rejectUnauthorized: process.env.DATABASE_SSL_VERIFY === 'true' };
    const pool = new Pool({ connectionString: url, ssl, max: 10, connectionTimeoutMillis: 10000 });
    pool.on('error', err => console.error('[db] idle client error:', err.message));
    db = {
      query: async (sql, params) => {
        const r = await pool.query(sql, params as any[]);
        return { rows: r.rows, rowCount: r.rowCount ?? 0 };
      },
      close: () => pool.end(),
    };
    console.log('[db] Connected to PostgreSQL via DATABASE_URL');
  } else if (env === 'production') {
    throw new Error('DATABASE_URL is required when NODE_ENV=production');
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite();
    db = {
      query: async (sql, params) => {
        const r = await lite.query(sql, params as any[]);
        return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
      },
      close: () => lite.close(),
    };
    console.warn(
      env === 'test'
        ? '[db] Using in-memory PGlite (test mode)'
        : '[db] DATABASE_URL not set - using in-memory PGlite. Accounts are lost on restart.',
    );
  }

  for (const sql of MIGRATIONS) await db.query(sql);
  return db;
}

export async function closeDb(): Promise<void> {
  if (db) {
    await db.close();
    db = null;
  }
}