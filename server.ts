import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { initializeApp, getApps, getApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  RequestIdempotencyCache,
  SlidingWindowRateLimiter,
  buildGeminiAttachmentPart,
  ensureWavBuffer,
  normalizeAttachmentMimeType,
  parseGeminiErrorInfo,
  parseServiceAccountPrivateKey,
  stripMarkdownForSpeech,
} from './server/securityUtils';
import { isQuotaExhaustedError, isTransientError, withRetry } from './src/utils/retry';

const PORT = Number(process.env.PORT) || 3000;
const BOOT_TIME = Date.now();
const PRIMARY_ADMIN_EMAIL = 'pbae2445@gmail.com';
// Layanan berbayar & billing dinonaktifkan sementara (tanpa menghapus kode; ubah ke true saat siap diaktifkan)
const PAYMENTS_ENABLED = false;
const STRIPE_PAYMENTS_ENABLED = false;
const MIDTRANS_PAYMENTS_ENABLED = false;
const PAID_AI_MODELS_ENABLED = false;

// Load Firebase project config safely (validated env override or firebase-applet-config.json)
function cleanProjectIdEnv(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/[,.\s]+$/, '')
    .trim();
  return /^[a-z][a-z0-9-]{4,62}$/.test(cleaned) ? cleaned : '';
}

let firebaseProjectId =
  cleanProjectIdEnv(process.env.FIREBASE_PROJECT_ID) ||
  cleanProjectIdEnv(process.env.VITE_FIREBASE_PROJECT_ID) ||
  '';
if (!firebaseProjectId) {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      firebaseProjectId = cfg.projectId || '';
    }
  } catch (err) {
    console.error('Failed to read firebase-applet-config.json:', err);
  }
}

// Initialize Firebase Admin: legacy .env first, JSON as additional fallback
const rawClientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || '';
const parsedKey = parseServiceAccountPrivateKey(process.env.FIREBASE_PRIVATE_KEY);
const firebaseClientEmail = rawClientEmail || parsedKey?.clientEmail || '';

const serviceAccountPath = path.resolve(
  process.cwd(),
  'secrets/firebase-service-account.json'
);

if (firebaseProjectId) {
  if (!getApps().length) {
    let initialized = false;

    // Preserve existing .env credentials as primary
    if (firebaseClientEmail && parsedKey) {
      try {
        initializeApp({
          credential: cert({
            projectId: firebaseProjectId,
            clientEmail: firebaseClientEmail,
            privateKey: parsedKey.privateKey,
          }),
          projectId: firebaseProjectId,
        });
        initialized = true;
        console.log('[Firebase Admin] Existing .env credentials loaded.');
      } catch (err) {
        console.warn('[Firebase Admin] .env credentials failed; trying JSON fallback.');
      }
    }

    // Use service account JSON as additional fallback
    if (!initialized && fs.existsSync(serviceAccountPath)) {
      const serviceAccount = JSON.parse(
        fs.readFileSync(serviceAccountPath, 'utf8')
      );

      if (serviceAccount.project_id !== firebaseProjectId) {
        throw new Error('Firebase service account project ID mismatch');
      }

      initializeApp({
        credential: cert({
          projectId: serviceAccount.project_id,
          clientEmail: serviceAccount.client_email,
          privateKey: serviceAccount.private_key,
        }),
        projectId: firebaseProjectId,
      });

      initialized = true;
      console.log('[Firebase Admin] JSON fallback credentials loaded.');
    }

    // Preserve the original projectId-only fallback
    if (!initialized) {
      initializeApp({ projectId: firebaseProjectId });
      console.warn('[Firebase Admin] Initialized with project ID only.');
    }
  } else {
    getApp();
  }
}

const adminDb = firebaseProjectId
  ? getFirestore(
      getApp(),
      'ai-studio-min-f4f10fd2-f666-4e9a-8388-3961acfe67db'
    )
  : null;


type QuotaReservation = {
  allowed: boolean;
  reason?: 'DATABASE_UNAVAILABLE' | 'PROFILE_NOT_FOUND' | 'ACCOUNT_BLOCKED' | 'DAILY_LIMIT' | 'MONTHLY_LIMIT';
  uid: string;
  dayKey: string;
  monthKey: string;
  dailyUsed: number;
  monthlyUsed: number;
  dailyLimit: number;
  monthlyLimit: number;
};

