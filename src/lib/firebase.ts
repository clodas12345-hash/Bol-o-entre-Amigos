import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  getFirestore,
  getDocFromServer,
  disableNetwork,
  doc
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import { firebaseConfig } from './firebaseConfig';
import { Capacitor } from '@capacitor/core';
import { logSystemError } from './systemErrorLogger';

export const isServer = typeof window === 'undefined';
export const isNativeApk = !isServer && Capacitor.isNativePlatform();

// Trava persistente solicitada pelo usuário (01/01/2027):
// manter o Preview DESCONECTADO do banco oficial até pedido explícito para religar.
export const PREVIEW_DB_DISCONNECTED = false;

const isPreviewHost =
  !isServer &&
  !isNativeApk &&
  (
    window.location.hostname.includes('ais-dev-') ||
    window.location.hostname.includes('ais-pre-') ||
    window.location.hostname.includes('aistudio.google.com') ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1'
  );

const isPreviewServer =
  isServer &&
  !process.env.RENDER &&
  Boolean(
    process.env.APP_URL?.includes('ais-dev-') ||
    process.env.APP_URL?.includes('ais-pre-') ||
    process.env.NODE_ENV !== 'production'
  );

export const isAIStudioPreview = isPreviewHost;
export const isPreviewDbDisconnected = PREVIEW_DB_DISCONNECTED && (isPreviewHost || isPreviewServer);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

// Initialize Firebase
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

const databaseId = firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
  ? firebaseConfig.firestoreDatabaseId
  : undefined;

let dbInstance: ReturnType<typeof getFirestore>;
try {
  let cacheSettings;
  if (isNativeApk) {
    try {
      cacheSettings = persistentLocalCache({ tabManager: persistentMultipleTabManager() });
    } catch {
      cacheSettings = memoryLocalCache();
    }
  } else {
    cacheSettings = memoryLocalCache();
  }

  const firestoreOptions = {
    localCache: cacheSettings,
    experimentalAutoDetectLongPolling: true,
  };

  dbInstance = databaseId
    ? initializeFirestore(app, firestoreOptions, databaseId)
    : initializeFirestore(app, firestoreOptions);
} catch (err) {
  console.warn('Firestore initialized with fallback:', err);
  dbInstance = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
}

if (isPreviewDbDisconnected) {
  void disableNetwork(dbInstance).catch((err) => {
    console.warn('[Preview] Falha ao desabilitar rede do Firestore:', err);
  });
  console.warn('[Preview] Banco de dados oficial DESCONECTADO (trava ativa até pedido do usuário).');
}

export const db = dbInstance;
export const auth = getAuth(app);
export const storage = getStorage(app);

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  return errInfo;
}

export const isQuotaError = (err: any): boolean => {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  const code = (err.code || '').toLowerCase();
  const isQuota = (
    msg.includes('quota') ||
    msg.includes('limit exceeded') ||
    msg.includes('resource-exhausted') ||
    msg.includes('exhausted') ||
    code === 'resource-exhausted' ||
    code === '429' ||
    (code === 'permission-denied' && msg.includes('quota')) ||
    msg.includes('write stream exhausted')
  );

  if (isQuota) {
    logSystemError('Database', err, 'Banco de Dados Firestore');
  }

  return isQuota;
};

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (!isServer && !isPreviewDbDisconnected) {
  void testConnection();
}
