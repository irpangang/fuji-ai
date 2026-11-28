import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  Timestamp,
} from 'firebase/firestore';
import type { User as FirebaseUser } from 'firebase/auth';
import { db, PRIMARY_ADMIN_EMAIL } from '../lib/firebase';
import { buildFirestoreStreamError, handleFirestoreError, OperationType } from '../lib/firestoreError';
import type {
  AdminDoc,
  AdminRole,
  AdvertisementDoc,
  AppSettingsDoc,
  AuditLogDoc,
  ConversationDoc,
  FeatureType,
  MessageDoc,
  NotificationDoc,
  PlanId,
  SubscriptionDoc,
  SupportTicketCategory,
  SupportTicketDoc,
  SupportTicketStatus,
  ThinkingLevelOption,
  TransactionDoc,
  UploadedFileDoc,
  UsageLogDoc,
  UserProfile,
} from '../types';

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function timestampToMillis(ts: unknown): number {
  if (!ts) return 0;
  if (ts instanceof Timestamp) return ts.toMillis();
  if (typeof ts === 'object' && ts !== null && 'seconds' in ts) {
    return Number((ts as { seconds: number }).seconds) * 1000;
  }
  if (typeof ts === 'string') return Date.parse(ts) || 0;
  return 0;
}

export function formatTimestamp(ts: unknown): string {
  const ms = timestampToMillis(ts);
  if (!ms) return 'Baru saja';
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

export interface AdminAccessInfo {
  isAdmin: boolean;
  role: AdminRole | null;
  isOwner: boolean;
}

export function isPrimaryOwnerEmail(email?: string | null): boolean {
  return (email || '').trim().toLowerCase() === PRIMARY_ADMIN_EMAIL.toLowerCase();
}

export async function resolveAdminAccess(user: FirebaseUser): Promise<AdminAccessInfo> {
  if (!user.emailVerified) {
    return { isAdmin: false, role: null, isOwner: false };
  }
  const isOwner = isPrimaryOwnerEmail(user.email);
  const adminRef = doc(db, 'admins', user.uid);

  if (isOwner) {
    try {
      const snap = await getDoc(adminRef);
      const normalizedEmail = (user.email || PRIMARY_ADMIN_EMAIL).trim().toLowerCase();
      if (!snap.exists()) {
        await setDoc(adminRef, {
          uid: user.uid,
          email: normalizedEmail,
          role: 'super_admin',
          createdAt: serverTimestamp(),
        });
      } else if (snap.data()?.role !== 'super_admin') {
        await updateDoc(adminRef, {
          email: normalizedEmail,
          role: 'super_admin',
        });
      }
    } catch (err) {
      console.warn('[resolveAdminAccess] Gagal menyinkronkan dokumen super_admin pemilik:', err);
    }
    return { isAdmin: true, role: 'super_admin', isOwner: true };
  }

  try {
    const snap = await getDoc(adminRef);
    if (!snap.exists()) {
      return { isAdmin: false, role: null, isOwner: false };
    }
    const rawRole = snap.data()?.role;
    const role: AdminRole = rawRole === 'super_admin' ? 'super_admin' : 'moderator';
    return { isAdmin: true, role, isOwner: false };
  } catch {
    return { isAdmin: false, role: null, isOwner: false };
  }
}

export async function checkIsAdmin(user: FirebaseUser): Promise<boolean> {
  const access = await resolveAdminAccess(user);
  return access.isAdmin;
}

export async function ensureUserProfile(user: FirebaseUser): Promise<UserProfile> {
  const userPath = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }

    let freeDailyLimit = 25;
    let freeMonthlyLimit = 500;
    try {
      const settingsSnap = await getDoc(doc(db, 'app_settings', 'platform'));
      const freePlan = settingsSnap.exists() ? (settingsSnap.data() as AppSettingsDoc)?.plans?.FREE : undefined;
      if (
        freePlan &&
        typeof freePlan.dailyLimit === 'number' &&
        Number.isInteger(freePlan.dailyLimit) &&
        freePlan.dailyLimit >= 0 &&
        freePlan.dailyLimit <= 100000 &&
        typeof freePlan.monthlyLimit === 'number' &&
        Number.isInteger(freePlan.monthlyLimit) &&
        freePlan.monthlyLimit >= 0 &&
        freePlan.monthlyLimit <= 3000000
      ) {
        freeDailyLimit = freePlan.dailyLimit;
        freeMonthlyLimit = freePlan.monthlyLimit;
      }
    } catch {
      // Fall back to default FREE limits (25 / 500)
    }

    const displayName = (user.displayName || user.email?.split('@')[0] || 'Pengguna FUJI').slice(0, 100);
    const email = (user.email || 'user@example.com').slice(0, 254);

    const payload: Record<string, unknown> = {
      uid: user.uid,
      displayName,
      email,
      plan: 'FREE',
      status: 'active',
      dailyLimit: freeDailyLimit,
      monthlyLimit: freeMonthlyLimit,
      dailyUsed: 0,
      monthlyUsed: 0,
      privacyAllowHistory: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (user.photoURL && user.photoURL.length <= 1000) {
      payload.photoURL = user.photoURL;
    }

    await setDoc(ref, payload);

    // Send welcome notification
    const notifId = makeId('notif');
    await setDoc(doc(db, 'notifications', notifId), {
      userId: user.uid,
      category: 'account',
      title: 'Selamat datang di FUJI AI',
      message: `Akun Anda aktif pada paket FREE dengan kuota ${freeDailyLimit} permintaan/hari dan ${freeMonthlyLimit} permintaan/bulan.`,
      read: false,
      createdAt: serverTimestamp(),
    });

    const createdSnap = await getDoc(ref);
    return createdSnap.data() as UserProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export function subscribeUserProfile(
  uid: string,
  onData: (profile: UserProfile | null) => void,
  onError?: (err: Error) => void
) {
  const path = `users/${uid}`;
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      onData(snap.exists() ? (snap.data() as UserProfile) : null);
    },
    (error) => {
      if (onError) onError(buildFirestoreStreamError(error, OperationType.GET, path));
      else handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export async function updateUserProfileSettings(
  uid: string,
  updates: { displayName?: string; photoURL?: string; privacyAllowHistory?: boolean }
) {
  const path = `users/${uid}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (updates.displayName !== undefined) {
      payload.displayName = updates.displayName.trim().slice(0, 100) || 'Pengguna FUJI';
    }
    if (updates.photoURL !== undefined && updates.photoURL.length <= 1000) {
      payload.photoURL = updates.photoURL;
    }
    if (updates.privacyAllowHistory !== undefined) {
      payload.privacyAllowHistory = updates.privacyAllowHistory;
    }
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteUserFirestoreData(uid: string) {
  const collectionsToClean = ['conversations', 'messages', 'uploaded_files', 'notifications'];
  try {
    for (const colName of collectionsToClean) {
      const q = query(collection(db, colName), where('userId', '==', uid));
      const snap = await getDocs(q);
      const batch = writeBatch(db);
      snap.docs.forEach((d) => batch.delete(d.ref));
      if (!snap.empty) await batch.commit();
    }
    await deleteDoc(doc(db, 'users', uid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${uid}`);
  }
}

// Conversations & Messages
export function subscribeConversations(
  uid: string,
  onData: (items: ConversationDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'conversations'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ConversationDoc);
      list.sort((a, b) => timestampToMillis(b.updatedAt) - timestampToMillis(a.updatedAt));
      onData(list);
    },
    (error) => {
      const enriched = buildFirestoreStreamError(error, OperationType.LIST, `conversations?userId=${uid}`);
      if (onError) onError(enriched);
      else console.error('Firestore subscribeConversations error:', enriched);
    }
  );
}

