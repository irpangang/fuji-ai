import crypto from 'crypto';
import mammoth from 'mammoth';

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const RATE_LIMIT_MAX = 25;
export const RATE_WINDOW_MS = 60_000;
const REQUEST_ID_TTL_MS = 5 * 60_000;

/**
 * Normalizes and validates an optional PEM private key string (supporting escaped \n,
 * surrounding quotes, single-line space-separated PEM bodies, base64-wrapped PEM,
 * or full service-account JSON). Returns null if empty or not a valid private key.
 */
export function parseServiceAccountPrivateKey(
  raw: string | undefined
): { privateKey: string; clientEmail?: string } | null {
  if (!raw || typeof raw !== 'string') return null;

  let candidate = raw.trim();
  if (!candidate) return null;

  // Strip matching outer quotes if present
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate) return null;

  let extractedEmail: string | undefined;

  // Handle full service account JSON if pasted into FIREBASE_PRIVATE_KEY
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate) as { private_key?: unknown; client_email?: unknown };
      if (typeof parsed.client_email === 'string' && parsed.client_email.trim()) {
        extractedEmail = parsed.client_email.trim();
      }
      if (typeof parsed.private_key === 'string' && parsed.private_key.trim()) {
        candidate = parsed.private_key.trim();
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }

  // Handle base64-encoded PEM if user encoded the key
  if (!candidate.includes('BEGIN ') && /^[A-Za-z0-9+/=\s]+$/.test(candidate) && candidate.length > 64) {
    try {
      const decoded = Buffer.from(candidate.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
      if (decoded.includes('-----BEGIN ') && decoded.includes('PRIVATE KEY-----')) {
        candidate = decoded;
      }
    } catch {
      // Ignore invalid base64
    }
  }

  // Unescape double/single escaped newlines and normalize CRLF
  candidate = candidate
    .replace(/\\\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  // Reconstruct single-line PEMs where newlines were collapsed into spaces
  const pemMatch = candidate.match(
    /^(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)([\s\S]+?)(-----END [A-Z0-9 ]*PRIVATE KEY-----)$/
  );
  if (!pemMatch) {
    return null;
  }

  const header = pemMatch[1]!;
  const body = pemMatch[2]!.replace(/\s+/g, '');
  const footer = pemMatch[3]!;
  if (!body) return null;

  const wrappedBody = body.match(/.{1,64}/g)?.join('\n') || body;
  const normalizedPem = `${header}\n${wrappedBody}\n${footer}\n`;

  try {
    crypto.createPrivateKey(normalizedPem);
    return { privateKey: normalizedPem, clientEmail: extractedEmail };
  } catch {
    return null;
  }
}

export function verifyStripeSignature(
  rawBody: string,
  sigHeader: string | undefined,
  webhookSecret: string | undefined
): { valid: boolean; reason?: string } {
  if (!webhookSecret) {
    return { valid: false, reason: 'Verifikasi webhook belum diaktifkan.' };
  }
  if (!sigHeader || typeof sigHeader !== 'string') {
    return { valid: false, reason: 'Header Stripe-Signature tidak ada.' };
  }
  const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=') as [string, string]));
  const timestamp = parts.t;
  const signature = parts.v1;
  if (!timestamp || !signature) {
    return { valid: false, reason: 'Format tanda tangan Stripe tidak valid.' };
  }
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'Verifikasi tanda tangan webhook Stripe gagal.' };
  }
  return { valid: true };
}

export function verifyMidtransSignature(
  payload: {
    order_id?: string;
    status_code?: string;
    gross_amount?: string | number;
    signature_key?: string;
  },
  serverKey: string | undefined
): { valid: boolean; reason?: string; statusCode?: number } {
  if (!serverKey) {
    return { valid: false, reason: 'Verifikasi webhook belum diaktifkan.', statusCode: 503 };
  }
  const { order_id, status_code, gross_amount, signature_key } = payload || {};
  if (!order_id || !status_code || gross_amount === undefined || !signature_key) {
    return { valid: false, reason: 'Payload webhook Midtrans tidak lengkap.', statusCode: 400 };
  }
  const expected = crypto
    .createHash('sha512')
    .update(`${order_id}${status_code}${gross_amount}${serverKey}`)
    .digest('hex');

  const sigBuf = Buffer.from(signature_key, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'Tanda tangan webhook Midtrans tidak valid.', statusCode: 401 };
  }
  return { valid: true };
}

