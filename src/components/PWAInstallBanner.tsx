import { useState } from 'react';
import { Download, Share, WifiOff, X } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { usePWAInstall } from '../hooks/usePWAInstall';

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      className="bg-amber-600 text-white px-4 py-2 text-xs font-medium flex items-center justify-center gap-2"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>Anda sedang offline. Mode baca cache aktif — kirim pesan AI memerlukan koneksi internet.</span>
    </div>
  );
}

export function PWAInstallButton() {
  const { canInstall, isIos, promptInstall } = usePWAInstall();
  const [showIosGuide, setShowIosGuide] = useState(false);

  if (!canInstall && !isIos) return null;

  return (
    <>
      {canInstall && (
        <button
          type="button"
          onClick={() => void promptInstall()}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5" />
          Instal Aplikasi
        </button>
      )}

      {!canInstall && isIos && (
        <button
          type="button"
          onClick={() => setShowIosGuide((v) => !v)}
          className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap"
        >
          <Share className="w-3.5 h-3.5" />
          Pasang di iOS
        </button>
      )}

      {showIosGuide && (
        <div className="fixed bottom-4 right-4 z-50 max-w-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#11151E] p-4 shadow-xl text-xs space-y-2">
          <div className="flex items-center justify-between gap-2 font-semibold text-slate-900 dark:text-white">
            <span>Pasang FUJI AI di iPhone / iPad</span>
            <button type="button" onClick={() => setShowIosGuide(false)} aria-label="Tutup">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            Ketuk tombol <strong>Bagikan (Share)</strong> pada Safari lalu pilih{' '}
            <strong>Tambahkan ke Layar Utama (Add to Home Screen)</strong>.
          </p>
        </div>
      )}
    </>
  );
}
