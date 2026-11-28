import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  DailyQuotaTracker,
  RATE_LIMIT_MAX,
  RATE_WINDOW_MS,
  RequestIdempotencyCache,
  SlidingWindowRateLimiter,
  buildGeminiAttachmentPart,
  ensureWavBuffer,
  extractDocxText,
  normalizeAttachmentMimeType,
  parseGeminiErrorInfo,
  parseServiceAccountPrivateKey,
  stripMarkdownForSpeech,
  verifyMidtransSignature,
  verifyStripeSignature,
} from '../server/securityUtils';
import { isQuotaExhaustedError, withRetry } from '../src/utils/retry';
import { DEFAULT_PLANS, DOCX_MIME, MODEL_CATALOG, mergePlansWithDefaults } from '../src/types';
import { resolveFileMimeType, validateUploadFile } from '../src/utils/fileValidation';
import {
  classifyError,
  formatAuditDetail,
  sanitizeAuditTargetId,
} from '../src/utils/errorClassifier';

// Minimal valid ZIP builder (store method 0) so we can test genuine mammoth DOCX parsing without mocks
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localRecord = Buffer.concat([localHeader, nameBuf, dataBuf]);
    localParts.push(localRecord);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localRecord.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test('SlidingWindowRateLimiter enforces per-UID ceiling and resets after window', () => {
  const limiter = new SlidingWindowRateLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < RATE_LIMIT_MAX; i++) {
    assert.equal(limiter.allow('user_a', t0 + i), true);
  }
  assert.equal(limiter.allow('user_a', t0 + RATE_LIMIT_MAX + 1), false);
  assert.equal(limiter.allow('user_b', t0 + 1), true);
  assert.equal(limiter.allow('user_a', t0 + RATE_WINDOW_MS + 100), true);
});

test('DailyQuotaTracker enforces dailyLimit and resets on next UTC day', () => {
  const tracker = new DailyQuotaTracker();
  assert.deepEqual(tracker.tryConsume('u1', 0, '2026-11-24'), { allowed: false, used: 0 });
  assert.deepEqual(tracker.tryConsume('u1', 2, '2026-11-24'), { allowed: true, used: 1 });
  assert.deepEqual(tracker.tryConsume('u1', 2, '2026-11-24'), { allowed: true, used: 2 });
  assert.deepEqual(tracker.tryConsume('u1', 2, '2026-11-24'), { allowed: false, used: 2 });
  tracker.refund('u1', '2026-11-24');
  assert.deepEqual(tracker.tryConsume('u1', 2, '2026-11-24'), { allowed: true, used: 2 });
  assert.deepEqual(tracker.tryConsume('u1', 2, '2026-11-25'), { allowed: true, used: 1 });
});

test('RequestIdempotencyCache blocks duplicate requestId within TTL', () => {
  const cache = new RequestIdempotencyCache();
  const t0 = 50_000;
  assert.equal(cache.claim('uid:req-1', t0), true);
  assert.equal(cache.claim('uid:req-1', t0 + 1000), false);
  assert.equal(cache.claim('uid:req-2', t0 + 1000), true);
  assert.equal(cache.claim('uid:req-1', t0 + 6 * 60_000), true);
});

test('verifyStripeSignature validates HMAC-SHA256 and rejects tampered payloads', () => {
  const secret = 'whsec_test_secret_123';
  const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const ts = '1700000000';
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');

  assert.equal(verifyStripeSignature(payload, `t=${ts},v1=${sig}`, secret).valid, true);
  assert.equal(verifyStripeSignature(`${payload} `, `t=${ts},v1=${sig}`, secret).valid, false);
  assert.equal(verifyStripeSignature(payload, `t=${ts},v1=bad`, secret).valid, false);
  assert.equal(verifyStripeSignature(payload, undefined, secret).valid, false);
  assert.equal(verifyStripeSignature(payload, `t=${ts},v1=${sig}`, undefined).valid, false);
});

test('verifyMidtransSignature validates SHA-512 signature and rejects invalid requests', () => {
  const serverKey = 'SB-Mid-server-TESTKEY';
  const body = {
    order_id: 'FUJI-PRO-123',
    status_code: '200',
    gross_amount: '249000.00',
  };
  const validSig = crypto
    .createHash('sha512')
    .update(`${body.order_id}${body.status_code}${body.gross_amount}${serverKey}`)
    .digest('hex');

  assert.equal(verifyMidtransSignature({ ...body, signature_key: validSig }, serverKey).valid, true);
  assert.equal(
    verifyMidtransSignature({ ...body, gross_amount: '100.00', signature_key: validSig }, serverKey).valid,
    false
  );
  assert.equal(verifyMidtransSignature({ order_id: 'x' }, serverKey).statusCode, 400);
  assert.equal(verifyMidtransSignature({ ...body, signature_key: validSig }, undefined).statusCode, 503);
});

