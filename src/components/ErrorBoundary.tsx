import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { captureAndLogError, type ActionableError } from '../utils/logger';

interface ErrorBoundaryState {
  hasError: boolean;
  actionableError: ActionableError | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, actionableError: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      actionableError: captureAndLogError(error, {
        source: 'ReactErrorBoundary',
        category: 'CLIENT_ERROR',
      }),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('FUJI AI ErrorBoundary caught:', error, info);
  }

  render() {
    if (this.state.hasError && this.state.actionableError) {
      const err = this.state.actionableError;

      return (
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#090B10] p-6">
          <div className="max-w-lg w-full rounded-xl border border-red-200 dark:border-red-900/50 bg-white dark:bg-[#11151E] p-6 space-y-4">
            <div className="flex items-center gap-3 text-red-600 dark:text-red-400">
              <AlertTriangle className="w-6 h-6 shrink-0" />
              <div>
                <h2 className="font-display text-lg font-semibold">{err.title}</h2>
                <div className="text-[11px] font-mono-tabular text-slate-500">
                  {err.category} · {err.source}
                </div>
              </div>
            </div>
            <div className="rounded-lg bg-slate-100 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 p-3 font-mono-tabular text-xs text-red-700 dark:text-red-300 break-words">
              {err.message}
            </div>
            <div className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
              <div className="font-semibold">Langkah Pemulihan:</div>
              <ol className="list-decimal pl-4 space-y-1">
                {err.recoverySteps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, actionableError: null })}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm font-medium transition-colors"
              >
                Coba Pulihkan Tampilan
              </button>
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false, actionableError: null });
                  window.location.reload();
                }}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
                Muat Ulang Aplikasi
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
