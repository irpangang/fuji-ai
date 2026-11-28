export type ErrorCategory = 'CLIENT_ERROR' | 'NETWORK_TIMEOUT' | 'GEMINI_API_FAILURE';
export type ErrorTargetType = 'client' | 'network' | 'gemini_api';
export type RecoveryTarget = 'dashboard' | 'help' | 'reload' | 'relogin';

export interface ActionableRecoveryLink {
  label: string;
  target: RecoveryTarget;
}

export interface ActionableError {
  id: string;
  category: ErrorCategory;
  targetType: ErrorTargetType;
  code?: string;
  httpStatus?: number;
  title: string;
  message: string;
  recoverySteps: string[];
  canRetry: boolean;
  actionLink?: ActionableRecoveryLink;
  source: string;
  timestamp: number;
}

export const FIRESTORE_UPGRADE_URL =
  'https://console.firebase.google.com/project/responsible-yen-bk4jk/firestore/databases/ai-studio-min-f4f10fd2-f666-4e9a-8388-3961acfe67db/data?openUpgradeDialog=true';

export interface ErrorClassificationContext {
  source?: string;
  category?: ErrorCategory;
  httpStatus?: number;
  code?: string;
}

export interface TrackedError extends Error {
  actionable?: ActionableError;
  httpStatus?: number;
  code?: string;
}

