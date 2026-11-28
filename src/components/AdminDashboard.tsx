import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  Megaphone,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserCog,
} from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  MODEL_CATALOG,
  mergePlansWithDefaults,
  type AdminDoc,
  type AdminRole,
  type AdvertisementDoc,
  type AppSettingsDoc,
  type AuditLogDoc,
  type ConversationDoc,
  type FeatureType,
  type NotificationDoc,
  type PlanId,
  type SupportTicketDoc,
  type SupportTicketStatus,
  type TransactionDoc,
  type UsageLogDoc,
  type UserProfile,
} from '../types';
import {
  adminBroadcastNotification,
  adminCreateOrUpdateAd,
  adminDeleteAd,
  adminRecordAndVerifyTransaction,
  adminRemoveAdminRole,
  adminSaveAppSettings,
  adminSetAdminRole,
  adminSyncUsersToPlan,
  adminUpdateSupportTicket,
  adminUpdateUser,
  exportDatabaseBackupJson,
  fetchAdminOverviewData,
  formatTimestamp,
  isPrimaryOwnerEmail,
} from '../services/firestoreService';
import { ActionableErrorAlert } from './ActionableErrorAlert';
import {
  captureAndLogError,
  fetchWithTimeout,
  type ActionableError,
  type RecoveryTarget,
} from '../utils/logger';

interface ServerMetrics {
  uptimeSeconds: number;
  totalRequests: number;
  aiRequests: number;
  aiErrors: number;
  avgLatencyMs: number;
  totalTokensProcessed: number;
  activeRateTrackedUsers: number;
  memoryMb: { rss: number; heapUsed: number };
  recentErrors: { timestamp: string; route: string; message: string; uid?: string }[];
}

interface AdminDashboardProps {
  firebaseUser: FirebaseUser;
  adminRole: AdminRole;
  appSettings: AppSettingsDoc | null;
  onNavigate?: (target: RecoveryTarget) => void;
}