export async function createConversation(params: {
  userId: string;
  title?: string;
  model?: string;
  systemInstruction?: string;
  thinkingLevel?: ThinkingLevelOption;
}): Promise<string> {
  const id = makeId('conv');
  const path = `conversations/${id}`;
  try {
    await setDoc(doc(db, 'conversations', id), {
      userId: params.userId,
      title: (params.title || 'Percakapan Baru').slice(0, 160),
      model: (params.model || 'gemini-4-hydrogen').slice(0, 64),
      systemInstruction: (params.systemInstruction || '').slice(0, 4000),
      thinkingLevel: params.thinkingLevel || 'HIGH',
      messageCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateConversationMeta(
  conversationId: string,
  updates: {
    title?: string;
    model?: string;
    systemInstruction?: string;
    thinkingLevel?: ThinkingLevelOption;
    messageCount?: number;
  }
) {
  const path = `conversations/${conversationId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (updates.title !== undefined) payload.title = updates.title.trim().slice(0, 160) || 'Percakapan';
    if (updates.model !== undefined) payload.model = updates.model.slice(0, 64);
    if (updates.systemInstruction !== undefined) payload.systemInstruction = updates.systemInstruction.slice(0, 4000);
    if (updates.thinkingLevel !== undefined) payload.thinkingLevel = updates.thinkingLevel;
    if (updates.messageCount !== undefined) payload.messageCount = updates.messageCount;
    await updateDoc(doc(db, 'conversations', conversationId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteConversationWithMessages(uid: string, conversationId: string) {
  try {
    const msgQ = query(
      collection(db, 'messages'),
      where('userId', '==', uid),
      where('conversationId', '==', conversationId)
    );
    const snap = await getDocs(msgQ);
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'conversations', conversationId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `conversations/${conversationId}`);
  }
}

export function subscribeMessages(
  uid: string,
  conversationId: string,
  onData: (items: MessageDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(
    collection(db, 'messages'),
    where('userId', '==', uid),
    where('conversationId', '==', conversationId)
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as MessageDoc);
      list.sort((a, b) => timestampToMillis(a.createdAt) - timestampToMillis(b.createdAt));
      onData(list);
    },
    (error) => {
      const enriched = buildFirestoreStreamError(
        error,
        OperationType.LIST,
        `messages?userId=${uid}&conversationId=${conversationId}`
      );
      if (onError) onError(enriched);
      else console.error('Firestore subscribeMessages error:', enriched);
    }
  );
}

export async function addChatMessage(params: {
  conversationId: string;
  userId: string;
  role: 'user' | 'model';
  content: string;
  model: string;
  tokensUsed: number;
  attachmentName?: string;
  attachmentMimeType?: string;
}): Promise<string> {
  const id = makeId('msg');
  const path = `messages/${id}`;
  try {
    const docPayload: Record<string, unknown> = {
      conversationId: params.conversationId,
      userId: params.userId,
      role: params.role,
      content: params.content.slice(0, 100000),
      model: params.model.slice(0, 64),
      tokensUsed: Math.max(0, Math.floor(params.tokensUsed)),
      createdAt: serverTimestamp(),
    };
    if (params.attachmentName) {
      docPayload.attachmentName = params.attachmentName.slice(0, 255);
    }
    if (params.attachmentMimeType) {
      docPayload.attachmentMimeType = params.attachmentMimeType.slice(0, 120);
    }
    await setDoc(doc(db, 'messages', id), docPayload);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteChatMessage(messageId: string) {
  try {
    await deleteDoc(doc(db, 'messages', messageId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `messages/${messageId}`);
  }
}

// Usage & Quota
export async function recordUsageAndIncrementQuota(params: {
  userProfile: UserProfile;
  model: string;
  feature: FeatureType;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: 'success' | 'error';
}) {
  const usageId = makeId('use');
  try {
    await setDoc(doc(db, 'usage', usageId), {
      userId: params.userProfile.uid,
      model: params.model.slice(0, 64),
      feature: params.feature,
      promptTokens: Math.max(0, Math.floor(params.promptTokens)),
      outputTokens: Math.max(0, Math.floor(params.outputTokens)),
      totalTokens: Math.max(0, Math.floor(params.totalTokens)),
      latencyMs: Math.max(0, Math.floor(params.latencyMs)),
      status: params.status,
      createdAt: serverTimestamp(),
    });

    const nextDaily = params.userProfile.dailyUsed + 1;

    await updateDoc(doc(db, 'users', params.userProfile.uid), {
      dailyUsed: increment(1),
      monthlyUsed: increment(1),
      updatedAt: serverTimestamp(),
    });

    // Trigger quota alert notification at 80% or 100%
    if (
      params.userProfile.dailyLimit > 0 &&
      (nextDaily === Math.floor(params.userProfile.dailyLimit * 0.8) ||
        nextDaily >= params.userProfile.dailyLimit)
    ) {
      const notifId = makeId('notif');
      await setDoc(doc(db, 'notifications', notifId), {
        userId: params.userProfile.uid,
        category: 'quota',
        title: nextDaily >= params.userProfile.dailyLimit ? 'Kuota Harian Habis' : 'Peringatan Kuota 80%',
        message: `Penggunaan harian Anda saat ini ${nextDaily} dari ${params.userProfile.dailyLimit} permintaan.`,
        read: false,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `usage/${usageId}`);
  }
}

export function subscribeUserUsage(
  uid: string,
  onData: (items: UsageLogDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'usage'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as UsageLogDoc);
      list.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeUserUsage error:', error);
    }
  );
}

// Notifications
export function subscribeNotifications(
  uid: string,
  onData: (items: NotificationDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'notifications'), where('userId', 'in', [uid, 'ALL']));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as NotificationDoc);
      list.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeNotifications error:', error);
    }
  );
}

export async function markNotificationRead(notificationId: string) {
  try {
    await updateDoc(doc(db, 'notifications', notificationId), { read: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `notifications/${notificationId}`);
  }
}

// Transactions & Subscriptions
export function subscribeUserTransactions(
  uid: string,
  onData: (items: TransactionDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'transactions'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as TransactionDoc);
      list.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeUserTransactions error:', error);
    }
  );
}

export function subscribeUserSubscriptions(
  uid: string,
  onData: (items: SubscriptionDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'subscriptions'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as SubscriptionDoc);
      list.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeUserSubscriptions error:', error);
    }
  );
}

// Uploaded Files Metadata
export function subscribeUploadedFiles(
  uid: string,
  onData: (items: UploadedFileDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'uploaded_files'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as UploadedFileDoc);
      list.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeUploadedFiles error:', error);
    }
  );
}

export async function createUploadedFileDoc(params: {
  userId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  downloadUrl?: string;
}) {
  const id = makeId('file');
  try {
    const payload: Record<string, unknown> = {
      userId: params.userId,
      name: params.name.slice(0, 255),
      mimeType: params.mimeType.slice(0, 120),
      sizeBytes: Math.max(0, Math.floor(params.sizeBytes)),
      storagePath: params.storagePath.slice(0, 500),
      createdAt: serverTimestamp(),
    };
    if (params.downloadUrl) {
      payload.downloadUrl = params.downloadUrl.slice(0, 1500);
    }
    await setDoc(doc(db, 'uploaded_files', id), payload);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `uploaded_files/${id}`);
  }
}

export async function deleteUploadedFileDoc(fileId: string) {
  try {
    await deleteDoc(doc(db, 'uploaded_files', fileId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `uploaded_files/${fileId}`);
  }
}

// Active Ads & App Settings
export function subscribeActiveAds(
  onData: (ads: AdvertisementDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'advertisements'), where('active', '==', true));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as AdvertisementDoc);
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeActiveAds error:', error);
    }
  );
}

export async function recordAdImpression(ad: AdvertisementDoc) {
  try {
    await updateDoc(doc(db, 'advertisements', ad.id), {
      impressions: ad.impressions + 1,
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-blocking ad impression telemetry
  }
}

export async function recordAdClick(ad: AdvertisementDoc) {
  try {
    await updateDoc(doc(db, 'advertisements', ad.id), {
      clicks: ad.clicks + 1,
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-blocking ad click telemetry
  }
}

export function subscribeAppSettings(
  onData: (settings: AppSettingsDoc | null) => void,
  onError?: (err: Error) => void
) {
  return onSnapshot(
    doc(db, 'app_settings', 'platform'),
    (snap) => {
      onData(snap.exists() ? ({ id: snap.id, ...snap.data() } as AppSettingsDoc) : null);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeAppSettings error:', error);
    }
  );
}

export async function createSupportTicket(params: {
  userId: string;
  email: string;
  category: SupportTicketCategory;
  subject: string;
  message: string;
}): Promise<string> {
  const id = makeId('ticket');
  try {
    await setDoc(doc(db, 'support_tickets', id), {
      userId: params.userId,
      email: params.email.slice(0, 254),
      category: params.category,
      subject: params.subject.trim().slice(0, 160),
      message: params.message.trim().slice(0, 2000),
      status: 'open',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `support_tickets/${id}`);
  }
}

export function subscribeUserSupportTickets(
  uid: string,
  onData: (items: SupportTicketDoc[]) => void,
  onError?: (err: Error) => void
) {
  const q = query(collection(db, 'support_tickets'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as SupportTicketDoc);
      list.sort((a, b) => timestampToMillis(b.updatedAt) - timestampToMillis(a.updatedAt));
      onData(list);
    },
    (error) => {
      if (onError) onError(error);
      else console.error('Firestore subscribeUserSupportTickets error:', error);
    }
  );
}

// =====================================================================
// ADMIN OPERATIONS (Enforced by firestore.rules isAdmin())
// =====================================================================
export async function logAdminAudit(params: {
  actorId: string;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
}) {
  const id = makeId('audit');
  try {
    await setDoc(doc(db, 'audit_logs', id), {
      actorId: params.actorId,
      actorEmail: params.actorEmail.slice(0, 254),
      action: params.action.slice(0, 100),
      targetType: params.targetType.slice(0, 64),
      targetId: params.targetId.slice(0, 128),
      detail: params.detail.slice(0, 1000),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `audit_logs/${id}`);
  }
}

export async function fetchAdminOverviewData() {
  const specs = [
    { key: 'users', path: 'users' },
    { key: 'conversations', path: 'conversations' },
    { key: 'usage', path: 'usage' },
    { key: 'transactions', path: 'transactions' },
    { key: 'advertisements', path: 'advertisements' },
    { key: 'audit_logs', path: 'audit_logs' },
    { key: 'support_tickets', path: 'support_tickets' },
    { key: 'admins', path: 'admins' },
  ] as const;

  const results = await Promise.allSettled(specs.map((s) => getDocs(collection(db, s.path))));

  const partialErrors: string[] = [];
  let firstError: unknown = null;
  let successCount = 0;

  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      successCount += 1;
    } else {
      if (!firstError) firstError = r.reason;
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
      partialErrors.push(`${specs[idx].path}: ${msg}`);
    }
  });

  if (successCount === 0 && firstError) {
    handleFirestoreError(firstError, OperationType.LIST, 'admin_overview');
  }

  const getDocsSafe = (index: number) => {
    const r = results[index];
    return r && r.status === 'fulfilled' ? r.value.docs : [];
  };

  const users = getDocsSafe(0).map((d) => d.data() as UserProfile);
  const conversations = getDocsSafe(1).map((d) => ({ id: d.id, ...d.data() }) as ConversationDoc);
  const usageLogs = getDocsSafe(2).map((d) => ({ id: d.id, ...d.data() }) as UsageLogDoc);
  const transactions = getDocsSafe(3).map((d) => ({ id: d.id, ...d.data() }) as TransactionDoc);
  const ads = getDocsSafe(4).map((d) => ({ id: d.id, ...d.data() }) as AdvertisementDoc);
  const auditLogs = getDocsSafe(5).map((d) => ({ id: d.id, ...d.data() }) as AuditLogDoc);
  const supportTickets = getDocsSafe(6).map((d) => ({ id: d.id, ...d.data() }) as SupportTicketDoc);
  const admins = getDocsSafe(7).map((d) => d.data() as AdminDoc);

  users.sort((a, b) => timestampToMillis(b.updatedAt || b.createdAt) - timestampToMillis(a.updatedAt || a.createdAt));
  usageLogs.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
  transactions.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
  auditLogs.sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
  supportTickets.sort((a, b) => timestampToMillis(b.updatedAt) - timestampToMillis(a.updatedAt));

  return { users, conversations, usageLogs, transactions, ads, auditLogs, supportTickets, admins, partialErrors };
}

export async function adminUpdateSupportTicket(params: {
  actor: FirebaseUser;
  ticketId: string;
  status: SupportTicketStatus;
  adminNote?: string;
}) {
  try {
    const payload: Record<string, unknown> = {
      status: params.status,
      updatedAt: serverTimestamp(),
    };
    if (params.adminNote !== undefined && params.adminNote.trim()) {
      payload.adminNote = params.adminNote.trim().slice(0, 1000);
    }
    await updateDoc(doc(db, 'support_tickets', params.ticketId), payload);
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'UPDATE_SUPPORT_TICKET',
      targetType: 'support_tickets',
      targetId: params.ticketId,
      detail: `Status=${params.status}${params.adminNote ? ` | Note=${params.adminNote.slice(0, 100)}` : ''}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `support_tickets/${params.ticketId}`);
  }
}

export async function adminUpdateUser(params: {
  actor: FirebaseUser;
  targetUid: string;
  updates: Partial<Pick<UserProfile, 'plan' | 'status' | 'dailyLimit' | 'monthlyLimit' | 'dailyUsed' | 'monthlyUsed'>>;
}) {
  try {
    await updateDoc(doc(db, 'users', params.targetUid), {
      ...params.updates,
      updatedAt: serverTimestamp(),
    });
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'UPDATE_USER',
      targetType: 'users',
      targetId: params.targetUid,
      detail: JSON.stringify(params.updates),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${params.targetUid}`);
  }
}

export async function adminSetAdminRole(params: {
  actor: FirebaseUser;
  targetUid: string;
  email: string;
  role: AdminRole;
}) {
  const cleanEmail = params.email.trim().toLowerCase().slice(0, 254);
  if (isPrimaryOwnerEmail(cleanEmail) && params.role !== 'super_admin') {
    throw new Error('Role pemilik aplikasi harus selalu super_admin.');
  }
  try {
    const adminRef = doc(db, 'admins', params.targetUid);
    const existingSnap = await getDoc(adminRef);
    if (existingSnap.exists()) {
      await updateDoc(adminRef, {
        email: cleanEmail,
        role: params.role,
      });
    } else {
      await setDoc(adminRef, {
        uid: params.targetUid,
        email: cleanEmail,
        role: params.role,
        createdAt: serverTimestamp(),
      });
    }
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'SET_ADMIN_ROLE',
      targetType: 'admins',
      targetId: params.targetUid,
      detail: `${cleanEmail} -> ${params.role}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `admins/${params.targetUid}`);
  }
}

export async function adminRemoveAdminRole(params: {
  actor: FirebaseUser;
  targetUid: string;
  email: string;
}) {
  if (params.targetUid === params.actor.uid || isPrimaryOwnerEmail(params.email)) {
    throw new Error('Akun pemilik aplikasi atau akun Anda sendiri tidak dapat dihapus dari daftar admin.');
  }
  try {
    await deleteDoc(doc(db, 'admins', params.targetUid));
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'REMOVE_ADMIN_ROLE',
      targetType: 'admins',
      targetId: params.targetUid,
      detail: `Menghapus akses admin ${params.email}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `admins/${params.targetUid}`);
  }
}

export async function adminSyncUsersToPlan(params: {
  actor: FirebaseUser;
  plan: PlanId;
  dailyLimit: number;
  monthlyLimit: number;
  targetUids: string[];
}) {
  if (params.targetUids.length === 0) return 0;
  try {
    const chunkSize = 400;
    for (let i = 0; i < params.targetUids.length; i += chunkSize) {
      const batch = writeBatch(db);
      const slice = params.targetUids.slice(i, i + chunkSize);
      for (const uid of slice) {
        batch.update(doc(db, 'users', uid), {
          dailyLimit: params.dailyLimit,
          monthlyLimit: params.monthlyLimit,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'SYNC_PLAN_QUOTAS',
      targetType: 'users',
      targetId: params.plan,
      detail: `Sinkronisasi kuota ${params.targetUids.length} pengguna paket ${params.plan} (${params.dailyLimit}/hari, ${params.monthlyLimit}/bulan)`,
    });
    return params.targetUids.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/sync_${params.plan}`);
  }
}