export class SlidingWindowRateLimiter {
  private readonly store = new Map<string, number[]>();
  constructor(
    private readonly maxRequests = RATE_LIMIT_MAX,
    private readonly windowMs = RATE_WINDOW_MS
  ) {}

  allow(uid: string, now = Date.now()): boolean {
    const timestamps = (this.store.get(uid) || []).filter((t) => now - t < this.windowMs);
    if (timestamps.length >= this.maxRequests) {
      this.store.set(uid, timestamps);
      return false;
    }
    timestamps.push(now);
    this.store.set(uid, timestamps);
    return true;
  }

  get trackedUsersCount(): number {
    return this.store.size;
  }
}

export class DailyQuotaTracker {
  private readonly store = new Map<string, { dayKey: string; count: number }>();

  tryConsume(
    uid: string,
    dailyLimit: number,
    dayKey = new Date().toISOString().slice(0, 10)
  ): { allowed: boolean; used: number } {
    if (dailyLimit <= 0) {
      return { allowed: false, used: 0 };
    }
    const existing = this.store.get(uid);
    if (!existing || existing.dayKey !== dayKey) {
      this.store.set(uid, { dayKey, count: 1 });
      return { allowed: true, used: 1 };
    }
    if (existing.count >= dailyLimit) {
      return { allowed: false, used: existing.count };
    }
    existing.count += 1;
    return { allowed: true, used: existing.count };
  }

  refund(uid: string, dayKey = new Date().toISOString().slice(0, 10)): void {
    const existing = this.store.get(uid);
    if (existing && existing.dayKey === dayKey && existing.count > 0) {
      existing.count -= 1;
    }
  }
}

export class RequestIdempotencyCache {
  private readonly seen = new Map<string, number>();

  /**
   * Returns true if this requestId is fresh (not seen within TTL).
   * Returns false if duplicate.
   */
  claim(key: string, now = Date.now()): boolean {
    if (!key) return true;
    for (const [k, exp] of this.seen.entries()) {
      if (exp <= now) this.seen.delete(k);
    }
    const existingExp = this.seen.get(key);
    if (existingExp && existingExp > now) {
      return false;
    }
    this.seen.set(key, now + REQUEST_ID_TTL_MS);
    return true;
  }
}

export async function extractDocxText(dataBase64: string): Promise<string> {
  const buffer = Buffer.from(dataBase64, 'base64');
  const result = await mammoth.extractRawText({ buffer });
  const text = (result.value || '').trim();
  if (!text) {
    throw new Error('Dokumen DOCX tidak memiliki teks yang dapat diekstrak.');
  }
  return text;
}

export function normalizeAttachmentMimeType(fileName: string, rawMimeType?: string): string {
  const lowerName = fileName.toLowerCase();
  const baseMime = (rawMimeType || '').split(';')[0]?.trim().toLowerCase() || '';

  if (lowerName.endsWith('.docx') || baseMime === DOCX_MIME) return DOCX_MIME;
  if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) return 'text/markdown';
  if (lowerName.endsWith('.csv')) return 'text/csv';
  if (lowerName.endsWith('.json')) return 'application/json';
  if (lowerName.endsWith('.txt') || lowerName.endsWith('.log')) return 'text/plain';
  if (lowerName.endsWith('.pdf')) return 'application/pdf';
  if (baseMime === 'audio/x-wav') return 'audio/wav';
  if (baseMime === 'audio/x-m4a' || baseMime === 'audio/m4a') return 'audio/mp4';
  if (baseMime && baseMime !== 'application/octet-stream') return baseMime;
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.gif')) return 'image/gif';
  if (lowerName.endsWith('.mp3')) return 'audio/mpeg';
  if (lowerName.endsWith('.wav')) return 'audio/wav';
  if (lowerName.endsWith('.ogg')) return 'audio/ogg';
  if (lowerName.endsWith('.webm')) return 'audio/webm';
  return 'application/octet-stream';
}

const TEXT_ATTACHMENT_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/xml',
  'text/xml',
  'text/html',
]);

