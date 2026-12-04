import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

export const ADMIN_EMAIL = 'admin@example.com';
export const PASSWORD = 'correct-horse-battery';

export interface TestServer {
  url: string;
  stop: () => Promise<void>;
}

/**
 * Starts server.ts on a free port with throwaway data.
 * NODE_ENV=test makes the server use an in-memory database and ignore DATABASE_URL,
 * so tests can never touch your real Supabase project.
 */
export async function startServer(extraEnv: Record<string, string> = {}): Promise<TestServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'teka-test-'));
  if (existsSync('data/amora_store.json')) {
    cpSync('data/amora_store.json', join(dataDir, 'amora_store.json'));
  }
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: 'test',
      DATABASE_URL: '',
      ADMIN_EMAILS: ADMIN_EMAIL,
      AUTH_RATE_LIMIT_MAX: '1000',
      // development-style verification: a valid submission is approved at once (tests override this with 'manual')
      AGE_VERIFICATION_MODE: 'sandbox',
      // the repo's .env.example ships a placeholder, not a real URL; the server must cope with it
      APP_URL: 'MY_APP_URL',
      ...extraEnv,
    },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return {
    url,
    stop: () =>
      new Promise<void>(resolve => {
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

/** A tiny HTTP client that keeps its own cookies, like one browser. */
export class Client {
  cookie = '';
  constructor(public base: string) {}

  async req(method: string, path: string, body?: unknown) {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const text = await res.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, setCookie, headers: res.headers };
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b: unknown = {}) => this.req('POST', p, b);
}

let counter = 0;
export function uniqueEmail(prefix = 'user') {
  return `${prefix}${Date.now()}${counter++}@example.com`;
}

/** A well-formed adult verification request (used by the helper below and by the verification tests). */
export const VALID_VERIFICATION = {
  idType: 'national_id',
  idNumber: 'A1234567',
  dob: '1995-05-05',
};

/**
 * Signs up a fresh member and returns a logged-in client.
 * By default the member also submits a valid verification: on a sandbox-mode server that makes them a
 * verified adult; on a manual-mode server it leaves them "pending". Pass { verified: false } to skip it.
 */
export async function signedUpClient(
  base: string,
  overrides: Record<string, unknown> = {},
  opts: { verified?: boolean } = {},
) {
  const c = new Client(base);
  const email = (overrides.email as string) ?? uniqueEmail();
  const r = await c.post('/api/auth/signup', {
    email,
    password: PASSWORD,
    displayName: 'Test User',
    age: 25,
    ...overrides,
  });
  if (opts.verified !== false && r.status === 201) {
    await c.post('/api/verification/submit', VALID_VERIFICATION);
  }
  return { client: c, email, res: r, profileId: r.data?.user?.id as string };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}