async function reserveFirestoreQuota(uid: string): Promise<QuotaReservation> {
  const jakartaParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());

  const dateParts = Object.fromEntries(
    jakartaParts.map((part) => [part.type, part.value])
  );
  const dayKey = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const monthKey = `${dateParts.year}-${dateParts.month}`;

  if (!adminDb) {
    return { allowed: false, reason: 'DATABASE_UNAVAILABLE', uid, dayKey, monthKey, dailyUsed: 0, monthlyUsed: 0, dailyLimit: 0, monthlyLimit: 0 };
  }

  return adminDb.runTransaction(async (tx) => {
    const ref = adminDb!.collection('users').doc(uid);
    const snap = await tx.get(ref);

    if (!snap.exists) {
      return { allowed: false, reason: 'PROFILE_NOT_FOUND', uid, dayKey, monthKey, dailyUsed: 0, monthlyUsed: 0, dailyLimit: 0, monthlyLimit: 0 };
    }

    const data = snap.data()!;
    const dailyLimit = Number.isInteger(data.dailyLimit) ? data.dailyLimit : 0;
    const monthlyLimit = Number.isInteger(data.monthlyLimit) ? data.monthlyLimit : 0;
    const dailyUsed = data.dailyUsageDate === dayKey ? Math.max(0, Number(data.dailyUsed) || 0) : 0;
    const monthlyUsed = data.monthlyUsageMonth === monthKey ? Math.max(0, Number(data.monthlyUsed) || 0) : 0;

    const base = { uid, dayKey, monthKey, dailyUsed, monthlyUsed, dailyLimit, monthlyLimit };

    if (data.status === 'blocked') return { ...base, allowed: false, reason: 'ACCOUNT_BLOCKED' as const };
    if (dailyLimit <= 0 || dailyUsed >= dailyLimit) return { ...base, allowed: false, reason: 'DAILY_LIMIT' as const };
    if (monthlyLimit <= 0 || monthlyUsed >= monthlyLimit) return { ...base, allowed: false, reason: 'MONTHLY_LIMIT' as const };

    tx.update(ref, {
      dailyUsed: dailyUsed + 1,
      monthlyUsed: monthlyUsed + 1,
      dailyUsageDate: dayKey,
      monthlyUsageMonth: monthKey,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { ...base, allowed: true, dailyUsed: dailyUsed + 1, monthlyUsed: monthlyUsed + 1 };
  });
}

async function refundFirestoreQuota(reservation: QuotaReservation): Promise<void> {
  if (!adminDb || !reservation.allowed) return;

  await adminDb.runTransaction(async (tx) => {
    const ref = adminDb!.collection('users').doc(reservation.uid);
    const snap = await tx.get(ref);
    if (!snap.exists) return;

    const data = snap.data()!;
    const updates: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (data.dailyUsageDate === reservation.dayKey) {
      updates.dailyUsed = Math.max(0, (Number(data.dailyUsed) || 0) - 1);
    }
    if (data.monthlyUsageMonth === reservation.monthKey) {
      updates.monthlyUsed = Math.max(0, (Number(data.monthlyUsed) || 0) - 1);
    }

    tx.update(ref, updates);
  });
}

// Initialize Gemini SDK server-side
function getGeminiClient(apiVersion?: string): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi di environment server.');
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// Server-side telemetry & error ring buffer (real runtime metrics only)
interface ServerErrorEntry {
  timestamp: string;
  route: string;
  message: string;
  uid?: string;
}

const serverTelemetry = {
  totalRequests: 0,
  aiRequests: 0,
  aiErrors: 0,
  totalLatencyMs: 0,
  totalTokensProcessed: 0,
  recentErrors: [] as ServerErrorEntry[],
};

function recordServerError(route: string, message: string, uid?: string) {
  serverTelemetry.aiErrors += 1;
  serverTelemetry.recentErrors.unshift({
    timestamp: new Date().toISOString(),
    route,
    message,
    uid,
  });
  if (serverTelemetry.recentErrors.length > 50) {
    serverTelemetry.recentErrors.pop();
  }
}

// Sliding-window Rate Limiter, Quota Tracker & Idempotency Cache
const rateLimiter = new SlidingWindowRateLimiter();
const aiRequestIdCache = new RequestIdempotencyCache();

interface AuthenticatedRequest extends Request {
  user?: {
    uid: string;
    email?: string;
    emailVerified?: boolean;
  };
}

async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        errorCode: 'FIREBASE_AUTH_MISSING',
        error: 'Token otorisasi tidak ditemukan. Silakan login kembali.',
      });
      return;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      res.status(401).json({
        errorCode: 'FIREBASE_AUTH_EMPTY',
        error: 'Token otorisasi kosong.',
      });
      return;
    }
    if (!firebaseProjectId) {
      res.status(503).json({
        errorCode: 'FIREBASE_CONFIG_MISSING',
        error: 'Konfigurasi Firebase projectId belum tersedia.',
      });
      return;
    }
    const decoded = await getAuth().verifyIdToken(token);
    if (!decoded.email_verified) {
      res.status(403).json({
        errorCode: 'FIREBASE_EMAIL_UNVERIFIED',
        error: 'Email belum terverifikasi. Silakan verifikasi email Anda terlebih dahulu.',
      });
      return;
    }
    req.user = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: decoded.email_verified,
    };
    next();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Token tidak valid';
    res.status(401).json({
      errorCode: 'FIREBASE_AUTH_INVALID',
      error: `Autentikasi gagal: ${msg}`,
    });
  }
}

function mapThinkingLevel(level?: string): ThinkingLevel {
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'HIGH':
    default:
      return ThinkingLevel.HIGH;
  }
}

const FREE_TIER_TEXT_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
const PAID_ONLY_MODELS = new Set([
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-3.1-flash-lite-image',
  'gemini-nano-banana-2.1',
  'gemini-3-pro-image',
]);

