import { useEffect, useState } from 'react';
import { onAuthStateChanged, signOut, type User as FirebaseUser } from 'firebase/auth';
import { Moon, Sun, AlertTriangle } from 'lucide-react';
import { auth } from './lib/firebase';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FujiLogo } from './components/FujiLogo';
import { AuthView } from './components/AuthView';
import { ChatWorkspace } from './components/ChatWorkspace';
import { MultimodalStudio } from './components/MultimodalStudio';
import { UserDashboard } from './components/UserDashboard';
import { AdminDashboard } from './components/AdminDashboard';
import { HelpCenter } from './components/HelpCenter';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallBanner';
import { ActionableErrorAlert } from './components/ActionableErrorAlert';
import { captureAndLogError, type ActionableError, type RecoveryTarget } from './utils/logger';
import {
  createConversation,
  ensureUserProfile,
  recordAdClick,
  resolveAdminAccess,
  subscribeActiveAds,
  subscribeAppSettings,
  subscribeConversations,
  subscribeNotifications,
  subscribeUploadedFiles,
  subscribeUserProfile,
  subscribeUserSubscriptions,
  subscribeUserTransactions,
  subscribeUserUsage,
} from './services/firestoreService';
import type {
  AdminRole,
  AdvertisementDoc,
  AppSettingsDoc,
  ConversationDoc,
  NotificationDoc,
  SubscriptionDoc,
  TransactionDoc,
  UploadedFileDoc,
  UsageLogDoc,
  UserProfile,
} from './types';

type AppPage = 'chat' | 'studio' | 'dashboard' | 'admin' | 'help';

