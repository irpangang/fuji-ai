import React, { useEffect, useState } from 'react';
import {
  deleteUser,
  sendPasswordResetEmail,
  signOut,
  updatePassword,
  updateProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  Bell,
  Check,
  CheckCircle2,
  CreditCard,
  Info,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { auth, FIREBASE_STORAGE_ENABLED } from '../lib/firebase';
import {
  mergePlansWithDefaults,
  type AppSettingsDoc,
  type NotificationDoc,
  type PlanId,
  type SubscriptionDoc,
  type TransactionDoc,
  type UsageLogDoc,
  type UserProfile,
} from '../types';
import {
  deleteUserFirestoreData,
  formatTimestamp,
  markNotificationRead,
  updateUserProfileSettings,
} from '../services/firestoreService';
import { uploadUserFileToStorage } from '../services/storageService';
import { ActionableErrorAlert } from './ActionableErrorAlert';
import {
  captureAndLogError,
  fetchWithTimeout,
  parseAndTrackApiError,
  type ActionableError,
  type RecoveryTarget,
} from '../utils/logger';

interface UserDashboardProps {
  firebaseUser: FirebaseUser;
  userProfile: UserProfile;
  usageLogs: UsageLogDoc[];
  transactions: TransactionDoc[];
  subscriptions: SubscriptionDoc[];
  notifications: NotificationDoc[];
  appSettings: AppSettingsDoc | null;
  onNavigate?: (target: RecoveryTarget) => void;
}

export function UserDashboard({
  firebaseUser,
  userProfile,
  usageLogs,
  transactions,
  subscriptions,
  notifications,
  appSettings,
  onNavigate,
}: UserDashboardProps) {
  const [section, setSection] = useState<'overview' | 'billing' | 'notifications' | 'account'>('overview');
  const [displayName, setDisplayName] = useState(userProfile.displayName);
  const [privacyAllowHistory, setPrivacyAllowHistory] = useState(userProfile.privacyAllowHistory);
  const [newPassword, setNewPassword] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<ActionableError | null>(null);
  const [busy, setBusy] = useState(false);
  const [paymentStatus, setPaymentStatus] = useState<{
    paymentsEnabled: boolean;
    stripeEnabled: boolean;
    midtransEnabled: boolean;
  } | null>(null);

  useEffect(() => {
    setDisplayName(userProfile.displayName);
    setPrivacyAllowHistory(userProfile.privacyAllowHistory);
  }, [userProfile.displayName, userProfile.privacyAllowHistory]);

  useEffect(() => {
    fetchWithTimeout('/api/health', {}, { timeoutMs: 10_000, source: '/api/health' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setPaymentStatus({
            paymentsEnabled: Boolean(data.paymentsEnabled),
            stripeEnabled: Boolean(data.stripeEnabled),
            midtransEnabled: Boolean(data.midtransEnabled),
          });
        }
      })
      .catch(() => setPaymentStatus(null));
  }, []);

  const plans = mergePlansWithDefaults(appSettings?.plans);
  const stripeReady = Boolean(paymentStatus?.paymentsEnabled && paymentStatus?.stripeEnabled);
  const midtransReady = Boolean(paymentStatus?.paymentsEnabled && paymentStatus?.midtransEnabled);
  const remainingDaily = Math.max(0, userProfile.dailyLimit - userProfile.dailyUsed);
  const remainingMonthly = Math.max(0, userProfile.monthlyLimit - userProfile.monthlyUsed);
  const unreadCount = notifications.filter((n) => !n.read).length;

  const handleCheckout = async (planId: PlanId, provider: 'stripe' | 'midtrans') => {
    if (planId === 'FREE') return;
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const idToken = await firebaseUser.getIdToken();
      const res = await fetchWithTimeout(
        '/api/payments/create-checkout',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ plan: planId, provider }),
        },
        { timeoutMs: 30_000, source: '/api/payments/create-checkout' }
      );
      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/payments/create-checkout', 'Checkout belum tersedia.');
      }
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      }
    } catch (err) {
      setErrorMsg(
        captureAndLogError(err, { source: '/api/payments/create-checkout', category: 'CLIENT_ERROR' })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      await updateProfile(firebaseUser, { displayName: displayName.trim() });
      await updateUserProfileSettings(firebaseUser.uid, {
        displayName: displayName.trim(),
        privacyAllowHistory,
      });
      setStatusMsg('Profil dan preferensi privasi berhasil diperbarui.');
    } catch (err) {
      setErrorMsg(
        captureAndLogError(err, { source: 'UserDashboard.saveProfile', category: 'CLIENT_ERROR' })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!FIREBASE_STORAGE_ENABLED) {
      setStatusMsg('Unggah foto profil sementara belum diaktifkan (Firebase Storage belum aktif).');
      e.target.value = '';
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const { downloadUrl } = await uploadUserFileToStorage(firebaseUser.uid, file, true);
      await updateProfile(firebaseUser, { photoURL: downloadUrl });
      await updateUserProfileSettings(firebaseUser.uid, { photoURL: downloadUrl });
      setStatusMsg('Foto profil berhasil diperbarui.');
    } catch (err) {
      setErrorMsg(
        captureAndLogError(err, { source: 'UserDashboard.avatarUpload', category: 'CLIENT_ERROR' })
      );
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      await updatePassword(firebaseUser, newPassword);
      setNewPassword('');
      setStatusMsg('Kata sandi berhasil diperbarui.');
    } catch (err: unknown) {
      setErrorMsg(
        captureAndLogError(err, { source: 'UserDashboard.changePassword', category: 'CLIENT_ERROR' })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirm !== 'HAPUS AKUN') {
      setErrorMsg(
        captureAndLogError('Ketik "HAPUS AKUN" untuk mengonfirmasi penghapusan akun.', {
          source: 'UserDashboard.deleteAccount',
          category: 'CLIENT_ERROR',
        })
      );
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      await deleteUserFirestoreData(firebaseUser.uid);
      await deleteUser(firebaseUser);
    } catch (err: unknown) {
      setErrorMsg(
        captureAndLogError(err, { source: 'UserDashboard.deleteAccount', category: 'CLIENT_ERROR' })
      );
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
            Dashboard Pengguna
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {userProfile.displayName} · {userProfile.email} · Status:{' '}
            <span className={userProfile.status === 'active' ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-red-600 font-medium'}>
              {userProfile.status === 'active' ? 'Aktif' : 'Diblokir'}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-lg">
          {[
            { id: 'overview', label: 'Ringkasan & Kuota' },
            { id: 'billing', label: 'Langganan & Pembayaran' },
            { id: 'notifications', label: `Notifikasi (${unreadCount})` },
            { id: 'account', label: 'Pengaturan Akun' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSection(tab.id as typeof section);
                setErrorMsg(null);
                setStatusMsg(null);
              }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                section === tab.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <ActionableErrorAlert
        error={errorMsg}
        onNavigate={onNavigate}
        onDismiss={() => setErrorMsg(null)}
      />
      {statusMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* KPI Grid (100% Real Firestore Data) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
          <div className="text-xs text-slate-500">Paket Langganan</div>
          <div className="mt-1 font-display text-2xl font-bold text-indigo-600 dark:text-indigo-400">
            {userProfile.plan}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            Batas {userProfile.dailyLimit} req/hari
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
          <div className="text-xs text-slate-500">Sisa Kuota Hari Ini</div>
          <div className="mt-1 font-mono-tabular text-2xl font-bold text-slate-900 dark:text-white">
            {remainingDaily}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 font-mono-tabular">
            Dari batas {userProfile.dailyLimit}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
          <div className="text-xs text-slate-500">Penggunaan Hari Ini</div>
          <div className="mt-1 font-mono-tabular text-2xl font-bold text-slate-900 dark:text-white">
            {userProfile.dailyUsed}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 font-mono-tabular">
            {Math.min(100, Math.round((userProfile.dailyUsed / Math.max(1, userProfile.dailyLimit)) * 100))}% terpakai
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
          <div className="text-xs text-slate-500">Penggunaan Bulanan</div>
          <div className="mt-1 font-mono-tabular text-2xl font-bold text-slate-900 dark:text-white">
            {userProfile.monthlyUsed}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 font-mono-tabular">
            Sisa {remainingMonthly} / {userProfile.monthlyLimit}
          </div>
        </div>
      </div>

      {/* SECTION 1: Overview & Real Usage History */}
      {section === 'overview' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
          <h2 className="font-display text-base font-semibold">Riwayat Aktivitas &amp; Konsumsi Token AI</h2>
          {usageLogs.length === 0 ? (
            <p className="text-xs text-slate-400 py-8 text-center">
              Belum ada aktivitas AI yang tercatat. Mulai chat atau analisis dokumen untuk melihat log penggunaan nyata.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-2.5 pr-4 font-medium">Waktu</th>
                    <th className="py-2.5 pr-4 font-medium">Fitur</th>
                    <th className="py-2.5 pr-4 font-medium">Model</th>
                    <th className="py-2.5 pr-4 font-medium text-right">Token</th>
                    <th className="py-2.5 pr-4 font-medium text-right">Latensi</th>
                    <th className="py-2.5 font-medium text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {usageLogs.slice(0, 30).map((log) => (
                    <tr key={log.id}>
                      <td className="py-2.5 pr-4 text-slate-500 whitespace-nowrap">{formatTimestamp(log.createdAt)}</td>
                      <td className="py-2.5 pr-4 font-medium capitalize">{log.feature}</td>
                      <td className="py-2.5 pr-4 font-mono-tabular text-slate-600 dark:text-slate-300">{log.model}</td>
                      <td className="py-2.5 pr-4 text-right font-mono-tabular">{log.totalTokens.toLocaleString('id-ID')}</td>
                      <td className="py-2.5 pr-4 text-right font-mono-tabular">{log.latencyMs} ms</td>
                      <td className={`py-2.5 text-right font-medium ${log.status === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'}`}>
                        {log.status === 'success' ? 'Sukses' : 'Gagal'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* SECTION 2: Billing & Subscriptions */}
      {section === 'billing' && (
        <div className="space-y-6">
          {(!stripeReady || !midtransReady) && (
            <div
              role="status"
              className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/70 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
            >
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <div className="space-y-1">
                <div className="font-semibold">
                  Status Layanan Berbayar: Pembayaran &amp; paket upgrade dinonaktifkan sementara
                </div>
                <p className="text-amber-800 dark:text-amber-300 leading-relaxed">
                  Gateway pembayaran (Stripe &amp; Midtrans) dan fitur yang memerlukan Billing saat ini dalam status{' '}
                  <strong>NONAKTIF SEMENTARA</strong>. Seluruh fitur gratis FUJI AI (Auth Firebase, Firestore, Chat AI,
                  analisis dokumen/gambar, transkripsi &amp; TTS dasar, dashboard, dan riwayat) tetap berjalan normal.
                </p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {(['FREE', 'BASIC', 'PRO', 'PREMIUM'] as PlanId[]).map((planId) => {
              const p = plans[planId];
              const isCurrent = userProfile.plan === planId;
              return (
                <div
                  key={planId}
                  className={`rounded-xl border p-5 flex flex-col justify-between space-y-4 ${
                    isCurrent
                      ? 'border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/20'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E]'
                  }`}
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-display text-lg font-bold">{p.name}</span>
                      {isCurrent && <span className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">Paket Aktif</span>}
                    </div>
                    <p className="text-xs text-slate-500">{p.tagline}</p>
                    <div className="pt-2 font-mono-tabular text-2xl font-bold text-slate-900 dark:text-white">
                      {p.priceIdr === 0 ? 'Gratis' : `Rp ${p.priceIdr.toLocaleString('id-ID')}`}
                      {p.priceIdr > 0 && <span className="text-xs font-normal text-slate-400"> /bulan</span>}
                    </div>
                    <ul className="pt-2 space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                      {p.features.map((feat, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <Check className="w-3.5 h-3.5 text-indigo-500 shrink-0 mt-0.5" />
                          <span>{feat}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {planId !== 'FREE' && !isCurrent && (
                    <div className="space-y-2 pt-2">
                      <button
                        type="button"
                        disabled={busy || !midtransReady}
                        onClick={() => void handleCheckout(planId, 'midtrans')}
                        className="w-full flex items-center justify-center gap-1.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-medium"
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        {midtransReady ? 'Checkout Midtrans' : 'Midtrans (Nonaktif Sementara)'}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !stripeReady}
                        onClick={() => void handleCheckout(planId, 'stripe')}
                        className="w-full py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-medium"
                      >
                        {stripeReady
                          ? `Checkout Stripe (USD $${p.priceUsd})`
                          : 'Stripe (Nonaktif Sementara)'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold">Riwayat Transaksi</h3>
              {transactions.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">Belum ada transaksi pembayaran.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 pr-3 font-medium">Referensi</th>
                        <th className="py-2 pr-3 font-medium">Paket</th>
                        <th className="py-2 pr-3 font-medium text-right">Nominal</th>
                        <th className="py-2 text-right font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {transactions.map((tx) => (
                        <tr key={tx.id}>
                          <td className="py-2 pr-3 font-mono-tabular whitespace-nowrap">{tx.externalRef}</td>
                          <td className="py-2 pr-3">{tx.plan}</td>
                          <td className="py-2 pr-3 text-right font-mono-tabular whitespace-nowrap">
                            {tx.currency} {tx.amount.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 text-right capitalize font-medium">{tx.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold">Status Langganan</h3>
              {subscriptions.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">
                  Anda menggunakan paket FREE default.
                </p>
              ) : (
                <div className="space-y-2">
                  {subscriptions.map((sub) => (
                    <div key={sub.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-xs flex justify-between">
                      <div>
                        <div className="font-semibold">{sub.plan} · {sub.provider}</div>
                        <div className="text-slate-400">{formatTimestamp(sub.createdAt)}</div>
                      </div>
                      <span className="capitalize font-medium text-indigo-600 dark:text-indigo-400">{sub.status}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SECTION 3: Notifications */}
      {section === 'notifications' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
          <h2 className="font-display text-base font-semibold">Pusat Notifikasi</h2>
          {notifications.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              <Bell className="w-6 h-6 mx-auto mb-2 opacity-40" />
              Belum ada notifikasi.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {notifications.map((n) => (
                <div key={n.id} className="py-3.5 flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-slate-900 dark:text-white">{n.title}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-400 capitalize">{n.category}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-400">{formatTimestamp(n.createdAt)}</span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{n.message}</p>
                  </div>
                  {!n.read && n.userId !== 'ALL' && (
                    <button
                      type="button"
                      onClick={async () => {
                        setErrorMsg(null);
                        try {
                          await markNotificationRead(n.id);
                        } catch (err) {
                          setErrorMsg(
                            captureAndLogError(err, {
                              source: 'UserDashboard.markNotificationRead',
                              category: 'CLIENT_ERROR',
                            })
                          );
                        }
                      }}
                      className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-[11px] font-medium whitespace-nowrap"
                    >
                      Tandai Dibaca
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SECTION 4: Account, Password, Privacy & Deletion */}
      {section === 'account' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form
            onSubmit={handleSaveProfile}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4"
          >
            <h2 className="font-display text-base font-semibold">Profil &amp; Pengaturan Privasi</h2>

            <div className="flex items-center gap-4">
              {userProfile.photoURL ? (
                <img
                  src={userProfile.photoURL}
                  alt={userProfile.displayName}
                  referrerPolicy="no-referrer"
                  className="w-14 h-14 rounded-full object-cover border border-slate-200 dark:border-slate-700"
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-indigo-100 dark:bg-indigo-950 flex items-center justify-center font-display font-bold text-indigo-700 dark:text-indigo-300">
                  {userProfile.displayName.slice(0, 2).toUpperCase()}
                </div>
              )}
              <div className="space-y-1">
                <label
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium ${
                    FIREBASE_STORAGE_ENABLED
                      ? 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 text-slate-400 cursor-not-allowed'
                  }`}
                >
                  <Upload className="w-3.5 h-3.5" />
                  {FIREBASE_STORAGE_ENABLED ? 'Ubah Foto Profil' : 'Foto Profil (Storage Nonaktif)'}
                  <input
                    type="file"
                    accept="image/*"
                    disabled={busy || !FIREBASE_STORAGE_ENABLED}
                    className="hidden"
                    onChange={handleAvatarUpload}
                  />
                </label>
                {!FIREBASE_STORAGE_ENABLED && (
                  <p className="text-[11px] text-slate-400">
                    Firebase Storage sementara belum diaktifkan.
                  </p>
                )}
              </div>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium">Nama Tampilan</span>
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm"
              />
            </label>

            <label className="flex items-start gap-2.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={privacyAllowHistory}
                onChange={(e) => setPrivacyAllowHistory(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Izinkan penyimpanan riwayat percakapan di cloud pribadi saya (dapat dihapus kapan saja).
              </span>
            </label>

            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-medium"
            >
              Simpan Perubahan
            </button>
          </form>

          <div className="space-y-6">
            <form
              onSubmit={handleChangePassword}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-indigo-500" />
                <h2 className="font-display text-base font-semibold">Keamanan &amp; Kata Sandi</h2>
              </div>
              <label className="block space-y-1">
                <span className="text-xs font-medium">Kata Sandi Baru (untuk akun Email/Password)</span>
                <input
                  type="password"
                  minLength={6}
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimal 6 karakter"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm"
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-medium"
                >
                  Perbarui Kata Sandi
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (!firebaseUser.email) return;
                    setErrorMsg(null);
                    setStatusMsg(null);
                    setBusy(true);
                    try {
                      await sendPasswordResetEmail(auth, firebaseUser.email);
                      setStatusMsg('Tautan reset kata sandi dikirim ke ' + firebaseUser.email);
                    } catch (err) {
                      setErrorMsg(
                        captureAndLogError(err, {
                          source: 'UserDashboard.sendPasswordReset',
                          category: 'CLIENT_ERROR',
                        })
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-40 text-xs font-medium"
                >
                  Kirim Email Reset Password
                </button>
                <button
                  type="button"
                  onClick={() => signOut(auth)}
                  className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium"
                >
                  Keluar
                </button>
              </div>
            </form>

            <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-white dark:bg-[#11151E] p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-red-600 dark:text-red-400">
                Zona Berbahaya — Penghapusan Akun
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Menghapus seluruh percakapan, file, dan profil akun Anda secara permanen. Ketik <strong>HAPUS AKUN</strong> untuk konfirmasi.
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={deleteConfirm}
                  onChange={(e) => setDeleteConfirm(e.target.value)}
                  placeholder="HAPUS AKUN"
                  className="flex-1 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 bg-slate-50 dark:bg-slate-900 text-xs"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDeleteAccount}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-medium"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Hapus Akun
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