// Zod schemas
const attachmentSchema = z.object({
  name: z.string().max(255),
  mimeType: z.string().max(120),
  dataBase64: z.string().max(29_000_000),
});

const chatStreamSchema = z.object({
  requestId: z.string().max(128).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(64).default('gemini-4-hydrogen'),
  message: z.string().max(50_000),
  systemInstruction: z.string().max(4000).optional(),
  thinkingLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional().default('HIGH'),
  dailyLimit: z.number().int().min(0).max(100000).optional().default(25),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'model']),
        text: z.string().max(50_000),
      })
    )
    .max(40)
    .optional()
    .default([]),
  attachments: z.array(attachmentSchema).max(4).optional().default([]),
});

const documentAnalyzeSchema = z.object({
  requestId: z.string().max(128).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  prompt: z.string().min(1).max(10_000),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  dataBase64: z.string().min(1).max(29_000_000),
  structuredExtraction: z.boolean().optional().default(true),
  dailyLimit: z.number().int().min(0).max(100000).optional().default(25),
});

const transcribeSchema = z.object({
  requestId: z.string().max(128).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  mimeType: z.string().min(1).max(120),
  dataBase64: z.string().min(1).max(29_000_000),
  languageHint: z.string().max(64).optional(),
  dailyLimit: z.number().int().min(0).max(100000).optional().default(25),
});

const ttsSchema = z.object({
  requestId: z.string().max(128).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  text: z.string().min(1).max(8000),
  voiceName: z.enum(['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']).optional().default('Kore'),
  style: z.string().max(200).optional(),
  expressive: z.boolean().optional().default(false),
  dailyLimit: z.number().int().min(0).max(100000).optional().default(25),
});

const checkoutSchema = z.object({
  plan: z.enum(['BASIC', 'PRO', 'PREMIUM']),
  provider: z.enum(['stripe', 'midtrans']),
});

