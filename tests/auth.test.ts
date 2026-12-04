import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, Client, signedUpClient, uniqueEmail, ADMIN_EMAIL, PASSWORD, type TestServer } from './helpers';

describe('authentication and sessions', () => {
  let s: TestServer;
  beforeAll(async () => { s = await startServer(); });
  afterAll(async () => { await s.stop(); });

  it('SEC-002: anonymous requests get 401 on /current and on private routes', async () => {
    const c = new Client(s.url);
    expect((await c.get('/api/auth/current')).status).toBe(401);
    expect((await c.get('/api/me/profile')).status).toBe(401);
    expect((await c.get('/api/matches')).status).toBe(401);
  });

  it('health stays public', async () => {
    expect((await new Client(s.url).get('/api/health')).status).toBe(200);
  });

  it('signup creates an account, logs in, and sets a hardened cookie', async () => {
    const { client, res, email } = await signedUpClient(s.url);
    expect(res.status).toBe(201);
    const cookie = res.setCookie.join(' ');
    expect(cookie).toMatch(/teka_sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const me = await client.get('/api/auth/current');
    expect(me.status).toBe(200);
    expect(me.data.user.email).toBe(email);
    expect(me.data.account.role).toBe('member');
  });

  it('never exposes password material', async () => {
    const { client, res } = await signedUpClient(s.url);
    const blob = JSON.stringify(res.data) + JSON.stringify((await client.get('/api/auth/current')).data);
    expect(blob).not.toMatch(/password|argon2|hash/i);
  });

  it('rejects weak passwords, bad emails and underage signups', async () => {
    const c = new Client(s.url);
    expect((await c.post('/api/auth/signup', { email: uniqueEmail(), password: 'short', displayName: 'A', age: 25 })).status).toBe(400);
    expect((await c.post('/api/auth/signup', { email: 'not-an-email', password: PASSWORD, displayName: 'A', age: 25 })).status).toBe(400);
    expect((await c.post('/api/auth/signup', { email: uniqueEmail(), password: PASSWORD, displayName: 'A', age: 17 })).status).toBe(400);
  });

  it('rejects a duplicate email (case-insensitive)', async () => {
    const { email } = await signedUpClient(s.url);
    const c = new Client(s.url);
    const dup = await c.post('/api/auth/signup', { email: email.toUpperCase(), password: PASSWORD, displayName: 'B', age: 30 });
    expect(dup.status).toBe(409);
  });

  it('login: wrong password and unknown email give the same generic 401', async () => {
    const { email } = await signedUpClient(s.url);
    const c = new Client(s.url);
    const wrong = await c.post('/api/auth/login', { email, password: 'not-the-password' });
    const unknown = await c.post('/api/auth/login', { email: uniqueEmail('nobody'), password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.data).toEqual(unknown.data);
  });

  it('login issues a NEW session token each time (no session fixation)', async () => {
    const { client, email } = await signedUpClient(s.url);
    const before = client.cookie;
    const r = await client.post('/api/auth/login', { email, password: PASSWORD });
    expect(r.status).toBe(200);
    expect(client.cookie).not.toBe(before);
    // the old token must no longer work
    const old = new Client(s.url);
    old.cookie = before;
    expect((await old.get('/api/auth/current')).status).toBe(401);
    expect((await client.get('/api/auth/current')).status).toBe(200);
  });

  it('logout invalidates the server-side session', async () => {
    const { client } = await signedUpClient(s.url);
    const stolen = new Client(s.url);
    stolen.cookie = client.cookie;
    expect((await client.post('/api/auth/logout')).status).toBe(200);
    expect((await stolen.get('/api/auth/current')).status).toBe(401);
  });

  it('SEC-001: the old switch and creator-login shortcuts are gone', async () => {
    const { client } = await signedUpClient(s.url);
    expect((await client.post('/api/auth/switch', { profileId: 'usr_julian' })).status).toBe(404);
    expect((await client.post('/api/auth/creator-login', { email: 'dennistarus10@gmail.com' })).status).toBe(404);
  });

  it('SEC-002: concurrent users keep independent identities', async () => {
    const a = await signedUpClient(s.url, { displayName: 'Alice Concurrent' });
    const b = await signedUpClient(s.url, { displayName: 'Bob Concurrent' });
    const calls = await Promise.all(
      Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? a.client : b.client).get('/api/me/profile')),
    );
    calls.forEach((r, i) => {
      expect(r.status).toBe(200);
      expect(r.data.displayName).toBe(i % 2 === 0 ? 'Alice Concurrent' : 'Bob Concurrent');
    });
  });

  it('signup cannot self-assign verification or admin through the request body', async () => {
    const { client, res } = await signedUpClient(s.url, { verifiedAdult: true, role: 'admin', isCreator: true, accountType: 'creator' });
    expect(res.data.user.verifiedAdult).toBe(false);
    expect(res.data.account.role).toBe('member');
    expect((await client.get('/api/admin/stats')).status).toBe(403);
  });

  it('SEC-003: ordinary members and creators cannot reach admin endpoints', async () => {
    const { client } = await signedUpClient(s.url);
    expect((await client.get('/api/admin/stats')).status).toBe(403);
    // becoming a creator through the normal product flow must not grant admin
    const up = await client.post('/api/profile/update-account-type', { accountType: 'creator' });
    expect(up.status).toBe(200);
    expect((await client.get('/api/auth/current')).data.user.isCreator).toBe(true);
    expect((await client.get('/api/admin/stats')).status).toBe(403);
  });

  it('SEC-003: the ADMIN_EMAILS account can use admin endpoints', async () => {
    const { client, res } = await signedUpClient(s.url, { email: ADMIN_EMAIL });
    expect(res.data.account.role).toBe('admin');
    expect((await client.get('/api/admin/stats')).status).toBe(200);
  });

  it('deleting an account ends its session and frees nothing for others', async () => {
    const { client } = await signedUpClient(s.url);
    expect((await client.post('/api/me/delete-account')).status).toBe(200);
    expect((await client.get('/api/auth/current')).status).toBe(401);
  });

  it('allows same-origin browser requests even when APP_URL is a placeholder', async () => {
    const host = new URL(s.url).host;
    const res = await fetch(`${s.url}/api/auth/signup`, {
      method: 'POST',
      headers: { origin: `http://${host}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: uniqueEmail(), password: PASSWORD, displayName: 'Same Origin', age: 25 }),
    });
    expect(res.status).toBe(201);
  });

  it('blocks cross-site state-changing requests', async () => {
    const { client } = await signedUpClient(s.url);
    const res = await fetch(`${s.url}/api/me/delete-account`, {
      method: 'POST',
      headers: { cookie: client.cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(403);
    expect((await client.get('/api/auth/current')).status).toBe(200);
  });

  it('malformed JSON returns a clean 400 with no stack trace', async () => {
    const res = await fetch(`${s.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/at .*\.(ts|js):\d+/);
  });
});