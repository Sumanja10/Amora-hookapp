import type { Express, Request, Response, NextFunction } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import rateLimit from 'express-rate-limit';
import { getDb } from './db';
import { deleteSupabaseUser, getSupabaseAuthConfig, supabaseUserExists, verifySupabaseAccessToken } from './supabase-auth';

/* ----------------------------------------------------------------- types */

export type AccountRole = 'member' | 'creator' | 'moderator' | 'admin';

export interface Account {
  id: string;
  email: string | null;
  profileId: string;
  role: AccountRole;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface AuthDeps {
  /** Creates (and stores) the member profile for a new account. Must throw HttpError(400) on bad input. */
  createProfile: (body: Record<string, unknown>, email: string | null) => { id: string };
  /** Removes a profile created by createProfile (used if account insert fails). */
  removeProfile: (id: string) => void;
  /** Returns the public-to-self view of a profile. */
  getProfile: (id: string) => unknown | undefined;
  /** Called after every successful login / session lookup so availability flags stay fresh. */
  touchProfile?: (profile: any) => void;
}

/* --------------------------------------------------------------- settings */

export const COOKIE_NAME = 'teka_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const isProd = () => process.env.NODE_ENV === 'production';

const PUBLIC_ROUTES = new Set([
  'GET /api/health',
  'GET /api/auth/config',
  'POST /api/auth/signup',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/supabase',
]);

/* ---------------------------------------------------- per-request identity */

const requestContext = new AsyncLocalStorage<{ account: Account }>();

/** The authenticated account of the CURRENT request. Throws 401 if there is none. */
export function currentAccount(): Account {
  const ctx = requestContext.getStore();
  if (!ctx) throw new HttpError(401, 'Authentication required');
  return ctx.account;
}

/* --------------------------------------------------------------- helpers */

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function normalizeEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validateCredentials(email: string, password: unknown): string | null {
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return 'A valid email address is required.';
  if (typeof password !== 'string' || password.length < 10) return 'Password must be at least 10 characters.';
  if (password.length > 128) return 'Password must be at most 128 characters.';
  return null;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookieAttrs(maxAgeSeconds: number): string {
  const secure = isProd() && process.env.COOKIE_SECURE !== 'false';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

export function setSessionCookie(res: Response, token: string) {
  res.append('Set-Cookie', `${COOKIE_NAME}=${token}; ${cookieAttrs(SESSION_TTL_MS / 1000)}`);
}

export function clearSessionCookie(res: Response) {
  res.append('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttrs(0)}`);
}

/* ------------------------------------------------------------------ audit */

export async function audit(
  actorAccountId: string | null,
  action: string,
  target: string | null,
  outcome: 'success' | 'failure' | 'denied',
  meta: Record<string, unknown> = {},
) {
  try {
    await getDb().query(
      'insert into audit_log (actor_account_id, action, target, outcome, meta) values ($1,$2,$3,$4,$5)',
      [actorAccountId, action, target, outcome, JSON.stringify(meta)],
    );
  } catch (e) {
    console.error('[audit] failed to write entry:', (e as Error).message);
  }
}

/* --------------------------------------------------------------- sessions */

async function createSession(accountId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await getDb().query(
    'insert into sessions (token_hash, account_id, expires_at) values ($1,$2,$3)',
    [sha256(token), accountId, new Date(Date.now() + SESSION_TTL_MS)],
  );
  return token;
}

async function destroySession(token: string | undefined) {
  if (token) await getDb().query('delete from sessions where token_hash = $1', [sha256(token)]);
}

export async function deleteAccount(accountId: string) {
  // Social / phone accounts have a Supabase Auth identity. Remove it so the same
  // email or phone can sign up again. If removing the identity fails, the local
  // account stays untouched so the user can retry.
  const { rows } = await getDb().query('select supabase_user_id from accounts where id = $1', [accountId]);
  const supabaseUserId = rows[0]?.supabase_user_id;
  if (supabaseUserId) {
    await deleteSupabaseUser(supabaseUserId);
    // The identity is gone. Unlink it before deleting the row, so a failed local
    // delete never leaves the account pointing at a dead Supabase user id.
    await getDb().query('update accounts set supabase_user_id = null where id = $1', [accountId]);
  }
  await getDb().query('delete from accounts where id = $1', [accountId]); // sessions cascade
}

async function accountFromToken(token: string | undefined): Promise<Account | null> {
  if (!token) return null;
  const { rows } = await getDb().query(
    `select a.id, a.email, a.profile_id, a.role
       from sessions s join accounts a on a.id = s.account_id
      where s.token_hash = $1 and s.expires_at > now() and a.disabled_at is null`,
    [sha256(token)],
  );
  if (!rows[0]) return null;
  await getDb().query('update sessions set last_seen_at = now() where token_hash = $1', [sha256(token)]);
  return { id: rows[0].id, email: rows[0].email, profileId: rows[0].profile_id, role: rows[0].role };
}

/* ------------------------------------------------------------ admin bootstrap */

function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(normalizeEmail)
    .filter(Boolean);
}

/** Promotes existing accounts whose email is listed in ADMIN_EMAILS. Run at startup. */
export async function applyAdminEmails() {
  const list = adminEmails();
  if (list.length === 0) return;
  const { rows } = await getDb().query(
    `update accounts set role = 'admin' where lower(email) = any($1) and role <> 'admin' returning id`,
    [list],
  );
  for (const r of rows) await audit(null, 'admin.grant', r.id, 'success', { via: 'ADMIN_EMAILS' });
}

/* -------------------------------------------------------------- middleware */

/** Rejects cross-site browser requests that try to change state (CSRF defence, on top of SameSite=Lax). */
export function originCheck(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // non-browser clients (curl, tests) send no Origin

  let originHost = '';
  try {
    originHost = new URL(origin).host;
  } catch {
    return void res.status(403).json({ error: 'Cross-site request blocked' });
  }

  const allowed = new Set<string>([req.headers.host || '']);
  if (process.env.APP_URL) {
    try {
      allowed.add(new URL(process.env.APP_URL).host);
    } catch {
      /* APP_URL is not a valid URL (e.g. the "MY_APP_URL" placeholder): ignore it */
    }
  }
  if (allowed.has(originHost)) return next();
  res.status(403).json({ error: 'Cross-site request blocked' });
}

/** Resolves the account from the session cookie and runs the rest of the request inside its context. */
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  try {
    const key = `${req.method} ${req.baseUrl}${req.path}`;
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const account = await accountFromToken(token);
    if (!account) {
      if (PUBLIC_ROUTES.has(key)) return next();
      return void res.status(401).json({ error: 'Authentication required' });
    }
    requestContext.run({ account }, next);
  } catch (e) {
    next(e);
  }
}

export function requireRole(...roles: AccountRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const account = currentAccount();
    if (roles.includes(account.role)) return next();
    void audit(account.id, 'authz.denied', `${req.method} ${req.originalUrl}`, 'denied', { need: roles });
    res.status(403).json({ error: 'Access denied: insufficient permissions.' });
  };
}

export const requireAdmin = requireRole('admin');

/** Final Express error handler: never leaks stack traces or internals. */
export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) return;
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  if (err?.type === 'entity.too.large') return void res.status(413).json({ error: 'Request too large' });
  if (err?.type === 'entity.parse.failed') return void res.status(400).json({ error: 'Malformed JSON' });
  console.error('[error]', err?.message || err);
  res.status(500).json({ error: 'Internal server error' });
}