async function startServer() {
  const app = express();

  // Disabled Stripe webhook endpoint (no Stripe keys or external calls required)
  app.post('/api/payments/webhook/stripe', express.raw({ type: 'application/json' }), (_req, res) => {
    res.status(503).json({
      disabled: true,
      error: 'Layanan pembayaran Stripe dinonaktifkan.',
    });
  });

  app.use(express.json({ limit: '32mb' }));

  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'microphone=(self)');
    serverTelemetry.totalRequests += 1;
    next();
  });

  // Public Health Endpoint
  app.get('/api/health', (_req, res) => {
    const mem = process.memoryUsage();
    res.json({
      status: 'ok',
      service: 'fuji-ai-server',
      uptimeSeconds: Math.floor((Date.now() - BOOT_TIME) / 1000),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      firebaseProjectId: firebaseProjectId || null,
      paymentsEnabled: PAYMENTS_ENABLED,
      stripeEnabled: PAYMENTS_ENABLED && STRIPE_PAYMENTS_ENABLED,
      midtransEnabled: PAYMENTS_ENABLED && MIDTRANS_PAYMENTS_ENABLED,
      paidAiModelsEnabled: PAID_AI_MODELS_ENABLED,
      firebaseStorageEnabled: false,
      memoryMb: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      },
    });
  });

  // Admin Monitoring Telemetry Endpoint
  app.get('/api/monitoring/metrics', requireAuth, (req: AuthenticatedRequest, res) => {
    if ((req.user?.email || '').trim().toLowerCase() !== PRIMARY_ADMIN_EMAIL.toLowerCase()) {
      res.status(403).json({ error: 'Hanya super admin utama yang dapat melihat telemetri server.' });
      return;
    }
    const mem = process.memoryUsage();
    res.json({
      uptimeSeconds: Math.floor((Date.now() - BOOT_TIME) / 1000),
      totalRequests: serverTelemetry.totalRequests,
      aiRequests: serverTelemetry.aiRequests,
      aiErrors: serverTelemetry.aiErrors,
      avgLatencyMs:
        serverTelemetry.aiRequests > 0
          ? Math.round(serverTelemetry.totalLatencyMs / serverTelemetry.aiRequests)
          : 0,
      totalTokensProcessed: serverTelemetry.totalTokensProcessed,
      activeRateTrackedUsers: rateLimiter.trackedUsersCount,
      memoryMb: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      },
      recentErrors: serverTelemetry.recentErrors,
    });
  });

  // Authenticated Gemini & Auth Diagnostics Endpoint (verifies auth + live Gemini API key/reachability without exposing secrets)
  app.get('/api/ai/diagnostics', requireAuth, async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    const requestedModel =
      typeof req.query.model === 'string' && FREE_TIER_TEXT_MODELS.has(req.query.model)
        ? req.query.model
        : 'gemini-4-hydrogen';

    const authInfo = {
      status: 'ok' as const,
      uid,
      emailVerified: Boolean(req.user?.emailVerified),
    };

    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        ok: false,
        auth: authInfo,
        gemini: {
          configured: false,
          reachable: false,
          model: requestedModel,
          statusCode: 'GEMINI_API_KEY_MISSING',
          error: 'GEMINI_API_KEY belum dikonfigurasi di environment server.',
        },
      });
      return;
    }

    try {
      const ai = getGeminiClient();
      const modelInfo = await ai.models.get({ model: requestedModel });
      res.json({
        ok: true,
        auth: authInfo,
        gemini: {
          configured: true,
          reachable: true,
          model: requestedModel,
          resolvedName: modelInfo.name || requestedModel,
        },
      });
    } catch (err) {
      const parsedErr = parseGeminiErrorInfo(err, requestedModel);
      res.status(parsedErr.httpStatus).json({
        ok: false,
        auth: authInfo,
        gemini: {
          configured: true,
          reachable: false,
          model: requestedModel,
          statusCode: parsedErr.statusCode || (parsedErr.isQuotaExceeded ? 'RESOURCE_EXHAUSTED' : 'GEMINI_API_ERROR'),
          isAuthError: parsedErr.isAuthError,
          isQuotaExceeded: parsedErr.isQuotaExceeded,
          error: parsedErr.message,
        },
      });
    }
  });

  // Real Streaming Multimodal AI Chat Endpoint (SSE)
  app.post('/api/ai/chat/stream', requireAuth, async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    if (!rateLimiter.allow(uid)) {
      res.status(429).json({
        errorCode: 'USER_RATE_LIMIT',
        error: 'Terlalu banyak permintaan dalam 1 menit. Harap tunggu sebentar.',
      });
      return;
    }

    const parsed = chatStreamSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        errorCode: 'INVALID_CHAT_PAYLOAD',
        error: 'Input chat tidak valid.',
        details: parsed.error.flatten(),
      });
      return;
    }

    const { requestId, model, message, systemInstruction, thinkingLevel, dailyLimit, history, attachments } =
      parsed.data;

    if (requestId && !aiRequestIdCache.claim(`${uid}:${requestId}`)) {
      res.status(409).json({
        errorCode: 'DUPLICATE_REQUEST',
        error: 'Permintaan duplikat terdeteksi (idempotency guard).',
      });
      return;
    }

    if (PAID_ONLY_MODELS.has(model) && !PAID_AI_MODELS_ENABLED) {
      res.status(402).json({
        errorCode: 'PAID_MODEL_DISABLED',
        disabled: true,
        error: `Model ${model} sementara dinonaktifkan karena memerlukan Billing / Paid Gemini API Key.`,
        requiresPaidKey: true,
      });
      return;
    }

    if (!FREE_TIER_TEXT_MODELS.has(model)) {
      res.status(400).json({
        errorCode: 'INVALID_MODEL',
        error: `Model ${model} tidak dikenali atau tidak tersedia untuk chat.`,
      });
      return;
    }

    if (!message.trim() && attachments.length === 0) {
      res.status(400).json({
        errorCode: 'EMPTY_PROMPT',
        error: 'Pesan atau lampiran tidak boleh kosong.',
      });
      return;
    }

    const quotaReservation = await reserveFirestoreQuota(uid);
    if (!quotaReservation.allowed) {
      const reason = quotaReservation.reason;
      const status = reason === 'DATABASE_UNAVAILABLE' ? 503
        : reason === 'ACCOUNT_BLOCKED' || reason === 'PROFILE_NOT_FOUND' ? 403
        : 429;
      res.status(status).json({
        errorCode: reason || 'QUOTA_CHECK_FAILED',
        error: reason === 'DATABASE_UNAVAILABLE'
          ? 'Layanan kuota sedang tidak tersedia. Coba lagi nanti.'
          : reason === 'PROFILE_NOT_FOUND'
          ? 'Profil pengguna tidak ditemukan.'
          : reason === 'ACCOUNT_BLOCKED'
          ? 'Akun Anda sedang diblokir.'
          : reason === 'MONTHLY_LIMIT'
          ? 'Kuota bulanan Anda telah habis.'
          : 'Kuota harian Anda telah habis. Upgrade paket atau tunggu reset harian.',
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let clientAborted = false;
    const heartbeatInterval = setInterval(() => {
      if (!clientAborted && !res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 15_000);

    res.on('close', () => {
      clearInterval(heartbeatInterval);
      if (!res.writableEnded) {
        clientAborted = true;
      }
    });

    const startMs = Date.now();
    serverTelemetry.aiRequests += 1;

    let activeModel = model;
    let emittedChunkCount = 0;

    try {
      const ai = getGeminiClient();

      const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

      const pushTurn = (role: 'user' | 'model', parts: Array<Record<string, unknown>>) => {
        if (parts.length === 0) return;
        if (contents.length === 0 && role === 'model') return;
        const prev = contents[contents.length - 1];
        if (prev && prev.role === role) {
          prev.parts.push(...parts);
        } else {
          contents.push({ role, parts });
        }
      };

      for (const h of history) {
        if (h.text.trim()) {
          pushTurn(h.role, [{ text: h.text }]);
        }
      }

      const currentParts: Array<Record<string, unknown>> = [];
      for (const att of attachments) {
        currentParts.push(await buildGeminiAttachmentPart(att));
      }
      if (message.trim()) {
        currentParts.push({ text: message });
      }
      pushTurn('user', currentParts);

      const resolvedSystemInstruction =
        systemInstruction?.trim() ||
        'Anda adalah FUJI AI, asisten kecerdasan buatan profesional yang akurat, terstruktur, jujur, dan membantu dalam bahasa pengguna.';
      const resolvedThinkingLevel = mapThinkingLevel(thinkingLevel);

      let promptTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let lastFinishReason: string | undefined;
      let blockReason: string | undefined;

      const streamFromModel = async (targetModel: string) => {
        const stream = await withRetry(
          () =>
            ai.models.generateContentStream({
              model: targetModel,
              contents,
              config: {
                systemInstruction: resolvedSystemInstruction,
                thinkingConfig: {
                  thinkingLevel: resolvedThinkingLevel,
                },
              },
            }),
          { maxAttempts: 2 }
        );

        for await (const chunk of stream) {
          if (clientAborted) {
            break;
          }
          if (chunk.usageMetadata) {
            promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
            outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
            totalTokens = chunk.usageMetadata.totalTokenCount ?? totalTokens;
          }
          if (chunk.promptFeedback?.blockReason) {
            blockReason = String(chunk.promptFeedback.blockReason);
          }
          const candidateFinish = chunk.candidates?.[0]?.finishReason;
          if (candidateFinish) {
            lastFinishReason = String(candidateFinish);
          }
          const chunkText = chunk.text;
          if (chunkText) {
            emittedChunkCount += 1;
            res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
          }
        }
      };

      try {
        await streamFromModel(activeModel);
      } catch (primaryErr) {
        const parsedPrimary = parseGeminiErrorInfo(primaryErr, activeModel);
        const fallbackModel =
          model === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
        if (
          emittedChunkCount === 0 &&
          !clientAborted &&
          !parsedPrimary.isAuthError &&
          (isQuotaExhaustedError(primaryErr) || isTransientError(primaryErr) || parsedPrimary.httpStatus === 404)
        ) {
          console.warn(
            `[/api/ai/chat/stream] Primary model ${activeModel} failed before first chunk (${parsedPrimary.statusCode || parsedPrimary.httpStatus}); falling back to ${fallbackModel}.`
          );
          activeModel = fallbackModel;
          await streamFromModel(fallbackModel);
        } else {
          throw primaryErr;
        }
      }

      if (emittedChunkCount === 0 && !clientAborted) {
        const reasonLabel = blockReason || lastFinishReason;
        throw new Error(
          reasonLabel && reasonLabel !== 'STOP'
            ? `Model tidak dapat menghasilkan balasan karena filter/batas respons (${reasonLabel}). Silakan ubah atau perpendek prompt Anda.`
            : 'Model tidak mengembalikan teks respons. Silakan coba kirim ulang pesan Anda.'
        );
      }

      const latencyMs = Date.now() - startMs;
      serverTelemetry.totalLatencyMs += latencyMs;
      serverTelemetry.totalTokensProcessed += totalTokens;

      if (!clientAborted && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            done: true,
            usage: {
              promptTokens,
              outputTokens,
              totalTokens,
              latencyMs,
              serverDailyUsed: quotaReservation.dailyUsed,
              usedModel: activeModel,
              fallbackFrom: activeModel !== model ? model : undefined,
            },
          })}\n\n`
        );
        res.end();
      }
    } catch (err) {
      if (emittedChunkCount === 0) {
        await refundFirestoreQuota(quotaReservation);
      }
      const parsedErr = parseGeminiErrorInfo(err, activeModel);
      if (parsedErr.isQuotaExceeded) {
        console.warn('[/api/ai/chat/stream] Quota/Rate Limit:', parsedErr.message);
      } else {
        console.error('[/api/ai/chat/stream] Error:', err);
      }
      recordServerError('/api/ai/chat/stream', parsedErr.message, uid);
      if (!clientAborted && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            error: parsedErr.message,
            errorCode:
              parsedErr.statusCode ||
              (parsedErr.isQuotaExceeded ? 'RESOURCE_EXHAUSTED' : 'GEMINI_STREAM_ERROR'),
            httpStatus: parsedErr.httpStatus,
          })}\n\n`
        );
        res.end();
      }
    } finally {
      clearInterval(heartbeatInterval);
    }
  });

  // Document / PDF / DOCX / Image Structured Analysis Endpoint
  app.post('/api/ai/analyze-document', requireAuth, async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    if (!rateLimiter.allow(uid)) {
      res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
      return;
    }

    const parsed = documentAnalyzeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload dokumen tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const { requestId, prompt, fileName, mimeType, dataBase64, structuredExtraction, dailyLimit } = parsed.data;
    if (requestId && !aiRequestIdCache.claim(`${uid}:${requestId}`)) {
      res.status(409).json({ error: 'Permintaan analisis duplikat terdeteksi.' });
      return;
    }

    const quotaReservation = await reserveFirestoreQuota(uid);
    if (!quotaReservation.allowed) {
      const reason = quotaReservation.reason;
      const status = reason === 'DATABASE_UNAVAILABLE' ? 503
        : reason === 'ACCOUNT_BLOCKED' || reason === 'PROFILE_NOT_FOUND' ? 403
        : 429;
      res.status(status).json({
        errorCode: reason || 'QUOTA_CHECK_FAILED',
        error: reason === 'DATABASE_UNAVAILABLE'
          ? 'Layanan kuota sedang tidak tersedia. Coba lagi nanti.'
          : reason === 'PROFILE_NOT_FOUND'
          ? 'Profil pengguna tidak ditemukan.'
          : reason === 'ACCOUNT_BLOCKED'
          ? 'Akun Anda sedang diblokir.'
          : reason === 'MONTHLY_LIMIT'
          ? 'Kuota bulanan Anda telah habis.'
          : 'Kuota harian Anda telah habis.',
      });
      return;
    }

    const startMs = Date.now();
    serverTelemetry.aiRequests += 1;

    let activeModel = 'gemini-4-hydrogen';
    try {
      const ai = getGeminiClient();
      const filePart = await buildGeminiAttachmentPart({
        name: fileName,
        mimeType,
        dataBase64,
      });

      const runAnalyze = (targetModel: string) =>
        withRetry(() =>
          ai.models.generateContent({
            model: targetModel,
            contents: {
              parts: [
                filePart,
                {
                  text: structuredExtraction
                    ? `Analisis file "${fileName}" sesuai permintaan pengguna: ${prompt}`
                    : `Analisis file "${fileName}": ${prompt}`,
                },
              ],
            },
            ...(structuredExtraction
              ? {
                  config: {
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        summary: { type: Type.STRING, description: 'Ringkasan utama isi dokumen atau gambar.' },
                        keyPoints: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                          description: 'Poin-poin penting yang diekstrak.',
                        },
                        entities: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                          description: 'Nama, tanggal, angka, atau entitas kunci.',
                        },
                        answer: { type: Type.STRING, description: 'Jawaban langsung atas pertanyaan pengguna.' },
                      },
                    },
                  },
                }
              : {}),
          })
        );

      let response;
      try {
        response = await runAnalyze(activeModel);
      } catch (primaryErr) {
        if (isQuotaExhaustedError(primaryErr)) {
          activeModel = 'gemini-3.1-flash-lite';
          console.warn('[/api/ai/analyze-document] Quota exceeded on gemini-4-hydrogen; falling back to gemini-3.1-flash-lite.');
          response = await runAnalyze(activeModel);
        } else {
          throw primaryErr;
        }
      }

      const latencyMs = Date.now() - startMs;
      const usage = response.usageMetadata;
      const totalTokens = usage?.totalTokenCount ?? 0;
      serverTelemetry.totalLatencyMs += latencyMs;
      serverTelemetry.totalTokensProcessed += totalTokens;

      if (structuredExtraction) {
        res.json({
          structured: JSON.parse((response.text ?? '{}').trim()),
          model: activeModel,
          usage: {
            promptTokens: usage?.promptTokenCount ?? 0,
            outputTokens: usage?.candidatesTokenCount ?? 0,
            totalTokens,
            latencyMs,
          },
        });
      } else {
        res.json({
          text: response.text ?? '',
          model: activeModel,
          usage: {
            promptTokens: usage?.promptTokenCount ?? 0,
            outputTokens: usage?.candidatesTokenCount ?? 0,
            totalTokens,
            latencyMs,
          },
        });
      }
    } catch (err) {
      await refundFirestoreQuota(quotaReservation);
      const parsedErr = parseGeminiErrorInfo(err, activeModel);
      if (parsedErr.isQuotaExceeded) {
        console.warn('[/api/ai/analyze-document] Quota/Rate Limit:', parsedErr.message);
      } else {
        console.error('[/api/ai/analyze-document] Error:', err);
      }
      recordServerError('/api/ai/analyze-document', parsedErr.message, uid);
      res.status(parsedErr.httpStatus).json({
        error: parsedErr.message,
        errorCode: parsedErr.statusCode,
      });
    }
  });

  // Audio Transcription Endpoint (gemini-3.5-transcribe)
  app.post('/api/ai/transcribe', requireAuth, async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    if (!rateLimiter.allow(uid)) {
      res.status(429).json({ error: 'Terlalu banyak permintaan.' });
      return;
    }

    const parsed = transcribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Data audio tidak valid.' });
      return;
    }

    const { requestId, mimeType, dataBase64, languageHint, dailyLimit } = parsed.data;
    if (requestId && !aiRequestIdCache.claim(`${uid}:${requestId}`)) {
      res.status(409).json({ error: 'Permintaan transkripsi duplikat terdeteksi.' });
      return;
    }

    const quotaReservation = await reserveFirestoreQuota(uid);
    if (!quotaReservation.allowed) {
      const reason = quotaReservation.reason;
      const status = reason === 'DATABASE_UNAVAILABLE' ? 503
        : reason === 'ACCOUNT_BLOCKED' || reason === 'PROFILE_NOT_FOUND' ? 403
        : 429;
      res.status(status).json({
        errorCode: reason || 'QUOTA_CHECK_FAILED',
        error: reason === 'DATABASE_UNAVAILABLE'
          ? 'Layanan kuota sedang tidak tersedia. Coba lagi nanti.'
          : reason === 'PROFILE_NOT_FOUND'
          ? 'Profil pengguna tidak ditemukan.'
          : reason === 'ACCOUNT_BLOCKED'
          ? 'Akun Anda sedang diblokir.'
          : reason === 'MONTHLY_LIMIT'
          ? 'Kuota bulanan Anda telah habis.'
          : 'Kuota harian Anda telah habis.',
      });
      return;
    }

    const startMs = Date.now();
    serverTelemetry.aiRequests += 1;
    const cleanAudioMime = normalizeAttachmentMimeType('audio.webm', mimeType);
    const candidateModels = ['gemini-3.5-transcribe', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
    let activeModel = candidateModels[0];

    try {
      const ai = getGeminiClient();
      const transcribeWithModel = (targetModel: string) =>
        withRetry(() =>
          ai.models.generateContent({
            model: targetModel,
            contents: {
              parts: [
                { inlineData: { mimeType: cleanAudioMime, data: dataBase64 } },
                {
                  text: languageHint
                    ? `Transkripsikan ucapan dalam audio ini secara akurat ke dalam teks (petunjuk bahasa: ${languageHint}). Kembalikan hanya hasil transkripsi.`
                    : 'Transkripsikan ucapan dalam audio ini secara akurat ke dalam teks. Kembalikan hanya hasil transkripsi.',
                },
              ],
            },
          })
        );

      let response;
      let lastErr: unknown;
      for (const candidate of candidateModels) {
        activeModel = candidate;
        try {
          response = await transcribeWithModel(candidate);
          lastErr = undefined;
          break;
        } catch (candidateErr) {
          lastErr = candidateErr;
          console.warn(
            `[/api/ai/transcribe] Model ${candidate} failed, trying next fallback if available:`,
            candidateErr instanceof Error ? candidateErr.message : String(candidateErr)
          );
        }
      }

      if (!response) {
        throw lastErr ?? new Error('Semua model transkripsi gagal merespons.');
      }

      const latencyMs = Date.now() - startMs;
      const usage = response.usageMetadata;
      const totalTokens = usage?.totalTokenCount ?? 0;
      serverTelemetry.totalLatencyMs += latencyMs;
      serverTelemetry.totalTokensProcessed += totalTokens;

      res.json({
        transcript: (response.text ?? '').trim(),
        model: activeModel,
        usage: {
          promptTokens: usage?.promptTokenCount ?? 0,
          outputTokens: usage?.candidatesTokenCount ?? 0,
          totalTokens,
          latencyMs,
        },
      });
    } catch (err) {
      await refundFirestoreQuota(quotaReservation);
      const parsedErr = parseGeminiErrorInfo(err, activeModel);
      if (parsedErr.isQuotaExceeded) {
        console.warn('[/api/ai/transcribe] Quota/Rate Limit:', parsedErr.message);
      } else {
        console.error('[/api/ai/transcribe] Error:', err);
      }
      recordServerError('/api/ai/transcribe', parsedErr.message, uid);
      res.status(parsedErr.httpStatus).json({
        error: parsedErr.message,
        errorCode: parsedErr.statusCode,
      });
    }
  });

  // Text-to-Speech Endpoint (gemini-3.8-flash-lite-tts / gemini-3.8-flash-tts)
  app.post('/api/ai/tts', requireAuth, async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    if (!rateLimiter.allow(uid)) {
      res.status(429).json({ error: 'Terlalu banyak permintaan.' });
      return;
    }

    const parsed = ttsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Input TTS tidak valid.' });
      return;
    }

    const { requestId, text, voiceName, style, expressive, dailyLimit } = parsed.data;
    if (requestId && !aiRequestIdCache.claim(`${uid}:${requestId}`)) {
      res.status(409).json({ error: 'Permintaan TTS duplikat terdeteksi.' });
      return;
    }

    const quotaReservation = await reserveFirestoreQuota(uid);
    if (!quotaReservation.allowed) {
      const reason = quotaReservation.reason;
      const status = reason === 'DATABASE_UNAVAILABLE' ? 503
        : reason === 'ACCOUNT_BLOCKED' || reason === 'PROFILE_NOT_FOUND' ? 403
        : 429;
      res.status(status).json({
        errorCode: reason || 'QUOTA_CHECK_FAILED',
        error: reason === 'DATABASE_UNAVAILABLE'
          ? 'Layanan kuota sedang tidak tersedia. Coba lagi nanti.'
          : reason === 'PROFILE_NOT_FOUND'
          ? 'Profil pengguna tidak ditemukan.'
          : reason === 'ACCOUNT_BLOCKED'
          ? 'Akun Anda sedang diblokir.'
          : reason === 'MONTHLY_LIMIT'
          ? 'Kuota bulanan Anda telah habis.'
          : 'Kuota harian Anda telah habis.',
      });
      return;
    }

    const startMs = Date.now();
    serverTelemetry.aiRequests += 1;

    try {
      const ai = getGeminiClient('v1beta');
      const cleanedText = stripMarkdownForSpeech(text).slice(0, 4000);
      if (!cleanedText) {
        await refundFirestoreQuota(quotaReservation);
        res.status(400).json({ error: 'Teks TTS kosong setelah dibersihkan.' });
        return;
      }

      const primaryModel = expressive ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';
      const fallbackModel = expressive ? 'gemini-3.8-flash-lite-tts' : 'gemini-3.8-flash-tts';

      const invokeTts = async (targetModel: string, useSpeechMetadata: boolean) => {
        const cleanStyle = style?.trim();
        const part: Record<string, unknown> =
          useSpeechMetadata && cleanStyle
            ? { text: cleanedText, speechMetadata: { style: cleanStyle } }
            : { text: cleanedText };

        return withRetry(() =>
          ai.models.generateContent({
            model: targetModel,
            contents: [{ role: 'user', parts: [part] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
            },
          })
        );
      };

      let usedModel = primaryModel;
      let response;
      try {
        response = await invokeTts(primaryModel, Boolean(style?.trim()));
      } catch (primaryErr) {
        const errMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        console.warn(`[/api/ai/tts] Primary attempt failed (${primaryModel}):`, errMsg);
        if (!isQuotaExhaustedError(primaryErr) && style?.trim()) {
          try {
            response = await invokeTts(primaryModel, false);
          } catch {
            usedModel = fallbackModel;
            response = await invokeTts(fallbackModel, false);
          }
        } else {
          usedModel = fallbackModel;
          response = await invokeTts(fallbackModel, false);
        }
      }

      const parts = response.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p.inlineData?.data);
      const rawBase64Audio = audioPart?.inlineData?.data;
      const rawMimeType = audioPart?.inlineData?.mimeType;
      if (!rawBase64Audio) {
        throw new Error('Model TTS tidak mengembalikan data audio (inlineData kosong).');
      }

      const decodedBuf = Buffer.from(rawBase64Audio, 'base64');
      if (decodedBuf.length === 0) {
        throw new Error('Buffer audio TTS kosong setelah didekode.');
      }
      const normalized = ensureWavBuffer(decodedBuf, rawMimeType);
      const finalBase64 = normalized.buffer.toString('base64');

      const latencyMs = Date.now() - startMs;
      const usage = response.usageMetadata;
      const totalTokens = usage?.totalTokenCount ?? 0;
      serverTelemetry.totalLatencyMs += latencyMs;
      serverTelemetry.totalTokensProcessed += totalTokens;

      res.json({
        audioBase64: finalBase64,
        mimeType: normalized.mimeType,
        model: usedModel,
        usage: {
          promptTokens: usage?.promptTokenCount ?? 0,
          outputTokens: usage?.candidatesTokenCount ?? 0,
          totalTokens,
          latencyMs,
        },
      });
    } catch (err) {
      await refundFirestoreQuota(quotaReservation);
      const parsedErr = parseGeminiErrorInfo(err, expressive ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts');
      if (parsedErr.isQuotaExceeded) {
        console.warn('[/api/ai/tts] Quota/Rate Limit:', parsedErr.message);
      } else {
        console.error('[/api/ai/tts] Fatal Error:', err);
      }
      recordServerError('/api/ai/tts', parsedErr.message, uid);
      res.status(parsedErr.httpStatus).json({
        error: parsedErr.isQuotaExceeded ? parsedErr.message : `TTS gagal: ${parsedErr.message}`,
        errorCode: parsedErr.statusCode,
      });
    }
  });

  // Honest Paid Model Gate for Image Generation
  app.post('/api/ai/image', requireAuth, (_req, res) => {
    res.status(402).json({
      disabled: !PAID_AI_MODELS_ENABLED,
      error:
        'Pembuatan gambar AI (gemini-3.1-flash-lite-image / gemini-nano-banana-2.1) sementara dinonaktifkan karena memerlukan Paid Gemini API Key dengan Billing aktif.',
      requiresPaidKey: true,
    });
  });

  // Disabled Payment Checkout Endpoint (Stripe & Midtrans calls removed/disabled)
  app.post('/api/payments/create-checkout', requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Permintaan tidak valid.' });
      return;
    }

    res.status(503).json({
      enabled: false,
      disabled: true,
      error: `Layanan pembayaran (${parsed.data.provider}) dinonaktifkan.`,
    });
  });

  // Disabled Midtrans Webhook Endpoint
  app.post('/api/payments/webhook/midtrans', (_req, res) => {
    res.status(503).json({
      disabled: true,
      error: 'Layanan pembayaran Midtrans dinonaktifkan.',
    });
  });

  const httpServer = http.createServer(app);
  let viteServer: Awaited<ReturnType<typeof createViteServer>> | null = null;

  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  // Vite dev middleware or static production serving
  if (process.env.NODE_ENV !== 'production') {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    viteServer = await createViteServer({
      configLoader: 'native',
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !disableHmr,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(viteServer.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await viteServer?.close();
    } catch (err) {
      console.error('Error closing Vite server:', err);
    }
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`FUJI AI server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