test('withRetry retries transient 503 errors and immediately rejects 400 errors', async () => {
  let transientCalls = 0;
  const result = await withRetry(
    async () => {
      transientCalls += 1;
      if (transientCalls < 2) {
        const err = new Error('503 Service Unavailable') as Error & { status?: number };
        err.status = 503;
        throw err;
      }
      return 'ok';
    },
    { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 30 }
  );
  assert.equal(result, 'ok');
  assert.equal(transientCalls, 2);

  let nonTransientCalls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        nonTransientCalls += 1;
        const err = new Error('400 Bad Request') as Error & { status?: number };
        err.status = 400;
        throw err;
      },
      { maxAttempts: 3, baseDelayMs: 10 }
    )
  );
  assert.equal(nonTransientCalls, 1);
});

test('extractDocxText parses genuine DOCX archive text via mammoth', async () => {
  const docxBuffer = buildMinimalZip([
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'word/document.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:body><w:p><w:r><w:t>Laporan Kuartal FUJI AI v4</w:t></w:r></w:p></w:body>' +
        '</w:document>',
    },
  ]);

  const extracted = await extractDocxText(docxBuffer.toString('base64'));
  assert.match(extracted, /Laporan Kuartal FUJI AI v4/);
});

test('validateUploadFile and resolveFileMimeType enforce upload policy including DOCX, MD, CSV and strict avatar formats', () => {
  const makeMockFile = (name: string, type: string, size: number) =>
    ({ name, type, size }) as unknown as File;

  assert.equal(validateUploadFile(makeMockFile('doc.docx', '', 1024)), null);
  assert.equal(resolveFileMimeType(makeMockFile('doc.docx', '', 1024)), DOCX_MIME);
  assert.equal(resolveFileMimeType(makeMockFile('notes.md', '', 512)), 'text/markdown');
  assert.equal(resolveFileMimeType(makeMockFile('data.csv', '', 512)), 'text/csv');
  assert.equal(validateUploadFile(makeMockFile('photo.png', 'image/png', 1024)), null);
  assert.notEqual(validateUploadFile(makeMockFile('malware.exe', 'application/x-msdownload', 1024)), null);
  assert.notEqual(validateUploadFile(makeMockFile('huge.pdf', 'application/pdf', 25 * 1024 * 1024)), null);
  assert.notEqual(validateUploadFile(makeMockFile('avatar.png', 'image/png', 3 * 1024 * 1024), true), null);
  assert.notEqual(validateUploadFile(makeMockFile('avatar.svg', 'image/svg+xml', 1024), true), null);
  assert.equal(validateUploadFile(makeMockFile('avatar.webp', 'image/webp', 1024), true), null);
});

test('ensureWavBuffer preserves RIFF/WAV and compressed formats while wrapping raw L16 PCM', () => {
  const wavHeader = Buffer.alloc(44);
  wavHeader.write('RIFF', 0, 'ascii');
  wavHeader.write('WAVE', 8, 'ascii');
  const existingWav = Buffer.concat([wavHeader, Buffer.from([1, 2, 3, 4])]);
  const preserved = ensureWavBuffer(existingWav, 'audio/wav');
  assert.equal(preserved.mimeType, 'audio/wav');
  assert.equal(preserved.buffer.length, existingWav.length);

  const mp3Buf = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const mp3Res = ensureWavBuffer(mp3Buf, 'audio/mpeg; codecs=mp3');
  assert.equal(mp3Res.mimeType, 'audio/mpeg');
  assert.equal(mp3Res.buffer.length, mp3Buf.length);

  const rawPcm = Buffer.alloc(480, 0x10);
  const wrapped = ensureWavBuffer(rawPcm, 'audio/L16;rate=24000');
  assert.equal(wrapped.mimeType, 'audio/wav');
  assert.equal(wrapped.buffer.length, 44 + rawPcm.length);
  assert.equal(wrapped.buffer.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wrapped.buffer.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wrapped.buffer.readUInt32LE(24), 24000);
  assert.equal(wrapped.buffer.readUInt32LE(40), rawPcm.length);
});

