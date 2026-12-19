import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, signedUpClient, ADMIN_EMAIL, type TestServer } from './helpers';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const FORBIDDEN = [
  'email', 'dateOfBirth', 'userId', 'privacySettings', 'creatorEarnings', 'isSuspended',
  'suspensionReason', 'ageVerificationStatus', 'creatorVerificationStatus', 'accountType',
  'campusLat', 'campusLng',
];

describe('what members can see about each other, and what they can touch', () => {
  let s: TestServer;
  beforeAll(async () => { s = await startServer(); });
  afterAll(async () => { await s.stop(); });

  /** Two members who have liked each other, plus an unrelated third member. */
  async function trio() {
    const a = await signedUpClient(s.url, { displayName: 'Member A' });
    const b = await signedUpClient(s.url, { displayName: 'Member B' });
    const c = await signedUpClient(s.url, { displayName: 'Member C' });
    await a.client.post(`/api/profiles/${b.profileId}/like`);
    const m = await b.client.post(`/api/profiles/${a.profileId}/like`);
    return { a, b, c, matchId: m.data.match.id as string };
  }

  it('SEC-004: discovery never exposes private profile fields', async () => {
    const { c } = await trio();
    const r = await c.client.get('/api/discovery/profiles');
    expect(r.status).toBe(200);
    expect(r.data.length).toBeGreaterThanOrEqual(2);
    for (const p of r.data) {
      for (const f of FORBIDDEN) expect(p, `${f} leaked on ${p.displayName}`).not.toHaveProperty(f);
    }
  });

  it('SEC-004: a private (matched-only) photo is not sent to people who are not matched', async () => {
    const { a, b, c } = await trio();
    const up = await b.client.post('/api/me/photos', { url: PNG, visibility: 'matched-only', caption: 'private' });
    expect(up.status).toBe(201);

    const asStranger = (await c.client.get('/api/discovery/profiles')).data.find((p: any) => p.id === b.profileId);
    const locked = asStranger.photos.find((ph: any) => ph.isLocked);
    expect(locked).toBeTruthy();
    expect(locked.url).not.toContain('iVBOR');
    expect(JSON.stringify(asStranger)).not.toContain('iVBOR');

    const asMatch = (await a.client.get('/api/matches')).data[0].profile;
    expect(asMatch.photos.some((ph: any) => ph.url === PNG)).toBe(true);
  });

  it('SEC-004: a match sees a public profile, not email or private settings', async () => {
    const { a } = await trio();
    const [m] = (await a.client.get('/api/matches')).data;
    for (const f of FORBIDDEN) expect(m.profile).not.toHaveProperty(f);
  });

  it('SEC-004: connection-request lists use the same public view', async () => {
    const a = await signedUpClient(s.url);
    const b = await signedUpClient(s.url);
    expect((await a.client.post('/api/connections/request', { recipientId: b.profileId, message: 'hi' })).status).toBeLessThan(300);
    const inc = (await b.client.get('/api/connections/requests')).data.incoming[0].senderProfile;
    const out = (await a.client.get('/api/connections/requests')).data.outgoing[0].recipientProfile;
    for (const f of FORBIDDEN) {
      expect(inc).not.toHaveProperty(f);
      expect(out).not.toHaveProperty(f);
    }
  });

  it('SEC-004: payments can only be read by the people in them', async () => {
    const { a, b, c, matchId } = await trio();
    const init = await a.client.post('/api/payments/mpesa/initiate', { matchId, phoneNumber: '0712345678' });
    expect(init.status).toBe(200);
    const id = init.data.checkoutRequestId as string;

    expect((await c.client.get(`/api/payments/mpesa/status/${id}`)).status).toBe(404);
    expect((await c.client.get(`/api/matches/${matchId}/payments`)).status).toBe(403);

    const asPayer = await a.client.get(`/api/payments/mpesa/status/${id}`);
    expect(asPayer.status).toBe(200);
    expect(asPayer.data.payment.phoneNumber).toBe('254712345678');

    const asRecipient = await b.client.get(`/api/payments/mpesa/status/${id}`);
    expect(asRecipient.status).toBe(200);
    expect(asRecipient.data.payment.phoneNumber).toMatch(/^•••••678$/);
    expect(JSON.stringify((await b.client.get('/api/matches')).data)).not.toContain('254712345678');
  });

  it('SEC-004: a stranger cannot mark someone else\'s messages as read', async () => {
    const { a, c, matchId } = await trio();
    expect((await c.client.post(`/api/matches/${matchId}/read`)).status).toBe(403);
    expect((await a.client.post(`/api/matches/${matchId}/read`)).status).toBe(200);
  });

  it('SEC-003: becoming a "creator" does not unlock platform-wide stats or report moderation', async () => {
    const m = await signedUpClient(s.url);
    await m.client.post('/api/profile/update-account-type', { accountType: 'creator' });
    expect((await m.client.get('/api/creator/stats')).status).toBe(403);
    expect((await m.client.post('/api/creator/dismiss-report', { reportId: 'x' })).status).toBe(403);

    const admin = await signedUpClient(s.url, { email: ADMIN_EMAIL });
    expect((await admin.client.get('/api/creator/stats')).status).toBe(200);
    expect((await admin.client.post('/api/creator/dismiss-report', { reportId: 'x' })).status).toBe(200);
  });

  it('blocking works in both directions on the server', async () => {
    const a = await signedUpClient(s.url);
    const b = await signedUpClient(s.url);
    const before = (await b.client.get('/api/discovery/profiles')).data.map((p: any) => p.id);
    expect(before).toContain(a.profileId);

    expect((await a.client.post(`/api/profiles/${b.profileId}/block`)).status).toBe(200);

    const after = (await b.client.get('/api/discovery/profiles')).data.map((p: any) => p.id);
    expect(after).not.toContain(a.profileId);
    expect((await b.client.post('/api/connections/request', { recipientId: a.profileId })).status).toBe(404);
    expect((await b.client.post(`/api/profiles/${a.profileId}/like`)).status).toBe(404);
  });

  it('a "hidden" profile does not appear in discovery', async () => {
    const b = await signedUpClient(s.url);
    const c = await signedUpClient(s.url);
    expect((await c.client.get('/api/discovery/profiles')).data.map((p: any) => p.id)).toContain(b.profileId);
    const set = await b.client.post('/api/profile/privacy', { profileVisibility: 'hidden' });
    expect(set.status).toBe(200);
    expect((await c.client.get('/api/discovery/profiles')).data.map((p: any) => p.id)).not.toContain(b.profileId);
  });

  it('blocking or reporting a profile that does not exist (or yourself) is rejected', async () => {
    const a = await signedUpClient(s.url);
    expect((await a.client.post('/api/profiles/nobody/block')).status).toBe(404);
    expect((await a.client.post(`/api/profiles/${a.profileId}/block`)).status).toBe(404);
    expect((await a.client.post('/api/profiles/nobody/report', { category: 'spam' })).status).toBe(404);
  });

  it('photo uploads accept images only, and visibility must be a known value', async () => {
    const a = await signedUpClient(s.url);
    expect((await a.client.post('/api/me/photos', { url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await a.client.post('/api/me/photos', { url: 'http://insecure.example/x.jpg' })).status).toBe(400);
    expect((await a.client.post('/api/me/photos', { url: 'data:text/html;base64,PHNjcmlwdD4=' })).status).toBe(400);
    const ok = await a.client.post('/api/me/photos', { url: PNG });
    expect(ok.status).toBe(201);
    expect((await a.client.post('/api/me/photos', { url: 'https://example.com/a.jpg' })).status).toBe(201);
    expect((await a.client.req('PATCH', `/api/me/photos/${ok.data.id}`, { visibility: 'bogus' })).status).toBe(400);
    expect((await a.client.req('PATCH', `/api/me/photos/${ok.data.id}`, { visibility: 'matched-only' })).status).toBe(200);
  });

  it('PAY/SEC: locked exclusive content never leaks through the preview image', async () => {
    const creator = await signedUpClient(s.url);
    const buyer = await signedUpClient(s.url);
    const pub = await creator.client.post('/api/marketplace/posts', {
      title: 'Paid post', mediaUrl: PNG, isExclusive: true, priceKes: 200, consentConfirmed: true,
    });
    expect(pub.status).toBe(201);

    const seen = (await buyer.client.get(`/api/marketplace/posts?creatorId=${creator.profileId}`)).data[0];
    expect(seen.isUnlocked).toBe(false);
    expect(seen.mediaUrl).toBe('');
    expect(JSON.stringify(seen)).not.toContain('iVBOR');

    const own = (await creator.client.get(`/api/marketplace/posts?creatorId=${creator.profileId}`)).data[0];
    expect(own.mediaUrl).toBe(PNG);
  });

  it('members cannot receive fake replies written in another member\'s name', async () => {
    const { a, matchId } = await trio();
    await a.client.post(`/api/matches/${matchId}/messages`, { text: 'hello' });
    await new Promise(r => setTimeout(r, 2200));
    const msgs = (await a.client.get(`/api/matches/${matchId}/messages`)).data.filter((m: any) => !m.type);
    expect(msgs.filter((m: any) => m.senderId !== a.profileId)).toHaveLength(0);
  });
});