/* ------------------------------------------------------------------ routes */

let dummyHash: Promise<string> | null = null;
/** A real argon2 hash used to equalise login timing when the email does not exist. */
const getDummyHash = () => (dummyHash ??= argonHash('not-a-real-password-just-for-timing'));

/** Express 4 does not catch rejected promises: forward them to the error handler instead of hanging. */
const safe =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res).catch(next);
    };

export function registerAuthRoutes(app: Express, deps: AuthDeps) {
  const limit = (windowMs: number, max: number) =>
    rateLimit({
      windowMs,
      limit: Number(process.env.AUTH_RATE_LIMIT_MAX) || max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many attempts. Please try again later.' },
    });

  app.post('/api/auth/signup', limit(60 * 60 * 1000, 10), safe(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = normalizeEmail(body.email);
    const problem = validateCredentials(email, body.password);
    if (problem) return void res.status(400).json({ error: problem });

    const exists = await getDb().query('select 1 from accounts where lower(email) = $1', [email]);
    if (exists.rowCount > 0) {
      await audit(null, 'auth.signup', email, 'failure', { reason: 'email_taken' });
      return void res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await argonHash(body.password as string); // argon2id by default
    const profile = deps.createProfile(body, email); // throws HttpError(400) on invalid profile data
    const role: AccountRole = adminEmails().includes(email) ? 'admin' : 'member';
    const accountId = randomUUID();

    try {
      await getDb().query(
        'insert into accounts (id, email, password_hash, profile_id, role) values ($1,$2,$3,$4,$5)',
        [accountId, email, passwordHash, profile.id, role],
      );
    } catch (e: any) {
      deps.removeProfile(profile.id);
      if (e?.code === '23505') return void res.status(409).json({ error: 'An account with this email already exists.' });
      throw e;
    }

    const token = await createSession(accountId);
    setSessionCookie(res, token);
    await audit(accountId, 'auth.signup', accountId, 'success', { role });
    if (role === 'admin') await audit(accountId, 'admin.grant', accountId, 'success', { via: 'ADMIN_EMAILS' });
    res.status(201).json({ success: true, user: profile, account: { email, role } });
  }));

  app.post('/api/auth/login', limit(15 * 60 * 1000, 10), safe(async (req: Request, res: Response) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const { rows } = await getDb().query(
      'select id, email, password_hash, profile_id, role, disabled_at from accounts where lower(email) = $1',
      [email],
    );
    const row = rows[0];
    let ok = false;
    try {
      // Always verify something so response time does not reveal whether the email exists.
      ok = await argonVerify(row?.password_hash ?? (await getDummyHash()), typeof password === 'string' ? password : '');
    } catch {
      ok = false;
    }
    if (!row || !ok || row.disabled_at) {
      await audit(row?.id ?? null, 'auth.login', email, 'failure');
      return void res.status(401).json({ error: 'Invalid email or password.' });
    }

    // Session-fixation defence: drop any session the browser already had, issue a brand-new token.
    await destroySession(parseCookies(req.headers.cookie)[COOKIE_NAME]);
    const token = await createSession(row.id);
    setSessionCookie(res, token);
    await audit(row.id, 'auth.login', row.id, 'success');

    const profile = deps.getProfile(row.profile_id);
    if (profile) deps.touchProfile?.(profile);
    res.json({ success: true, user: profile, account: { email: row.email, role: row.role } });
  }));

  app.post('/api/auth/logout', safe(async (req: Request, res: Response) => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const account = await accountFromToken(token);
    await destroySession(token);
    clearSessionCookie(res);
    if (account) await audit(account.id, 'auth.logout', account.id, 'success');
    res.json({ success: true });
  }));

  // Public Supabase Auth settings for the browser (URL and public anon key only).
  app.get('/api/auth/config', (_req: Request, res: Response) => {
    const cfg = getSupabaseAuthConfig();
    res.json({
      enabled: Boolean(cfg),
      supabaseUrl: cfg?.url ?? null,
      supabaseAnonKey: cfg?.anonKey ?? null,
    });
  });

  // Sign in (or create an account) from a verified Supabase access token.
  // Covers Google OAuth and phone SMS one-time codes.
  app.post('/api/auth/supabase', limit(15 * 60 * 1000, 20), safe(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
    if (!accessToken) return void res.status(400).json({ error: 'A sign-in token is required.' });
    if (!getSupabaseAuthConfig()) return void res.status(503).json({ error: 'Social sign-in is not configured.' });

    const identity = await verifySupabaseAccessToken(accessToken);
    if (!identity) {
      await audit(null, 'auth.supabase', null, 'failure', { reason: 'invalid_token' });
      return void res.status(401).json({ error: 'Could not verify sign-in. Please try again.' });
    }

    const email = identity.email ? normalizeEmail(identity.email) : null;
    const phone = identity.phone || null;
    if (!email && !phone) return void res.status(400).json({ error: 'The sign-in account has no email or phone number.' });

    type Row = { id: string; email: string | null; profile_id: string; role: AccountRole; disabled_at: unknown; supabase_user_id: string | null; phone: string | null };
    const findBy = async (where: string, value: string) => {
      const { rows } = await getDb().query<Row>(
        `select id, email, profile_id, role, disabled_at, supabase_user_id, phone from accounts where ${where}`,
        [value],
      );
      return rows[0];
    };

    let row = await findBy('supabase_user_id = $1', identity.id);
    const contactLookups: Array<[string, string | null, string]> = [
      ['lower(email) = $1', email, 'email'],
      ['phone = $1', phone, 'phone number'],
    ];
    for (const [where, value, label] of contactLookups) {
      if (row || !value) continue;
      const candidate = await findBy(where, value);
      if (!candidate) continue;
      if (candidate.supabase_user_id && candidate.supabase_user_id !== identity.id) {
        // A partial deletion can leave an account linked to an old, now-deleted Supabase identity.
        // Relink only when we can confirm that old identity is gone; otherwise refuse.
        if ((await supabaseUserExists(candidate.supabase_user_id)) === false) {
          candidate.supabase_user_id = null;
        } else {
          await audit(null, 'auth.supabase', value, 'denied', { reason: 'identity_conflict' });
          return void res.status(409).json({ error: `This ${label} is already linked to a different sign-in method.` });
        }
      }
      row = candidate;
    }

    if (row && row.disabled_at) {
      await audit(row.id, 'auth.supabase', row.id, 'failure', { reason: 'disabled' });
      return void res.status(403).json({ error: 'This account has been disabled.' });
    }

    let created = false;
    if (row) {
      // Link this Supabase identity and fill in any missing contact details.
      await getDb().query(
        `update accounts
            set supabase_user_id = coalesce(supabase_user_id, $1),
                phone = coalesce(phone, $2),
                email = coalesce(email, $3)
          where id = $4`,
        [identity.id, phone, email, row.id],
      );
      row.supabase_user_id = row.supabase_user_id ?? identity.id;
      row.phone = row.phone ?? phone;
      row.email = row.email ?? email;
    } else {
      // First sign-in with this Google / phone identity: the browser must send profile fields.
      const hasProfileFields =
        typeof body.displayName === 'string' && body.displayName.trim().length > 0 && body.age !== undefined;
      if (!hasProfileFields) {
        await audit(null, 'auth.supabase', email || phone, 'failure', { reason: 'profile_required' });
        return void res.status(428).json({
          error: 'Complete your profile to finish creating the account.',
          code: 'profile_required',
          email,
          phone,
          suggestedName: identity.displayName,
        });
      }

      const profile = deps.createProfile(body, email); // throws HttpError(400) on invalid profile data
      const role: AccountRole = email && adminEmails().includes(email) ? 'admin' : 'member';
      const accountId = randomUUID();
      try {
        await getDb().query(
          'insert into accounts (id, email, password_hash, profile_id, role, phone, supabase_user_id) values ($1,$2,null,$3,$4,$5,$6)',
          [accountId, email, profile.id, role, phone, identity.id],
        );
        row = { id: accountId, email, profile_id: profile.id, role, disabled_at: null, supabase_user_id: identity.id, phone };
        created = true;
      } catch (e: any) {
        deps.removeProfile(profile.id);
        if (e?.code !== '23505') throw e;
        // A concurrent first sign-in may have created the same account just now.
        const existing = await findBy('supabase_user_id = $1', identity.id);
        if (!existing) return void res.status(409).json({ error: 'An account with this email or phone already exists.' });
        row = existing;
      }
      if (created) {
        await audit(row.id, 'auth.supabase', row.id, 'success', { role: row.role, provider: email ? 'google' : 'phone' });
        if (row.role === 'admin') await audit(row.id, 'admin.grant', row.id, 'success', { via: 'ADMIN_EMAILS' });
      }
    }

    // New session token on every sign-in (same session-fixation defence as password login).
    await destroySession(parseCookies(req.headers.cookie)[COOKIE_NAME]);
    const sessionToken = await createSession(row.id);
    setSessionCookie(res, sessionToken);
    if (!created) await audit(row.id, 'auth.supabase.login', row.id, 'success', { provider: phone && !email ? 'phone' : 'google' });

    const profile = deps.getProfile(row.profile_id);
    if (!profile) throw new HttpError(401, 'Authentication required');
    deps.touchProfile?.(profile);
    res.json({ success: true, user: profile, account: { email: row.email, role: row.role } });
  }));

  app.get('/api/auth/current', (req: Request, res: Response) => {
    const account = currentAccount();
    const profile = deps.getProfile(account.profileId);
    if (!profile) throw new HttpError(401, 'Authentication required');
    deps.touchProfile?.(profile);
    res.json({ user: profile, account: { email: account.email, role: account.role } });
  });
}