export async function buildGeminiAttachmentPart(att: {
  name: string;
  mimeType: string;
  dataBase64: string;
}): Promise<Record<string, unknown>> {
  const normalizedMime = normalizeAttachmentMimeType(att.name, att.mimeType);

  if (normalizedMime === DOCX_MIME) {
    const docxText = await extractDocxText(att.dataBase64);
    return { text: `[Isi Dokumen DOCX "${att.name}"]:\n${docxText}` };
  }

  if (normalizedMime.startsWith('text/') || TEXT_ATTACHMENT_MIMES.has(normalizedMime)) {
    const rawText = Buffer.from(att.dataBase64, 'base64').toString('utf8').replace(/\0/g, '').trim();
    if (!rawText) {
      return { text: `[File "${att.name}" kosong.]` };
    }
    return { text: `[Isi File "${att.name}" (${normalizedMime})]:\n${rawText.slice(0, 200_000)}` };
  }

  return {
    inlineData: {
      mimeType: normalizedMime,
      data: att.dataBase64,
    },
  };
}

export function ensureWavBuffer(
  audioBuf: Buffer,
  rawMimeType?: string
): { buffer: Buffer; mimeType: string } {
  const isRiffWave =
    audioBuf.length >= 12 &&
    audioBuf.toString('ascii', 0, 4) === 'RIFF' &&
    audioBuf.toString('ascii', 8, 12) === 'WAVE';
  if (isRiffWave) {
    return { buffer: audioBuf, mimeType: 'audio/wav' };
  }

  const normalizedMime = (rawMimeType || '').split(';')[0]?.trim().toLowerCase() || '';
  if (
    normalizedMime === 'audio/mpeg' ||
    normalizedMime === 'audio/mp3' ||
    normalizedMime === 'audio/ogg' ||
    normalizedMime === 'audio/webm' ||
    normalizedMime === 'audio/mp4'
  ) {
    return { buffer: audioBuf, mimeType: normalizedMime };
  }

  // Raw L16 PCM (default 24kHz, mono, 16-bit little-endian): wrap with 44-byte RIFF/WAV header
  const rateMatch = rawMimeType?.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Math.max(8000, Math.min(96000, Number(rateMatch[1]))) : 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = audioBuf.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  return { buffer: Buffer.concat([header, audioBuf]), mimeType: 'audio/wav' };
}

export function stripMarkdownForSpeech(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, ' blok kode ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ParsedGeminiError {
  httpStatus: number;
  statusCode?: string;
  retryAfter?: string;
  model?: string;
  isQuotaExceeded: boolean;
  isFreeTierDailyLimit: boolean;
  isAuthError: boolean;
  message: string;
}

