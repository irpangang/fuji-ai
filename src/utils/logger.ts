import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import {
  classifyError,
  formatAuditDetail,
  sanitizeAuditTargetId,
  type ActionableError,
  type ErrorCategory,
  type ErrorClassificationContext,
  type TrackedError,
} from './errorClassifier';

export * from './errorClassifier';

const DEDUPE_COOLDOWN_MS = 15_000;
const MAX_RECENT_ERRORS = 50;

const recentErrorBuffer: ActionableError[] = [];
const dedupeTimestamps = new Map<string, number>();
let globalHandlersInstalled = false;
let isLoggingAudit = false;

function makeAuditErrorId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `err_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

export function getRecentTrackedErrors(): ActionableError[] {
  return [...recentErrorBuffer];
}

export async function logErrorToAuditLogs(error: ActionableError): Promise<boolean> {
  if (isLoggingAudit) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;

  const user = auth.currentUser;
  if (!user || !user.emailVerified || !user.email || user.email.length < 3) {
    return false;
  }

  const targetId = sanitizeAuditTargetId(error.source);
  const dedupeKey = `${error.category}:${targetId}:${error.message.slice(0, 80)}`;
  const now = Date.now();
  const lastLogged = dedupeTimestamps.get(dedupeKey);
  if (lastLogged && now - lastLogged < DEDUPE_COOLDOWN_MS) {
    return false;
  }
  dedupeTimestamps.set(dedupeKey, now);

  // Prune old dedupe keys opportunistically
  if (dedupeTimestamps.size > 100) {
    for (const [key, ts] of dedupeTimestamps.entries()) {
      if (now - ts >= DEDUPE_COOLDOWN_MS) {
        dedupeTimestamps.delete(key);
      }
    }
  }

  isLoggingAudit = true;
  try {
    const logId = makeAuditErrorId();
    await setDoc(doc(db, 'audit_logs', logId), {
      actorId: user.uid,
      actorEmail: user.email.slice(0, 254),
      action: error.category,
      targetType: error.targetType,
      targetId,
      detail: formatAuditDetail(error),
      createdAt: serverTimestamp(),
    });
    return true;
  } catch (writeErr) {
    // Non-blocking: never throw or recursively invoke handleFirestoreError
    console.warn('[logger] Failed to persist audit_logs entry:', writeErr);
    return false;
  } finally {
    isLoggingAudit = false;
  }
}

export function captureAndLogError(
  err: unknown,
  context: ErrorClassificationContext & { silent?: boolean } = {}
): ActionableError {
  const actionable = classifyError(err, context);

  if (!context.silent) {
    const isExpectedQuotaNotice =
      actionable.httpStatus === 429 ||
      actionable.code === 'QUOTA_OR_RATE_LIMIT' ||
      actionable.code === 'RESOURCE_EXHAUSTED';
    if (isExpectedQuotaNotice) {
      console.warn(`[FUJI AI][${actionable.category}][${actionable.source}]`, actionable.message);
    } else {
      console.error(`[FUJI AI][${actionable.category}][${actionable.source}]`, actionable.message, err);
    }
  }

  recentErrorBuffer.unshift(actionable);
  if (recentErrorBuffer.length > MAX_RECENT_ERRORS) {
    recentErrorBuffer.pop();
  }

  void logErrorToAuditLogs(actionable);
  return actionable;
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: {
    timeoutMs?: number;
    source?: string;
  } = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const source = options.source || (typeof input === 'string' ? input : 'network_request');

  const internalController = new AbortController();
  let timedOut = false;
  const externalSignal = init.signal;

  const onExternalAbort = () => {
    internalController.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      internalController.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    internalController.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      ...init,
      signal: internalController.signal,
    });
  } catch (err) {
    if (externalSignal?.aborted && !timedOut) {
      // User manually cancelled (e.g. Stop Generation) — preserve AbortError without logging as failure
      throw err;
    }

    const timeoutOrNetErr: TrackedError = timedOut
      ? Object.assign(
          new Error(`Permintaan ke ${source} melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik).`),
          { name: 'TimeoutError', code: 'NETWORK_TIMEOUT' }
        )
      : err instanceof Error
        ? (err as TrackedError)
        : (new Error(String(err)) as TrackedError);

    timeoutOrNetErr.actionable = captureAndLogError(timeoutOrNetErr, {
      source,
      category: 'NETWORK_TIMEOUT',
    });
    throw timeoutOrNetErr;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function parseAndTrackApiError(
  res: Response,
  source: string,
  fallbackMessage: string
): Promise<TrackedError> {
  let msg = fallbackMessage;
  let errorCode: string | undefined;
  try {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await res.json();
      if (data && typeof data.error === 'string' && data.error.trim()) {
        msg = data.error;
      }
      if (data && typeof data.errorCode === 'string' && data.errorCode.trim()) {
        errorCode = data.errorCode.trim();
      } else if (data && typeof data.code === 'string' && data.code.trim()) {
        errorCode = data.code.trim();
      }
    } else {
      const text = (await res.text()).trim();
      if (text) msg = text.slice(0, 400);
    }
  } catch {
    msg = `${fallbackMessage} (HTTP ${res.status})`;
  }

  const category: ErrorCategory =
    res.status === 408 || res.status === 504
      ? 'NETWORK_TIMEOUT'
      : source.includes('/api/ai/') && !(errorCode && errorCode.startsWith('FIREBASE_'))
        ? 'GEMINI_API_FAILURE'
        : 'CLIENT_ERROR';

  const tracked: TrackedError = new Error(msg);
  tracked.httpStatus = res.status;
  if (errorCode) tracked.code = errorCode;
  tracked.actionable = captureAndLogError(tracked, {
    source,
    category,
    httpStatus: res.status,
    code: errorCode,
  });
  return tracked;
}

export function installGlobalErrorHandlers(): () => void {
  if (typeof window === 'undefined' || globalHandlersInstalled) {
    return () => {};
  }
  globalHandlersInstalled = true;

  const onWindowError = (event: ErrorEvent) => {
    const msg = event.message || '';
    if (msg.includes('ResizeObserver loop')) return;
    const err = event.error || new Error(msg || 'Uncaught window error');
    captureAndLogError(err, {
      source: event.filename ? `window:${event.filename.split('/').pop()}:${event.lineno}` : 'window.onerror',
      category: 'CLIENT_ERROR',
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    if (reason instanceof Error && reason.name === 'AbortError') return;
    captureAndLogError(reason, {
      source: 'window.unhandledrejection',
      category: 'CLIENT_ERROR',
    });
  };

  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);

  return () => {
    window.removeEventListener('error', onWindowError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    globalHandlersInstalled = false;
  };
}