test('stripMarkdownForSpeech cleans markdown syntax cleanly for TTS', () => {
  const input = '## Judul Utama\nHalo **Fuji**, lihat [link](https://example.com) dan `kode`.\n```ts\nconst x = 1;\n```';
  const cleaned = stripMarkdownForSpeech(input);
  assert.equal(cleaned.includes('**'), false);
  assert.equal(cleaned.includes('##'), false);
  assert.equal(cleaned.includes('https://example.com'), false);
  assert.match(cleaned, /Judul Utama/);
  assert.match(cleaned, /Halo Fuji/);
  assert.match(cleaned, /blok kode/);
});

test('classifyError produces actionable recovery steps for timeouts, Gemini API failures, and Firestore errors', () => {
  const timeoutErr = Object.assign(new Error('Permintaan melebihi batas waktu (45 detik).'), {
    name: 'TimeoutError',
  });
  const classifiedTimeout = classifyError(timeoutErr, { source: '/api/ai/chat/stream' });
  assert.equal(classifiedTimeout.category, 'NETWORK_TIMEOUT');
  assert.equal(classifiedTimeout.targetType, 'network');
  assert.equal(classifiedTimeout.canRetry, true);
  assert.ok(classifiedTimeout.recoverySteps.length >= 2);

  const geminiQuotaErr = new Error('RESOURCE_EXHAUSTED: Quota exceeded for gemini-4-hydrogen');
  const classifiedGemini = classifyError(geminiQuotaErr, {
    source: '/api/ai/tts',
    httpStatus: 429,
  });
  assert.equal(classifiedGemini.category, 'GEMINI_API_FAILURE');
  assert.equal(classifiedGemini.targetType, 'gemini_api');
  assert.equal(classifiedGemini.actionLink?.target, 'help');
  assert.ok(classifiedGemini.recoverySteps.length >= 2);

  const userQuotaErr = new Error('Kuota harian Anda telah habis.');
  const classifiedUserQuota = classifyError(userQuotaErr, { source: 'ChatWorkspace.send' });
  assert.equal(classifiedUserQuota.actionLink?.target, 'dashboard');

  const firestoreJsonErr = new Error(
    JSON.stringify({
      error: 'Missing or insufficient permissions.',
      operationType: 'create',
      path: 'conversations/conv_123',
    })
  );
  const classifiedFs = classifyError(firestoreJsonErr, { source: 'createConversation' });
  assert.equal(classifiedFs.category, 'CLIENT_ERROR');
  assert.equal(classifiedFs.targetType, 'client');
  assert.match(classifiedFs.message, /conversations\/conv_123/);
  assert.equal(classifiedFs.actionLink?.target, 'reload');

  assert.equal(sanitizeAuditTargetId('/api/ai/chat/stream?x=1'), 'api/ai/chat/stream_x_1');
  const detail = formatAuditDetail(classifiedGemini);
  assert.ok(detail.length <= 1000);
  assert.match(detail, /\/api\/ai\/tts/);
});

test('parseGeminiErrorInfo and classifyError unwrap nested 429 RESOURCE_EXHAUSTED payloads and skip futile retries', async () => {
  const nestedApiErr = new Error(
    JSON.stringify({
      error: {
        message: JSON.stringify({
          error: {
            code: 429,
            message:
              'You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen. Please retry in 19m47.090104502s.',
            status: 'RESOURCE_EXHAUSTED',
          },
        }),
      },
    })
  );

  assert.equal(isQuotaExhaustedError(nestedApiErr), true);

  let attempts = 0;
  await assert.rejects(
    withRetry(
      async () => {
        attempts += 1;
        throw nestedApiErr;
      },
      { maxAttempts: 3, baseDelayMs: 5 }
    )
  );
  assert.equal(attempts, 1);

  const parsed = parseGeminiErrorInfo(nestedApiErr, 'gemini-4-hydrogen');
  assert.equal(parsed.httpStatus, 429);
  assert.equal(parsed.statusCode, 'RESOURCE_EXHAUSTED');
  assert.equal(parsed.isQuotaExceeded, true);
  assert.equal(parsed.isFreeTierDailyLimit, true);
  assert.equal(parsed.retryAfter, '19m47s');
  assert.equal(parsed.model, 'gemini-4-hydrogen');
  assert.match(parsed.message, /Kuota gratis harian Gemini API/);
  assert.equal(parsed.message.includes('{'), false);

  const classifiedClient = classifyError(nestedApiErr, {
    source: '/api/ai/chat/stream',
    category: 'GEMINI_API_FAILURE',
  });
  assert.equal(classifiedClient.httpStatus, 429);
  assert.equal(classifiedClient.category, 'GEMINI_API_FAILURE');
  assert.equal(classifiedClient.message.includes('{"error"'), false);
  assert.ok(classifiedClient.recoverySteps.some((s) => s.includes('gemini-3.1-flash-lite')));
});