export function parseGeminiErrorInfo(err: unknown, requestedModel?: string): ParsedGeminiError {
  const rawBase =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message)
          : 'Gagal berkomunikasi dengan Gemini API.';

  const errObj = (err && typeof err === 'object' ? err : {}) as {
    status?: number | string;
    code?: number;
  };

  let httpStatus = typeof errObj.code === 'number' ? errObj.code : typeof errObj.status === 'number' ? errObj.status : 500;
  let statusCode = typeof errObj.status === 'string' ? errObj.status : undefined;
  let detailReason: string | undefined;
  let currentMsg = rawBase.replace(/^ApiError:\s*/i, '').trim();

  // Unwrap nested Google GenAI SDK JSON error payloads (up to 3 layers)
  for (let depth = 0; depth < 3; depth++) {
    const trimmed = currentMsg.trim();
    if (!trimmed.startsWith('{')) break;
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: {
          code?: number;
          status?: string;
          message?: string;
          details?: Array<{ reason?: string }>;
        };
        code?: number;
        status?: string;
        message?: string;
        details?: Array<{ reason?: string }>;
      };
      const inner = parsed.error ?? parsed;
      if (typeof inner.code === 'number') httpStatus = inner.code;
      if (typeof inner.status === 'string') statusCode = inner.status;
      if (Array.isArray(inner.details)) {
        const foundReason = inner.details.find((d) => typeof d?.reason === 'string')?.reason;
        if (foundReason) detailReason = foundReason;
      }
      if (typeof inner.message === 'string' && inner.message.trim()) {
        currentMsg = inner.message.trim();
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  const lower = currentMsg.toLowerCase();

  // Missing server GEMINI_API_KEY configuration
  if (lower.includes('gemini_api_key belum dikonfigurasi')) {
    return {
      httpStatus: 503,
      statusCode: 'GEMINI_API_KEY_MISSING',
      model: requestedModel,
      isQuotaExceeded: false,
      isFreeTierDailyLimit: false,
      isAuthError: true,
      message: 'GEMINI_API_KEY belum dikonfigurasi di environment server. Tambahkan API key yang valid di Settings > Secrets.',
    };
  }

  // Invalid / expired / unauthorized Gemini API key
  const isInvalidKeyOrAuth =
    detailReason === 'API_KEY_INVALID' ||
    statusCode === 'UNAUTHENTICATED' ||
    httpStatus === 401 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('api key expired') ||
    lower.includes('api key has expired') ||
    (httpStatus === 403 && (lower.includes('api key') || statusCode === 'PERMISSION_DENIED'));

  if (isInvalidKeyOrAuth) {
    return {
      httpStatus: httpStatus === 403 ? 403 : 401,
      statusCode:
        detailReason === 'API_KEY_INVALID' || lower.includes('api key')
          ? 'GEMINI_API_KEY_INVALID'
          : statusCode || 'GEMINI_UNAUTHENTICATED',
      model: requestedModel,
      isQuotaExceeded: false,
      isFreeTierDailyLimit: false,
      isAuthError: true,
      message: `Autentikasi Gemini API ditolak (${detailReason || statusCode || `HTTP ${httpStatus}`}). Periksa validitas dan izin GEMINI_API_KEY di Settings > Secrets.`,
    };
  }

  const isQuotaExceeded =
    httpStatus === 429 ||
    statusCode === 'RESOURCE_EXHAUSTED' ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota exceeded');
  const isFreeTierDailyLimit =
    lower.includes('free_tier_requests') ||
    lower.includes('generaterequestsperday') ||
    lower.includes('free tier');

  const retryMatch = currentMsg.match(/retry in\s+([0-9]+m[0-9]+(?:\.[0-9]+)?s|[0-9]+(?:\.[0-9]+)?s|[0-9]+h[0-9]+m)/i);
  const retryAfter = retryMatch
    ? retryMatch[1].replace(/\.[0-9]+s$/, 's')
    : undefined;

  const modelMatch = currentMsg.match(/model:\s*([a-z0-9\-]+(?:\.[a-z0-9\-]+)*)/i);
  const model = modelMatch?.[1] || requestedModel;

  if (isQuotaExceeded) {
    const targetModelLabel = model ? ` untuk model "${model}"` : '';
    const waitHint = retryAfter ? ` Coba lagi dalam sekitar ${retryAfter},` : '';
    const message = isFreeTierDailyLimit
      ? `Kuota gratis harian Gemini API${targetModelLabel} telah habis (RESOURCE_EXHAUSTED).${waitHint} pilih model alternatif atau aktifkan Billing / Paid API Key di Settings > Secrets untuk kuota lebih tinggi.`
      : `Batas permintaan Gemini API${targetModelLabel} sementara tercapai (RESOURCE_EXHAUSTED).${waitHint} silakan tunggu beberapa saat atau periksa kuota API key Anda di Settings > Secrets.`;
    return {
      httpStatus: 429,
      statusCode: statusCode || 'RESOURCE_EXHAUSTED',
      retryAfter,
      model,
      isQuotaExceeded: true,
      isFreeTierDailyLimit,
      isAuthError: false,
      message,
    };
  }

  if (httpStatus === 404 || statusCode === 'NOT_FOUND') {
    return {
      httpStatus: 404,
      statusCode: 'GEMINI_MODEL_NOT_FOUND',
      retryAfter,
      model,
      isQuotaExceeded: false,
      isFreeTierDailyLimit: false,
      isAuthError: false,
      message: `Model Gemini "${model || 'yang dipilih'}" tidak ditemukan atau tidak tersedia untuk API key Anda (${currentMsg.slice(0, 220)}).`,
    };
  }

  return {
    httpStatus: httpStatus >= 400 && httpStatus < 600 ? httpStatus : 500,
    statusCode: statusCode || detailReason,
    retryAfter,
    model,
    isQuotaExceeded: false,
    isFreeTierDailyLimit: false,
    isAuthError: false,
    message: currentMsg.slice(0, 500),
  };
}



