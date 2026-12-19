import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startServer, Client, type TestServer } from './helpers';

const USERS: Record<string, unknown> = {
  'google-token': { id: 'supa-google-1', email: 'newgoogle@example.com', phone: '', user_metadata: { full_name: 'Google User' } },
  // Same email, new Supabase identity (an identity deleted and created again).
  'google-token-relinked': { id: 'supa-google-1b', email: 'newgoogle@example.com', phone: '', user_metadata: { full_name: 'Google User' } },
  'google-token-old': { id: 'supa-old', email: 'relink@example.com', phone: '', user_metadata: { full_name: 'Old' } },
  'google-token-other': { id: 'supa-other', email: 'relink@example.com', phone: '', user_metadata: { full_name: 'Other' } },
  'phone-token': { id: 'supa-phone-1', email: '', phone: '+254712345678', user_metadata: {} },
};

const deletedUsers: string[] = [];
const deleteAuthHeaders: Array<{ apikey?: string; authorization?: string }> = [];
// Admin identities that still exist in the fake Supabase project.
const adminUsers = new Set(['supa-old', 'supa-google-1b']);

async function startFakeSupabase(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/auth/v1/admin/users/')) {
      const id = decodeURIComponent(req.url.slice('/auth/v1/admin/users/'.length));
      if (req.method === 'DELETE') {
        deletedUsers.push(id);
        adminUsers.delete(id);
        deleteAuthHeaders.push({ apikey: String(req.headers.apikey || ''), authorization: String(req.headers.authorization || '') });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
      }
      if (req.method === 'GET') {
        res.writeHead(adminUsers.has(id) ? 200 : 404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(adminUsers.has(id) ? { id } : { message: 'User not found' }));
      }
    }
    if (req.url === '/auth/v1/user') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const user = USERS[token];
      if (!user || req.headers.apikey !== 'public-anon-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ message: 'invalid token' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(user));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe('supabase auth: google and phone sign-in', () => {
  let s: TestServer;
  let fake: { url: string; server: Server };

  beforeAll(async () => {
    fake = await startFakeSupabase();
    s = await startServer({
      SUPABASE_URL: fake.url,
      SUPABASE_ANON_KEY: 'public-anon-key',
      SUPABASE_SERVICE_ROLE_KEY: 'server-secret-key',
    });
  });
  afterAll(async () => {
    await s.stop();
    await new Promise<void>(resolve => fake.server.close(() => resolve()));
  });

  it('exposes the public auth config without a session', async () => {
    const r = await new Client(s.url).get('/api/auth/config');
    expect(r.status).toBe(200);
    expect(r.data.enabled).toBe(true);
    expect(r.data.supabaseUrl).toBe(fake.url);
  });

  it('rejects an invalid Supabase token', async () => {
    const r = await new Client(s.url).post('/api/auth/supabase', { accessToken: 'not-a-real-token' });
    expect(r.status).toBe(401);
  });

  it('asks first-time Google users to complete a profile, then creates the account and session', async () => {
    const c = new Client(s.url);
    const first = await c.post('/api/auth/supabase', { accessToken: 'google-token' });
    expect(first.status).toBe(428);
    expect(first.data.code).toBe('profile_required');
    expect(first.data.suggestedName).toBe('Google User');

    const created = await c.post('/api/auth/supabase', {
      accessToken: 'google-token',
      displayName: 'Google User',
      age: 24,
      university: 'University of Nairobi',
    });
    expect(created.status).toBe(200);
    expect(created.setCookie.join(' ')).toMatch(/teka_sid=/);
    expect(created.data.user.email).toBe('newgoogle@example.com');
    expect(created.data.user.verifiedAdult).toBe(false);
    expect(created.data.account.role).toBe('member');
    const profileId = created.data.user.id;

    const me = await c.get('/api/auth/current');
    expect(me.status).toBe(200);
    expect(me.data.user.id).toBe(profileId);

    // A second sign-in with the same Google identity uses the same account.
    const again = await new Client(s.url).post('/api/auth/supabase', { accessToken: 'google-token' });
    expect(again.status).toBe(200);
    expect(again.data.user.id).toBe(profileId);
  });

  it('relinks an account whose stored Supabase user id no longer exists, but refuses a live conflict', async () => {
    // Old identity signs in and links the account.
    const first = await new Client(s.url).post('/api/auth/supabase', { accessToken: 'google-token-old', displayName: 'Relink User', age: 25 });
    expect(first.status).toBe(200);
    const profileId = first.data.user.id;

    // The old identity still exists in Supabase: a different identity with the same email is refused.
    const conflict = await new Client(s.url).post('/api/auth/supabase', { accessToken: 'google-token-other' });
    expect(conflict.status).toBe(409);

    // A token for an old identity that is gone from Supabase relinks the same local account.
    adminUsers.delete('supa-old');
    const relinked = await new Client(s.url).post('/api/auth/supabase', { accessToken: 'google-token-other' });
    expect(relinked.status).toBe(200);
    expect(relinked.data.user.id).toBe(profileId);
  });

  it('creates an account for a phone-only identity and rejects underage profile data', async () => {
    const c = new Client(s.url);
    const underage = await c.post('/api/auth/supabase', { accessToken: 'phone-token', displayName: 'Phone User', age: 16 });
    expect(underage.status).toBe(400);

    const created = await c.post('/api/auth/supabase', { accessToken: 'phone-token', displayName: 'Phone User', age: 22 });
    expect(created.status).toBe(200);
    expect(created.data.account.email).toBeNull();
    expect(created.data.user.displayName).toBe('Phone User');
    expect((await c.get('/api/auth/current')).status).toBe(200);
  });

  it('deleting a social account also deletes the Supabase identity so the same email can sign up again', async () => {
    const c = new Client(s.url);
    const created = await c.post('/api/auth/supabase', { accessToken: 'google-token', displayName: 'Google User', age: 24 });
    expect(created.status).toBe(200);
    const oldProfileId = created.data.user.id;

    deletedUsers.length = 0;
    deleteAuthHeaders.length = 0;
    expect((await c.post('/api/me/delete-account')).status).toBe(200);
    expect(deletedUsers).toEqual(['supa-google-1']);
    expect(deleteAuthHeaders[0].apikey).toBe('server-secret-key');
    expect(deleteAuthHeaders[0].authorization).toBe('Bearer server-secret-key');
    expect((await c.get('/api/auth/current')).status).toBe(401);

    // The identity is gone from Supabase, so the email signs up again as a new account.
    const again = new Client(s.url);
    const needProfile = await again.post('/api/auth/supabase', { accessToken: 'google-token' });
    expect(needProfile.status).toBe(428);
    const recreated = await again.post('/api/auth/supabase', { accessToken: 'google-token', displayName: 'Google User', age: 24 });
    expect(recreated.status).toBe(200);
    expect(recreated.data.user.id).not.toBe(oldProfileId);
  });
});