export async function adminCreateOrUpdateAd(params: {
  actor: FirebaseUser;
  adId?: string;
  data: {
    title: string;
    body: string;
    ctaText: string;
    targetUrl: string;
    position: 'sidebar' | 'banner_top' | 'dashboard_card';
    active: boolean;
    startDate?: string;
    endDate?: string;
  };
}) {
  const id = params.adId || makeId('ad');
  try {
    if (params.adId) {
      const payload: Record<string, unknown> = {
        ...params.data,
        updatedAt: serverTimestamp(),
      };
      if (!payload.startDate) delete payload.startDate;
      if (!payload.endDate) delete payload.endDate;
      await updateDoc(doc(db, 'advertisements', id), payload);
    } else {
      const payload: Record<string, unknown> = {
        ...params.data,
        impressions: 0,
        clicks: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (!payload.startDate) delete payload.startDate;
      if (!payload.endDate) delete payload.endDate;
      await setDoc(doc(db, 'advertisements', id), payload);
    }

    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: params.adId ? 'UPDATE_AD' : 'CREATE_AD',
      targetType: 'advertisements',
      targetId: id,
      detail: params.data.title,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `advertisements/${id}`);
  }
}

export async function adminDeleteAd(actor: FirebaseUser, adId: string) {
  try {
    await deleteDoc(doc(db, 'advertisements', adId));
    await logAdminAudit({
      actorId: actor.uid,
      actorEmail: actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'DELETE_AD',
      targetType: 'advertisements',
      targetId: adId,
      detail: `Menghapus iklan ${adId}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `advertisements/${adId}`);
  }
}

export async function adminBroadcastNotification(params: {
  actor: FirebaseUser;
  targetUserId: string;
  category: NotificationDoc['category'];
  title: string;
  message: string;
}) {
  const id = makeId('notif');
  try {
    await setDoc(doc(db, 'notifications', id), {
      userId: params.targetUserId || 'ALL',
      category: params.category,
      title: params.title.slice(0, 140),
      message: params.message.slice(0, 1000),
      read: false,
      createdAt: serverTimestamp(),
    });
    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'BROADCAST_NOTIFICATION',
      targetType: 'notifications',
      targetId: id,
      detail: `${params.title} -> ${params.targetUserId}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `notifications/${id}`);
  }
}

export async function adminSaveAppSettings(
  actor: FirebaseUser,
  settings: Omit<AppSettingsDoc, 'id' | 'updatedAt'>
) {
  try {
    await setDoc(
      doc(db, 'app_settings', 'platform'),
      {
        ...settings,
        key: 'platform',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    await logAdminAudit({
      actorId: actor.uid,
      actorEmail: actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'UPDATE_APP_SETTINGS',
      targetType: 'app_settings',
      targetId: 'platform',
      detail: 'Memperbarui konfigurasi platform dan paket langganan',
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'app_settings/platform');
  }
}

export async function adminRecordAndVerifyTransaction(params: {
  actor: FirebaseUser;
  userId: string;
  plan: PlanId;
  amount: number;
  currency: string;
  provider: string;
  externalRef: string;
  status: TransactionDoc['status'];
  dailyLimit: number;
  monthlyLimit: number;
}) {
  const txId = makeId('tx');
  const subId = makeId('sub');
  try {
    await setDoc(doc(db, 'transactions', txId), {
      userId: params.userId,
      plan: params.plan,
      amount: params.amount,
      currency: params.currency,
      provider: params.provider,
      externalRef: params.externalRef,
      status: params.status,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (params.status === 'paid') {
      await setDoc(doc(db, 'subscriptions', subId), {
        userId: params.userId,
        plan: params.plan,
        status: 'active',
        provider: params.provider,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'users', params.userId), {
        plan: params.plan,
        dailyLimit: params.dailyLimit,
        monthlyLimit: params.monthlyLimit,
        updatedAt: serverTimestamp(),
      });
    }

    await logAdminAudit({
      actorId: params.actor.uid,
      actorEmail: params.actor.email || PRIMARY_ADMIN_EMAIL,
      action: 'RECORD_TRANSACTION',
      targetType: 'transactions',
      targetId: txId,
      detail: `${params.plan} ${params.status} (${params.externalRef})`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `transactions/${txId}`);
  }
}

export async function exportDatabaseBackupJson(actor: FirebaseUser): Promise<string> {
  const overview = await fetchAdminOverviewData();
  await logAdminAudit({
    actorId: actor.uid,
    actorEmail: actor.email || PRIMARY_ADMIN_EMAIL,
    action: 'EXPORT_BACKUP',
    targetType: 'database',
    targetId: 'snapshot',
    detail: `Ekspor backup manual (${overview.users.length} users, ${overview.conversations.length} conversations)`,
  });
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      platform: 'FUJI AI',
      ...overview,
    },
    null,
    2
  );
}
