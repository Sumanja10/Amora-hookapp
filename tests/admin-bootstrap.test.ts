import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initDb, closeDb, getDb } from '../server/db';
import { applyAdminEmails } from '../server/auth';

describe('ADMIN_EMAILS bootstrap (runs at server startup)', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test'; // forces the in-memory database
    process.env.DATABASE_URL = '';
    await initDb();
  });
  afterAll(async () => { await closeDb(); });

  it('promotes only listed, existing accounts and is case-insensitive', async () => {
    const db = getDb();
    for (const [id, email] of [['a1', 'Boss@Example.com'], ['a2', 'member@example.com']]) {
      await db.query('insert into accounts (id, email, password_hash, profile_id) values ($1,$2,$3,$4)', [id, email, 'x', 'p_' + id]);
    }
    process.env.ADMIN_EMAILS = ' boss@example.com , someone-else@example.com ';
    await applyAdminEmails();

    const roles = Object.fromEntries((await db.query('select id, role from accounts')).rows.map((r: any) => [r.id, r.role]));
    expect(roles).toEqual({ a1: 'admin', a2: 'member' });

    const log = await db.query("select action, outcome from audit_log where action = 'admin.grant'");
    expect(log.rows).toEqual([{ action: 'admin.grant', outcome: 'success' }]);
  });

  it('does nothing when ADMIN_EMAILS is empty', async () => {
    process.env.ADMIN_EMAILS = '';
    await expect(applyAdminEmails()).resolves.toBeUndefined();
  });
});