function MainApp() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminRole, setAdminRole] = useState<AdminRole | null>(null);
  const [page, setPage] = useState<AppPage>('chat');
  const [showPublicHelp, setShowPublicHelp] = useState(false);

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('fuji_theme') === 'dark';
  });

  // Real-time Firestore state
  const [conversations, setConversations] = useState<ConversationDoc[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [usageLogs, setUsageLogs] = useState<UsageLogDoc[]>([]);
  const [notifications, setNotifications] = useState<NotificationDoc[]>([]);
  const [transactions, setTransactions] = useState<TransactionDoc[]>([]);
  const [subscriptions, setSubscriptions] = useState<SubscriptionDoc[]>([]);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFileDoc[]>([]);
  const [activeAds, setActiveAds] = useState<AdvertisementDoc[]>([]);
  const [appSettings, setAppSettings] = useState<AppSettingsDoc | null>(null);
  const [globalError, setGlobalError] = useState<ActionableError | null>(null);
  const [verificationVersion, setVerificationVersion] = useState(0);

  const handleRecoveryNavigate = (target: RecoveryTarget) => {
    setGlobalError(null);
    if (target === 'dashboard') {
      setPage('dashboard');
    } else if (target === 'help') {
      setPage('help');
    } else if (target === 'reload') {
      window.location.reload();
    } else if (target === 'relogin') {
      void signOut(auth);
    }
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('fuji_theme', darkMode ? 'dark' : 'light');
  }, [darkMode]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (!user) {
        setUserProfile(null);
        setIsAdmin(false);
        setAdminRole(null);
        setAuthReady(true);
        return;
      }

      if (user.emailVerified) {
        try {
          await ensureUserProfile(user);
          const access = await resolveAdminAccess(user);
          setIsAdmin(access.isAdmin);
          setAdminRole(access.role);
          setGlobalError(null);
        } catch (err) {
          setGlobalError(
            captureAndLogError(err, { source: 'App.onAuthStateChanged', category: 'CLIENT_ERROR' })
          );
        }
      } else {
        setUserProfile(null);
        setIsAdmin(false);
        setAdminRole(null);
      }
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return;

    const uid = firebaseUser.uid;
    const handleSubError = (source: string) => (err: Error) => {
      setGlobalError(captureAndLogError(err, { source, category: 'CLIENT_ERROR' }));
    };

    const unsubs = [
      subscribeUserProfile(uid, setUserProfile, handleSubError('subscribeUserProfile')),
      subscribeConversations(
        uid,
        (list) => {
          setConversations(list);
          setActiveConversationId((prev) => prev || list[0]?.id || null);
        },
        handleSubError('subscribeConversations')
      ),
      subscribeUserUsage(uid, setUsageLogs, handleSubError('subscribeUserUsage')),
      subscribeNotifications(uid, setNotifications, handleSubError('subscribeNotifications')),
      subscribeUserTransactions(uid, setTransactions, handleSubError('subscribeUserTransactions')),
      subscribeUserSubscriptions(uid, setSubscriptions, handleSubError('subscribeUserSubscriptions')),
      subscribeUploadedFiles(uid, setUploadedFiles, handleSubError('subscribeUploadedFiles')),
      subscribeActiveAds(setActiveAds, handleSubError('subscribeActiveAds')),
      subscribeAppSettings(setAppSettings, handleSubError('subscribeAppSettings')),
    ];

    return () => {
      unsubs.forEach((u) => u());
    };
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, verificationVersion]);

  const handleRefreshVerification = async () => {
    const current = auth.currentUser;
    if (!current) throw new Error('Sesi login tidak ditemukan. Silakan login kembali.');

    await current.reload();

    const refreshed = auth.currentUser;
    if (!refreshed) throw new Error('Sesi Firebase tidak ditemukan.');

    if (!refreshed.email) {
      throw new Error('Alamat email tidak ditemukan pada akun Firebase.');
    }

    setFirebaseUser(refreshed);
    setVerificationVersion((v) => v + 1);

    if (!refreshed.emailVerified) {
      throw new Error('Email belum terverifikasi. Periksa tautan verifikasi Gmail.');
    }

    await refreshed.getIdToken(true);
    await ensureUserProfile(refreshed);

    const access = await resolveAdminAccess(refreshed);
    setIsAdmin(access.isAdmin);
    setAdminRole(access.role);
    setGlobalError(null);
  };

  if (!authReady) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-slate-50 dark:bg-[#090B10] gap-3">
        <FujiLogo className="w-10 h-10 animate-pulse" />
        <p className="text-xs text-slate-500">Memuat platform FUJI AI...</p>
      </div>
    );
  }

  if (showPublicHelp && !firebaseUser) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#090B10]">
        <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E]">
          <div className="max-w-6xl mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
            <button
              type="button"
              onClick={() => setShowPublicHelp(false)}
              className="flex items-center gap-2.5 whitespace-nowrap shrink-0"
            >
              <FujiLogo className="w-7 h-7" />
              <span className="font-display text-lg font-bold tracking-tight">FUJI AI</span>
            </button>
            <nav className="hidden md:flex items-center gap-6 text-sm text-slate-600 dark:text-slate-300">
              <button type="button" onClick={() => setShowPublicHelp(false)} className="hover:text-slate-900 dark:hover:text-white whitespace-nowrap">
                Masuk
              </button>
            </nav>
            <button
              type="button"
              onClick={() => setShowPublicHelp(false)}
              className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium whitespace-nowrap shrink-0"
            >
              Kembali ke Login
            </button>
          </div>
        </header>
        <main className="max-w-6xl mx-auto px-6 py-8">
          <HelpCenter firebaseUser={null} />
        </main>
      </div>
    );
  }

  if (!firebaseUser || !firebaseUser.emailVerified) {
    return (
      <AuthView
        unverifiedUser={firebaseUser && !firebaseUser.emailVerified ? firebaseUser : null}
        onRefreshVerification={handleRefreshVerification}
        onOpenHelp={() => setShowPublicHelp(true)}
      />
    );
  }

  if (!userProfile) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-slate-50 dark:bg-[#090B10] p-6 gap-4">
        <FujiLogo className="w-10 h-10 animate-pulse" />
        <p className="text-xs text-slate-500">Menyiapkan profil pengguna dan kuota Firestore...</p>
        {globalError && (
          <div className="max-w-lg w-full space-y-3">
            <ActionableErrorAlert
              error={globalError}
              onRetry={() => window.location.reload()}
              onNavigate={handleRecoveryNavigate}
              onDismiss={() => setGlobalError(null)}
            />
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => void signOut(auth)}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Keluar &amp; Gunakan Akun Lain
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const adsEnabled = appSettings?.adsEnabled ?? true;
  const sidebarAd = activeAds.find((a) => a.position === 'sidebar') || null;
  const topAd = activeAds.find((a) => a.position === 'banner_top') || null;
  const unreadNotifs = notifications.filter((n) => !n.read).length;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-[#090B10] text-slate-900 dark:text-slate-100">
      <OfflineIndicator />
      {/* 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-[#11151E]/95 backdrop-blur-sm">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3 sm:gap-8">
          {/* Zone 1: Brand wordmark only */}
          <button
            type="button"
            onClick={() => setPage('chat')}
            className="flex items-center gap-2.5 whitespace-nowrap shrink-0"
          >
            <FujiLogo className="w-7 h-7" />
            <span className="font-display text-lg font-bold tracking-tight">FUJI AI</span>
          </button>

          {/* Zone 2: Clean single-line navigation links */}
          <nav className="flex items-center gap-5 sm:gap-7 text-sm font-medium overflow-x-auto">
            {[
              { id: 'chat', label: 'Chat AI' },
              { id: 'studio', label: 'Multimodal' },
              { id: 'dashboard', label: unreadNotifs > 0 ? `Dashboard (${unreadNotifs})` : 'Dashboard' },
              ...(isAdmin ? [{ id: 'admin', label: 'Admin' }] : []),
              { id: 'help', label: 'Bantuan' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setPage(item.id as AppPage)}
                className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                  page === item.id
                    ? 'text-indigo-600 dark:text-indigo-400 border-b-2 border-indigo-600 dark:border-indigo-400'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          {/* Zone 3: 1 primary action */}
          <button
            type="button"
            onClick={async () => {
              if (userProfile.status === 'blocked') {
                setGlobalError(
                  captureAndLogError('Akun Anda sedang diblokir oleh administrator. Hubungi dukungan untuk bantuan.', {
                    source: 'App.accountStatus',
                    category: 'CLIENT_ERROR',
                  })
                );
                return;
              }
              if (!userProfile.privacyAllowHistory) {
                setActiveConversationId(null);
                setPage('chat');
                return;
              }
              try {
                const id = await createConversation({ userId: firebaseUser.uid });
                setActiveConversationId(id);
                setPage('chat');
              } catch (err) {
                setGlobalError(
                  captureAndLogError(err, { source: 'createConversation', category: 'CLIENT_ERROR' })
                );
              }
            }}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium whitespace-nowrap shrink-0 transition-colors"
          >
            Chat Baru
          </button>
        </div>
      </header>

      {/* Workspace utility strip (Theme toggle, announcement, account status) */}
      <div className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0D1017]">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-1.5 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate">
              {userProfile.displayName} · Paket {userProfile.plan} · Sisa Kuota:{' '}
              <span className="font-mono-tabular font-medium text-slate-800 dark:text-slate-200">
                {Math.max(0, userProfile.dailyLimit - userProfile.dailyUsed)}/{userProfile.dailyLimit}
              </span>
            </span>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => setDarkMode((v) => !v)}
              className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              {darkMode ? 'Mode Terang' : 'Mode Gelap'}
            </button>
            <button
              type="button"
              onClick={() => signOut(auth)}
              className="hover:text-red-600 transition-colors whitespace-nowrap"
            >
              Keluar
            </button>
          </div>
        </div>
      </div>

      {/* Global Maintenance / Announcement / Top Ad Banner */}
      {userProfile.status === 'blocked' && (
        <div className="bg-red-50 dark:bg-red-950/50 border-b border-red-200 dark:border-red-900 px-6 py-2.5 text-xs text-red-800 dark:text-red-200 flex flex-wrap items-center justify-center gap-3">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            <strong>Akun Diblokir:</strong> Akun Anda saat ini berstatus diblokir oleh administrator sehingga fitur AI tidak dapat digunakan.
          </span>
          <button
            type="button"
            onClick={() => setPage('help')}
            className="underline font-medium hover:text-red-950 dark:hover:text-white"
          >
            Ajukan Bantuan
          </button>
        </div>
      )}

      {(appSettings?.maintenanceMode || appSettings?.announcement) && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-900 px-6 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            {appSettings.maintenanceMode ? '[Mode Pemeliharaan] ' : ''}
            {appSettings.announcement || 'Platform sedang dalam pemeliharaan terjadwal.'}
          </span>
        </div>
      )}

      {topAd && adsEnabled && userProfile.plan !== 'PRO' && userProfile.plan !== 'PREMIUM' && (
        <div className="bg-indigo-50/70 dark:bg-indigo-950/30 border-b border-indigo-200 dark:border-indigo-900/60 px-6 py-2 text-xs flex flex-wrap items-center justify-center gap-3">
          <span className="text-slate-400">Sponsor</span>
          <span className="font-semibold text-slate-900 dark:text-white">{topAd.title}</span>
          <span className="text-slate-600 dark:text-slate-300">{topAd.body}</span>
          <a
            href={topAd.targetUrl.startsWith('http') ? topAd.targetUrl : '#'}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => void recordAdClick(topAd)}
            className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
          >
            {topAd.ctaText}
          </a>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6 space-y-4">
        <ActionableErrorAlert
          error={globalError}
          onNavigate={handleRecoveryNavigate}
          onDismiss={() => setGlobalError(null)}
        />
        {page === 'chat' && (
          <ChatWorkspace
            firebaseUser={firebaseUser}
            userProfile={userProfile}
            conversations={conversations}
            activeConversationId={activeConversationId}
            onSelectConversation={setActiveConversationId}
            sidebarAd={sidebarAd}
            adsEnabled={adsEnabled}
            onNavigate={handleRecoveryNavigate}
          />
        )}

        {page === 'studio' && (
          <MultimodalStudio
            firebaseUser={firebaseUser}
            userProfile={userProfile}
            uploadedFiles={uploadedFiles}
            onNavigate={handleRecoveryNavigate}
          />
        )}

        {page === 'dashboard' && (
          <UserDashboard
            firebaseUser={firebaseUser}
            userProfile={userProfile}
            usageLogs={usageLogs}
            transactions={transactions}
            subscriptions={subscriptions}
            notifications={notifications}
            appSettings={appSettings}
            onNavigate={handleRecoveryNavigate}
          />
        )}

        {page === 'admin' && isAdmin && (
          <AdminDashboard
            firebaseUser={firebaseUser}
            adminRole={adminRole || 'moderator'}
            appSettings={appSettings}
            onNavigate={handleRecoveryNavigate}
          />
        )}

        {page === 'help' && <HelpCenter firebaseUser={firebaseUser} onNavigate={handleRecoveryNavigate} />}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MainApp />
    </ErrorBoundary>
  );
}