function unwrapNestedErrorPayload(
  rawText: string
): { message: string; code?: string; httpStatus?: number; firestoreOp?: string; firestorePath?: string } {
  let current = rawText.replace(/^ApiError:\s*/i, '').trim();
  let code: string | undefined;
  let httpStatus: number | undefined;
  let firestoreOp: string | undefined;
  let firestorePath: string | undefined;

  for (let depth = 0; depth < 3; depth++) {
    if (!current.startsWith('{')) break;
    try {
      const parsed = JSON.parse(current) as {
        error?:
          | string
          | {
              code?: number;
              status?: string;
              message?: string;
              details?: Array<{ reason?: string }>;
            };
        code?: number | string;
        status?: string;
        message?: string;
        details?: Array<{ reason?: string }>;
        operationType?: string;
        path?: string;
      };
      if (parsed.operationType) firestoreOp = parsed.operationType;
      if (parsed.path) firestorePath = parsed.path;
      if (typeof parsed.code === 'string' && !code) code = parsed.code;

      if (typeof parsed.error === 'string') {
        current = parsed.error.trim();
        continue;
      }

      const inner = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      if (typeof inner.code === 'number') httpStatus = inner.code;
      const detailReason = Array.isArray(inner.details)
        ? inner.details.find((d) => typeof d?.reason === 'string')?.reason
        : undefined;
      if (detailReason) code = detailReason;
      else if (typeof inner.status === 'string') code = inner.status;
      if (typeof inner.message === 'string' && inner.message.trim()) {
        current = inner.message.trim();
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  return { message: current, code, httpStatus, firestoreOp, firestorePath };
}

export function extractRawErrorDetails(err: unknown): {
  rawMessage: string;
  code?: string;
  httpStatus?: number;
  firestoreOp?: string;
  firestorePath?: string;
} {
  if (!err) {
    return { rawMessage: 'Terjadi kesalahan tidak diketahui.' };
  }

  if (typeof err === 'string') {
    const unwrapped = unwrapNestedErrorPayload(err);
    return {
      rawMessage: unwrapped.message,
      code: unwrapped.code,
      httpStatus: unwrapped.httpStatus,
      firestoreOp: unwrapped.firestoreOp,
      firestorePath: unwrapped.firestorePath,
    };
  }

  if (typeof err === 'object') {
    const obj = err as {
      message?: unknown;
      name?: unknown;
      code?: unknown;
      status?: unknown;
      httpStatus?: unknown;
      firestorePath?: unknown;
      firestoreOp?: unknown;
    };
    const code = typeof obj.code === 'string' ? obj.code : undefined;
    const httpStatus =
      typeof obj.httpStatus === 'number'
        ? obj.httpStatus
        : typeof obj.status === 'number'
          ? obj.status
          : undefined;
    const directFsPath = typeof obj.firestorePath === 'string' ? obj.firestorePath : undefined;
    const directFsOp = typeof obj.firestoreOp === 'string' ? obj.firestoreOp : undefined;
    const msg = typeof obj.message === 'string' && obj.message.trim()
      ? obj.message
      : typeof obj.name === 'string'
        ? obj.name
        : 'Terjadi kesalahan sistem.';

    const unwrapped = unwrapNestedErrorPayload(msg);
    return {
      rawMessage: unwrapped.message,
      code: code || unwrapped.code,
      httpStatus: httpStatus ?? unwrapped.httpStatus,
      firestoreOp: directFsOp || unwrapped.firestoreOp,
      firestorePath: directFsPath || unwrapped.firestorePath,
    };
  }

  return { rawMessage: String(err) };
}

export function sanitizeAuditTargetId(source: string): string {
  const cleaned = source
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9_.\-/:]/g, '_')
    .slice(0, 128);
  return cleaned || 'app_client';
}

export function formatAuditDetail(error: ActionableError): string {
  const tag = error.code || (error.httpStatus ? `HTTP_${error.httpStatus}` : error.category);
  return `[${tag}] ${error.source}: ${error.message}`.slice(0, 1000);
}

export function classifyError(
  err: unknown,
  context: ErrorClassificationContext = {}
): ActionableError {
  if (
    typeof err === 'object' &&
    err !== null &&
    'actionable' in err &&
    (err as TrackedError).actionable
  ) {
    return (err as TrackedError).actionable!;
  }

  const source = context.source || 'client_runtime';
  const details = extractRawErrorDetails(err);
  const effectiveCode = context.code || details.code;
  const httpStatus = context.httpStatus ?? details.httpStatus;
  const raw = details.rawMessage;
  const lower = raw.toLowerCase();
  const timestamp = Date.now();
  const id = `err_${timestamp}_${Math.random().toString(36).slice(2, 8)}`;

  const isAiRoute = source.includes('/api/ai/') || source.includes('gemini');
  const isFirestoreSource =
    Boolean(details.firestorePath) ||
    source.includes('subscribe') ||
    source.includes('Conversation') ||
    source.includes('conversation') ||
    source.includes('ChatMessage') ||
    source.includes('firestore') ||
    source.includes('Firestore');

  const isNameTimeout =
    err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');

  // 1. Firestore Streaming / Permission / Database Quota Errors (checked before generic quota/timeout so Firestore is never mislabeled as Gemini/User AI quota)
  const isFirestoreQuota =
    lower.includes('free daily read units') ||
    (isFirestoreSource && (lower.includes('quota exceeded') || effectiveCode === 'resource-exhausted'));
  const isFirestorePermission =
    lower.includes('missing or insufficient permissions') ||
    effectiveCode === 'permission-denied';
  const isFirestoreStreamFailure =
    isFirestoreSource &&
    (effectiveCode === 'unavailable' ||
      effectiveCode === 'failed-precondition' ||
      effectiveCode === 'aborted' ||
      effectiveCode === 'deadline-exceeded' ||
      effectiveCode === 'FIRESTORE_STREAM_ERROR' ||
      effectiveCode === 'FIRESTORE_STREAM_TIMEOUT' ||
      isNameTimeout ||
      lower.includes('timeout') ||
      lower.includes('timed out') ||
      lower.includes('the client is offline') ||
      source.startsWith('subscribe'));

  if (isFirestoreQuota || isFirestorePermission || isFirestoreStreamFailure || details.firestorePath) {
    if (isFirestoreQuota) {
      return {
        id,
        category: 'CLIENT_ERROR',
        targetType: 'client',
        code: 'FIRESTORE_QUOTA',
        title: 'Batas Kuota Database Firestore Tercapai',
        message: details.firestorePath
          ? `${raw} (Operasi: ${details.firestoreOp || 'firestore'}, Path: ${details.firestorePath})`
          : raw,
        recoverySteps: [
          'Batas unit baca/tulis harian gratis pada database Firestore telah tercapai.',
          `Upgrade database Firestore ke paket Blaze melalui Firebase Console: ${FIRESTORE_UPGRADE_URL}`,
          'Atau aktifkan Mode Privasi di Dashboard > Pengaturan Akun agar chat berjalan tanpa menyimpan riwayat ke Firestore.',
        ],
        canRetry: false,
        actionLink: { label: 'Buka Dashboard', target: 'dashboard' },
        source,
        timestamp,
      };
    }

    if (isFirestoreStreamFailure && !isFirestorePermission) {
      const isTimeoutOrOffline =
        isNameTimeout ||
        lower.includes('timeout') ||
        lower.includes('timed out') ||
        lower.includes('the client is offline') ||
        effectiveCode === 'unavailable' ||
        effectiveCode === 'deadline-exceeded';

      return {
        id,
        category: isTimeoutOrOffline ? 'NETWORK_TIMEOUT' : 'CLIENT_ERROR',
        targetType: isTimeoutOrOffline ? 'network' : 'client',
        code:
          effectiveCode && !['unavailable', 'deadline-exceeded'].includes(effectiveCode)
            ? effectiveCode
            : isTimeoutOrOffline
              ? 'FIRESTORE_STREAM_TIMEOUT'
              : 'FIRESTORE_STREAM_ERROR',
        title: isTimeoutOrOffline
          ? 'Streaming Data Firestore Terputus atau Timeout'
          : 'Gangguan Streaming Data Firestore',
        message: details.firestorePath
          ? `${raw} (Operasi: ${details.firestoreOp || 'stream'}, Path: ${details.firestorePath})`
          : raw,
        recoverySteps: [
          'Pastikan koneksi internet aktif dan akses ke firestore.googleapis.com tidak diblokir firewall/VPN.',
          'Klik "Coba Lagi" untuk menyambungkan ulang listener real-time Firestore.',
          'Jika terus gagal, muat ulang aplikasi untuk menyegarkan sesi Firestore.',
        ],
        canRetry: true,
        actionLink: { label: 'Muat Ulang Aplikasi', target: 'reload' },
        source,
        timestamp,
      };
    }

    return {
      id,
      category: 'CLIENT_ERROR',
      targetType: 'client',
      code: isFirestorePermission ? 'FIRESTORE_PERMISSION' : effectiveCode || 'FIRESTORE_ERROR',
      title: isFirestorePermission ? 'Operasi Database Firestore Ditolak' : 'Kesalahan Database Firestore',
      message: details.firestorePath
        ? `${raw} (Operasi: ${details.firestoreOp || 'firestore'}, Path: ${details.firestorePath})`
        : raw,
      recoverySteps: [
        'Pastikan akun Anda sudah terverifikasi email dan tidak sedang dalam status diblokir.',
        'Muat ulang halaman agar token Firebase tersinkronisasi ulang dengan Firestore Security Rules.',
      ],
      canRetry: !isFirestorePermission,
      actionLink: { label: 'Muat Ulang Aplikasi', target: 'reload' },
      source,
      timestamp,
    };
  }

  // 2. Network Timeout / Offline / Connection Failure
  if (
    context.category === 'NETWORK_TIMEOUT' ||
    isNameTimeout ||
    httpStatus === 408 ||
    httpStatus === 504 ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('err_network') ||
    lower.includes('the client is offline')
  ) {
    return {
      id,
      category: 'NETWORK_TIMEOUT',
      targetType: 'network',
      code: effectiveCode || (httpStatus ? `HTTP_${httpStatus}` : 'NETWORK_TIMEOUT'),
      httpStatus,
      title: 'Koneksi Jaringan Terputus atau Melebihi Batas Waktu',
      message: raw,
      recoverySteps: [
        'Periksa koneksi Wi-Fi atau data seluler Anda dan pastikan perangkat tidak sedang offline.',
        'Jika mengunggah file besar (PDF, DOCX, gambar, audio), perkecil ukuran file atau persingkat teks prompt.',
        'Klik "Coba Lagi" setelah koneksi kembali stabil.',
      ],
      canRetry: true,
      actionLink: { label: 'Cek Status Layanan', target: 'help' },
      source,
      timestamp,
    };
  }

  // 3. Paid Key / Billing Gate (402)
  if (
    httpStatus === 402 ||
    effectiveCode === 'PAID_MODEL_DISABLED' ||
    lower.includes('paid gemini api key') ||
    lower.includes('requirespaidkey') ||
    lower.includes('billing aktif')
  ) {
    return {
      id,
      category: 'GEMINI_API_FAILURE',
      targetType: 'gemini_api',
      code: 'PAID_KEY_REQUIRED',
      httpStatus: httpStatus ?? 402,
      title: 'Model Memerlukan API Key dengan Billing Aktif',
      message: raw,
      recoverySteps: [
        'Pilih model gratis yang aktif penuh seperti "gemini-4-hydrogen", "gemini-3.1-flash-lite", atau "gemini-3.8-flash-lite-tts".',
        'Atau aktifkan Billing pada Google Cloud project dan perbarui GEMINI_API_KEY di Settings > Secrets.',
      ],
      canRetry: false,
      actionLink: { label: 'Lihat Panduan Konfigurasi', target: 'help' },
      source,
      timestamp,
    };
  }

  // 4. Firebase User Authentication / Verification / Blocked Account
  const isFirebaseAuthError =
    (typeof effectiveCode === 'string' &&
      (effectiveCode.startsWith('FIREBASE_') || effectiveCode.startsWith('auth/'))) ||
    lower.includes('token otorisasi') ||
    lower.includes('autentikasi gagal') ||
    lower.includes('email belum terverifikasi') ||
    lower.includes('diblokir oleh administrator');

  if (isFirebaseAuthError) {
    return {
      id,
      category: 'CLIENT_ERROR',
      targetType: 'client',
      code: effectiveCode || 'FIREBASE_AUTH_REQUIRED',
      httpStatus,
      title: 'Sesi Autentikasi Firebase Perlu Diperbarui',
      message: raw,
      recoverySteps: [
        'Muat ulang aplikasi untuk menyegarkan token autentikasi Firebase Anda.',
        'Jika masih gagal, keluar (Logout) lalu masuk kembali menggunakan akun terverifikasi Anda.',
        'Jika akun diblokir, hubungi administrator melalui halaman Bantuan.',
      ],
      canRetry: false,
      actionLink: { label: 'Muat Ulang Sesi', target: 'reload' },
      source,
      timestamp,
    };
  }

  // 5. Gemini API Key / Upstream Gemini Authentication Failure
  const isGeminiAuthFailure =
    effectiveCode === 'GEMINI_API_KEY_MISSING' ||
    effectiveCode === 'GEMINI_API_KEY_INVALID' ||
    effectiveCode === 'GEMINI_UNAUTHENTICATED' ||
    effectiveCode === 'API_KEY_INVALID' ||
    effectiveCode === 'UNAUTHENTICATED' ||
    lower.includes('gemini_api_key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('api key expired') ||
    lower.includes('autentikasi gemini api ditolak') ||
    (isAiRoute && (httpStatus === 401 || httpStatus === 403));

  if (isGeminiAuthFailure) {
    const resolvedAuthCode =
      effectiveCode === 'API_KEY_INVALID' ||
      effectiveCode === 'INVALID_ARGUMENT' ||
      lower.includes('api key not valid') ||
      lower.includes('invalid api key')
        ? 'GEMINI_API_KEY_INVALID'
        : effectiveCode || 'GEMINI_API_KEY_INVALID';
    return {
      id,
      category: 'GEMINI_API_FAILURE',
      targetType: 'gemini_api',
      code: resolvedAuthCode,
      httpStatus: httpStatus ?? 401,
      title: 'Autentikasi Gemini API Key Gagal',
      message: raw,
      recoverySteps: [
        'Periksa pengaturan GEMINI_API_KEY di panel Settings > Secrets pada Google AI Studio.',
        'Pastikan API key belum kedaluwarsa dan memiliki izin untuk Gemini Developer API.',
        'Setelah memperbarui secret, restart server agar environment baru dimuat.',
      ],
      canRetry: false,
      actionLink: { label: 'Buka Pusat Bantuan', target: 'help' },
      source,
      timestamp,
    };
  }

  // 6. Quota / Rate Limit (429 / RESOURCE_EXHAUSTED / User Daily or Monthly quota)
  if (
    httpStatus === 429 ||
    effectiveCode === 'RESOURCE_EXHAUSTED' ||
    effectiveCode === 'USER_RATE_LIMIT' ||
    effectiveCode === 'USER_DAILY_QUOTA' ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota exceeded') ||
    lower.includes('kuota gratis harian') ||
    lower.includes('kuota harian') ||
    lower.includes('kuota bulanan') ||
    lower.includes('terlalu banyak permintaan') ||
    lower.includes('rate limit')
  ) {
    const isUserQuotaOrRate =
      effectiveCode === 'USER_RATE_LIMIT' ||
      effectiveCode === 'USER_DAILY_QUOTA' ||
      source.includes('dailyQuota') ||
      source.includes('monthlyQuota');

    const isUpstreamGeminiQuota =
      !isUserQuotaOrRate &&
      (isAiRoute ||
        effectiveCode === 'RESOURCE_EXHAUSTED' ||
        lower.includes('resource_exhausted') ||
        lower.includes('quota exceeded') ||
        lower.includes('free_tier') ||
        lower.includes('kuota gratis harian'));

    return {
      id,
      category: isUpstreamGeminiQuota ? 'GEMINI_API_FAILURE' : 'CLIENT_ERROR',
      targetType: isUpstreamGeminiQuota ? 'gemini_api' : 'client',
      code: effectiveCode || (isUpstreamGeminiQuota ? 'RESOURCE_EXHAUSTED' : 'QUOTA_OR_RATE_LIMIT'),
      httpStatus: httpStatus ?? 429,
      title: isUpstreamGeminiQuota
        ? 'Kuota Gemini API Sementara Tercapai'
        : 'Batas Kuota atau Frekuensi Permintaan Tercapai',
      message: raw,
      recoverySteps: isUpstreamGeminiQuota
        ? [
            'Tunggu beberapa menit hingga jendela kuota Free Tier kembali tersedia.',
            'Coba pilih model alternatif seperti "gemini-3.1-flash-lite" atau "gemini-4-hydrogen" pada pemilih model.',
            'Untuk kuota lebih tinggi tanpa batas harian Free Tier, pilih API Key dengan Billing aktif pada panel Settings > Secrets.',
          ]
        : [
            'Tunggu 30–60 detik sebelum mengirim permintaan baru jika terkena batas kecepatan sementara.',
            'Periksa sisa kuota harian dan bulanan Anda di halaman Dashboard.',
            'Upgrade paket ke BASIC, PRO, atau PREMIUM jika membutuhkan kapasitas kuota lebih tinggi.',
          ],
      canRetry: true,
      actionLink: isUpstreamGeminiQuota
        ? { label: 'Buka Pusat Bantuan', target: 'help' }
        : { label: 'Buka Dashboard Kuota', target: 'dashboard' },
      source,
      timestamp,
    };
  }

  // 7. Upstream Gemini API Failure (Model Not Found, Invalid Argument, Empty Stream, etc.)
  if (
    context.category === 'GEMINI_API_FAILURE' ||
    isAiRoute ||
    effectiveCode === 'GEMINI_MODEL_NOT_FOUND' ||
    lower.includes('permission_denied') ||
    lower.includes('invalid_argument') ||
    lower.includes('tts gagal') ||
    lower.includes('model tidak mengembalikan')
  ) {
    const isKeyProblem = lower.includes('permission_denied');

    return {
      id,
      category: 'GEMINI_API_FAILURE',
      targetType: 'gemini_api',
      code: effectiveCode || (httpStatus ? `GEMINI_${httpStatus}` : 'GEMINI_API_ERROR'),
      httpStatus,
      title: isKeyProblem
        ? 'Izin Gemini API Key Ditolak'
        : effectiveCode === 'GEMINI_MODEL_NOT_FOUND' || httpStatus === 404
          ? 'Model Gemini Tidak Tersedia'
          : 'Pemrosesan Gemini AI Gagal',
      message: raw,
      recoverySteps: isKeyProblem
        ? [
            'Periksa pengaturan GEMINI_API_KEY di panel Settings > Secrets pada Google AI Studio.',
            'Pastikan key aktif untuk Gemini Developer API dan coba muat ulang server.',
          ]
        : [
            'Pastikan format input (teks tidak kosong, ukuran file <= 20 MB, dan tipe MIME didukung) sudah sesuai.',
            'Coba gunakan model standar "gemini-4-hydrogen" atau "gemini-3.1-flash-lite" lalu klik "Coba Lagi".',
            'Jika error berlanjut, kirim laporan melalui tab Bantuan agar admin meninjau log sistem.',
          ],
      canRetry: !isKeyProblem,
      actionLink: { label: 'Buka Pusat Bantuan', target: 'help' },
      source,
      timestamp,
    };
  }

  // 8. Microphone / Audio / File Validation Client Errors
  if (
    lower.includes('mikrofon') ||
    lower.includes('microphone') ||
    lower.includes('notallowederror') ||
    lower.includes('mediarecorder') ||
    lower.includes('audio tts') ||
    lower.includes('file') ||
    lower.includes('20 mb')
  ) {
    return {
      id,
      category: 'CLIENT_ERROR',
      targetType: 'client',
      code: effectiveCode || 'MEDIA_OR_FILE_ERROR',
      title: 'Kendala Akses Perangkat atau Berkas Lokal',
      message: raw,
      recoverySteps: [
        'Untuk mikrofon: klik ikon gembok/pengaturan di address bar browser dan pilih "Izinkan" untuk Mikrofon.',
        'Untuk audio TTS: jika pemutaran otomatis diblokir browser, tekan tombol Play pada pemutar audio inline.',
        'Untuk file: pastikan format didukung (PNG, JPG, WEBP, PDF, DOCX, TXT, CSV, MP3, WAV, WebM) dan ukuran <= 20 MB.',
      ],
      canRetry: true,
      source,
      timestamp,
    };
  }

  // 9. General Client Runtime Fallback (still actionable, never generic)
  return {
    id,
    category: context.category || 'CLIENT_ERROR',
    targetType: 'client',
    code: effectiveCode || (httpStatus ? `HTTP_${httpStatus}` : 'CLIENT_RUNTIME_ERROR'),
    httpStatus,
    title: 'Terjadi Kendala pada Aplikasi',
    message: raw,
    recoverySteps: [
      'Periksa kembali data atau tindakan yang terakhir Anda kirimkan.',
      'Klik "Coba Lagi" atau muat ulang halaman untuk memulihkan status komponen.',
      'Jika masalah berulang, laporkan melalui tab Bantuan (detail insiden telah dicatat).',
    ],
    canRetry: true,
    actionLink: { label: 'Laporkan ke Bantuan', target: 'help' },
    source,
    timestamp,
  };
}
