import { initializeApp, getApps, getApp, type FirebaseApp, type FirebaseOptions } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  updateProfile,
} from 'firebase/auth';
import { getFirestore, doc, getDocFromServer } from 'firebase/firestore';
import { getStorage, type FirebaseStorage } from 'firebase/storage';
import rawFirebaseConfig from '../../firebase-applet-config.json';

// Firebase Storage dinonaktifkan sementara hingga diaktifkan secara eksplisit
export const FIREBASE_STORAGE_ENABLED = false;

const env = import.meta.env;

function cleanEnvValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let val = raw.trim();
  // Remove accidental trailing commas or JS object fragments (e.g. `"val",` or `"val", appId:`)
  val = val.replace(/\s+appId:.*$/i, '').trim();
  val = val.replace(/[,.\s]+$/, '').trim();
  // Strip wrapping quotes
  while (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  val = val.replace(/[,.\s]+$/, '').trim();
  return val;
}

const rawEnvApiKey = cleanEnvValue(env.VITE_FIREBASE_API_KEY);
const rawEnvAuthDomain = cleanEnvValue(env.VITE_FIREBASE_AUTH_DOMAIN);
const rawEnvProjectId = cleanEnvValue(env.VITE_FIREBASE_PROJECT_ID);
const rawEnvStorageBucket = cleanEnvValue(env.VITE_FIREBASE_STORAGE_BUCKET);
const rawEnvMessagingSenderId = cleanEnvValue(env.VITE_FIREBASE_MESSAGING_SENDER_ID);
const rawEnvAppId = cleanEnvValue(env.VITE_FIREBASE_APP_ID);
const rawEnvMeasurementId = cleanEnvValue(env.VITE_FIREBASE_MEASUREMENT_ID);
const rawEnvDatabaseId = cleanEnvValue(env.VITE_FIREBASE_DATABASE_ID);

const validEnvApiKey = /^AIza[A-Za-z0-9_-]{20,}$/.test(rawEnvApiKey) ? rawEnvApiKey : '';
const validEnvAuthDomain = /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(rawEnvAuthDomain)
  ? rawEnvAuthDomain
  : '';
const validEnvProjectId = /^[a-z][a-z0-9-]{4,62}$/.test(rawEnvProjectId) ? rawEnvProjectId : '';
const validEnvStorageBucket = /^[a-zA-Z0-9._-]+\.[a-zA-Z]{2,}$/.test(rawEnvStorageBucket)
  ? rawEnvStorageBucket
  : '';
const validEnvMessagingSenderId = /^\d{6,20}$/.test(rawEnvMessagingSenderId)
  ? rawEnvMessagingSenderId
  : '';
const validEnvAppId = /^\d+:\d+:(?:web|android|ios):[a-fA-F0-9]+$/.test(rawEnvAppId)
  ? rawEnvAppId
  : '';
const validEnvMeasurementId = /^G-[A-Z0-9]{6,}$/.test(rawEnvMeasurementId)
  ? rawEnvMeasurementId
  : '';

const envHasCoreConfig = Boolean(
  validEnvApiKey && validEnvAuthDomain && validEnvProjectId && validEnvAppId
);

const resolvedApiKey = validEnvApiKey || rawFirebaseConfig.apiKey;
const resolvedAuthDomain = validEnvAuthDomain || rawFirebaseConfig.authDomain;
const resolvedProjectId = validEnvProjectId || rawFirebaseConfig.projectId;
const resolvedStorageBucket = validEnvStorageBucket || rawFirebaseConfig.storageBucket;
const resolvedMessagingSenderId =
  validEnvMessagingSenderId || rawFirebaseConfig.messagingSenderId;
const resolvedAppId = validEnvAppId || rawFirebaseConfig.appId;
const resolvedMeasurementId =
  validEnvMeasurementId || rawFirebaseConfig.measurementId || undefined;

// Jika projectId sama dengan proyek bawaan (responsible-yen-bk4jk) dan VITE_FIREBASE_DATABASE_ID kosong atau "(default)",
// pertahankan firestoreDatabaseId bernama (ai-studio-min-...) agar Firestore tidak mengarah ke database '(default)' yang tidak ada.
const isSameBaseProject = resolvedProjectId === rawFirebaseConfig.projectId;
const resolvedDatabaseId =
  rawEnvDatabaseId && rawEnvDatabaseId !== '(default)'
    ? rawEnvDatabaseId
    : isSameBaseProject
      ? rawFirebaseConfig.firestoreDatabaseId || ''
      : '';

export const FIREBASE_CONFIG_SOURCE = envHasCoreConfig ? 'env' : 'firebase-applet-config.json';

export const firebaseConfig = {
  apiKey: resolvedApiKey,
  authDomain: resolvedAuthDomain,
  projectId: resolvedProjectId,
  storageBucket: resolvedStorageBucket,
  messagingSenderId: resolvedMessagingSenderId,
  appId: resolvedAppId,
  ...(resolvedMeasurementId ? { measurementId: resolvedMeasurementId } : {}),
} satisfies FirebaseOptions;

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
    firebaseConfig.authDomain &&
    firebaseConfig.projectId &&
    firebaseConfig.appId
);

export const app: FirebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const db = resolvedDatabaseId
  ? getFirestore(app, resolvedDatabaseId)
  : getFirestore(app);
export const storage: FirebaseStorage | null = FIREBASE_STORAGE_ENABLED ? getStorage(app) : null;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function signInWithEmail(email: string, password: string) {
  return signInWithEmailAndPassword(auth, email.trim(), password);
}

export async function registerWithEmail(email: string, password: string, displayName?: string) {
  const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
  if (displayName?.trim()) {
    await updateProfile(credential.user, { displayName: displayName.trim() });
  }
  await sendEmailVerification(credential.user);
  return credential;
}

export function resetEmailPassword(email: string) {
  return sendPasswordResetEmail(auth, email.trim());
}

export const PRIMARY_ADMIN_EMAIL = 'pbae2445@gmail.com';
export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
export const FIRESTORE_DATABASE_ID = resolvedDatabaseId || '(default)';

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firestore client is offline. Periksa konfigurasi Firebase Anda.');
    }
  }
}

void testConnection();
