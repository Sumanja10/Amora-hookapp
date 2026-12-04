/**
 * Security regression tests for defects that are STILL OPEN.
 *
 * PAY-001 stays marked `it.fails` until Stage 5: the server still marks payments as completed
 * on its own (a timer), and that is exactly what real M-Pesa confirmation will replace.
 * The moment the fix lands this test starts "failing", which tells you to delete `.fails`.
 *
 * SEC-001, SEC-002, SEC-003 (auth.test.ts), SEC-004 (privacy.test.ts) and SEC-005
 * (verification.test.ts) are fixed and have their own regular tests.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startServer, signedUpClient, type TestServer } from './helpers';

describe('known security defects (still open)', () => {
  let s: TestServer;
  beforeEach(async () => { s = await startServer(); });
  afterEach(async () => { await s.stop(); });

  it.fails('PAY-001: no payment may be marked completed without real M-Pesa confirmation', async () => {
    const a = await signedUpClient(s.url);
    const b = await signedUpClient(s.url);
    await a.client.post(`/api/profiles/${b.profileId}/like`);
    const m = await b.client.post(`/api/profiles/${a.profileId}/like`);
    const matchId = m.data?.match?.id;
    expect(matchId).toBeTruthy();

    // Path 1: start a payment, do nothing, wait. It must stay pending (no real callback ever arrived).
    const init = await a.client.post('/api/payments/mpesa/initiate', { matchId, phoneNumber: '0712345678' });
    expect(init.status).toBe(200);
    await new Promise(r => setTimeout(r, 2800));
    const afterWait = (await a.client.get(`/api/matches/${matchId}/payments`)).data as any[];
    expect(afterWait.filter(p => p.status === 'completed')).toHaveLength(0);

    // Path 2: asserting a receipt yourself, or sending nothing, must not unlock either.
    const withFakeCode = await a.client.post(`/api/matches/${matchId}/unlock-chat`, { mpesaCode: 'FAKE123456' });
    const withNothing = await a.client.post(`/api/matches/${matchId}/unlock-chat`, {});
    expect(withFakeCode.status).toBeGreaterThanOrEqual(400);
    expect(withNothing.status).toBeGreaterThanOrEqual(400);
  });
});