export function AdminDashboard({ firebaseUser, adminRole, appSettings, onNavigate }: AdminDashboardProps) {
  const [tab, setTab] = useState<'overview' | 'users' | 'plans' | 'ads' | 'payments' | 'tickets' | 'comms' | 'audit'>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ActionableError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [users, setUsers] = useState<UserProfile[]>([]);
  const [conversations, setConversations] = useState<ConversationDoc[]>([]);
  const [usageLogs, setUsageLogs] = useState<UsageLogDoc[]>([]);
  const [transactions, setTransactions] = useState<TransactionDoc[]>([]);
  const [ads, setAds] = useState<AdvertisementDoc[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogDoc[]>([]);
  const [supportTickets, setSupportTickets] = useState<SupportTicketDoc[]>([]);
  const [admins, setAdmins] = useState<AdminDoc[]>([]);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [ticketNotes, setTicketNotes] = useState<Record<string, string>>({});
  const [serverMetrics, setServerMetrics] = useState<ServerMetrics | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);

  const [userSearch, setUserSearch] = useState('');
  const [userPlanFilter, setUserPlanFilter] = useState<'ALL' | PlanId>('ALL');
  const [userStatusFilter, setUserStatusFilter] = useState<'ALL' | 'active' | 'blocked'>('ALL');
  const [editingQuotaUid, setEditingQuotaUid] = useState<string | null>(null);
  const [quotaDailyInput, setQuotaDailyInput] = useState<string>('25');
  const [quotaMonthlyInput, setQuotaMonthlyInput] = useState<string>('500');
  const [busyUid, setBusyUid] = useState<string | null>(null);

  // Usage monitoring filters
  const [usageSearch, setUsageSearch] = useState('');
  const [usageModelFilter, setUsageModelFilter] = useState('ALL');
  const [usageFeatureFilter, setUsageFeatureFilter] = useState<'ALL' | FeatureType>('ALL');
  const [usageStatusFilter, setUsageStatusFilter] = useState<'ALL' | 'success' | 'error'>('ALL');

  // Admin role assignment form
  const [newAdminUid, setNewAdminUid] = useState('');
  const [newAdminRole, setNewAdminRole] = useState<AdminRole>('moderator');

  // App Settings form
  const [maintenanceMode, setMaintenanceMode] = useState(appSettings?.maintenanceMode ?? false);
  const [adsEnabled, setAdsEnabled] = useState(appSettings?.adsEnabled ?? true);
  const [announcement, setAnnouncement] = useState(appSettings?.announcement ?? '');
  const [editablePlans, setEditablePlans] = useState(() => mergePlansWithDefaults(appSettings?.plans));
  const [syncPlanUsersOnSave, setSyncPlanUsersOnSave] = useState(false);

  // Ad creation form
  const [adTitle, setAdTitle] = useState('');
  const [adBody, setAdBody] = useState('');
  const [adCta, setAdCta] = useState('Pelajari Selengkapnya');
  const [adUrl, setAdUrl] = useState('https://');
  const [adPos, setAdPos] = useState<'sidebar' | 'banner_top' | 'dashboard_card'>('sidebar');

  // Broadcast notification form
  const [notifTarget, setNotifTarget] = useState('ALL');
  const [notifCategory, setNotifCategory] = useState<NotificationDoc['category']>('announcement');
  const [notifTitle, setNotifTitle] = useState('');
  const [notifMessage, setNotifMessage] = useState('');

  // Official transaction recording form
  const [txUserId, setTxUserId] = useState('');
  const [txPlan, setTxPlan] = useState<PlanId>('BASIC');
  const [txAmount, setTxAmount] = useState('79000');
  const [txProvider, setTxProvider] = useState('midtrans');
  const [txRef, setTxRef] = useState('');
  const [txStatus, setTxStatus] = useState<TransactionDoc['status']>('paid');

  const isSuperAdmin = adminRole === 'super_admin' || isPrimaryOwnerEmail(firebaseUser.email);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    setMetricsError(null);
    try {
      const data = await fetchAdminOverviewData();
      setUsers(data.users);
      setConversations(data.conversations);
      setUsageLogs(data.usageLogs);
      setTransactions(data.transactions);
      setAds(data.ads);
      setAuditLogs(data.auditLogs);
      setSupportTickets(data.supportTickets || []);
      setAdmins(data.admins || []);
      setPartialErrors(data.partialErrors || []);

      const idToken = await firebaseUser.getIdToken();
      const metricsRes = await fetchWithTimeout(
        '/api/monitoring/metrics',
        { headers: { Authorization: `Bearer ${idToken}` } },
        { timeoutMs: 20_000, source: '/api/monitoring/metrics' }
      );
      if (metricsRes.ok) {
        setServerMetrics(await metricsRes.json());
      } else {
        const body = await metricsRes.json().catch(() => ({}));
        setServerMetrics(null);
        setMetricsError(
          typeof body?.error === 'string'
            ? body.error
            : `Gagal memuat telemetri server (HTTP ${metricsRes.status}).`
        );
      }
    } catch (err) {
      setError(
        captureAndLogError(err, { source: 'AdminDashboard.loadAll', category: 'CLIENT_ERROR' })
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => {
    if (!appSettings) return;
    setMaintenanceMode(appSettings.maintenanceMode ?? false);
    setAdsEnabled(appSettings.adsEnabled ?? true);
    setAnnouncement(appSettings.announcement ?? '');
    if (appSettings.plans) {
      setEditablePlans(mergePlansWithDefaults(appSettings.plans));
    }
  }, [appSettings]);

  const userByUid = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) {
      map.set(u.uid, u);
    }
    return map;
  }, [users]);

  const adminRoleByUid = useMemo(() => {
    const map = new Map<string, AdminRole>();
    for (const a of admins) {
      map.set(a.uid, a.role);
    }
    if (isPrimaryOwnerEmail(firebaseUser.email)) {
      map.set(firebaseUser.uid, 'super_admin');
    }
    return map;
  }, [admins, firebaseUser.uid, firebaseUser.email]);

  const totalTokensUsed = usageLogs.reduce((acc, u) => acc + (u.totalTokens || 0), 0);
  const totalPromptTokens = usageLogs.reduce((acc, u) => acc + (u.promptTokens || 0), 0);
  const totalOutputTokens = usageLogs.reduce((acc, u) => acc + (u.outputTokens || 0), 0);
  const successUsageCount = usageLogs.filter((u) => u.status === 'success').length;
  const errorUsageCount = usageLogs.length - successUsageCount;
  // Transparent estimated API cost at $0.00015 / 1k tokens for Gemini Flash baseline
  const estimatedCostUsd = (totalTokensUsed / 1000) * 0.00015;
  const activeUsersCount = users.filter((u) => u.status === 'active').length;
  const blockedUsersCount = users.length - activeUsersCount;

  const modelBreakdown = useMemo(() => {
    const map = new Map<
      string,
      {
        model: string;
        requests: number;
        success: number;
        errors: number;
        promptTokens: number;
        outputTokens: number;
        totalTokens: number;
        latencySum: number;
      }
    >();
    for (const log of usageLogs) {
      const entry = map.get(log.model) || {
        model: log.model,
        requests: 0,
        success: 0,
        errors: 0,
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencySum: 0,
      };
      entry.requests += 1;
      if (log.status === 'success') entry.success += 1;
      else entry.errors += 1;
      entry.promptTokens += log.promptTokens || 0;
      entry.outputTokens += log.outputTokens || 0;
      entry.totalTokens += log.totalTokens || 0;
      entry.latencySum += log.latencyMs || 0;
      map.set(log.model, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.requests - a.requests);
  }, [usageLogs]);

  const featureBreakdown = useMemo(() => {
    const map = new Map<string, { feature: string; requests: number; totalTokens: number }>();
    for (const log of usageLogs) {
      const entry = map.get(log.feature) || { feature: log.feature, requests: 0, totalTokens: 0 };
      entry.requests += 1;
      entry.totalTokens += log.totalTokens || 0;
      map.set(log.feature, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.requests - a.requests);
  }, [usageLogs]);

  const topApiUsers = useMemo(() => {
    const map = new Map<string, { uid: string; requests: number; totalTokens: number }>();
    for (const log of usageLogs) {
      const entry = map.get(log.userId) || { uid: log.userId, requests: 0, totalTokens: 0 };
      entry.requests += 1;
      entry.totalTokens += log.totalTokens || 0;
      map.set(log.userId, entry);
    }
    return Array.from(map.values())
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)
      .slice(0, 8);
  }, [usageLogs]);

  const distinctModels = useMemo(() => Array.from(new Set(usageLogs.map((l) => l.model))), [usageLogs]);

  const filteredUsageLogs = useMemo(() => {
    const q = usageSearch.trim().toLowerCase();
    return usageLogs.filter((log) => {
      if (usageModelFilter !== 'ALL' && log.model !== usageModelFilter) return false;
      if (usageFeatureFilter !== 'ALL' && log.feature !== usageFeatureFilter) return false;
      if (usageStatusFilter !== 'ALL' && log.status !== usageStatusFilter) return false;
      if (!q) return true;
      const u = userByUid.get(log.userId);
      return (
        log.userId.toLowerCase().includes(q) ||
        log.model.toLowerCase().includes(q) ||
        (u?.email || '').toLowerCase().includes(q) ||
        (u?.displayName || '').toLowerCase().includes(q)
      );
    });
  }, [usageLogs, usageSearch, usageModelFilter, usageFeatureFilter, usageStatusFilter, userByUid]);

  const filteredUsers = users.filter((u) => {
    if (userPlanFilter !== 'ALL' && u.plan !== userPlanFilter) return false;
    if (userStatusFilter !== 'ALL' && u.status !== userStatusFilter) return false;
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      u.displayName.toLowerCase().includes(q) ||
      u.email.toLowerCase().includes(q) ||
      u.uid.toLowerCase().includes(q)
    );
  });

  const handleExportBackup = async () => {
    setError(null);
    try {
      const json = await exportDatabaseBackupJson(firebaseUser);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fuji-ai-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice('Snapshot backup JSON berhasil diunduh.');
      void loadAll();
    } catch (err) {
      setError(
        captureAndLogError(err, { source: 'AdminDashboard.exportBackup', category: 'CLIENT_ERROR' })
      );
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
                Konsol Admin FUJI AI
              </h1>
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-semibold uppercase tracking-wide ${
                  isSuperAdmin
                    ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {isSuperAdmin ? 'SUPER ADMIN' : 'MODERATOR'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Akses terverifikasi ({firebaseUser.email}) · Manajemen pengguna, kuota, paket, Gemini API, iklan &amp; audit
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Muat Ulang Data
        </button>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-lg">
        {[
          { id: 'overview', label: 'Statistik & Monitoring' },
          { id: 'users', label: `Pengguna (${users.length})` },
          { id: 'plans', label: 'Paket & Pengaturan' },
          { id: 'ads', label: `Iklan (${ads.length})` },
          { id: 'payments', label: `Pembayaran (${transactions.length})` },
          { id: 'tickets', label: `Tiket Bantuan (${supportTickets.filter((t) => t.status !== 'resolved').length})` },
          { id: 'comms', label: 'Pengumuman' },
          { id: 'audit', label: 'Backup & Audit Log' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              setTab(item.id as typeof tab);
              setError(null);
              setNotice(null);
            }}
            className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
              tab === item.id
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <ActionableErrorAlert
        error={error}
        onRetry={() => void loadAll()}
        onNavigate={onNavigate}
        onDismiss={() => setError(null)}
      />
      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {partialErrors.length > 0 && (
        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200 flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">Sebagian koleksi sekunder gagal dimuat:</span>{' '}
            {partialErrors.join(' | ')}
          </div>
        </div>
      )}

      {/* TAB: Overview & Monitoring */}
      {tab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
              <div className="text-xs text-slate-500">Total Pengguna</div>
              <div className="mt-1 font-mono-tabular text-2xl font-bold">{users.length}</div>
              <div className="mt-1 text-[11px] text-slate-400">
                {activeUsersCount} aktif · {blockedUsersCount} diblokir
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
              <div className="text-xs text-slate-500">Total Percakapan</div>
              <div className="mt-1 font-mono-tabular text-2xl font-bold">{conversations.length}</div>
              <div className="mt-1 text-[11px] text-slate-400">Tersimpan di Firestore</div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
              <div className="text-xs text-slate-500">Request Gemini Tercatat</div>
              <div className="mt-1 font-mono-tabular text-2xl font-bold">{usageLogs.length}</div>
              <div className="mt-1 text-[11px] text-slate-400">
                {successUsageCount} sukses · {errorUsageCount} gagal
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
              <div className="text-xs text-slate-500">Total Token Aktual</div>
              <div className="mt-1 font-mono-tabular text-2xl font-bold">{totalTokensUsed.toLocaleString('id-ID')}</div>
              <div className="mt-1 text-[11px] text-slate-400 font-mono-tabular">
                {totalPromptTokens.toLocaleString('id-ID')} in · {totalOutputTokens.toLocaleString('id-ID')} out
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-4">
              <div className="text-xs text-slate-500">Perkiraan Biaya API</div>
              <div className="mt-1 font-mono-tabular text-2xl font-bold">${estimatedCostUsd.toFixed(4)}</div>
              <div className="mt-1 text-[11px] text-slate-400">Estimasi $0.00015/1K token</div>
            </div>
          </div>

          {/* Model & Feature Gemini API Breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Cpu className="w-4 h-4 text-indigo-500" />
                <h2 className="font-display text-base font-semibold">Penggunaan Gemini API per Model</h2>
              </div>
              {modelBreakdown.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">Belum ada log penggunaan Gemini API di koleksi usage.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                        <th className="py-2 pr-3 font-medium">Model</th>
                        <th className="py-2 pr-3 font-medium text-right">Request</th>
                        <th className="py-2 pr-3 font-medium text-right">Sukses/Gagal</th>
                        <th className="py-2 pr-3 font-medium text-right">Total Token</th>
                        <th className="py-2 font-medium text-right">Avg Latensi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {modelBreakdown.map((m) => (
                        <tr key={m.model}>
                          <td className="py-2 pr-3 font-mono-tabular font-medium text-slate-800 dark:text-slate-200">{m.model}</td>
                          <td className="py-2 pr-3 text-right font-mono-tabular">{m.requests}</td>
                          <td className="py-2 pr-3 text-right font-mono-tabular">
                            <span className="text-emerald-600 dark:text-emerald-400">{m.success}</span>
                            {' / '}
                            <span className={m.errors > 0 ? 'text-red-600' : 'text-slate-400'}>{m.errors}</span>
                          </td>
                          <td className="py-2 pr-3 text-right font-mono-tabular">{m.totalTokens.toLocaleString('id-ID')}</td>
                          <td className="py-2 text-right font-mono-tabular">
                            {m.requests > 0 ? Math.round(m.latencySum / m.requests) : 0} ms
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
              <h2 className="font-display text-base font-semibold">Distribusi Fitur &amp; Top Pengguna</h2>
              <div className="space-y-2">
                <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Per Fitur</div>
                {featureBreakdown.length === 0 ? (
                  <p className="text-xs text-slate-400">Belum ada data fitur.</p>
                ) : (
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    {featureBreakdown.map((f) => (
                      <div key={f.feature} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between">
                        <span className="capitalize font-medium">{f.feature}</span>
                        <span className="font-mono-tabular text-slate-500">{f.requests} req</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2 pt-1">
                <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Top Pengguna Token</div>
                {topApiUsers.length === 0 ? (
                  <p className="text-xs text-slate-400">Belum ada konsumsi token.</p>
                ) : (
                  <div className="space-y-1.5 text-xs">
                    {topApiUsers.slice(0, 5).map((item) => {
                      const u = userByUid.get(item.uid);
                      return (
                        <div key={item.uid} className="flex items-center justify-between gap-2 py-1 border-b border-slate-100 dark:border-slate-800/60 last:border-0">
                          <span className="truncate text-slate-700 dark:text-slate-300">
                            {u ? u.email : item.uid}
                          </span>
                          <span className="font-mono-tabular text-slate-500 shrink-0">
                            {item.requests} req · {item.totalTokens.toLocaleString('id-ID')} tok
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Detailed Gemini API Usage Logs */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-base font-semibold">
                Log Penggunaan Gemini API ({filteredUsageLogs.length})
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-52">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={usageSearch}
                    onChange={(e) => setUsageSearch(e.target.value)}
                    placeholder="Cari email/UID/model..."
                    className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                  />
                </div>
                <select
                  value={usageModelFilter}
                  onChange={(e) => setUsageModelFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="ALL">Semua Model</option>
                  {distinctModels.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
                <select
                  value={usageFeatureFilter}
                  onChange={(e) => setUsageFeatureFilter(e.target.value as 'ALL' | FeatureType)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="ALL">Semua Fitur</option>
                  <option value="chat">Chat</option>
                  <option value="document">Document</option>
                  <option value="vision">Vision</option>
                  <option value="transcribe">Transcribe</option>
                  <option value="tts">TTS</option>
                  <option value="image">Image</option>
                </select>
                <select
                  value={usageStatusFilter}
                  onChange={(e) => setUsageStatusFilter(e.target.value as 'ALL' | 'success' | 'error')}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="ALL">Semua Status</option>
                  <option value="success">Sukses</option>
                  <option value="error">Gagal</option>
                </select>
              </div>
            </div>

            {filteredUsageLogs.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">
                Tidak ada log penggunaan Gemini API yang cocok dengan filter saat ini.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 pr-3 font-medium">Waktu</th>
                      <th className="py-2 pr-3 font-medium">Pengguna</th>
                      <th className="py-2 pr-3 font-medium">Model</th>
                      <th className="py-2 pr-3 font-medium">Fitur</th>
                      <th className="py-2 pr-3 font-medium text-right">Prompt / Output</th>
                      <th className="py-2 pr-3 font-medium text-right">Total Token</th>
                      <th className="py-2 pr-3 font-medium text-right">Latensi</th>
                      <th className="py-2 font-medium text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredUsageLogs.slice(0, 50).map((log) => {
                      const u = userByUid.get(log.userId);
                      return (
                        <tr key={log.id}>
                          <td className="py-2 pr-3 text-slate-500 whitespace-nowrap">{formatTimestamp(log.createdAt)}</td>
                          <td className="py-2 pr-3">
                            <div className="font-medium text-slate-800 dark:text-slate-200">
                              {u?.displayName || log.userId.slice(0, 12)}
                            </div>
                            <div className="text-[11px] text-slate-400">{u?.email || log.userId}</div>
                          </td>
                          <td className="py-2 pr-3 font-mono-tabular">{log.model}</td>
                          <td className="py-2 pr-3 capitalize">{log.feature}</td>
                          <td className="py-2 pr-3 text-right font-mono-tabular text-slate-500">
                            {(log.promptTokens || 0).toLocaleString('id-ID')} / {(log.outputTokens || 0).toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 pr-3 text-right font-mono-tabular font-medium">
                            {(log.totalTokens || 0).toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 pr-3 text-right font-mono-tabular">{log.latencyMs} ms</td>
                          <td className={`py-2 text-right font-medium ${log.status === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'}`}>
                            {log.status === 'success' ? 'Sukses' : 'Gagal'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Live Server Monitoring */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-500" />
              <h2 className="font-display text-base font-semibold">Monitoring Runtime Server &amp; Error Log</h2>
            </div>

            {serverMetrics ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Uptime Server</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">{serverMetrics.uptimeSeconds} detik</div>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Request AI (Sesi)</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">{serverMetrics.aiRequests}</div>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Token AI (Sesi)</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">
                      {serverMetrics.totalTokensProcessed.toLocaleString('id-ID')}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Latensi Rata-rata AI</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">{serverMetrics.avgLatencyMs} ms</div>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Memori Heap / RSS</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">
                      {serverMetrics.memoryMb.heapUsed} / {serverMetrics.memoryMb.rss} MB
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-slate-500">Error AI (Sesi Server)</div>
                    <div className="font-mono-tabular font-semibold text-sm mt-0.5">{serverMetrics.aiErrors}</div>
                  </div>
                </div>

                <div>
                  <h3 className="text-xs font-semibold text-slate-500 mb-2">Log Error Server Terbaru</h3>
                  {serverMetrics.recentErrors.length === 0 ? (
                    <p className="text-xs text-slate-400">Tidak ada error runtime pada sesi server aktif saat ini.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {serverMetrics.recentErrors.map((errItem, idx) => (
                        <div key={idx} className="p-2.5 rounded-lg bg-red-50/70 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs font-mono-tabular">
                          <span className="text-slate-500">{errItem.timestamp}</span> · <strong>{errItem.route}</strong> · {errItem.message}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : metricsError ? (
              <p className="text-xs text-amber-700 dark:text-amber-300">{metricsError}</p>
            ) : (
              <p className="text-xs text-slate-400">Memuat metrik server...</p>
            )}
          </div>
        </div>
      )}

      {/* TAB: Users */}
      {tab === 'users' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold">
                  Manajemen Pengguna, Kuota &amp; Status ({filteredUsers.length} / {users.length})
                </h2>
                <p className="text-[11px] text-slate-400">
                  Ubah paket langganan, atur batas kuota harian &amp; bulanan per pengguna, reset pemakaian, atau blokir/aktifkan akun.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Cari nama, email, atau UID..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                  />
                </div>
                <select
                  value={userPlanFilter}
                  onChange={(e) => setUserPlanFilter(e.target.value as 'ALL' | PlanId)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="ALL">Semua Paket</option>
                  <option value="FREE">FREE</option>
                  <option value="BASIC">BASIC</option>
                  <option value="PRO">PRO</option>
                  <option value="PREMIUM">PREMIUM</option>
                </select>
                <select
                  value={userStatusFilter}
                  onChange={(e) => setUserStatusFilter(e.target.value as 'ALL' | 'active' | 'blocked')}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="ALL">Semua Status</option>
                  <option value="active">Aktif</option>
                  <option value="blocked">Diblokir</option>
                </select>
              </div>
            </div>

            {filteredUsers.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">Tidak ada pengguna yang cocok dengan filter pencarian.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2.5 pr-4 font-medium">Pengguna</th>
                      <th className="py-2.5 pr-4 font-medium">Paket</th>
                      <th className="py-2.5 pr-4 font-medium text-right">Kuota Harian</th>
                      <th className="py-2.5 pr-4 font-medium text-right">Kuota Bulanan</th>
                      <th className="py-2.5 pr-4 font-medium">Status</th>
                      <th className="py-2.5 text-right font-medium">Kontrol</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredUsers.map((u) => {
                      const isSelfOrOwner = u.uid === firebaseUser.uid || isPrimaryOwnerEmail(u.email);
                      const uRole = isPrimaryOwnerEmail(u.email) ? 'super_admin' : adminRoleByUid.get(u.uid);
                      const isEditingQuota = editingQuotaUid === u.uid;
                      const isRowBusy = busyUid === u.uid;

                      return (
                        <React.Fragment key={u.uid}>
                          <tr>
                            <td className="py-3 pr-4">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-slate-900 dark:text-white">{u.displayName}</span>
                                {uRole && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                                      uRole === 'super_admin'
                                        ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300'
                                        : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                    }`}
                                  >
                                    {uRole === 'super_admin' ? 'super_admin' : 'moderator'}
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">{u.email}</div>
                              <div className="text-[10px] font-mono-tabular text-slate-400" title={u.uid}>
                                UID: {u.uid.slice(0, 14)}{u.uid.length > 14 ? '...' : ''} · Update: {formatTimestamp(u.updatedAt || u.createdAt)}
                              </div>
                            </td>
                            <td className="py-3 pr-4">
                              <select
                                value={u.plan}
                                disabled={isRowBusy}
                                onChange={async (e) => {
                                  const nextPlan = e.target.value as PlanId;
                                  const def = editablePlans[nextPlan];
                                  setError(null);
                                  setNotice(null);
                                  setBusyUid(u.uid);
                                  try {
                                    await adminUpdateUser({
                                      actor: firebaseUser,
                                      targetUid: u.uid,
                                      updates: {
                                        plan: nextPlan,
                                        dailyLimit: def.dailyLimit,
                                        monthlyLimit: def.monthlyLimit,
                                      },
                                    });
                                    setNotice(`Paket ${u.email} diubah ke ${nextPlan} (kuota ${def.dailyLimit}/hari, ${def.monthlyLimit}/bulan).`);
                                    void loadAll();
                                  } catch (err) {
                                    setError(
                                      captureAndLogError(err, {
                                        source: 'AdminDashboard.changeUserPlan',
                                        category: 'CLIENT_ERROR',
                                      })
                                    );
                                  } finally {
                                    setBusyUid(null);
                                  }
                                }}
                                className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                              >
                                {(['FREE', 'BASIC', 'PRO', 'PREMIUM'] as PlanId[]).map((p) => (
                                  <option key={p} value={p}>{p}</option>
                                ))}
                              </select>
                            </td>
                            <td className="py-3 pr-4 text-right font-mono-tabular">
                              <div>{u.dailyUsed} / {u.dailyLimit}</div>
                              <div className="text-[10px] text-slate-400">
                                Sisa {Math.max(0, u.dailyLimit - u.dailyUsed)}
                              </div>
                            </td>
                            <td className="py-3 pr-4 text-right font-mono-tabular">
                              <div>{u.monthlyUsed} / {u.monthlyLimit}</div>
                              <div className="text-[10px] text-slate-400">
                                Sisa {Math.max(0, u.monthlyLimit - u.monthlyUsed)}
                              </div>
                            </td>
                            <td className="py-3 pr-4">
                              <span className={u.status === 'active' ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-red-600 font-medium'}>
                                {u.status === 'active' ? 'Aktif' : 'Diblokir'}
                              </span>
                            </td>
                            <td className="py-3 text-right">
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={() => {
                                    if (isEditingQuota) {
                                      setEditingQuotaUid(null);
                                    } else {
                                      setEditingQuotaUid(u.uid);
                                      setQuotaDailyInput(String(u.dailyLimit));
                                      setQuotaMonthlyInput(String(u.monthlyLimit));
                                    }
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40"
                                >
                                  <SlidersHorizontal className="w-3 h-3" />
                                  {isEditingQuota ? 'Tutup' : 'Atur Kuota'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={async () => {
                                    setError(null);
                                    setNotice(null);
                                    setBusyUid(u.uid);
                                    try {
                                      await adminUpdateUser({
                                        actor: firebaseUser,
                                        targetUid: u.uid,
                                        updates: { dailyUsed: 0 },
                                      });
                                      setNotice(`Kuota harian ${u.email} direset ke 0.`);
                                      void loadAll();
                                    } catch (err) {
                                      setError(
                                        captureAndLogError(err, {
                                          source: 'AdminDashboard.resetDailyQuota',
                                          category: 'CLIENT_ERROR',
                                        })
                                      );
                                    } finally {
                                      setBusyUid(null);
                                    }
                                  }}
                                  className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                                >
                                  Reset Harian
                                </button>
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={async () => {
                                    setError(null);
                                    setNotice(null);
                                    setBusyUid(u.uid);
                                    try {
                                      await adminUpdateUser({
                                        actor: firebaseUser,
                                        targetUid: u.uid,
                                        updates: { monthlyUsed: 0 },
                                      });
                                      setNotice(`Kuota bulanan ${u.email} direset ke 0.`);
                                      void loadAll();
                                    } catch (err) {
                                      setError(
                                        captureAndLogError(err, {
                                          source: 'AdminDashboard.resetMonthlyQuota',
                                          category: 'CLIENT_ERROR',
                                        })
                                      );
                                    } finally {
                                      setBusyUid(null);
                                    }
                                  }}
                                  className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                                >
                                  Reset Bulanan
                                </button>
                                <button
                                  type="button"
                                  disabled={isRowBusy || (isSelfOrOwner && u.status === 'active')}
                                  title={
                                    isSelfOrOwner && u.status === 'active'
                                      ? 'Akun pemilik super_admin / akun Anda sendiri tidak dapat diblokir.'
                                      : undefined
                                  }
                                  onClick={async () => {
                                    const nextStatus = u.status === 'active' ? 'blocked' : 'active';
                                    setError(null);
                                    setNotice(null);
                                    setBusyUid(u.uid);
                                    try {
                                      await adminUpdateUser({
                                        actor: firebaseUser,
                                        targetUid: u.uid,
                                        updates: { status: nextStatus },
                                      });
                                      setNotice(`Status ${u.email} diubah menjadi ${nextStatus}.`);
                                      void loadAll();
                                    } catch (err) {
                                      setError(
                                        captureAndLogError(err, {
                                          source: 'AdminDashboard.toggleUserStatus',
                                          category: 'CLIENT_ERROR',
                                        })
                                      );
                                    } finally {
                                      setBusyUid(null);
                                    }
                                  }}
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded text-white disabled:opacity-40 disabled:cursor-not-allowed ${
                                    u.status === 'active' ? 'bg-red-600 hover:bg-red-700' : 'bg-emerald-600 hover:bg-emerald-700'
                                  }`}
                                >
                                  <Ban className="w-3 h-3" />
                                  {u.status === 'active' ? 'Blokir' : 'Aktifkan'}
                                </button>
                              </div>
                            </td>
                          </tr>
                          {isEditingQuota && (
                            <tr className="bg-indigo-50/40 dark:bg-indigo-950/20">
                              <td colSpan={6} className="px-4 py-3">
                                <div className="flex flex-wrap items-end gap-3">
                                  <label className="block space-y-1 text-[11px]">
                                    <span className="text-slate-600 dark:text-slate-300 font-medium">
                                      Batas Harian Baru (0–100.000)
                                    </span>
                                    <input
                                      type="number"
                                      min={0}
                                      max={100000}
                                      value={quotaDailyInput}
                                      onChange={(e) => setQuotaDailyInput(e.target.value)}
                                      className="w-40 px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                                    />
                                  </label>
                                  <label className="block space-y-1 text-[11px]">
                                    <span className="text-slate-600 dark:text-slate-300 font-medium">
                                      Batas Bulanan Baru (0–3.000.000)
                                    </span>
                                    <input
                                      type="number"
                                      min={0}
                                      max={3000000}
                                      value={quotaMonthlyInput}
                                      onChange={(e) => setQuotaMonthlyInput(e.target.value)}
                                      className="w-44 px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                                    />
                                  </label>
                                  <button
                                    type="button"
                                    disabled={isRowBusy}
                                    onClick={async () => {
                                      const daily = Math.floor(Number(quotaDailyInput));
                                      const monthly = Math.floor(Number(quotaMonthlyInput));
                                      if (
                                        !Number.isFinite(daily) ||
                                        daily < 0 ||
                                        daily > 100000 ||
                                        !Number.isFinite(monthly) ||
                                        monthly < 0 ||
                                        monthly > 3000000
                                      ) {
                                        setError(
                                          captureAndLogError(
                                            'Nilai kuota tidak valid. Batas harian 0–100.000 dan bulanan 0–3.000.000.',
                                            { source: 'AdminDashboard.saveUserQuota', category: 'CLIENT_ERROR' }
                                          )
                                        );
                                        return;
                                      }
                                      setError(null);
                                      setNotice(null);
                                      setBusyUid(u.uid);
                                      try {
                                        await adminUpdateUser({
                                          actor: firebaseUser,
                                          targetUid: u.uid,
                                          updates: { dailyLimit: daily, monthlyLimit: monthly },
                                        });
                                        setEditingQuotaUid(null);
                                        setNotice(`Kuota ${u.email} diperbarui menjadi ${daily}/hari dan ${monthly}/bulan.`);
                                        void loadAll();
                                      } catch (err) {
                                        setError(
                                          captureAndLogError(err, {
                                            source: 'AdminDashboard.saveUserQuota',
                                            category: 'CLIENT_ERROR',
                                          })
                                        );
                                      } finally {
                                        setBusyUid(null);
                                      }
                                    }}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
                                  >
                                    <Save className="w-3.5 h-3.5" />
                                    Simpan Kuota
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isRowBusy}
                                    onClick={() => {
                                      const planDef = editablePlans[u.plan];
                                      setQuotaDailyInput(String(planDef.dailyLimit));
                                      setQuotaMonthlyInput(String(planDef.monthlyLimit));
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    Isi Default Paket {u.plan}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Admin Role Registry (Super Admin Only) */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <UserCog className="w-4 h-4 text-indigo-500" />
                <div>
                  <h2 className="font-display text-base font-semibold">Otoritas Admin &amp; Role Super Admin</h2>
                  <p className="text-[11px] text-slate-400">
                    Pemilik aplikasi ({firebaseUser.email}) memiliki role <code className="font-mono-tabular">super_admin</code> secara permanen.
                  </p>
                </div>
              </div>
            </div>

            {isSuperAdmin && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const target = users.find((u) => u.uid === newAdminUid);
                  if (!target) return;
                  setError(null);
                  setNotice(null);
                  try {
                    await adminSetAdminRole({
                      actor: firebaseUser,
                      targetUid: target.uid,
                      email: target.email,
                      role: newAdminRole,
                    });
                    setNewAdminUid('');
                    setNotice(`Role ${newAdminRole} ditetapkan untuk ${target.email}.`);
                    void loadAll();
                  } catch (err) {
                    setError(
                      captureAndLogError(err, {
                        source: 'AdminDashboard.setAdminRole',
                        category: 'CLIENT_ERROR',
                      })
                    );
                  }
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <select
                  required
                  value={newAdminUid}
                  onChange={(e) => setNewAdminUid(e.target.value)}
                  className="flex-1 min-w-[220px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="">Pilih pengguna untuk diberi akses admin...</option>
                  {users.map((u) => (
                    <option key={u.uid} value={u.uid}>
                      {u.displayName} ({u.email})
                    </option>
                  ))}
                </select>
                <select
                  value={newAdminRole}
                  onChange={(e) => setNewAdminRole(e.target.value as AdminRole)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="moderator">moderator</option>
                  <option value="super_admin">super_admin</option>
                </select>
                <button
                  type="submit"
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
                >
                  Tetapkan Role
                </button>
              </form>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Email</th>
                    <th className="py-2 pr-3 font-medium">UID</th>
                    <th className="py-2 pr-3 font-medium">Role</th>
                    <th className="py-2 text-right font-medium">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {admins.map((a) => {
                    const isOwnerRow = isPrimaryOwnerEmail(a.email) || a.uid === firebaseUser.uid;
                    return (
                      <tr key={a.uid}>
                        <td className="py-2 pr-3 font-medium">{a.email}</td>
                        <td className="py-2 pr-3 font-mono-tabular text-slate-500">{a.uid}</td>
                        <td className="py-2 pr-3">
                          <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 font-semibold">
                            {isPrimaryOwnerEmail(a.email) ? 'super_admin (Pemilik)' : a.role}
                          </span>
                        </td>
                        <td className="py-2 text-right">
                          {isSuperAdmin && !isOwnerRow ? (
                            <button
                              type="button"
                              onClick={async () => {
                                setError(null);
                                setNotice(null);
                                try {
                                  await adminRemoveAdminRole({
                                    actor: firebaseUser,
                                    targetUid: a.uid,
                                    email: a.email,
                                  });
                                  setNotice(`Akses admin ${a.email} dicabut.`);
                                  void loadAll();
                                } catch (err) {
                                  setError(
                                    captureAndLogError(err, {
                                      source: 'AdminDashboard.removeAdminRole',
                                      category: 'CLIENT_ERROR',
                                    })
                                  );
                                }
                              }}
                              className="text-red-600 hover:underline text-xs"
                            >
                              Cabut Akses
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-400">Terkunci</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB: Plans & Settings */}
      {tab === 'plans' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold">
                Pengaturan Platform &amp; Paket Langganan (FREE, BASIC, PRO, PREMIUM)
              </h2>
              {!isSuperAdmin && (
                <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                  Hanya super_admin yang dapat menyimpan perubahan paket &amp; pengaturan platform.
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isSuperAdmin}
                  checked={maintenanceMode}
                  onChange={(e) => setMaintenanceMode(e.target.checked)}
                />
                Mode Pemeliharaan (Maintenance Banner)
              </label>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isSuperAdmin}
                  checked={adsEnabled}
                  onChange={(e) => setAdsEnabled(e.target.checked)}
                />
                Aktifkan Modul Iklan Platform
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium">Pengumuman Global Atas Layar</span>
              <input
                type="text"
                disabled={!isSuperAdmin}
                value={announcement}
                onChange={(e) => setAnnouncement(e.target.value)}
                placeholder="Kosongkan jika tidak ada pengumuman aktif"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              />
            </label>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
              {(['FREE', 'BASIC', 'PRO', 'PREMIUM'] as PlanId[]).map((planId) => {
                const p = editablePlans[planId];
                const planUsers = users.filter((u) => u.plan === planId);
                return (
                  <div key={planId} className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-900/30 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-display font-bold text-sm">{planId}</div>
                        <div className="text-[11px] text-slate-400">{planUsers.length} pengguna aktif di paket ini</div>
                      </div>
                      {isSuperAdmin && planUsers.length > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            setError(null);
                            setNotice(null);
                            try {
                              const updated = await adminSyncUsersToPlan({
                                actor: firebaseUser,
                                plan: planId,
                                dailyLimit: p.dailyLimit,
                                monthlyLimit: p.monthlyLimit,
                                targetUids: planUsers.map((u) => u.uid),
                              });
                              setNotice(`Kuota ${updated} pengguna paket ${planId} disinkronkan ke ${p.dailyLimit}/hari & ${p.monthlyLimit}/bulan.`);
                              void loadAll();
                            } catch (err) {
                              setError(
                                captureAndLogError(err, {
                                  source: 'AdminDashboard.syncPlanUsers',
                                  category: 'CLIENT_ERROR',
                                })
                              );
                            }
                          }}
                          className="px-2.5 py-1 rounded-md border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-[11px] font-medium"
                        >
                          Sinkronkan ke {planUsers.length} Pengguna
                        </button>
                      )}
                    </div>

                    <label className="block text-[11px] space-y-1">
                      <span className="text-slate-500">Tagline Paket</span>
                      <input
                        type="text"
                        disabled={!isSuperAdmin}
                        value={p.tagline}
                        onChange={(e) =>
                          setEditablePlans((prev) => ({
                            ...prev,
                            [planId]: { ...prev[planId], tagline: e.target.value },
                          }))
                        }
                        className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="block text-[11px] space-y-1">
                        <span className="text-slate-500">Batas Harian</span>
                        <input
                          type="number"
                          min={0}
                          max={100000}
                          disabled={!isSuperAdmin}
                          value={p.dailyLimit}
                          onChange={(e) =>
                            setEditablePlans((prev) => ({
                              ...prev,
                              [planId]: { ...prev[planId], dailyLimit: Math.max(0, Math.min(100000, Number(e.target.value) || 0)) },
                            }))
                          }
                          className="w-full px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                        />
                      </label>
                      <label className="block text-[11px] space-y-1">
                        <span className="text-slate-500">Batas Bulanan</span>
                        <input
                          type="number"
                          min={0}
                          max={3000000}
                          disabled={!isSuperAdmin}
                          value={p.monthlyLimit}
                          onChange={(e) =>
                            setEditablePlans((prev) => ({
                              ...prev,
                              [planId]: { ...prev[planId], monthlyLimit: Math.max(0, Math.min(3000000, Number(e.target.value) || 0)) },
                            }))
                          }
                          className="w-full px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                        />
                      </label>
                      <label className="block text-[11px] space-y-1">
                        <span className="text-slate-500">Harga IDR</span>
                        <input
                          type="number"
                          min={0}
                          disabled={!isSuperAdmin}
                          value={p.priceIdr}
                          onChange={(e) =>
                            setEditablePlans((prev) => ({
                              ...prev,
                              [planId]: { ...prev[planId], priceIdr: Math.max(0, Number(e.target.value) || 0) },
                            }))
                          }
                          className="w-full px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                        />
                      </label>
                      <label className="block text-[11px] space-y-1">
                        <span className="text-slate-500">Harga USD</span>
                        <input
                          type="number"
                          min={0}
                          disabled={!isSuperAdmin}
                          value={p.priceUsd}
                          onChange={(e) =>
                            setEditablePlans((prev) => ({
                              ...prev,
                              [planId]: { ...prev[planId], priceUsd: Math.max(0, Number(e.target.value) || 0) },
                            }))
                          }
                          className="w-full px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono-tabular text-xs"
                        />
                      </label>
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] text-slate-500 block">Model Diizinkan</span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-[11px]">
                        {MODEL_CATALOG.map((m) => {
                          const checked = p.allowedModels.includes(m.id);
                          return (
                            <label key={m.id} className="flex items-center gap-1.5 cursor-pointer truncate">
                              <input
                                type="checkbox"
                                disabled={!isSuperAdmin}
                                checked={checked}
                                onChange={(e) => {
                                  const isChecked = e.target.checked;
                                  setEditablePlans((prev) => {
                                    const current = prev[planId].allowedModels;
                                    const nextModels = isChecked
                                      ? Array.from(new Set([...current, m.id]))
                                      : current.filter((id) => id !== m.id);
                                    return {
                                      ...prev,
                                      [planId]: { ...prev[planId], allowedModels: nextModels },
                                    };
                                  });
                                }}
                              />
                              <span className="truncate font-mono-tabular">{m.id}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    <label className="block text-[11px] space-y-1">
                      <span className="text-slate-500">Daftar Fitur (1 baris per poin)</span>
                      <textarea
                        rows={3}
                        disabled={!isSuperAdmin}
                        value={p.features.join('\n')}
                        onChange={(e) =>
                          setEditablePlans((prev) => ({
                            ...prev,
                            [planId]: {
                              ...prev[planId],
                              features: e.target.value
                                .split('\n')
                                .map((line) => line.trim())
                                .filter(Boolean),
                            },
                          }))
                        }
                        className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </label>
                  </div>
                );
              })}
            </div>

            {isSuperAdmin && (
              <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
                <label className="flex items-center gap-2 text-xs cursor-pointer text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={syncPlanUsersOnSave}
                    onChange={(e) => setSyncPlanUsersOnSave(e.target.checked)}
                  />
                  Sekaligus terapkan batas kuota harian/bulanan baru ke seluruh pengguna yang sudah ada di tiap paket
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    setNotice(null);
                    try {
                      await adminSaveAppSettings(firebaseUser, {
                        key: 'platform',
                        maintenanceMode,
                        adsEnabled,
                        announcement,
                        plans: editablePlans,
                        allowedModels: MODEL_CATALOG.filter((m) => !m.requiresPaidKey).map((m) => m.id),
                      });
                      let syncedTotal = 0;
                      if (syncPlanUsersOnSave) {
                        for (const planId of ['FREE', 'BASIC', 'PRO', 'PREMIUM'] as PlanId[]) {
                          const targetUids = users.filter((u) => u.plan === planId).map((u) => u.uid);
                          if (targetUids.length > 0) {
                            syncedTotal +=
                              (await adminSyncUsersToPlan({
                                actor: firebaseUser,
                                plan: planId,
                                dailyLimit: editablePlans[planId].dailyLimit,
                                monthlyLimit: editablePlans[planId].monthlyLimit,
                                targetUids,
                              })) || 0;
                          }
                        }
                      }
                      setNotice(
                        syncPlanUsersOnSave
                          ? `Pengaturan platform dan 4 paket langganan disimpan, serta kuota ${syncedTotal} pengguna disinkronkan.`
                          : 'Pengaturan platform dan paket langganan disimpan.'
                      );
                      void loadAll();
                    } catch (err) {
                      setError(
                        captureAndLogError(err, {
                          source: 'AdminDashboard.saveSettings',
                          category: 'CLIENT_ERROR',
                        })
                      );
                    }
                  }}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
                >
                  Simpan Pengaturan Platform
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: Ads */}
      {tab === 'ads' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setError(null);
              setNotice(null);
              try {
                await adminCreateOrUpdateAd({
                  actor: firebaseUser,
                  data: {
                    title: adTitle,
                    body: adBody,
                    ctaText: adCta,
                    targetUrl: adUrl,
                    position: adPos,
                    active: true,
                  },
                });
                setAdTitle('');
                setAdBody('');
                setNotice('Materi iklan baru berhasil ditambahkan.');
                void loadAll();
              } catch (err) {
                setError(
                  captureAndLogError(err, {
                    source: 'AdminDashboard.createAd',
                    category: 'CLIENT_ERROR',
                  })
                );
              }
            }}
            className="lg:col-span-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3"
          >
            <h2 className="font-display text-base font-semibold">Tambah Materi Iklan</h2>
            <input
              required
              placeholder="Judul iklan"
              value={adTitle}
              onChange={(e) => setAdTitle(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            />
            <textarea
              required
              rows={3}
              placeholder="Deskripsi singkat iklan"
              value={adBody}
              onChange={(e) => setAdBody(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            />
            <input
              required
              placeholder="Teks tombol CTA"
              value={adCta}
              onChange={(e) => setAdCta(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            />
            <input
              required
              placeholder="https://tujuan-iklan.com"
              value={adUrl}
              onChange={(e) => setAdUrl(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            />
            <select
              value={adPos}
              onChange={(e) => setAdPos(e.target.value as typeof adPos)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            >
              <option value="sidebar">Posisi: Sidebar Chat</option>
              <option value="banner_top">Posisi: Banner Atas</option>
              <option value="dashboard_card">Posisi: Kartu Dashboard</option>
            </select>
            <button
              type="submit"
              className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              Terbitkan Iklan
            </button>
          </form>

          <div className="lg:col-span-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
            <h2 className="font-display text-base font-semibold">Daftar Iklan &amp; Statistik Tayangan</h2>
            {ads.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">Belum ada iklan aktif atau tersimpan.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 pr-3 font-medium">Judul</th>
                      <th className="py-2 pr-3 font-medium">Posisi</th>
                      <th className="py-2 pr-3 font-medium text-right">Tayangan</th>
                      <th className="py-2 pr-3 font-medium text-right">Klik</th>
                      <th className="py-2 pr-3 font-medium text-right">CTR</th>
                      <th className="py-2 text-right font-medium">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {ads.map((ad) => {
                      const ctr = ad.impressions > 0 ? ((ad.clicks / ad.impressions) * 100).toFixed(1) : '0.0';
                      return (
                        <tr key={ad.id}>
                          <td className="py-2.5 pr-3 font-medium">{ad.title}</td>
                          <td className="py-2.5 pr-3 text-slate-500">{ad.position}</td>
                          <td className="py-2.5 pr-3 text-right font-mono-tabular">{ad.impressions}</td>
                          <td className="py-2.5 pr-3 text-right font-mono-tabular">{ad.clicks}</td>
                          <td className="py-2.5 pr-3 text-right font-mono-tabular">{ctr}%</td>
                          <td className="py-2.5 text-right space-x-2">
                            <button
                              type="button"
                              onClick={async () => {
                                setError(null);
                                setNotice(null);
                                try {
                                  await adminCreateOrUpdateAd({
                                    actor: firebaseUser,
                                    adId: ad.id,
                                    data: {
                                      title: ad.title,
                                      body: ad.body,
                                      ctaText: ad.ctaText,
                                      targetUrl: ad.targetUrl,
                                      position: ad.position,
                                      active: !ad.active,
                                    },
                                  });
                                  void loadAll();
                                } catch (err) {
                                  setError(
                                    captureAndLogError(err, {
                                      source: 'AdminDashboard.toggleAd',
                                      category: 'CLIENT_ERROR',
                                    })
                                  );
                                }
                              }}
                              className="text-indigo-600 hover:underline"
                            >
                              {ad.active ? 'Nonaktifkan' : 'Aktifkan'}
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                setError(null);
                                setNotice(null);
                                try {
                                  await adminDeleteAd(firebaseUser, ad.id);
                                  void loadAll();
                                } catch (err) {
                                  setError(
                                    captureAndLogError(err, {
                                      source: 'AdminDashboard.deleteAd',
                                      category: 'CLIENT_ERROR',
                                    })
                                  );
                                }
                              }}
                              className="text-red-600 hover:underline inline-flex items-center gap-0.5"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: Payments */}
      {tab === 'payments' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setError(null);
              setNotice(null);
              try {
                const planDef = editablePlans[txPlan];
                await adminRecordAndVerifyTransaction({
                  actor: firebaseUser,
                  userId: txUserId.trim(),
                  plan: txPlan,
                  amount: Number(txAmount) || planDef.priceIdr,
                  currency: 'IDR',
                  provider: txProvider,
                  externalRef: txRef.trim(),
                  status: txStatus,
                  dailyLimit: planDef.dailyLimit,
                  monthlyLimit: planDef.monthlyLimit,
                });
                setTxRef('');
                setNotice('Transaksi dicatat & diverifikasi.');
                void loadAll();
              } catch (err) {
                setError(
                  captureAndLogError(err, {
                    source: 'AdminDashboard.recordTransaction',
                    category: 'CLIENT_ERROR',
                  })
                );
              }
            }}
            className="lg:col-span-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3"
          >
            <h2 className="font-display text-base font-semibold">Verifikasi Pembayaran Resmi</h2>
            <p className="text-[11px] text-slate-500">
              Catat referensi pembayaran terverifikasi (Midtrans/Stripe/Transfer) untuk mengaktifkan paket pengguna.
            </p>
            <select
              required
              value={txUserId}
              onChange={(e) => setTxUserId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            >
              <option value="">Pilih Pengguna...</option>
              {users.map((u) => (
                <option key={u.uid} value={u.uid}>
                  {u.displayName} ({u.email})
                </option>
              ))}
            </select>
            <select
              value={txPlan}
              onChange={(e) => {
                const nextPlan = e.target.value as PlanId;
                setTxPlan(nextPlan);
                setTxAmount(String(editablePlans[nextPlan].priceIdr));
              }}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
            >
              <option value="BASIC">BASIC</option>
              <option value="PRO">PRO</option>
              <option value="PREMIUM">PREMIUM</option>
            </select>
            <input
              type="number"
              required
              placeholder="Nominal IDR"
              value={txAmount}
              onChange={(e) => setTxAmount(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs font-mono-tabular"
            />
            <input
              required
              placeholder="Nomor Referensi Pembayaran (mis. INV-2026-001)"
              value={txRef}
              onChange={(e) => setTxRef(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs font-mono-tabular"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={txProvider}
                onChange={(e) => setTxProvider(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              >
                <option value="midtrans">Midtrans</option>
                <option value="stripe">Stripe</option>
                <option value="bank_transfer">Bank Transfer</option>
              </select>
              <select
                value={txStatus}
                onChange={(e) => setTxStatus(e.target.value as TransactionDoc['status'])}
                className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
              >
                <option value="paid">Paid</option>
                <option value="pending">Pending</option>
                <option value="failed">Failed</option>
                <option value="refunded">Refunded</option>
              </select>
            </div>
            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
            >
              Simpan &amp; Proses Pembayaran
            </button>
          </form>

          <div className="lg:col-span-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
            <h2 className="font-display text-base font-semibold">Semua Transaksi Platform</h2>
            {transactions.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">Belum ada transaksi tercatat.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 pr-3 font-medium">Referensi</th>
                      <th className="py-2 pr-3 font-medium">User ID</th>
                      <th className="py-2 pr-3 font-medium">Paket</th>
                      <th className="py-2 pr-3 font-medium text-right">Nominal</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 text-right font-medium">Waktu</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {transactions.map((tx) => (
                      <tr key={tx.id}>
                        <td className="py-2 pr-3 font-mono-tabular">{tx.externalRef}</td>
                        <td className="py-2 pr-3 font-mono-tabular text-slate-500">{tx.userId.slice(0, 10)}...</td>
                        <td className="py-2 pr-3">{tx.plan}</td>
                        <td className="py-2 pr-3 text-right font-mono-tabular">
                          {tx.currency} {tx.amount.toLocaleString('id-ID')}
                        </td>
                        <td className="py-2 pr-3 capitalize font-medium">{tx.status}</td>
                        <td className="py-2 text-right text-slate-500">{formatTimestamp(tx.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: Broadcast Announcements */}
      {tab === 'comms' && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            setNotice(null);
            try {
              await adminBroadcastNotification({
                actor: firebaseUser,
                targetUserId: notifTarget,
                category: notifCategory,
                title: notifTitle,
                message: notifMessage,
              });
              setNotifTitle('');
              setNotifMessage('');
              setNotice('Notifikasi berhasil dikirim.');
              void loadAll();
            } catch (err) {
              setError(
                captureAndLogError(err, {
                  source: 'AdminDashboard.broadcastNotification',
                  category: 'CLIENT_ERROR',
                })
              );
            }
          }}
          className="max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4"
        >
          <div className="flex items-center gap-2">
            <Megaphone className="w-4 h-4 text-indigo-500" />
            <h2 className="font-display text-base font-semibold">Kirim Pengumuman &amp; Notifikasi</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1 text-xs">
              <span>Target Penerima</span>
              <select
                value={notifTarget}
                onChange={(e) => setNotifTarget(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              >
                <option value="ALL">Semua Pengguna (ALL)</option>
                {users.map((u) => (
                  <option key={u.uid} value={u.uid}>{u.email}</option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-xs">
              <span>Kategori</span>
              <select
                value={notifCategory}
                onChange={(e) => setNotifCategory(e.target.value as NotificationDoc['category'])}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              >
                <option value="announcement">Pengumuman</option>
                <option value="system">Sistem</option>
                <option value="account">Akun</option>
                <option value="payment">Pembayaran</option>
                <option value="quota">Kuota</option>
              </select>
            </label>
          </div>

          <input
            required
            placeholder="Judul notifikasi"
            value={notifTitle}
            onChange={(e) => setNotifTitle(e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
          />
          <textarea
            required
            rows={4}
            placeholder="Isi pesan pengumuman..."
            value={notifMessage}
            onChange={(e) => setNotifMessage(e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
          />
          <button
            type="submit"
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
          >
            Kirim Notifikasi
          </button>
        </form>
      )}

      {/* TAB: Backup & Audit Logs */}
      {tab === 'audit' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <Database className="w-5 h-5 text-indigo-500" />
                <div>
                  <h2 className="font-display text-base font-semibold">Backup &amp; Pemulihan Database</h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Unduh snapshot JSON manual langsung dari Firestore. Backup terjadwal otomatis memerlukan Cloud Scheduler + GCS Bucket pada project dengan Cloud Billing aktif.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleExportBackup}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
              >
                <Download className="w-3.5 h-3.5" />
                Unduh Backup JSON
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-3">
            <h2 className="font-display text-base font-semibold">Audit Log Keamanan &amp; Aktivitas Admin</h2>
            {auditLogs.length === 0 ? (
              <p className="text-xs text-slate-400 py-6 text-center">Belum ada catatan audit.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <th className="py-2 pr-3 font-medium">Waktu</th>
                      <th className="py-2 pr-3 font-medium">Aktor</th>
                      <th className="py-2 pr-3 font-medium">Aksi</th>
                      <th className="py-2 pr-3 font-medium">Target</th>
                      <th className="py-2 font-medium">Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {auditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-2 pr-3 text-slate-500 whitespace-nowrap">{formatTimestamp(log.createdAt)}</td>
                        <td className="py-2 pr-3">{log.actorEmail}</td>
                        <td className="py-2 pr-3 font-mono-tabular font-medium">{log.action}</td>
                        <td className="py-2 pr-3 font-mono-tabular text-slate-500">{log.targetType}/{log.targetId.slice(0, 12)}</td>
                        <td className="py-2 text-slate-600 dark:text-slate-300 max-w-md break-words">{log.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: Support Tickets */}
      {tab === 'tickets' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
          <h2 className="font-display text-base font-semibold">
            Manajemen Tiket Bantuan Pengguna ({supportTickets.length})
          </h2>
          {supportTickets.length === 0 ? (
            <p className="text-xs text-slate-400 py-8 text-center">Belum ada tiket bantuan masuk.</p>
          ) : (
            <div className="space-y-3">
              {supportTickets.map((t) => (
                <div
                  key={t.id}
                  className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-900 dark:text-white">{t.subject}</span>
                      <span className="ml-2 text-slate-500">
                        ({t.email} · {t.category})
                      </span>
                    </div>
                    <span className="font-mono-tabular text-slate-400">{formatTimestamp(t.createdAt)}</span>
                  </div>
                  <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{t.message}</p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <input
                      type="text"
                      value={ticketNotes[t.id] ?? t.adminNote ?? ''}
                      onChange={(e) => setTicketNotes((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      placeholder="Catatan atau tanggapan resmi admin..."
                      className="flex-1 min-w-[220px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                    {(['open', 'in_progress', 'resolved'] as SupportTicketStatus[]).map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={async () => {
                          setError(null);
                          setNotice(null);
                          try {
                            await adminUpdateSupportTicket({
                              actor: firebaseUser,
                              ticketId: t.id,
                              status: st,
                              adminNote: ticketNotes[t.id] ?? t.adminNote,
                            });
                            setNotice(`Tiket "${t.subject}" diperbarui ke status ${st}.`);
                            void loadAll();
                          } catch (err) {
                            setError(
                              captureAndLogError(err, {
                                source: 'AdminDashboard.updateTicket',
                                category: 'CLIENT_ERROR',
                              })
                            );
                          }
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-medium capitalize ${
                          t.status === st
                            ? 'bg-indigo-600 text-white'
                            : 'border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        {st.replace('_', ' ')}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
