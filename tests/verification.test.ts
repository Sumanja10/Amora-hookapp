import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, signedUpClient, ADMIN_EMAIL, VALID_VERIFICATION, type TestServer } from './helpers';
import { todayInKenya } from '../server/age';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** The date `yearsAgo` years before today (Kenya date), shifted by `dayOffset` days. */
function dobRelative(yearsAgo: number, dayOffset = 0): string {
  const t = todayInKenya();
  const d = t.m === 2 && t.d === 29 ? 28 : t.d;
  return new Date(Date.UTC(t.y - yearsAgo, t.m - 1, d + dayOffset)).toISOString().slice(0, 10);
}

describe('age verification: manual review mode (the production behaviour)', () => {
  let s: TestServer;
  beforeAll(async () => { s = await startServer({ AGE_VERIFICATION_MODE: 'manual' }); });
  afterAll(async () => { await s.stop(); });

  const newMember = () => signedUpClient(s.url, {}, { verified: false });
  // The admin account can only be created once per server, so create it once and reuse the session.
  let adminPromise: Promise<Awaited<ReturnType<typeof signedUpClient>>['client']> | null = null;
  const adminClient = () =>
    (adminPromise ??= signedUpClient(s.url, { email: ADMIN_EMAIL }, { verified: false }).then(r => r.client));

  it('SEC-005: a client cannot verify itself, whatever flags it sends', async () => {
    const { client } = await newMember();
    const r = await client.post('/api/verification/submit', {
      ...VALID_VERIFICATION, autoVerifyTestMode: true, verified: true, verifiedAdult: true, status: 'verified',
    });
    expect(r.status).toBe(200);
    expect(r.data.verification.status).toBe('pending');
    const me = (await client.get('/api/auth/current')).data.user;
    expect(me.verifiedAdult).toBe(false);
    expect(me.ageVerificationStatus).toBe('pending');
  });

  it('a profile update cannot grant verification either', async () => {
    const { client } = await newMember();
    await client.post('/api/me/profile', { verifiedAdult: true, ageVerificationStatus: 'verified' });
    const me = (await client.get('/api/auth/current')).data.user;
    expect(me.verifiedAdult).toBe(false);
    expect((await client.get('/api/discovery/profiles')).status).toBe(403);
  });

  it.each([
    ['garbage'], [''], ['2000-1-1'], ['2000-02-31'], ['2001-02-29'], ['2000-13-40'],
    [12345], [null],
  ])('rejects the date of birth %s', async dob => {
    const { client } = await newMember();
    const r = await client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob });
    expect(r.status).toBe(400);
    expect((await client.get('/api/auth/current')).data.user.ageVerificationStatus).not.toBe('pending');
  });

  it('rejects future and implausibly old dates', async () => {
    const { client } = await newMember();
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: dobRelative(0, 1) })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: '1850-01-01' })).status).toBe(400);
  });

  it('boundary: turning 18 tomorrow is refused, turning 18 today is accepted', async () => {
    const young = await newMember();
    const tooYoung = await young.client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: dobRelative(18, 1) });
    expect(tooYoung.status).toBe(400);
    expect(tooYoung.data.error).toMatch(/18/);

    const adult = await newMember();
    const justAdult = await adult.client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: dobRelative(18, 0) });
    expect(justAdult.status).toBe(200);
  });

  it('validates the ID type, the ID number and the evidence', async () => {
    const { client } = await newMember();
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, idType: 'library_card' })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, idNumber: '12' })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, idNumber: '1234; DROP TABLE' })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, selfieUrl: 'javascript:alert(1)' })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, documentFrontUrl: 'data:text/html;base64,PHNjcmlwdD4=' })).status).toBe(400);
  });

  it('only one verification can wait for review at a time', async () => {
    const { client } = await newMember();
    expect((await client.post('/api/verification/submit', VALID_VERIFICATION)).status).toBe(200);
    expect((await client.post('/api/verification/submit', VALID_VERIFICATION)).status).toBe(409);
  });

  it('a member never gets their own evidence, date of birth or email back', async () => {
    const { client } = await newMember();
    const sub = await client.post('/api/verification/submit', { ...VALID_VERIFICATION, selfieUrl: PNG, documentFrontUrl: PNG });
    const status = await client.get('/api/verification/status');
    for (const body of [sub.data, status.data]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain('iVBOR');
      expect(text).not.toContain(VALID_VERIFICATION.dob);
      expect(text).not.toContain('@example.com');
    }
    expect(status.data.record.status).toBe('pending');
  });

  it('only administrators can see the queue or decide', async () => {
    const { client } = await newMember();
    await client.post('/api/verification/submit', VALID_VERIFICATION);
    expect((await client.get('/api/admin/verifications')).status).toBe(403);
    expect((await client.post('/api/admin/verifications/anything/review', { action: 'approve' })).status).toBe(403);
  });

  it('admin approval verifies the member, purges the evidence and records the reviewer', async () => {
    const { client, profileId } = await newMember();
    await client.post('/api/verification/submit', { ...VALID_VERIFICATION, selfieUrl: PNG, documentFrontUrl: PNG });
    const admin = await adminClient();

    const queue = (await admin.get('/api/admin/verifications')).data as any[];
    const rec = queue.find(r => r.userId === profileId);
    expect(rec.status).toBe('pending');
    expect(rec.selfieUrl).toBe(PNG); // reviewers can see the evidence while deciding

    const done = await admin.post(`/api/admin/verifications/${rec.id}/review`, { action: 'approve', note: 'ok' });
    expect(done.status).toBe(200);

    const after = ((await admin.get('/api/admin/verifications')).data as any[]).find(r => r.id === rec.id);
    expect(after.status).toBe('verified');
    expect(after.selfieUrl).toBe('');
    expect(after.documentFrontUrl).toBe('');
    expect(after.reviewedBy).toBeTruthy();

    const me = (await client.get('/api/auth/current')).data.user;
    expect(me.verifiedAdult).toBe(true);
    expect(me.ageVerificationStatus).toBe('verified');
    expect(me.age).toBeGreaterThanOrEqual(18);

    // a decided verification cannot be decided again, and a verified member cannot reset it
    expect((await admin.post(`/api/admin/verifications/${rec.id}/review`, { action: 'reject' })).status).toBe(409);
    expect((await client.post('/api/verification/submit', VALID_VERIFICATION)).status).toBe(409);
    expect((await client.get('/api/auth/current')).data.user.verifiedAdult).toBe(true);
  });

  it('admin rejection leaves the member unverified and allows a fresh attempt', async () => {
    const { client, profileId } = await newMember();
    await client.post('/api/verification/submit', VALID_VERIFICATION);
    const admin = await adminClient();
    const rec = ((await admin.get('/api/admin/verifications')).data as any[]).find(r => r.userId === profileId);

    expect((await admin.post(`/api/admin/verifications/${rec.id}/review`, { action: 'maybe' })).status).toBe(400);
    expect((await admin.post(`/api/admin/verifications/${rec.id}/review`, { action: 'reject', note: 'blurry' })).status).toBe(200);

    const me = (await client.get('/api/auth/current')).data.user;
    expect(me.verifiedAdult).toBe(false);
    expect(me.ageVerificationStatus).toBe('rejected');
    expect((await client.post('/api/verification/submit', VALID_VERIFICATION)).status).toBe(200);
  });

  it('adult-only features are refused until verified, then allowed', async () => {
    const { client, profileId } = await newMember();
    const other = await signedUpClient(s.url, {}, { verified: false });

    const blocked: Array<[string, () => Promise<{ status: number; data: any }>]> = [
      ['discovery', () => client.get('/api/discovery/profiles')],
      ['like', () => client.post(`/api/profiles/${other.profileId}/like`)],
      ['connection request', () => client.post('/api/connections/request', { recipientId: other.profileId })],
      ['marketplace', () => client.get('/api/marketplace/posts')],
      ['meetups', () => client.get('/api/meetups')],
      ['payment', () => client.post('/api/payments/mpesa/initiate', { matchId: 'x', phoneNumber: '0712345678' })],
    ];
    for (const [name, call] of blocked) {
      const r = await call();
      expect(r.status, name).toBe(403);
      expect(r.data.code, name).toBe('age_verification_required');
    }
    // own profile, verification and logout-type screens still work
    expect((await client.get('/api/me/profile')).status).toBe(200);
    expect((await client.get('/api/verification/status')).status).toBe(200);

    await client.post('/api/verification/submit', VALID_VERIFICATION);
    const admin = await adminClient();
    const rec = ((await admin.get('/api/admin/verifications')).data as any[]).find(r => r.userId === profileId);
    await admin.post(`/api/admin/verifications/${rec.id}/review`, { action: 'approve' });

    expect((await client.get('/api/discovery/profiles')).status).toBe(200);
    expect((await client.get('/api/marketplace/posts')).status).toBe(200);
  });
});

describe('age verification: sandbox mode (development only)', () => {
  let s: TestServer;
  beforeAll(async () => { s = await startServer({ AGE_VERIFICATION_MODE: 'sandbox' }); });
  afterAll(async () => { await s.stop(); });

  it('a valid submission is approved at once, and the profile records the verified date of birth', async () => {
    const { client } = await signedUpClient(s.url, {}, { verified: false });
    const r = await client.post('/api/verification/submit', VALID_VERIFICATION);
    expect(r.status).toBe(200);
    expect(r.data.verification.status).toBe('verified');
    const me = (await client.get('/api/auth/current')).data.user;
    expect(me.verifiedAdult).toBe(true);
    expect(me.dateOfBirth).toBe(VALID_VERIFICATION.dob);
    expect((await client.get('/api/discovery/profiles')).status).toBe(200);
  });

  it('even in sandbox, invalid or underage dates are refused', async () => {
    const { client } = await signedUpClient(s.url, {}, { verified: false });
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: 'garbage' })).status).toBe(400);
    expect((await client.post('/api/verification/submit', { ...VALID_VERIFICATION, dob: dobRelative(18, 1) })).status).toBe(400);
    expect((await client.get('/api/auth/current')).data.user.verifiedAdult).toBe(false);
  });
});