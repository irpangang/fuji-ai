export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

export function isQuotaExhaustedError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { status?: number; code?: number | string; message?: string };
  const msg = (typeof err === 'string' ? err : String(anyErr?.message || err)).toLowerCase();
  return (
    anyErr?.status === 429 ||
    anyErr?.code === 429 ||
    msg.includes('resource_exhausted') ||
    msg.includes('resource exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('generaterequestsperday') ||
    msg.includes('free_tier_requests')
  );
}

export function isTransientError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { status?: number; code?: number | string; message?: string };
  const msg = String(anyErr.message || '').toLowerCase();

  // Daily or free-tier quota exhaustion cannot be resolved by retrying the same model milliseconds later
  if (
    msg.includes('quota exceeded') ||
    msg.includes('generaterequestsperday') ||
    msg.includes('free_tier_requests') ||
    msg.includes('free tier')
  ) {
    return false;
  }

  if (typeof anyErr.status === 'number' && TRANSIENT_STATUS_CODES.has(anyErr.status)) {
    return true;
  }
  if (typeof anyErr.code === 'number' && TRANSIENT_STATUS_CODES.has(anyErr.code)) {
    return true;
  }
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('rate limit') ||
    msg.includes('resource exhausted') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout')
  );
}

/**
 * Bounded exponential backoff with jitter for idempotent AI calls.
 * Never use this wrapper for non-idempotent payment creation endpoints.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(5, options.maxAttempts ?? 3));
  const baseDelayMs = options.baseDelayMs ?? 400;
  const maxDelayMs = options.maxDelayMs ?? 4000;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts || !isTransientError(err)) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 150);
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1) + jitter);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}