describe('supabase auth: not configured', () => {
  let s: TestServer;
  beforeAll(async () => { s = await startServer(); });
  afterAll(async () => { await s.stop(); });

  it('reports disabled and refuses token sign-in with 503', async () => {
    const c = new Client(s.url);
    const cfg = await c.get('/api/auth/config');
    expect(cfg.status).toBe(200);
    expect(cfg.data.enabled).toBe(false);
    expect((await c.post('/api/auth/supabase', { accessToken: 'anything' })).status).toBe(503);
  });
});

describe('supabase auth: account deletion without a service role key', () => {
  let s: TestServer;
  let fake: { url: string; server: Server };
  beforeAll(async () => {
    fake = await startFakeSupabase();
    s = await startServer({ SUPABASE_URL: fake.url, SUPABASE_ANON_KEY: 'public-anon-key', SUPABASE_SERVICE_ROLE_KEY: '' });
  });
  afterAll(async () => {
    await s.stop();
    await new Promise<void>(resolve => fake.server.close(() => resolve()));
  });

  it('refuses with 503 and keeps the local account and session', async () => {
    const c = new Client(s.url);
    expect((await c.post('/api/auth/supabase', { accessToken: 'phone-token', displayName: 'Phone User', age: 22 })).status).toBe(200);
    expect((await c.post('/api/me/delete-account')).status).toBe(503);
    expect((await c.get('/api/auth/current')).status).toBe(200);
  });
});
