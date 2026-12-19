/**
 * Supabase Auth verification for Google sign-in and phone (SMS one-time code) sign-in.
 *
 * The browser signs in with Supabase Auth directly and receives a Supabase access token.
 * The server verifies that token against the Supabase Auth REST API before it creates or
 * signs in the local TEKA account and session cookie.
 */
import { HttpError } from './auth';

export interface SupabaseAuthConfig {
  url: string;
  anonKey: string;
}

export interface SupabaseIdentity {
  id: string;
  email: string | null;
  phone: string | null;
  displayName: string | null;
}

const REQUEST_TIMEOUT_MS = 10_000;

/** Server-side Supabase Auth settings, or null when they are missing or invalid. */
export function getSupabaseAuthConfig(): SupabaseAuthConfig | null {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  if (!url || !anonKey) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return { url, anonKey };
}

function serviceRoleKey(): string | null {
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return key || null;
}

/** fetch to Supabase with a bounded wait. Network failures become 503. */
async function supabaseFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new HttpError(503, 'Sign-in service is unavailable. Please try again.');
  }
}

function adminHeaders(key: string): Record<string, string> {
  return { apikey: key, Authorization: `Bearer ${key}` };
}

/**
 * Verifies a Supabase access token and returns the identity behind it.
 * Returns null for a missing, expired or invalid token.
 * Throws HttpError(503) when Supabase Auth is not configured.
 */
export async function verifySupabaseAccessToken(accessToken: string): Promise<SupabaseIdentity | null> {
  const cfg = getSupabaseAuthConfig();
  if (!cfg) throw new HttpError(503, 'Social sign-in is not configured.');

  const res = await supabaseFetch(`${cfg.url}/auth/v1/user`, {
    headers: { apikey: cfg.anonKey, Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;

  const user: any = await res.json().catch(() => null);
  if (!user || typeof user.id !== 'string') return null;

  const meta = (user.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : {}) as Record<string, unknown>;
  const fullName = meta.full_name ?? meta.name;
  const displayName = typeof fullName === 'string' && fullName.trim() ? fullName.trim().slice(0, 60) : null;
  const email = typeof user.email === 'string' && user.email.trim() ? user.email.trim() : null;
  const phone = typeof user.phone === 'string' && user.phone.trim() ? user.phone.trim() : null;

  return { id: user.id, email, phone, displayName };
}

/**
 * Deletes the Supabase Auth identity so the same email or phone can sign up again.
 * Needs the server-only service role key (never sent to the browser).
 * A missing identity (404) counts as already deleted.
 */
export async function deleteSupabaseUser(supabaseUserId: string): Promise<void> {
  const cfg = getSupabaseAuthConfig();
  const key = serviceRoleKey();
  if (!cfg || !key) {
    throw new HttpError(503, 'Cannot remove the sign-in identity: Supabase service role key is not configured.');
  }

  const res = await supabaseFetch(`${cfg.url}/auth/v1/admin/users/${encodeURIComponent(supabaseUserId)}`, {
    method: 'DELETE',
    headers: adminHeaders(key),
  });
  if (!res.ok && res.status !== 404) {
    throw new HttpError(502, 'Could not remove the sign-in identity. Please try again.');
  }
}

/**
 * Checks whether a Supabase Auth identity still exists.
 * Returns true/false when the admin key can check, or null when it cannot.
 */
export async function supabaseUserExists(supabaseUserId: string): Promise<boolean | null> {
  const cfg = getSupabaseAuthConfig();
  const key = serviceRoleKey();
  if (!cfg || !key) return null;

  try {
    const res = await supabaseFetch(`${cfg.url}/auth/v1/admin/users/${encodeURIComponent(supabaseUserId)}`, {
      headers: adminHeaders(key),
    });
    if (res.ok) return true;
    if (res.status === 404) return false;
  } catch {
    /* unknown: treat as still existing */
  }
  return null;
}