test('parseServiceAccountPrivateKey normalizes escaped/single-line/JSON PEMs and rejects malformed keys safely', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const escapedQuoted = `"${privateKey.replace(/\n/g, '\\n')}"`;
  const singleLineSpaced = privateKey.replace(/\n/g, ' ');
  const saJson = JSON.stringify({
    client_email: 'sa@example.iam.gserviceaccount.com',
    private_key: privateKey,
  });
  const base64Wrapped = Buffer.from(privateKey, 'utf8').toString('base64');

  assert.ok(parseServiceAccountPrivateKey(escapedQuoted)?.privateKey.includes('BEGIN PRIVATE KEY'));
  assert.ok(parseServiceAccountPrivateKey(singleLineSpaced)?.privateKey.includes('\n'));
  const fromJson = parseServiceAccountPrivateKey(saJson);
  assert.equal(fromJson?.clientEmail, 'sa@example.iam.gserviceaccount.com');
  assert.ok(fromJson?.privateKey.includes('BEGIN PRIVATE KEY'));
  assert.ok(parseServiceAccountPrivateKey(base64Wrapped)?.privateKey.includes('BEGIN PRIVATE KEY'));

  // Malformed / placeholder inputs must safely return null instead of throwing OpenSSL DECODER error
  assert.equal(parseServiceAccountPrivateKey(''), null);
  assert.equal(parseServiceAccountPrivateKey('invalid-key-value'), null);
  assert.equal(parseServiceAccountPrivateKey('-----BEGIN PRIVATE KEY-----\nnot-valid-der\n-----END PRIVATE KEY-----'), null);
});

test('normalizeAttachmentMimeType and buildGeminiAttachmentPart convert text/markdown/csv safely and keep binary inlineData', async () => {
  assert.equal(normalizeAttachmentMimeType('readme.md', 'application/octet-stream'), 'text/markdown');
  assert.equal(normalizeAttachmentMimeType('report.csv', ''), 'text/csv');
  assert.equal(normalizeAttachmentMimeType('voice.m4a', 'audio/x-m4a'), 'audio/mp4');

  const mdPart = await buildGeminiAttachmentPart({
    name: 'notes.md',
    mimeType: 'text/markdown',
    dataBase64: Buffer.from('# Judul\nIsi catatan penting', 'utf8').toString('base64'),
  });
  assert.equal(typeof mdPart.text, 'string');
  assert.match(String(mdPart.text), /notes\.md/);
  assert.match(String(mdPart.text), /Isi catatan penting/);
  assert.equal('inlineData' in mdPart, false);

  const emptyTxtPart = await buildGeminiAttachmentPart({
    name: 'empty.txt',
    mimeType: 'text/plain',
    dataBase64: '',
  });
  assert.match(String(emptyTxtPart.text), /kosong/);

  const imgBase64 = Buffer.from([137, 80, 78, 71]).toString('base64');
  const imgPart = await buildGeminiAttachmentPart({
    name: 'shot.png',
    mimeType: 'image/png',
    dataBase64: imgBase64,
  });
  assert.deepEqual(imgPart, {
    inlineData: { mimeType: 'image/png', data: imgBase64 },
  });
});

