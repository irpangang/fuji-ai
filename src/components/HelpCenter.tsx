import React, { useEffect, useState } from 'react';
import { CheckCircle2, HelpCircle, Mail, Server, Shield, Terminal, Ticket } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  FIREBASE_PROJECT_ID,
  FIREBASE_STORAGE_ENABLED,
  FIRESTORE_DATABASE_ID,
  PRIMARY_ADMIN_EMAIL,
} from '../lib/firebase';
import {
  createSupportTicket,
  formatTimestamp,
  subscribeUserSupportTickets,
} from '../services/firestoreService';
import type { SupportTicketCategory, SupportTicketDoc } from '../types';
import { ActionableErrorAlert } from './ActionableErrorAlert';
import {
  captureAndLogError,
  fetchWithTimeout,
  type ActionableError,
  type RecoveryTarget,
} from '../utils/logger';

interface HealthStatus {
  status: string;
  service: string;
  uptimeSeconds: number;
  geminiConfigured: boolean;
  firebaseProjectId: string | null;
  paymentsEnabled?: boolean;
  stripeEnabled?: boolean;
  midtransEnabled?: boolean;
  paidAiModelsEnabled?: boolean;
  memoryMb: { rss: number; heapUsed: number };
}

export function HelpCenter({
  firebaseUser,
  onNavigate,
}: {
  firebaseUser: FirebaseUser | null;
  onNavigate?: (target: RecoveryTarget) => void;
}) {
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [category, setCategory] = useState<SupportTicketCategory>('bug');
  const [reportSubject, setReportSubject] = useState('');
  const [reportBody, setReportBody] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reportSent, setReportSent] = useState(false);
  const [reportError, setReportError] = useState<ActionableError | null>(null);
  const [tickets, setTickets] = useState<SupportTicketDoc[]>([]);

  useEffect(() => {
    fetchWithTimeout('/api/health', {}, { timeoutMs: 12_000, source: '/api/health' })
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth(null));
  }, []);

  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) {
      setTickets([]);
      return;
    }
    const unsub = subscribeUserSupportTickets(
      firebaseUser.uid,
      setTickets,
      (err) =>
        setReportError(
          captureAndLogError(err, { source: 'HelpCenter.subscribeTickets', category: 'CLIENT_ERROR' })
        )
    );
    return () => unsub();
  }, [firebaseUser?.uid, firebaseUser?.emailVerified]);

  const handleSubmitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !firebaseUser.emailVerified) return;
    setSubmitting(true);
    setReportError(null);
    setReportSent(false);
    try {
      await createSupportTicket({
        userId: firebaseUser.uid,
        email: firebaseUser.email || 'user@example.com',
        category,
        subject: reportSubject,
        message: reportBody,
      });
      setReportSubject('');
      setReportBody('');
      setReportSent(true);
    } catch (err) {
      setReportError(
        captureAndLogError(err, { source: 'HelpCenter.submitTicket', category: 'CLIENT_ERROR' })
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-8 max-w-5xl mx-auto">
      <div>
        <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
          Pusat Bantuan, Tiket Dukungan &amp; Dokumentasi
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          FUJI AI V4.0 · Panduan penggunaan, status layanan aktual, tiket dukungan, serta konfigurasi produksi.
        </p>
      </div>

      {/* Live Service Status */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-indigo-500" />
          <h2 className="font-display text-base font-semibold">Status Layanan &amp; Informasi Versi</h2>
        </div>
        {health ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500">Versi Aplikasi</div>
              <div className="font-mono-tabular font-semibold mt-0.5">FUJI AI v4.0.0</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500">Firebase Project / DB</div>
              <div className="font-mono-tabular font-semibold mt-0.5 truncate">
                {FIREBASE_PROJECT_ID} / {FIRESTORE_DATABASE_ID || '(default)'}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500">Status Layanan</div>
              <div className="mt-0.5 leading-relaxed">
                Gemini Gratis: <strong>{health.geminiConfigured ? 'Aktif' : 'Belum diatur'}</strong> · Pembayaran (Stripe/Midtrans):{' '}
                <strong>{health.paymentsEnabled && (health.stripeEnabled || health.midtransEnabled) ? 'Aktif' : 'Nonaktif Sementara'}</strong> · Model &amp; Image Berbayar:{' '}
                <strong>{health.paidAiModelsEnabled ? 'Aktif' : 'Nonaktif Sementara'}</strong> · Firebase Storage:{' '}
                <strong>{FIREBASE_STORAGE_ENABLED ? 'Aktif' : 'Nonaktif Sementara'}</strong>
              </div>
            </div>
          </div>
        ) : (
          <p className="text-xs text-slate-400">Memeriksa endpoint /api/health...</p>
        )}
      </div>

      {/* FAQ & Support Ticket Form */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
          <div className="flex items-center gap-2">
            <HelpCircle className="w-4 h-4 text-indigo-500" />
            <h2 className="font-display text-base font-semibold">FAQ &amp; Kontak Dukungan</h2>
          </div>
          <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <div>
              <strong className="text-slate-900 dark:text-white block">Bagaimana cara memulai chat dan lampiran multimodal?</strong>
              Buka tab Chat AI, pilih model (<code>gemini-4-hydrogen</code>), lalu lampirkan gambar, PDF, DOCX, teks, atau audio. Anda juga dapat menekan tombol mikrofon untuk transkripsi suara langsung.
            </div>
            <div>
              <strong className="text-slate-900 dark:text-white block">Bagaimana sistem kuota dihitung?</strong>
              Setiap permintaan ke endpoint <code>/api/ai/*</code> divalidasi oleh backend menggunakan token Firebase Auth Anda, dilindungi idempotency guard &amp; rate limiting, dan dicatat ke koleksi <code>usage</code>.
            </div>
            <div>
              <strong className="text-slate-900 dark:text-white block">Mengapa model Pro &amp; Pembuatan Gambar terkunci?</strong>
              Model berbayar (<code>gemini-4-neon</code>, <code>gemini-3.1-flash-lite-image</code>) memerlukan API Key dengan Billing aktif di Settings &gt; Secrets.
            </div>
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
              <Mail className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span>
                Email Kontak Resmi Admin:{' '}
                <a href={`mailto:${PRIMARY_ADMIN_EMAIL}`} className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline">
                  {PRIMARY_ADMIN_EMAIL}
                </a>
              </span>
            </div>
          </div>
        </div>

        {/* Support Ticket Submission */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Ticket className="w-4 h-4 text-indigo-500" />
            <h2 className="font-display text-base font-semibold">Formulir Tiket Bantuan &amp; Laporan</h2>
          </div>
          {!firebaseUser ? (
            <p className="text-xs text-slate-500">
              Silakan masuk terlebih dahulu untuk mengirim tiket bantuan yang tersimpan ke akun Anda dan ditinjau admin.
            </p>
          ) : (
            <form onSubmit={handleSubmitReport} className="space-y-3">
              {reportSent && (
                <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-700 dark:text-emerald-300 flex gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>Tiket bantuan Anda berhasil dikirim ke Firestore dan dapat dipantau pada daftar di bawah.</span>
                </div>
              )}
              <ActionableErrorAlert
                error={reportError}
                onNavigate={onNavigate}
                onDismiss={() => setReportError(null)}
              />
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as SupportTicketCategory)}
                aria-label="Kategori tiket"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              >
                <option value="bug">Laporan Bug / Error</option>
                <option value="billing">Pembayaran &amp; Paket</option>
                <option value="account">Akun &amp; Autentikasi</option>
                <option value="feature">Permintaan Fitur</option>
                <option value="other">Lainnya</option>
              </select>
              <input
                required
                value={reportSubject}
                onChange={(e) => setReportSubject(e.target.value)}
                placeholder="Subjek masalah (mis. Gagal unggah PDF)"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              />
              <textarea
                required
                rows={4}
                value={reportBody}
                onChange={(e) => setReportBody(e.target.value)}
                placeholder="Jelaskan kronologi masalah atau pesan error yang muncul..."
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              />
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium"
              >
                {submitting ? 'Mengirim Tiket...' : 'Kirim Tiket Bantuan'}
              </button>
            </form>
          )}
        </div>
      </div>

      {/* User's Submitted Tickets */}
      {firebaseUser && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
          <h2 className="font-display text-base font-semibold">Riwayat Tiket Bantuan Saya ({tickets.length})</h2>
          {tickets.length === 0 ? (
            <p className="text-xs text-slate-400">Belum ada tiket bantuan yang dikirim.</p>
          ) : (
            <div className="space-y-2.5">
              {tickets.map((t) => (
                <div
                  key={t.id}
                  className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 dark:text-white">{t.subject}</span>
                    <span
                      className={`font-mono-tabular font-medium uppercase ${
                        t.status === 'resolved'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : t.status === 'in_progress'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-indigo-600 dark:text-indigo-400'
                      }`}
                    >
                      {t.status}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300">{t.message}</p>
                  {t.adminNote && (
                    <div className="p-2 rounded bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 text-indigo-800 dark:text-indigo-200">
                      <strong>Tanggapan Admin:</strong> {t.adminNote}
                    </div>
                  )}
                  <div className="text-[11px] text-slate-400">
                    Kategori: {t.category} · Diperbarui: {formatTimestamp(t.updatedAt)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Privacy & Terms + Deployment Guide */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          <div className="flex items-center gap-2 text-slate-900 dark:text-white">
            <Shield className="w-4 h-4 text-indigo-500" />
            <h2 className="font-display text-base font-semibold">Kebijakan Privasi &amp; Syarat Penggunaan</h2>
          </div>
          <p>
            <strong>Privasi Data:</strong> Percakapan dan file pengguna diisolasi per <code>uid</code> melalui Firestore Security Rules dan Storage Rules. Tidak ada API Key rahasia yang dikirim ke browser.
          </p>
          <p>
            <strong>Hak Hapus:</strong> Pengguna dapat menonaktifkan riwayat percakapan atau menghapus seluruh akun dan datanya secara permanen dari halaman Pengaturan Akun.
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          <div className="flex items-center gap-2 text-slate-900 dark:text-white">
            <Terminal className="w-4 h-4 text-indigo-500" />
            <h2 className="font-display text-base font-semibold">Panduan Konfigurasi Produksi</h2>
          </div>
          <ol className="list-decimal pl-4 space-y-1">
            <li>Atur <code>GEMINI_API_KEY</code> di Settings &gt; Secrets untuk menjalankan seluruh fitur AI gratis.</li>
            <li>Aktifkan provider <em>Email/Password</em> di Firebase Console jika ingin menggunakan login selain Google.</li>
            <li>Deploy Storage Rules menggunakan <code>firebase deploy --only storage</code> pada project <code>{FIREBASE_PROJECT_ID}</code>.</li>
          </ol>
        </div>
      </div>
    </div>
  );
}
