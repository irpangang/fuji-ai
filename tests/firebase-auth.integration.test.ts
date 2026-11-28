import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';

interface PlaywrightRoute {
  request: () => {
    url: () => string;
    method: () => string;
    postData: () => string | null;
    postDataJSON?: () => unknown;
  };
  fulfill: (opts: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
    body?: string;
  }) => Promise<void>;
  continue: () => Promise<void>;
}

interface PlaywrightLocator {
  waitFor: (opts?: { timeout?: number }) => Promise<void>;
  click: () => Promise<void>;
  fill: (val: string) => Promise<void>;
  isVisible: () => Promise<boolean>;
  count: () => Promise<number>;
  last: () => PlaywrightLocator;
}

interface PlaywrightPage {
  on: (event: string, cb: (arg: { message: string }) => void) => void;
  route: (pattern: string, handler: (route: PlaywrightRoute) => Promise<void>) => Promise<void>;
  goto: (url: string, opts?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
  waitForTimeout: (ms: number) => Promise<void>;
  getByRole: (role: string, opts?: { name: string | RegExp; exact?: boolean }) => PlaywrightLocator;
  getByText: (text: string | RegExp) => PlaywrightLocator;
  getByPlaceholder: (text: string | RegExp) => PlaywrightLocator;
}

interface PlaywrightBrowser {
  newContext: () => Promise<{ newPage: () => Promise<PlaywrightPage> }>;
  close: () => Promise<void>;
}

const require = createRequire(import.meta.url);
const playwrightPath =
  process.env.PLAYWRIGHT_PATH || '/usr/local/share/bun-global/node_modules/playwright';
const { chromium } = require(playwrightPath) as {
  chromium: { launch: (opts: { headless: boolean }) => Promise<PlaywrightBrowser> };
};

const BASE_URL = process.env.FUJI_TEST_BASE_URL || 'http://localhost:3000';

interface MockAuthUser {
  localId: string;
  email: string;
  password: string;
  displayName: string;
  emailVerified: boolean;
  refreshToken: string;
  tokenVersion: number;
}

function toBase64Url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function buildFirebaseLikeJwt(user: MockAuthUser, projectId = 'responsible-yen-bk4jk'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = toBase64Url({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' });
  const payload = toBase64Url({
    iss: `https://securetoken.google.com/${projectId}`,
    aud: projectId,
    auth_time: nowSec,
    user_id: user.localId,
    sub: user.localId,
    iat: nowSec,
    exp: nowSec + 3600,
    email: user.email,
    email_verified: user.emailVerified,
    name: user.displayName,
    firebase: {
      identities: { email: [user.email] },
      sign_in_provider: 'password',
    },
  });
  return `${header}.${payload}.test-signature-v${user.tokenVersion}`;
}

function frameWebChannel(messages: unknown[]): string {
  if (messages.length === 0) return '';
  const json = `${JSON.stringify(messages)}\n`;
  return `${json.length}\n${json}`;
}

function parseWebChannelTargets(postData: string | null): Array<{ targetId: number; path: string }> {
  if (!postData) return [];
  const params = new URLSearchParams(postData);
  const results: Array<{ targetId: number; path: string }> = [];
  for (const [key, val] of params.entries()) {
    if (!key.endsWith('__data__')) continue;
    try {
      const parsed = JSON.parse(val) as {
        addTarget?: {
          targetId?: number;
          documents?: { documents?: string[] };
          query?: { parent?: string; structuredQuery?: { from?: Array<{ collectionId?: string }> } };
        };
      };
      if (parsed.addTarget && typeof parsed.addTarget.targetId === 'number') {
        const docPath = parsed.addTarget.documents?.documents?.[0];
        const colId = parsed.addTarget.query?.structuredQuery?.from?.[0]?.collectionId;
        results.push({
          targetId: parsed.addTarget.targetId,
          path: docPath || colId || 'query',
        });
      }
    } catch {
      // Ignore malformed chunk
    }
  }
  return results;
}

async function isServerHealthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServerRunning(): Promise<ChildProcess | null> {
  if (await isServerHealthy(BASE_URL)) {
    return null;
  }
  const child = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    stdio: 'ignore',
    detached: false,
  });
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await isServerHealthy(BASE_URL)) {
      return child;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  child.kill('SIGTERM');
  throw new Error(`Timed out waiting for FUJI AI server at ${BASE_URL}`);
}

test('Firebase Authentication integration: sign-up, email verification gate, resend, reload transition, login, and error UI states', async (t) => {
  const serverProcess = await ensureServerRunning();
  const browser = await chromium.launch({ headless: true });

  t.after(async () => {
    await browser.close();
    if (serverProcess && !serverProcess.killed) {
      serverProcess.kill('SIGTERM');
    }
  });

  const usersByEmail = new Map<string, MockAuthUser>();
  const usersByUid = new Map<string, MockAuthUser>();
  const usersByRefresh = new Map<string, MockAuthUser>();
  const authApiCalls: Array<{ endpoint: string; email?: string; requestType?: string }> = [];
  let forceOperationNotAllowed = false;

  // Seed an existing unverified account for login-gate verification
  const existingUnverified: MockAuthUser = {
    localId: 'uid_unverified_existing',
    email: 'unverified.user@fuji.test',
    password: 'Password123!',
    displayName: 'Unverified Tester',
    emailVerified: false,
    refreshToken: 'rt_unverified_existing',
    tokenVersion: 1,
  };
  usersByEmail.set(existingUnverified.email, existingUnverified);
  usersByUid.set(existingUnverified.localId, existingUnverified);
  usersByRefresh.set(existingUnverified.refreshToken, existingUnverified);

  const context = await browser.newContext();
  const page = await context.newPage();

  const pageErrors: string[] = [];
  page.on('pageerror', (err: { message: string }) => pageErrors.push(err.message));

  // Track Firestore WebChannel sessions cleanly so Auth + Profile hydration transitions work end-to-end
  let fsAidCounter = 0;
  const fsQueuedFrames: unknown[] = [];

  await page.route('https://identitytoolkit.googleapis.com/**', async (route: PlaywrightRoute) => {
    const req = route.request();
    const url = new URL(req.url());
    const endpoint = url.pathname.split('/').pop() || '';
    const body = req.postDataJSON?.() as Record<string, unknown> | null;

    if (endpoint.endsWith(':signUp')) {
      const email = String(body?.email || '').trim().toLowerCase();
      const password = String(body?.password || '');
      authApiCalls.push({ endpoint: 'accounts:signUp', email });

      if (forceOperationNotAllowed) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'OPERATION_NOT_ALLOWED' } }),
        });
        return;
      }

      if (usersByEmail.has(email)) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'EMAIL_EXISTS' } }),
        });
        return;
      }

      const uid = `uid_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const user: MockAuthUser = {
        localId: uid,
        email,
        password,
        displayName: '',
        emailVerified: false,
        refreshToken: `rt_${uid}`,
        tokenVersion: 1,
      };
      usersByEmail.set(email, user);
      usersByUid.set(uid, user);
      usersByRefresh.set(user.refreshToken, user);

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'identitytoolkit#SignupNewUserResponse',
          localId: user.localId,
          email: user.email,
          idToken: buildFirebaseLikeJwt(user),
          refreshToken: user.refreshToken,
          expiresIn: '3600',
        }),
      });
      return;
    }

    if (endpoint.endsWith(':signInWithPassword')) {
      const email = String(body?.email || '').trim().toLowerCase();
      const password = String(body?.password || '');
      authApiCalls.push({ endpoint: 'accounts:signInWithPassword', email });

      if (forceOperationNotAllowed) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'OPERATION_NOT_ALLOWED' } }),
        });
        return;
      }

      const user = usersByEmail.get(email);
      if (!user || user.password !== password) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'INVALID_LOGIN_CREDENTIALS' } }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'identitytoolkit#VerifyPasswordResponse',
          localId: user.localId,
          email: user.email,
          displayName: user.displayName,
          idToken: buildFirebaseLikeJwt(user),
          registered: true,
          refreshToken: user.refreshToken,
          expiresIn: '3600',
        }),
      });
      return;
    }

    if (endpoint.endsWith(':update')) {
      const idToken = String(body?.idToken || '');
      const uid = JSON.parse(Buffer.from(idToken.split('.')[1] || '', 'base64url').toString('utf8')).sub as string;
      const user = usersByUid.get(uid);
      if (!user) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'USER_NOT_FOUND' } }),
        });
        return;
      }
      if (typeof body?.displayName === 'string') {
        user.displayName = body.displayName;
      }
      authApiCalls.push({ endpoint: 'accounts:update', email: user.email });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          localId: user.localId,
          email: user.email,
          displayName: user.displayName,
          providerUserInfo: [{ providerId: 'password', displayName: user.displayName, email: user.email }],
          idToken: buildFirebaseLikeJwt(user),
          refreshToken: user.refreshToken,
          expiresIn: '3600',
        }),
      });
      return;
    }

    if (endpoint.endsWith(':sendOobCode')) {
      const idToken = String(body?.idToken || '');
      const uid = JSON.parse(Buffer.from(idToken.split('.')[1] || '', 'base64url').toString('utf8')).sub as string;
      const user = usersByUid.get(uid);
      const requestType = String(body?.requestType || '');
      authApiCalls.push({ endpoint: 'accounts:sendOobCode', email: user?.email, requestType });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ kind: 'identitytoolkit#GetOobConfirmationCodeResponse', email: user?.email || '' }),
      });
      return;
    }

    if (endpoint.endsWith(':lookup')) {
      const idToken = String(body?.idToken || '');
      const uid = JSON.parse(Buffer.from(idToken.split('.')[1] || '', 'base64url').toString('utf8')).sub as string;
      const user = usersByUid.get(uid);
      authApiCalls.push({ endpoint: 'accounts:lookup', email: user?.email });
      if (!user) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'USER_NOT_FOUND' } }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'identitytoolkit#GetAccountInfoResponse',
          users: [
            {
              localId: user.localId,
              email: user.email,
              displayName: user.displayName,
              emailVerified: user.emailVerified,
              providerUserInfo: [
                {
                  providerId: 'password',
                  displayName: user.displayName,
                  federatedId: user.email,
                  email: user.email,
                  rawId: user.email,
                },
              ],
              validSince: '1700000000',
              createdAt: '1700000000000',
            },
          ],
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.route('https://securetoken.googleapis.com/**', async (route: PlaywrightRoute) => {
    const req = route.request();
    const postData = req.postData() || '';
    const params = new URLSearchParams(postData);
    const rt = params.get('refresh_token') || '';
    const user = usersByRefresh.get(rt);
    if (!user) {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 400, message: 'INVALID_REFRESH_TOKEN' } }),
      });
      return;
    }
    user.tokenVersion += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: buildFirebaseLikeJwt(user),
        expires_in: '3600',
        token_type: 'Bearer',
        refresh_token: user.refreshToken,
        id_token: buildFirebaseLikeJwt(user),
        user_id: user.localId,
        project_id: 'responsible-yen-bk4jk',
      }),
    });
  });

  await page.route('https://firestore.googleapis.com/**', async (route: PlaywrightRoute) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.pathname.includes('/Listen/channel')) {
      const sid = url.searchParams.get('SID');
      if (req.method() === 'POST' && !sid) {
        const targets = parseWebChannelTargets(req.postData());
        for (const t of targets) {
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'ADD', targetIds: [t.targetId] } }],
          ]);
          if (t.path.includes('/documents/users/')) {
            const uid = t.path.split('/documents/users/')[1]!;
            const u = usersByUid.get(uid);
            if (u) {
              const nowIso = new Date().toISOString();
              fsAidCounter += 1;
              fsQueuedFrames.push([
                fsAidCounter,
                [
                  {
                    documentChange: {
                      document: {
                        name: t.path,
                        fields: {
                          uid: { stringValue: u.localId },
                          displayName: { stringValue: u.displayName || 'Pengguna FUJI' },
                          email: { stringValue: u.email },
                          plan: { stringValue: 'FREE' },
                          status: { stringValue: 'active' },
                          dailyLimit: { integerValue: '25' },
                          monthlyLimit: { integerValue: '500' },
                          dailyUsed: { integerValue: '0' },
                          monthlyUsed: { integerValue: '0' },
                          privacyAllowHistory: { booleanValue: true },
                          createdAt: { timestampValue: nowIso },
                          updatedAt: { timestampValue: nowIso },
                        },
                        createTime: nowIso,
                        updateTime: nowIso,
                      },
                      targetIds: [t.targetId],
                    },
                  },
                ],
              ]);
            }
          }
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'CURRENT', targetIds: [t.targetId] } }],
          ]);
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'NO_CHANGE', readTime: new Date().toISOString() } }],
          ]);
        }

        await route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'x-http-session-id': 'test-gsession-1',
          },
          body: frameWebChannel([[0, ['c', 'test-sid-1', '', 8, 15, 30000]]]),
        });
        return;
      }

      if (req.method() === 'POST' && sid) {
        const targets = parseWebChannelTargets(req.postData());
        for (const t of targets) {
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'ADD', targetIds: [t.targetId] } }],
          ]);
          if (t.path.includes('/documents/users/')) {
            const uid = t.path.split('/documents/users/')[1]!;
            const u = usersByUid.get(uid);
            if (u) {
              const nowIso = new Date().toISOString();
              fsAidCounter += 1;
              fsQueuedFrames.push([
                fsAidCounter,
                [
                  {
                    documentChange: {
                      document: {
                        name: t.path,
                        fields: {
                          uid: { stringValue: u.localId },
                          displayName: { stringValue: u.displayName || 'Pengguna FUJI' },
                          email: { stringValue: u.email },
                          plan: { stringValue: 'FREE' },
                          status: { stringValue: 'active' },
                          dailyLimit: { integerValue: '25' },
                          monthlyLimit: { integerValue: '500' },
                          dailyUsed: { integerValue: '0' },
                          monthlyUsed: { integerValue: '0' },
                          privacyAllowHistory: { booleanValue: true },
                          createdAt: { timestampValue: nowIso },
                          updatedAt: { timestampValue: nowIso },
                        },
                        createTime: nowIso,
                        updateTime: nowIso,
                      },
                      targetIds: [t.targetId],
                    },
                  },
                ],
              ]);
            }
          }
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'CURRENT', targetIds: [t.targetId] } }],
          ]);
          fsAidCounter += 1;
          fsQueuedFrames.push([
            fsAidCounter,
            [{ targetChange: { targetChangeType: 'NO_CHANGE', readTime: new Date().toISOString() } }],
          ]);
        }

        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: frameWebChannel([[1, []]]),
        });
        return;
      }

      if (req.method() === 'GET') {
        const frames = fsQueuedFrames.splice(0, fsQueuedFrames.length);
        if (frames.length === 0) {
          fsAidCounter += 1;
          frames.push([fsAidCounter, [['noop']]]);
        }
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: frameWebChannel(frames),
        });
        return;
      }
    }

    if (url.pathname.includes('/Write/channel')) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: frameWebChannel([[0, ['c', 'test-write-sid', '', 8, 15, 30000]]]),
      });
      return;
    }

    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  // 1. Load app unauthenticated -> AuthView login card must be visible, ChatWorkspace hidden
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  await page.getByRole('heading', { name: 'Masuk ke FUJI AI' }).waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText('Mulai Percakapan dengan FUJI AI').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Lanjutkan dengan Google' }).isVisible(), true);

  // 2. Sign-Up Flow -> creates account, sets displayName, sends verification email, transitions to unverified gate
  const newEmail = `new.tester.${Date.now()}@fuji.test`;
  const newPassword = 'StrongPassword#2026';
  const newName = 'Fuji Integration Tester';

  await page.getByRole('button', { name: 'Daftar', exact: true }).click();
  await page.getByRole('heading', { name: 'Buat Akun Baru' }).waitFor();
  await page.getByPlaceholder('Nama Anda').fill(newName);
  await page.getByPlaceholder('nama@domain.com').fill(newEmail);
  await page.getByPlaceholder('Minimal 6 karakter').fill(newPassword);
  await page.getByRole('button', { name: 'Daftar Akun' }).click();

  await page.getByRole('heading', { name: 'Verifikasi Email Diperlukan' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText(newEmail).isVisible(), true);
  assert.equal(await page.getByText('Mulai Percakapan dengan FUJI AI').count(), 0);

  assert.ok(authApiCalls.some((c) => c.endpoint === 'accounts:signUp' && c.email === newEmail));
  assert.ok(authApiCalls.some((c) => c.endpoint === 'accounts:update' && c.email === newEmail));
  assert.ok(
    authApiCalls.some(
      (c) => c.endpoint === 'accounts:sendOobCode' && c.email === newEmail && c.requestType === 'VERIFY_EMAIL'
    )
  );

  // 3. Resend Email Verification -> sends another VERIFY_EMAIL oobCode and shows confirmation notice
  const oobCountBefore = authApiCalls.filter((c) => c.endpoint === 'accounts:sendOobCode').length;
  await page.getByRole('button', { name: 'Kirim Ulang Email Verifikasi' }).click();
  await page.getByText(`Email verifikasi baru telah dikirim ke ${newEmail}`).waitFor({ timeout: 10_000 });
  const oobCountAfter = authApiCalls.filter((c) => c.endpoint === 'accounts:sendOobCode').length;
  assert.equal(oobCountAfter, oobCountBefore + 1);

  // 4. Refresh while STILL unverified -> stays blocked on Verifikasi Email Diperlukan
  await page.getByRole('button', { name: /Saya Sudah Verifikasi/ }).click();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('heading', { name: 'Verifikasi Email Diperlukan' }).isVisible(), true);
  assert.equal(await page.getByText('Mulai Percakapan dengan FUJI AI').count(), 0);

  // 5. Mark email verified -> click refresh -> transitions into authenticated ChatWorkspace
  const createdUser = usersByEmail.get(newEmail)!;
  createdUser.emailVerified = true;

  await page.getByRole('button', { name: /Saya Sudah Verifikasi/ }).click();
  await page.getByRole('heading', { name: 'Mulai Percakapan dengan FUJI AI' }).waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText(newName).isVisible(), true);
  assert.equal(await page.getByText('25/25').isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Chat Baru' }).isVisible(), true);

  // 6. Sign Out -> returns to AuthView login card
  await page.getByRole('button', { name: 'Keluar' }).click();
  await page.getByRole('heading', { name: 'Masuk ke FUJI AI' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText('Mulai Percakapan dengan FUJI AI').count(), 0);

  // 7. Invalid credential error UI state
  await page.getByPlaceholder('nama@domain.com').fill(newEmail);
  await page.getByPlaceholder('Minimal 6 karakter').fill('WrongPass123!');
  await page.getByRole('button', { name: 'Masuk', exact: true }).last().click();
  await page.getByText('Email atau kata sandi salah.').waitFor({ timeout: 10_000 });

  // 8. auth/operation-not-allowed guidance UI state
  forceOperationNotAllowed = true;
  await page.getByRole('button', { name: 'Masuk', exact: true }).last().click();
  await page.getByText(/Login Email\/Password belum diaktifkan di Firebase Console/).waitFor({ timeout: 10_000 });
  forceOperationNotAllowed = false;

  // 9. Login as existing UNVERIFIED user -> blocked at Verifikasi Email Diperlukan
  await page.getByPlaceholder('nama@domain.com').fill(existingUnverified.email);
  await page.getByPlaceholder('Minimal 6 karakter').fill(existingUnverified.password);
  await page.getByRole('button', { name: 'Masuk', exact: true }).last().click();
  await page.getByRole('heading', { name: 'Verifikasi Email Diperlukan' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText(existingUnverified.email).isVisible(), true);
  assert.equal(await page.getByText('Mulai Percakapan dengan FUJI AI').count(), 0);

  // Sign out from unverified screen -> returns to Login form
  await page.getByRole('button', { name: /Keluar & Gunakan Akun Lain/ }).click();
  await page.getByRole('heading', { name: 'Masuk ke FUJI AI' }).waitFor({ timeout: 10_000 });

  // 10. Login as VERIFIED user -> enters ChatWorkspace directly
  await page.getByPlaceholder('nama@domain.com').fill(newEmail);
  await page.getByPlaceholder('Minimal 6 karakter').fill(newPassword);
  await page.getByRole('button', { name: 'Masuk', exact: true }).last().click();
  await page.getByRole('heading', { name: 'Mulai Percakapan dengan FUJI AI' }).waitFor({ timeout: 15_000 });
  assert.equal(await page.getByPlaceholder(/Tulis pesan untuk FUJI AI/).isVisible(), true);

  assert.deepEqual(pageErrors, []);
});