test('parseGeminiErrorInfo and classifyError distinguish Gemini API auth, Firebase auth, Firestore quota/streaming, and user vs Gemini quotas', () => {
  // 1. Missing GEMINI_API_KEY
  const missingKeyParsed = parseGeminiErrorInfo(new Error('GEMINI_API_KEY belum dikonfigurasi di environment server.'), 'gemini-4-hydrogen');
  assert.equal(missingKeyParsed.httpStatus, 503);
  assert.equal(missingKeyParsed.statusCode, 'GEMINI_API_KEY_MISSING');
  assert.equal(missingKeyParsed.isAuthError, true);

  // 2. Nested Google API_KEY_INVALID (400 INVALID_ARGUMENT with details[0].reason)
  const invalidKeyErr = new Error(
    JSON.stringify({
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        status: 'INVALID_ARGUMENT',
        details: [{ reason: 'API_KEY_INVALID' }],
      },
    })
  );
  const parsedInvalidKey = parseGeminiErrorInfo(invalidKeyErr, 'gemini-4-hydrogen');
  assert.equal(parsedInvalidKey.httpStatus, 401);
  assert.equal(parsedInvalidKey.statusCode, 'GEMINI_API_KEY_INVALID');
  assert.equal(parsedInvalidKey.isAuthError, true);

  const classifiedGeminiAuth = classifyError(invalidKeyErr, { source: '/api/ai/chat/stream' });
  assert.equal(classifiedGeminiAuth.category, 'GEMINI_API_FAILURE');
  assert.equal(classifiedGeminiAuth.code, 'GEMINI_API_KEY_INVALID');
  assert.equal(classifiedGeminiAuth.actionLink?.target, 'help');
  assert.match(classifiedGeminiAuth.title, /Autentikasi Gemini API Key Gagal/);

  // 3. Firebase Auth error on /api/ai/chat/stream must NOT be misclassified as Gemini API key error
  const firebaseAuthErr = Object.assign(new Error('Token otorisasi tidak ditemukan. Silakan login kembali.'), {
    httpStatus: 401,
    code: 'FIREBASE_AUTH_MISSING',
  });
  const classifiedFirebaseAuth = classifyError(firebaseAuthErr, {
    source: '/api/ai/chat/stream',
    httpStatus: 401,
    code: 'FIREBASE_AUTH_MISSING',
  });
  assert.equal(classifiedFirebaseAuth.category, 'CLIENT_ERROR');
  assert.equal(classifiedFirebaseAuth.code, 'FIREBASE_AUTH_MISSING');
  assert.equal(classifiedFirebaseAuth.actionLink?.target, 'reload');
  assert.match(classifiedFirebaseAuth.title, /Firebase/);

  // 4. Firestore quota must NEVER be swallowed as Gemini/User AI quota
  const fsQuotaErr = new Error(
    JSON.stringify({
      error: "Quota exceeded for quota metric 'Free daily read units per project'.",
      operationType: 'list',
      path: 'messages?userId=u1&conversationId=c1',
    })
  );
  const classifiedFsQuota = classifyError(fsQuotaErr, { source: 'subscribeMessages' });
  assert.equal(classifiedFsQuota.code, 'FIRESTORE_QUOTA');
  assert.equal(classifiedFsQuota.category, 'CLIENT_ERROR');
  assert.ok(classifiedFsQuota.recoverySteps.some((s) => s.includes('console.firebase.google.com')));

  // 5. Firestore streaming disconnect/timeout
  const fsStreamErr = Object.assign(
    new Error(
      JSON.stringify({
        error: 'The client is offline.',
        operationType: 'list',
        path: 'messages?userId=u1&conversationId=c1',
      })
    ),
    { code: 'unavailable' }
  );
  const classifiedFsStream = classifyError(fsStreamErr, { source: 'subscribeMessages' });
  assert.equal(classifiedFsStream.category, 'NETWORK_TIMEOUT');
  assert.equal(classifiedFsStream.code, 'FIRESTORE_STREAM_TIMEOUT');
  assert.equal(classifiedFsStream.canRetry, true);

  // 6. User daily quota vs Gemini RESOURCE_EXHAUSTED
  const userQuotaErr = classifyError(new Error('Kuota harian Anda telah habis.'), {
    source: '/api/ai/chat/stream',
    httpStatus: 429,
    code: 'USER_DAILY_QUOTA',
  });
  assert.equal(userQuotaErr.code, 'USER_DAILY_QUOTA');
  assert.equal(userQuotaErr.actionLink?.target, 'dashboard');
});

test('mergePlansWithDefaults safely merges partial Firestore plans with FREE, BASIC, PRO, PREMIUM defaults', () => {
  const merged = mergePlansWithDefaults({
    FREE: { dailyLimit: 40, monthlyLimit: 800 },
    PRO: { priceIdr: 199000 },
  });

  assert.equal(merged.FREE.dailyLimit, 40);
  assert.equal(merged.FREE.monthlyLimit, 800);
  assert.equal(merged.FREE.name, DEFAULT_PLANS.FREE.name);
  assert.deepEqual(merged.FREE.features, DEFAULT_PLANS.FREE.features);

  assert.equal(merged.BASIC.dailyLimit, DEFAULT_PLANS.BASIC.dailyLimit);
  assert.equal(merged.PRO.priceIdr, 199000);
  assert.equal(merged.PRO.dailyLimit, DEFAULT_PLANS.PRO.dailyLimit);
  assert.equal(merged.PREMIUM.monthlyLimit, DEFAULT_PLANS.PREMIUM.monthlyLimit);

  const catalogIds = new Set(MODEL_CATALOG.map((m) => m.id));
  for (const planId of ['FREE', 'BASIC', 'PRO', 'PREMIUM'] as const) {
    for (const modelId of merged[planId].allowedModels) {
      assert.equal(catalogIds.has(modelId), true, `Unknown model ${modelId} in plan ${planId}`);
    }
  }
});
