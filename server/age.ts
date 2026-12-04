/**
 * Age rules and verification configuration. Pure functions, so they are easy to test.
 *
 * Dates are compared as calendar dates in Kenya time (UTC+3), never as local-machine timestamps.
 */

export const MIN_ADULT_AGE = 18;
export const MAX_PLAUSIBLE_AGE = 120;
export const ID_TYPES = ['national_id', 'passport', 'military_id', 'driving_license'] as const;

export interface YMD {
  y: number;
  m: number;
  d: number;
}

/** Today's calendar date in Kenya (UTC+3). */
export function todayInKenya(now: Date = new Date()): YMD {
  const t = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const cmp = (a: YMD, b: YMD) => a.y - b.y || a.m - b.m || a.d - b.d;

export type DobResult = { ok: true; iso: string; ymd: YMD } | { ok: false; error: string };

/**
 * Strictly parses a date of birth written as YYYY-MM-DD.
 * Rejects: wrong format, impossible dates (2000-02-31, 2001-02-29), future dates, implausibly old dates.
 */
export function parseDob(input: unknown, now: Date = new Date()): DobResult {
  if (typeof input !== 'string') return { ok: false, error: 'Date of birth is required (YYYY-MM-DD).' };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (!match) return { ok: false, error: 'Date of birth must be written as YYYY-MM-DD.' };

  const ymd: YMD = { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
  const probe = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d));
  if (
    probe.getUTCFullYear() !== ymd.y ||
    probe.getUTCMonth() !== ymd.m - 1 ||
    probe.getUTCDate() !== ymd.d
  ) {
    return { ok: false, error: 'That date does not exist.' };
  }

  const today = todayInKenya(now);
  if (cmp(ymd, today) > 0) return { ok: false, error: 'Date of birth cannot be in the future.' };
  if (ageOn(ymd, today) > MAX_PLAUSIBLE_AGE) return { ok: false, error: 'Date of birth is not plausible.' };

  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  return { ok: true, iso, ymd };
}

/** Completed years between `dob` and `on`. Someone born on 29 Feb turns a year older on 1 March in non-leap years. */
export function ageOn(dob: YMD, on: YMD = todayInKenya()): number {
  let age = on.y - dob.y;
  if (on.m < dob.m || (on.m === dob.m && on.d < dob.d)) age -= 1;
  return age;
}

/* -------------------------------------------------------------- configuration */

export type VerificationMode = 'manual' | 'sandbox';

/**
 * manual  (default): a member submits details, an administrator reviews them.
 * sandbox (development only): a valid submission is approved immediately. NEVER available in production.
 */
export function verificationMode(): VerificationMode {
  if (process.env.NODE_ENV === 'production') return 'manual';
  return process.env.AGE_VERIFICATION_MODE === 'sandbox' ? 'sandbox' : 'manual';
}

export function assertVerificationConfig(): void {
  const raw = process.env.AGE_VERIFICATION_MODE;
  if (raw && raw !== 'manual' && raw !== 'sandbox') {
    throw new Error('AGE_VERIFICATION_MODE must be "manual" or "sandbox"');
  }
  if (raw === 'sandbox' && process.env.NODE_ENV === 'production') {
    throw new Error('AGE_VERIFICATION_MODE=sandbox is not allowed when NODE_ENV=production');
  }
}