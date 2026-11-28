import { AlertCircle, ArrowRight, RotateCcw, X } from 'lucide-react';
import type { ActionableError, RecoveryTarget } from '../utils/errorClassifier';

interface ActionableErrorAlertProps {
  error: ActionableError | null;
  onRetry?: () => void;
  onDismiss?: () => void;
  onNavigate?: (target: RecoveryTarget) => void;
}

export function ActionableErrorAlert({
  error,
  onRetry,
  onDismiss,
  onNavigate,
}: ActionableErrorAlertProps) {
  if (!error) return null;

  const categoryBadge =
    error.code?.startsWith('FIRESTORE_')
      ? 'Database Firestore'
      : error.code?.startsWith('FIREBASE_') || error.code === 'AUTH_REQUIRED' || error.code === 'GEMINI_API_KEY_INVALID' || error.code === 'GEMINI_API_KEY_MISSING'
        ? 'Autentikasi'
        : error.code === 'RESOURCE_EXHAUSTED' || error.code === 'QUOTA_OR_RATE_LIMIT' || error.code === 'USER_DAILY_QUOTA' || error.code === 'USER_RATE_LIMIT'
          ? 'Kuota & Batas'
          : error.category === 'GEMINI_API_FAILURE'
            ? 'Gemini AI'
            : error.category === 'NETWORK_TIMEOUT'
              ? 'Jaringan'
              : 'Aplikasi';

  return (
    <div
      role="alert"
      className="rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-3.5 text-xs text-red-800 dark:text-red-200 space-y-2.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-red-900 dark:text-red-100">{error.title}</span>
              <span className="font-mono-tabular text-[10px] text-red-600/80 dark:text-red-300/80">
                {categoryBadge} · {error.code || error.category}
              </span>
            </div>
            <p className="text-red-700 dark:text-red-300 break-words leading-relaxed">
              {error.message}
            </p>
          </div>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Tutup peringatan error"
            className="p-0.5 text-red-500 hover:text-red-800 dark:hover:text-red-100 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {error.recoverySteps.length > 0 && (
        <div className="pl-6 space-y-1">
          <div className="font-semibold text-[11px] text-red-900 dark:text-red-100">
            Langkah Pemulihan:
          </div>
          <ol className="list-decimal pl-4 space-y-0.5 text-[11px] text-red-700 dark:text-red-300">
            {error.recoverySteps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </div>
      )}

      {( (onRetry && error.canRetry) || error.actionLink ) && (
        <div className="pl-6 flex flex-wrap items-center gap-2 pt-0.5">
          {onRetry && error.canRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-red-600 hover:bg-red-700 text-white text-[11px] font-medium transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              Coba Lagi
            </button>
          )}
          {error.actionLink && onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate(error.actionLink!.target)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-red-300 dark:border-red-800 bg-white/80 dark:bg-slate-900/60 hover:bg-white dark:hover:bg-slate-900 text-red-800 dark:text-red-200 text-[11px] font-medium transition-colors"
            >
              {error.actionLink.label}
              <ArrowRight className="w-3 h-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
