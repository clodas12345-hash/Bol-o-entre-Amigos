import React, { createContext, useContext, useState, useCallback, useRef, useMemo } from 'react';
import { collection, getDocs, query, where, serverTimestamp, Timestamp, orderBy, limit, getDoc, doc, writeBatch } from 'firebase/firestore';
import { db, isQuotaError, isAIStudioPreview } from './firebase';
import { addPreviewSandboxGames, getPreviewSandboxGames } from './previewSandbox';
import { useToast } from '../components/NotificationManager';
import { usePool } from './PoolContext';
import { LOTOFACIL_PRICES, MEGASENA_PRICES } from './prizes';
import { getApiUrl, safeFetchJson } from './apiHelper';
import { getValidDrawSequence, getNextDrawDate, formatDateToYYYYMMDD } from './drawCalendar';
import { logSystemError } from './systemErrorLogger';
import {
  compressImage,
  getBase64Size,
  inferImageMimeType,
  isAnyImageFile,
  isPdfFile,
  readFileAsDataUrl
} from './imageUtils';
import {
  createSequentialQueueRunner,
  computeQueueCounters,
  formatUploadErrorMessage,
  isRetryableUploadError,
  withTimeout,
  type ItemProcessOutcome,
  type UploadErrorInfo
} from './uploadQueueRunner';

const MAX_UPLOAD_ATTEMPTS = 3;
const ITEM_HARD_TIMEOUT_MS = 90000;
const OCR_CLIENT_TIMEOUT_MS = 22000;
const OCR_SERVER_TIMEOUT_MS = 28000;
const FIRESTORE_READ_TIMEOUT_MS = 12000;
const FIRESTORE_WRITE_TIMEOUT_MS = 15000;
const FIRESTORE_KEY_TIMEOUT_MS = 5000;
const HASH_TIMEOUT_MS = 8000;

export interface QueueItem {
  id: string;
  file?: File;
  name: string;
  status: 'pending' | 'compressing' | 'ocr' | 'saving' | 'success' | 'duplicate' | 'error';
  progress: number;
  message: string;
  durationMs?: number;
  options?: any;
  isReceiptHashDuplicate?: boolean;
  attempts?: number;
  maxAttempts?: number;
  errorDetail?: string;
  errorStatus?: number;
  retryable?: boolean;
}

export interface ProcessedReceiptRecord {
  hash: string;
  compressedHash?: string;
  fileName: string;
  fileTimestamp: number;
  processedAt: number;
}

export interface BatchStats {
  total: number;
  success: number;
  duplicate: number;
  error: number;
  completed: number;
  remaining: number;
  round: number;
  maxRounds: number;
  activeItemId?: string | null;
}

interface UploadContextType {
  queue: QueueItem[];
  batchStats: BatchStats;
  addToQueue: (files: File[], options: { poolId: string; contest?: string; gameDate?: string; monthRef?: string; isTeimosinha?: boolean; teimosinhaCount?: number }) => Promise<void>;
  clearCompleted: () => void;
  retryFailed: () => Promise<void>;
  retryItem: (id: string) => Promise<void>;
  removeItem: (id: string) => void;
  isProcessing: boolean;
}

const UploadContext = createContext<UploadContextType | undefined>(undefined);

const parseDateSafely = (dateStr: string): Date => {
  const normalizeYear = (y: number): number => {
    if (y >= 0 && y < 100) return 2000 + y;
    return y;
  };
  if (!dateStr) return new Date();
  if (dateStr.includes('-')) {
    const parts = dateStr.trim().split('T')[0].split(' ')[0].split('-');
    if (parts.length === 3) {
      if (parts[0].length === 4) return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
      return new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
    }
  }
  if (dateStr.includes('/')) {
    const parts = dateStr.trim().split(' ')[0].split('/');
    if (parts.length === 3) {
      if (parts[0].length === 4) return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
      return new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
    }
  }
  const fallback = new Date(dateStr);
  return isNaN(fallback.getTime()) ? new Date() : fallback;
};

const formatDateToMonthRef = (date: Date): string => {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${mm}/${yyyy}`;
};

export const RECEIPT_DUPLICATE_WINDOW_MS = 48 * 60 * 60 * 1000; // 48 horas
const PROCESSED_RECEIPTS_STORAGE_KEY = 'bolao_processed_receipt_hashes';

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

const fallbackFastHash = (bytes: Uint8Array): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= b + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fnv_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${bytes.length}`;
};

export const computeBytesHash = async (bytes: Uint8Array): Promise<string> => {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await withTimeout(
        crypto.subtle.digest('SHA-256', copy.buffer),
        HASH_TIMEOUT_MS,
        'hash SHA-256'
      );
      return bytesToHex(new Uint8Array(digest));
    }
  } catch (err) {
    console.warn('[UploadHash] WebCrypto indisponível/timeout, usando fallback:', err);
  }
  return fallbackFastHash(bytes);
};

export const computeFileHash = async (file: File): Promise<string> => {
  const buffer = await withTimeout(file.arrayBuffer(), HASH_TIMEOUT_MS, `leitura de bytes (${file.name})`);
  return computeBytesHash(new Uint8Array(buffer));
};

export const computeBase64Hash = async (base64Str: string): Promise<string> => {
  const clean = base64Str.replace(/^data:[^;]+;base64,/, '').trim();
  const encoder = new TextEncoder();
  return computeBytesHash(encoder.encode(clean));
};

const readStoredProcessedReceipts = (): ProcessedReceiptRecord[] => {
  try {
    const raw = localStorage.getItem(PROCESSED_RECEIPTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const valid = parsed.filter(
      (item: any) =>
        item &&
        typeof item.hash === 'string' &&
        typeof item.processedAt === 'number' &&
        now - item.processedAt <= RECEIPT_DUPLICATE_WINDOW_MS
    );
    if (valid.length !== parsed.length) {
      localStorage.setItem(PROCESSED_RECEIPTS_STORAGE_KEY, JSON.stringify(valid));
    }
    return valid;
  } catch {
    return [];
  }
};

const writeStoredProcessedReceipts = (records: ProcessedReceiptRecord[]) => {
  try {
    const now = Date.now();
    const valid = records.filter((r) => now - r.processedAt <= RECEIPT_DUPLICATE_WINDOW_MS);
    localStorage.setItem(PROCESSED_RECEIPTS_STORAGE_KEY, JSON.stringify(valid.slice(-500)));
  } catch (err) {
    console.warn('[UploadHash] Erro ao persistir hashes locais:', err);
  }
};

const formatElapsedTimeBR = (elapsedMs: number): string => {
  const safeMs = Math.max(0, elapsedMs);
  const totalMinutes = Math.floor(safeMs / 60000);
  if (totalMinutes < 1) return 'agora mesmo';
  if (totalMinutes < 60) return `há ${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `há ${hours}h ${mins}min` : `há ${hours}h`;
};

const makeErrorInfo = (
  rawMsg: string,
  extra?: { status?: number; code?: string; isTimeout?: boolean; isNetworkError?: boolean }
): UploadErrorInfo => {
  const status = extra?.status;
  const message = formatUploadErrorMessage(rawMsg, status);
  return {
    message,
    status,
    code: extra?.code,
    isTimeout: extra?.isTimeout,
    isNetworkError: extra?.isNetworkError,
    retryable: isRetryableUploadError({
      message,
      status,
      code: extra?.code,
      isTimeout: extra?.isTimeout,
      isNetworkError: extra?.isNetworkError
    })
  };
};

const OCR_PROMPT = `Extraia com 100% de exatidão todas as dezenas e informações deste comprovante da Caixa (Lotofácil ou Mega-Sena) em JSON estrito:
{
  "success": true,
  "date": "YYYY-MM-DD",
  "contest": "número do concurso",
  "isTeimosinha": boolean,
  "teimosinhaCount": number,
  "games": [
    [dezenas_jogo_1],
    [dezenas_jogo_2]
  ]
}
REGRAS CRÍTICAS:
1. PRINTS DO APLICATIVO "LOTERIAS CAIXA":
   - A imagem pode ser um print do aplicativo oficial da Caixa (fundo roxo/violeta, tela 'Apostas da Compra').
   - Cada bloco de dezenas dentro de círculos sob o cabeçalho 'Seus números' ou 'Lotofácil' representa UM jogo independente.
   - Extraia TODOS os jogos visíveis na imagem como arrays separados dentro de "games" (se houver 2 jogos, retorne os 2; se houver 3, retorne os 3; etc.).
   - Concurso: capture o número após "Conc." (ex: "Conc. 3800" -> "3800").
   - Data: capture a data informada (ex: "08/10/2026" -> "2026-10-08").
   - Teimosinha: se contiver "12 Teimosinhas" ou similar, retorne isTeimosinha: true e teimosinhaCount: 12.
2. BILHETES FÍSICOS DA LOTÉRICA:
   - Extraia todas as dezenas assinaladas ou impressas de cada jogo (Jogo A, Jogo B, etc.).
3. Na Lotofácil, cada aposta tem 15 dezenas (entre 01 e 25), ordenadas crescentemente.
4. Na Mega-Sena, cada aposta tem no mínimo 6 dezenas (entre 01 e 60).
5. Retorne estritamente o JSON válido sem texto adicional.`;

const performClientSideOcr = async (
  base64Image: string,
  mimeType: string,
  apiKey: string
): Promise<any> => {
  const cleanBase64 = base64Image.replace(/^data:[^;]+;base64,/, '').trim();
  const safeMimeType = mimeType && mimeType.includes('/') ? mimeType : 'image/jpeg';
  const modelsToTry = ['gemini-helium', 'gemini-3.5-flash-lite'];
  let lastError: any = null;
  const details: string[] = [];

  for (const model of modelsToTry) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), OCR_CLIENT_TIMEOUT_MS);

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: OCR_PROMPT },
                {
                  inlineData: {
                    mimeType: safeMimeType,
                    data: cleanBase64
                  }
                }
              ]
            }
          ]
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        let apiMessage = '';
        let apiCode = '';
        try {
          const errJson = await response.json();
          apiMessage = errJson?.error?.message || errJson?.message || '';
          apiCode = errJson?.error?.status || '';
        } catch {
          try {
            apiMessage = (await response.text()).slice(0, 140);
          } catch {}
        }
        const err: any = new Error(
          `HTTP ${response.status} (${model})${apiMessage ? `: ${apiMessage}` : ''}`
        );
        err.status = response.status;
        err.code = apiCode || (response.status === 429 ? 'QUOTA_EXCEEDED' : undefined);
        details.push(err.message);
        lastError = err;

        // Erros de chave/permissão não devem ficar tentando outros modelos
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          throw err;
        }
        continue;
      }

      const result = await response.json();
      const text = result.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      const cleanJson = (jsonMatch ? jsonMatch[0] : text).replace(/```json|```/gi, '').trim();

      let parsed: any;
      try {
        parsed = JSON.parse(cleanJson);
      } catch (e: any) {
        const subMatch = cleanJson.match(/\{[\s\S]*\}/);
        if (subMatch) {
          parsed = JSON.parse(subMatch[0]);
        } else {
          throw new Error(`Resposta JSON inválida do modelo ${model}: ${e?.message || 'parse error'}`);
        }
      }

      if (parsed && Array.isArray(parsed.games) && parsed.games.length > 0) {
        console.log(`[Client OCR] Success with model: ${model}`);
        return parsed;
      }

      const emptyErr: any = new Error(`Modelo ${model} não encontrou dezenas legíveis na imagem.`);
      emptyErr.code = 'NO_NUMBERS';
      details.push(emptyErr.message);
      lastError = emptyErr;
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (err?.name === 'AbortError') {
        const timeoutErr: any = new Error(`Timeout (${Math.round(OCR_CLIENT_TIMEOUT_MS / 1000)}s) no OCR direto (${model})`);
        timeoutErr.status = 504;
        timeoutErr.code = 'TIMEOUT';
        timeoutErr.isTimeout = true;
        details.push(timeoutErr.message);
        lastError = timeoutErr;
      } else {
        const msg = err?.message || String(err);
        if (!details.includes(msg)) details.push(msg);
        lastError = err;
        if (err?.status === 401 || err?.status === 403) {
          throw err;
        }
      }
      console.warn(`[Client OCR] Modelo ${model} falhou:`, err?.message || err);
    }
  }

  const finalErr: any = new Error(details.length > 0 ? details.join(' | ') : (lastError?.message || 'Falha no OCR direto'));
  finalErr.status = lastError?.status;
  finalErr.code = lastError?.code;
  finalErr.isTimeout = lastError?.isTimeout;
  finalErr.isNetworkError = lastError?.message?.toLowerCase?.().includes('failed to fetch') || false;
  throw finalErr;
};

/**
 * Consulta o cache em memória pré-carregado para verificar se já existe um jogo
 * com o mesmo número de concurso e as mesmas dezenas cadastradas.
 */
export const checkGameDuplicateInFirestore = async (
  contestNum: number,
  numbersKey: string,
  gameNums: number[],
  inMemorySigs: Set<string>,
  dateStr?: string
): Promise<{ isDuplicate: boolean; reason?: string }> => {
  const normalizedKey = numbersKey || (Array.isArray(gameNums) ? [...gameNums].map(Number).sort((a, b) => a - b).join('-') : '');
  const sig = contestNum > 0
    ? `contest::${contestNum}::${normalizedKey}`
    : `date::${dateStr || ''}::${normalizedKey}`;

  if (inMemorySigs.has(sig)) {
    return {
      isDuplicate: true,
      reason: contestNum > 0 ? `Concurso #${contestNum}` : `Data ${dateStr}`
    };
  }

  return { isDuplicate: false };
};

const extractSignaturesAndRecentHashes = (
  docs: any[],
  now: number = Date.now()
): { signatures: Set<string>; recentHashes: ProcessedReceiptRecord[] } => {
  const signatures = new Set<string>();
  const recentHashesMap = new Map<string, ProcessedReceiptRecord>();

  docs.forEach((docSnap) => {
    const data: any = docSnap.data();
    let cNum = '';
    if (typeof data.contestNumber === 'number') {
      cNum = String(data.contestNumber);
    } else if (data.contest) {
      const match = String(data.contest).match(/\b(\d{3,5})\b/);
      cNum = match ? match[1] : '';
    }
    let dateStr = '';
    if (data.date) {
      if (typeof data.date.toDate === 'function') dateStr = data.date.toDate().toISOString().split('T')[0];
      else if (data.date instanceof Date) dateStr = data.date.toISOString().split('T')[0];
      else if (typeof data.date === 'string') dateStr = data.date.split('T')[0];
    }
    const numbers = Array.isArray(data.numbers) ? data.numbers.map((n: any) => Number(n)).sort((a, b) => a - b) : [];
    const numbersKey = numbers.join('-');
    if (numbersKey) {
      if (cNum) signatures.add(`contest::${cNum}::${numbersKey}`);
      else if (dateStr) signatures.add(`date::${dateStr}::${numbersKey}`);
    }

    if (typeof data.receiptHash === 'string' && data.receiptHash) {
      let processedAtMs = typeof data.processedAt === 'number' ? data.processedAt : 0;
      if (!processedAtMs && data.createdAt) {
        if (typeof data.createdAt.toMillis === 'function') processedAtMs = data.createdAt.toMillis();
        else if (typeof data.createdAt.toDate === 'function') processedAtMs = data.createdAt.toDate().getTime();
        else if (typeof data.createdAt.seconds === 'number') processedAtMs = data.createdAt.seconds * 1000;
      }

      if (processedAtMs > 0 && now - processedAtMs <= RECEIPT_DUPLICATE_WINDOW_MS) {
        const existing = recentHashesMap.get(data.receiptHash);
        if (!existing || processedAtMs > existing.processedAt) {
          recentHashesMap.set(data.receiptHash, {
            hash: data.receiptHash,
            compressedHash: typeof data.receiptCompressedHash === 'string' ? data.receiptCompressedHash : undefined,
            fileName: String(data.receiptFileName || data.contest || 'Comprovante'),
            fileTimestamp: typeof data.receiptTimestamp === 'number' ? data.receiptTimestamp : processedAtMs,
            processedAt: processedAtMs
          });
        }
      }
    }
  });

  return { signatures, recentHashes: Array.from(recentHashesMap.values()) };
};

export const getExistingSignatures = async (poolId?: string): Promise<Set<string>> => {
  if (isAIStudioPreview) {
    const sandboxGames = getPreviewSandboxGames().filter((g) => !poolId || g.poolId === poolId);
    return extractSignaturesAndRecentHashes(sandboxGames.map((g) => ({ data: () => g }))).signatures;
  }
  try {
    const q = poolId
      ? query(collection(db, 'games'), where('poolId', '==', poolId))
      : query(collection(db, 'games'), limit(10000));
    const snap = await withTimeout(getDocs(q), FIRESTORE_READ_TIMEOUT_MS, 'leitura de assinaturas');
    return extractSignaturesAndRecentHashes(snap.docs).signatures;
  } catch (err) {
    console.warn('Aviso: Não foi possível obter histórico de duplicatas prévio:', err);
    return new Set<string>();
  }
};

export const formatErrorMessage = (rawMsg: string, status?: number): string => {
  return formatUploadErrorMessage(rawMsg, status);
};

export function UploadProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [archivedCounts, setArchivedCounts] = useState({ success: 0, duplicate: 0 });
  const [runnerRunning, setRunnerRunning] = useState(false);
  const [currentRound, setCurrentRound] = useState(1);
  const [activeItemId, setActiveItemId] = useState<string | null>(null);

  const { addToast } = useToast();
  const { pools, setIsQuotaExceeded } = usePool();

  const queueRef = useRef<QueueItem[]>([]);
  const poolsRef = useRef(pools);
  poolsRef.current = pools;

  const processedReceiptsRef = useRef<Map<string, ProcessedReceiptRecord>>(new Map());
  const inFlightHashesRef = useRef<Set<string>>(new Set());
  const signaturesCacheRef = useRef<Map<string, Set<string>>>(new Map());
  const preparedImagesRef = useRef<Map<string, { base64: string; mimeType: string; fileHash: string; compressedHash: string; fileTimestamp: number }>>(new Map());
  const autoRemoveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const processedItemIdsRef = useRef<Set<string>>(new Set());

  const setQueueSynced = useCallback((updater: (prev: QueueItem[]) => QueueItem[]) => {
    setQueue(prev => {
      const next = updater(prev);
      queueRef.current = next;
      return next;
    });
  }, []);

  const updateItem = useCallback((id: string, updates: Partial<QueueItem>) => {
    setQueueSynced(prev => prev.map(item => item.id === id ? { ...item, ...updates } : item));
  }, [setQueueSynced]);

  const scheduleAutoRemove = useCallback((id: string, status: 'success' | 'duplicate') => {
    const prevTimer = autoRemoveTimersRef.current.get(id);
    if (prevTimer) clearTimeout(prevTimer);

    const timer = setTimeout(() => {
      autoRemoveTimersRef.current.delete(id);
      preparedImagesRef.current.delete(id);
      let removed = false;
      setQueueSynced(prev => {
        const exists = prev.some(q => q.id === id && (q.status === 'success' || q.status === 'duplicate'));
        if (!exists) return prev;
        removed = true;
        return prev.filter(q => q.id !== id);
      });
      if (removed) {
        setArchivedCounts(c => ({
          success: c.success + (status === 'success' ? 1 : 0),
          duplicate: c.duplicate + (status === 'duplicate' ? 1 : 0)
        }));
      }
    }, 800);

    autoRemoveTimersRef.current.set(id, timer);
  }, [setQueueSynced]);

  const syncProcessedStoreFromRecords = useCallback((incoming: ProcessedReceiptRecord[]) => {
    const now = Date.now();
    const map = processedReceiptsRef.current;

    for (const [key, rec] of map.entries()) {
      if (now - rec.processedAt > RECEIPT_DUPLICATE_WINDOW_MS) {
        map.delete(key);
      }
    }

    const stored = readStoredProcessedReceipts();
    const merged = [...stored, ...incoming];
    for (const rec of merged) {
      if (!rec || !rec.hash) continue;
      if (now - rec.processedAt > RECEIPT_DUPLICATE_WINDOW_MS) continue;
      const existing = map.get(rec.hash);
      if (!existing || rec.processedAt > existing.processedAt) {
        map.set(rec.hash, rec);
      }
      if (rec.compressedHash) {
        const existingComp = map.get(rec.compressedHash);
        if (!existingComp || rec.processedAt > existingComp.processedAt) {
          map.set(rec.compressedHash, rec);
        }
      }
    }
  }, []);

  const findDuplicateReceiptWithin48h = useCallback((hashes: string[]): ProcessedReceiptRecord | null => {
    const now = Date.now();
    syncProcessedStoreFromRecords([]);
    for (const h of hashes) {
      if (!h) continue;
      const rec = processedReceiptsRef.current.get(h);
      if (rec && now - rec.processedAt <= RECEIPT_DUPLICATE_WINDOW_MS) {
        return rec;
      }
    }
    return null;
  }, [syncProcessedStoreFromRecords]);

  const registerProcessedReceipt = useCallback((record: ProcessedReceiptRecord) => {
    syncProcessedStoreFromRecords([record]);
    const uniqueRecords = new Map<string, ProcessedReceiptRecord>();
    for (const rec of processedReceiptsRef.current.values()) {
      uniqueRecords.set(rec.hash, rec);
    }
    writeStoredProcessedReceipts(Array.from(uniqueRecords.values()));
  }, [syncProcessedStoreFromRecords]);

  const getGeminiApiKey = useCallback(async (): Promise<string> => {
    if (!isAIStudioPreview) {
      try {
        const docSnap = await withTimeout(
          getDoc(doc(db, 'system_config', 'gemini')),
          FIRESTORE_KEY_TIMEOUT_MS,
          'leitura da chave Gemini'
        );
        if (docSnap.exists() && docSnap.data()?.apiKey) {
          return String(docSnap.data().apiKey).trim();
        }
      } catch (e) {
        console.warn('[UploadQueue] Não foi possível ler chave Gemini do Firestore:', e);
      }
    }
    return String(import.meta.env.VITE_GEMINI_API_KEY || '').trim();
  }, []);

  const loadBatchSignaturesAndHashes = useCallback(async (poolId?: string, forceRefresh = false): Promise<Set<string>> => {
    const cacheKey = poolId || '__all__';
    if (!forceRefresh && signaturesCacheRef.current.has(cacheKey)) {
      syncProcessedStoreFromRecords([]);
      return signaturesCacheRef.current.get(cacheKey)!;
    }

    if (isAIStudioPreview) {
      const sandboxGames = getPreviewSandboxGames().filter((g) => !poolId || g.poolId === poolId);
      const { signatures, recentHashes } = extractSignaturesAndRecentHashes(
        sandboxGames.map((g) => ({ data: () => g }))
      );
      syncProcessedStoreFromRecords(recentHashes);
      signaturesCacheRef.current.set(cacheKey, signatures);
      return signatures;
    }

    try {
      const q = poolId
        ? query(collection(db, 'games'), where('poolId', '==', poolId))
        : query(collection(db, 'games'), limit(10000));
      const snap = await withTimeout(getDocs(q), FIRESTORE_READ_TIMEOUT_MS, 'consulta de jogos existentes');
      const { signatures, recentHashes } = extractSignaturesAndRecentHashes(snap.docs);
      syncProcessedStoreFromRecords(recentHashes);
      signaturesCacheRef.current.set(cacheKey, signatures);
      return signatures;
    } catch (err) {
      console.warn('[UploadQueue] Aviso: Não foi possível carregar contexto de duplicidades do banco:', err);
      syncProcessedStoreFromRecords([]);
      const empty = signaturesCacheRef.current.get(cacheKey) ?? new Set<string>();
      signaturesCacheRef.current.set(cacheKey, empty);
      return empty;
    }
  }, [syncProcessedStoreFromRecords]);

  const processSingleAttempt = useCallback(async (
    itemId: string,
    attempt: number,
    maxAttempts: number
  ): Promise<ItemProcessOutcome> => {
    const item = queueRef.current.find(q => q.id === itemId);
    if (!item) {
      return { outcome: 'error', error: makeErrorInfo('Item removido da fila', { code: 'INVALID_FILE' }) };
    }
    if (processedItemIdsRef.current.has(itemId) || item.status === 'success' || item.status === 'duplicate') {
      return { outcome: item.status === 'duplicate' ? 'duplicate' : 'success' };
    }

    const options = item.options || {};
    const { poolId, contest, gameDate, monthRef, isTeimosinha, teimosinhaCount } = options;
    const startTime = Date.now();
    const currentPool = poolsRef.current.find(p => p.id === poolId);
    const isMegaSena = currentPool?.lotteryType === 'megasena';
    const prices = isMegaSena ? MEGASENA_PRICES : LOTOFACIL_PRICES;
    const reservedHashes: string[] = [];
    const attemptLabel = `tentativa ${attempt}/${maxAttempts}`;

    try {
      const existingSigs = await loadBatchSignaturesAndHashes(poolId);

      // Reutiliza imagem já comprimida em retentativas para economizar CPU/memória no APK
      let prepared = preparedImagesRef.current.get(itemId);
      if (!prepared) {
        updateItem(itemId, {
          status: 'compressing',
          progress: 15,
          attempts: attempt,
          maxAttempts,
          errorDetail: undefined,
          errorStatus: undefined,
          message: `Verificando arquivo (${attemptLabel})...`
        });

        const fileTimestamp = item.file?.lastModified || Date.now();
        let fileHash = '';
        if (item.file) {
          try {
            fileHash = await computeFileHash(item.file);
          } catch (hashErr) {
            console.warn('[UploadHash] Falha ao calcular hash do arquivo original:', hashErr);
          }
        }

        if (fileHash) {
          const isInFlight = inFlightHashesRef.current.has(fileHash);
          const recentDuplicate = findDuplicateReceiptWithin48h([fileHash]);
          if (isInFlight || recentDuplicate) {
            const elapsedText = recentDuplicate ? formatElapsedTimeBR(Date.now() - recentDuplicate.processedAt) : 'agora mesmo';
            const dupMsg = `Arquivo já processado ${elapsedText} (últimas 48h)`;
            addToast(`⚠️ Comprovante duplicado (${item.name}): este arquivo já foi processado ${elapsedText}.`, 'warning');
            processedItemIdsRef.current.add(itemId);
            updateItem(itemId, {
              status: 'duplicate',
              progress: 100,
              message: dupMsg,
              durationMs: Date.now() - startTime,
              isReceiptHashDuplicate: true,
              attempts: attempt,
              maxAttempts
            });
            scheduleAutoRemove(itemId, 'duplicate');
            return { outcome: 'duplicate' };
          }
          inFlightHashesRef.current.add(fileHash);
          reservedHashes.push(fileHash);
        }

        updateItem(itemId, {
          status: 'compressing',
          progress: 28,
          message: `Comprimindo imagem (${attemptLabel})...`
        });

        let base64Data = '';
        let mimeType = item.file?.type || 'image/jpeg';

        if (item.file && isAnyImageFile(item.file)) {
          try {
            base64Data = await compressImage(item.file, 1024, 0.6, 15000);
            mimeType = 'image/jpeg';
          } catch (compressErr: any) {
            console.warn('[UploadQueue] Falha na compressão local, tentando leitura/normalização:', compressErr?.message || compressErr);
            const rawDataUrl = await readFileAsDataUrl(item.file, 12000);
            const inferred = inferImageMimeType(item.file);
            const normRes = await safeFetchJson<{ success: boolean; dataUrl?: string; mimeType?: string }>(
              getApiUrl('/api/lotofacil/normalize-image'),
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  imageBase64: rawDataUrl,
                  fileName: item.file.name,
                  mimeType: inferred
                })
              },
              15000
            );
            if (normRes.success && normRes.data?.dataUrl) {
              base64Data = normRes.data.dataUrl;
              mimeType = normRes.data.mimeType || 'image/jpeg';
            } else {
              base64Data = rawDataUrl;
              mimeType = inferred;
            }
          }
        } else if (item.file) {
          base64Data = await readFileAsDataUrl(item.file, 12000);
          mimeType = isPdfFile(item.file) ? 'application/pdf' : (item.file.type || 'application/octet-stream');
        }

        if (!base64Data) {
          throw Object.assign(new Error('Falha ao ler/comprimir o conteúdo do arquivo.'), { code: 'INVALID_FILE' });
        }

        const compressedHash = await computeBase64Hash(base64Data);
        if (compressedHash) {
          const compInFlight = !reservedHashes.includes(compressedHash) && inFlightHashesRef.current.has(compressedHash);
          const recentCompDuplicate = findDuplicateReceiptWithin48h([compressedHash]);
          if (compInFlight || recentCompDuplicate) {
            const elapsedText = recentCompDuplicate ? formatElapsedTimeBR(Date.now() - recentCompDuplicate.processedAt) : 'agora mesmo';
            const dupMsg = `Arquivo já processado ${elapsedText} (últimas 48h)`;
            addToast(`⚠️ Comprovante duplicado (${item.name}): este arquivo já foi processado ${elapsedText}.`, 'warning');
            processedItemIdsRef.current.add(itemId);
            updateItem(itemId, {
              status: 'duplicate',
              progress: 100,
              message: dupMsg,
              durationMs: Date.now() - startTime,
              isReceiptHashDuplicate: true,
              attempts: attempt,
              maxAttempts
            });
            scheduleAutoRemove(itemId, 'duplicate');
            return { outcome: 'duplicate' };
          }
          if (!reservedHashes.includes(compressedHash)) {
            inFlightHashesRef.current.add(compressedHash);
            reservedHashes.push(compressedHash);
          }
        }

        const dataSize = getBase64Size(base64Data);
        if (dataSize > 1000000) {
          throw Object.assign(
            new Error(`Arquivo muito grande após compressão (${Math.round(dataSize / 1024)}KB; limite 1MB).`),
            { code: 'INVALID_FILE' }
          );
        }

        prepared = {
          base64: base64Data,
          mimeType,
          fileHash,
          compressedHash,
          fileTimestamp
        };
        preparedImagesRef.current.set(itemId, prepared);
      } else {
        if (prepared.fileHash && !reservedHashes.includes(prepared.fileHash)) {
          inFlightHashesRef.current.add(prepared.fileHash);
          reservedHashes.push(prepared.fileHash);
        }
        if (prepared.compressedHash && !reservedHashes.includes(prepared.compressedHash)) {
          inFlightHashesRef.current.add(prepared.compressedHash);
          reservedHashes.push(prepared.compressedHash);
        }
      }

      const compressed = { base64: prepared.base64, mimeType: prepared.mimeType };
      const effectiveReceiptHash = prepared.fileHash || prepared.compressedHash;

      updateItem(itemId, {
        status: 'ocr',
        progress: 45,
        message: `Analisando bilhete (${attemptLabel})...`
      });

      let fetchRes: any = null;
      let ocrSucceeded = false;
      let clientError: UploadErrorInfo | null = null;
      let serverError: UploadErrorInfo | null = null;

      // 1) Tenta OCR direto pelo cliente se houver chave Gemini configurada
      const apiKey = await getGeminiApiKey();
      if (apiKey) {
        try {
          updateItem(itemId, {
            status: 'ocr',
            progress: 55,
            message: `Analisando via Gemini direto (${attemptLabel})...`
          });
          const ocrResult = await performClientSideOcr(compressed.base64, compressed.mimeType, apiKey);
          if (ocrResult && Array.isArray(ocrResult.games) && ocrResult.games.length > 0) {
            fetchRes = { success: true, data: { success: true, ...ocrResult } };
            ocrSucceeded = true;
          }
        } catch (err: any) {
          clientError = makeErrorInfo(err?.message || 'Erro no OCR direto', {
            status: err?.status,
            code: err?.code,
            isTimeout: err?.isTimeout,
            isNetworkError: err?.isNetworkError
          });
          console.warn(`[UploadQueue] Falha no OCR direto (${attemptLabel}):`, clientError.message);
        }
      }

      // 2) Fallback para o backend (1 chamada por tentativa — o runner controla backoff/limite!)
      if (!ocrSucceeded) {
        const apiUrl = getApiUrl('/api/lotofacil/ocr-receipt');
        updateItem(itemId, {
          status: 'ocr',
          progress: 65,
          message: `Enviando ao servidor (${attemptLabel})...`
        });
        fetchRes = await safeFetchJson<any>(
          apiUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ images: [compressed] })
          },
          OCR_SERVER_TIMEOUT_MS
        );

        if (
          fetchRes.success &&
          fetchRes.data?.success &&
          Array.isArray(fetchRes.data?.games) &&
          fetchRes.data.games.length > 0
        ) {
          ocrSucceeded = true;
        } else {
          const rawServerMsg = fetchRes?.data?.message || fetchRes?.message || 'Servidor não retornou dezenas válidas.';
          const serverCode = fetchRes?.data?.code || (fetchRes?.isTimeout ? 'TIMEOUT' : undefined);
          serverError = makeErrorInfo(rawServerMsg, {
            status: fetchRes?.status || fetchRes?.data?.status,
            code: serverCode,
            isTimeout: fetchRes?.isTimeout,
            isNetworkError: fetchRes?.isNetworkError
          });
        }
      }

      if (!ocrSucceeded) {
        const combinedMessage = clientError && serverError
          ? `Direto: ${clientError.message} | Servidor: ${serverError.message}`
          : (serverError?.message || clientError?.message || 'Nenhuma dezena válida encontrada no comprovante.');

        const chosenStatus = serverError?.status ?? clientError?.status;
        const chosenCode = serverError?.code ?? clientError?.code;
        const isTimeout = Boolean(serverError?.isTimeout || clientError?.isTimeout);
        const isNetworkError = Boolean(serverError?.isNetworkError || clientError?.isNetworkError);
        const retryable = Boolean(
          (serverError ? serverError.retryable : false) ||
          (clientError ? clientError.retryable : false)
        );

        const errorInfo: UploadErrorInfo = {
          message: formatUploadErrorMessage(combinedMessage),
          status: chosenStatus,
          code: chosenCode,
          isTimeout,
          isNetworkError,
          retryable
        };

        void logSystemError('API', new Error(errorInfo.message), `OCR do Bilhete (${item.name}, ${attemptLabel})`);
        return { outcome: 'error', error: errorInfo };
      }

      const data = fetchRes.data;
      updateItem(itemId, { status: 'saving', progress: 80, message: 'Salvando apostas...' });

      let parsedDate = data.date ? parseDateSafely(data.date) : parseDateSafely(gameDate);
      const contestStr = data.contest ? String(data.contest).trim() : (contest || '').trim();
      const startContestNum = parseInt(contestStr, 10) || 0;

      const currentCalendarYear = new Date().getFullYear();
      if (!data.date && monthRef && typeof monthRef === 'string' && monthRef.includes('/')) {
        const [mPart, yPart] = monthRef.split('/').map(Number);
        const normY = yPart > 0 && yPart < 100 ? 2000 + yPart : yPart;
        if (normY >= 2000 && normY < currentCalendarYear && parsedDate.getFullYear() === currentCalendarYear) {
          parsedDate = new Date(normY, (mPart >= 1 && mPart <= 12 ? mPart : 1) - 1, Math.min(parsedDate.getDate(), 28), 12, 0, 0);
        }
      }

      const currentMonth = (data.date || parsedDate.getFullYear() < currentCalendarYear)
        ? formatDateToMonthRef(parsedDate)
        : (monthRef || formatDateToMonthRef(parsedDate));

      const extractNumbersArray = (g: any): any[] => {
        if (Array.isArray(g)) return g;
        if (g && typeof g === 'object') {
          if (Array.isArray(g.numbers)) return g.numbers;
          if (Array.isArray(g.dezenas)) return g.dezenas;
          if (Array.isArray(g.game)) return g.game;
          if (Array.isArray(g.jogo)) return g.jogo;
          for (const key of Object.keys(g)) {
            if (Array.isArray(g[key]) && g[key].length >= 5) return g[key];
          }
        }
        return [];
      };

      const rawGames = (Array.isArray(data.games) ? data.games : [])
        .map(extractNumbersArray)
        .map((g: any[]) =>
          g
            .map((n: any) => Number(n))
            .filter((n: number) => !isNaN(n) && (isMegaSena ? (n >= 1 && n <= 60) : (n >= 1 && n <= 25)))
            .filter((val, idx, arr) => arr.indexOf(val) === idx)
            .sort((a: number, b: number) => a - b)
        );

      const validGames = rawGames.filter((g: number[]) => isMegaSena ? (g.length >= 6) : (g.length >= 10));
      if (!validGames.length) {
        return {
          outcome: 'error',
          error: makeErrorInfo('Nenhuma dezena válida foi reconhecida neste comprovante.', { code: 'NO_NUMBERS' })
        };
      }

      let savedCount = 0;
      let duplicateCount = 0;
      let batch = writeBatch(db);
      let batchCount = 0;
      const previewGamesPayloads: any[] = [];
      const newSigsToAdd: string[] = [];

      const isTeim = typeof data.isTeimosinha === 'boolean'
        ? data.isTeimosinha
        : (isTeimosinha === true || isTeimosinha === 'true' || Number(isTeimosinha) === 1);

      const teimCount = typeof data.isTeimosinha === 'boolean'
        ? (data.isTeimosinha ? (Number(data.teimosinhaCount) || 1) : 1)
        : (teimosinhaCount && Number(teimosinhaCount) > 0 ? Number(teimosinhaCount) : 1);

      for (let i = 0; i < validGames.length; i++) {
        const gameNums = validGames[i];
        const numbersKey = gameNums.join('-');
        const unitTotal = prices[gameNums.length] || (isMegaSena ? 5.0 : 3.5);
        const gameLabel = validGames.length > 1 ? ` (Jogo ${i + 1})` : '';

        if (isTeim && startContestNum > 0) {
          let startDate = new Date(parsedDate);
          if (isNaN(startDate.getTime())) startDate = new Date();
          const sequence = getValidDrawSequence(startDate, teimCount, isMegaSena ? 'megasena' : 'lotofacil');

          for (let k = 0; k < sequence.length; k++) {
            const seqItem = sequence[k];
            const currentContestNum = startContestNum + k;
            const dateStr = formatDateToYYYYMMDD(seqItem.date);
            const dupCheck = await checkGameDuplicateInFirestore(currentContestNum, numbersKey, gameNums, existingSigs, dateStr);

            if (dupCheck.isDuplicate) {
              duplicateCount++;
            } else {
              const sig = `contest::${currentContestNum}::${numbersKey}`;
              const payload = {
                poolId,
                numbers: gameNums,
                numbersKey,
                contest: `Concurso #${currentContestNum}${gameLabel} (Teimosinha ${k + 1}/${teimCount})`,
                contestNumber: currentContestNum,
                month: formatDateToMonthRef(seqItem.date),
                cost: unitTotal,
                date: Timestamp.fromDate(seqItem.date),
                receiptURL: compressed.base64,
                receiptHash: effectiveReceiptHash,
                receiptCompressedHash: prepared.compressedHash,
                receiptFileName: item.name,
                receiptTimestamp: prepared.fileTimestamp,
                processedAt: Date.now(),
                createdAt: serverTimestamp(),
              };

              if (isAIStudioPreview) {
                previewGamesPayloads.push(payload);
              } else {
                const newGameRef = doc(collection(db, 'games'));
                batch.set(newGameRef, payload);
                batchCount++;
                if (batchCount >= 450) {
                  await withTimeout(batch.commit(), FIRESTORE_WRITE_TIMEOUT_MS, 'gravação de apostas no Firestore');
                  batch = writeBatch(db);
                  batchCount = 0;
                }
              }

              savedCount++;
              existingSigs.add(sig);
              newSigsToAdd.push(sig);
            }
          }
        } else {
          const contestLabel = startContestNum > 0 ? `Concurso #${startContestNum}${gameLabel}` : `Concurso Futuro${gameLabel}`;
          const nextDraw = getNextDrawDate(parsedDate, isMegaSena ? 'megasena' : 'lotofacil');
          const dateStr = formatDateToYYYYMMDD(nextDraw.date);
          const dupCheck = await checkGameDuplicateInFirestore(startContestNum, numbersKey, gameNums, existingSigs, dateStr);

          if (dupCheck.isDuplicate) {
            duplicateCount++;
          } else {
            const sig = startContestNum > 0 ? `contest::${startContestNum}::${numbersKey}` : `date::${dateStr}::${numbersKey}`;
            const payload = {
              poolId,
              numbers: gameNums,
              numbersKey,
              contest: contestLabel,
              contestNumber: startContestNum > 0 ? startContestNum : null,
              month: currentMonth,
              cost: isTeim ? unitTotal * teimCount : unitTotal,
              date: Timestamp.fromDate(parsedDate),
              receiptURL: compressed.base64,
              receiptHash: effectiveReceiptHash,
              receiptCompressedHash: prepared.compressedHash,
              receiptFileName: item.name,
              receiptTimestamp: prepared.fileTimestamp,
              processedAt: Date.now(),
              createdAt: serverTimestamp(),
            };

            if (isAIStudioPreview) {
              previewGamesPayloads.push(payload);
            } else {
              const newGameRef = doc(collection(db, 'games'));
              batch.set(newGameRef, payload);
              batchCount++;
              if (batchCount >= 450) {
                await withTimeout(batch.commit(), FIRESTORE_WRITE_TIMEOUT_MS, 'gravação de apostas no Firestore');
                batch = writeBatch(db);
                batchCount = 0;
              }
            }

            savedCount++;
            existingSigs.add(sig);
            newSigsToAdd.push(sig);
          }
        }
      }

      if (isAIStudioPreview) {
        if (previewGamesPayloads.length > 0) {
          addPreviewSandboxGames(previewGamesPayloads);
        }
      } else if (batchCount > 0) {
        await withTimeout(batch.commit(), FIRESTORE_WRITE_TIMEOUT_MS, 'gravação de apostas no Firestore');
      }

      // Garante que as assinaturas salvas também reflitam no cache deste pool
      const cacheKey = poolId || '__all__';
      const cachedSet = signaturesCacheRef.current.get(cacheKey);
      if (cachedSet) {
        newSigsToAdd.forEach(s => cachedSet.add(s));
      }

      registerProcessedReceipt({
        hash: effectiveReceiptHash,
        compressedHash: prepared.compressedHash,
        fileName: item.name,
        fileTimestamp: prepared.fileTimestamp,
        processedAt: Date.now()
      });

      let hitsSummary = '';
      if (!isAIStudioPreview) {
        try {
          const resultsCol = isMegaSena ? 'megasena_results' : 'lotofacil_results';
          const qResults = query(collection(db, resultsCol), orderBy('contest', 'desc'), limit(1));
          const resSnap = await withTimeout(getDocs(qResults), 8000, 'consulta do último resultado');
          if (!resSnap.empty) {
            const official = resSnap.docs[0].data();
            const drawn = Array.isArray(official.numbers) ? official.numbers.map(Number) : [];
            if (drawn.length > 0) {
              const firstGameHits = validGames[0].filter((n: number) => drawn.includes(n)).length;
              hitsSummary = validGames.length === 1
                ? ` (${firstGameHits} acertos no Concurso ${official.contest})`
                : ` (${validGames.length} jogos conferidos)`;
            }
          }
        } catch (e) {
          console.warn('[UploadQueue] Could not fetch results for immediate comparison:', e);
        }
      }

      let finalMessage = '';
      if (savedCount > 0 && duplicateCount > 0) {
        finalMessage = `${savedCount} aposta(s) salva(s) (${duplicateCount} duplicada(s) ignorada(s))${hitsSummary}`;
        addToast(`ℹ️ ${item.name}: ${savedCount} aposta(s) salva(s) e ${duplicateCount} já cadastrada(s) ignorada(s).`, 'info');
      } else if (savedCount > 0) {
        finalMessage = `${savedCount} aposta(s) salva(s)${hitsSummary}`;
        addToast(`✅ ${item.name}: ${savedCount} aposta(s) salva(s) com sucesso!`, 'success');
      } else {
        const contestInfo = startContestNum > 0 ? ` no Concurso #${startContestNum}` : '';
        finalMessage = `Já cadastrado${contestInfo}`;
        addToast(`⚠️ ${item.name}: Jogo já cadastrado${contestInfo}. Duplicidade evitada!`, 'info');
      }

      const finalStatus: 'success' | 'duplicate' = savedCount > 0 ? 'success' : 'duplicate';
      processedItemIdsRef.current.add(itemId);
      updateItem(itemId, {
        status: finalStatus,
        progress: 100,
        message: finalMessage,
        durationMs: Date.now() - startTime,
        attempts: attempt,
        maxAttempts,
        errorDetail: undefined,
        errorStatus: undefined,
        retryable: false
      });

      scheduleAutoRemove(itemId, finalStatus);
      return { outcome: finalStatus };
    } catch (err: any) {
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      const errorInfo = makeErrorInfo(err?.message || 'Falha inesperada no processamento', {
        status: err?.status,
        code: err?.code,
        isTimeout: Boolean(err?.isTimeout || err?.name === 'UploadTimeoutError' || err?.name === 'AbortError'),
        isNetworkError: Boolean(err?.isNetworkError || String(err?.message || '').toLowerCase().includes('failed to fetch'))
      });
      void logSystemError('Camera', err, `Upload/OCR do Bilhete (${item.name}, ${attemptLabel})`);
      return { outcome: 'error', error: errorInfo };
    } finally {
      for (const h of reservedHashes) {
        inFlightHashesRef.current.delete(h);
      }
    }
  }, [
    addToast,
    findDuplicateReceiptWithin48h,
    getGeminiApiKey,
    loadBatchSignaturesAndHashes,
    registerProcessedReceipt,
    scheduleAutoRemove,
    setIsQuotaExceeded,
    updateItem
  ]);

  const processSingleAttemptRef = useRef(processSingleAttempt);
  processSingleAttemptRef.current = processSingleAttempt;

  const runnerRef = useRef<ReturnType<typeof createSequentialQueueRunner> | null>(null);
  if (!runnerRef.current) {
    runnerRef.current = createSequentialQueueRunner({
      maxAttempts: MAX_UPLOAD_ATTEMPTS,
      baseBackoffMs: 1500,
      maxBackoffMs: 6000,
      itemTimeoutMs: ITEM_HARD_TIMEOUT_MS,
      isAlreadyCompleted: (id) => processedItemIdsRef.current.has(id),
      onRunningChange: (running) => {
        setRunnerRunning(running);
        if (!running) {
          setActiveItemId(null);
          setCurrentRound(1);
        }
      },
      onAttemptStart: (id, attempt, maxAttempts) => {
        setActiveItemId(id);
        setCurrentRound(attempt);
        updateItem(id, {
          attempts: attempt,
          maxAttempts,
          status: 'compressing',
          progress: 12,
          message: attempt > 1 ? `Retentando (${attempt}/${maxAttempts})...` : 'Iniciando processamento...'
        });
      },
      onRetryScheduled: (id, nextAttempt, maxAttempts, delayMs, error) => {
        const secs = Math.max(1, Math.round(delayMs / 1000));
        updateItem(id, {
          status: 'pending',
          progress: 10,
          attempts: nextAttempt - 1,
          maxAttempts,
          errorDetail: error.message,
          errorStatus: error.status,
          retryable: true,
          message: `Falha temporária (${error.message.slice(0, 70)}). Tentativa ${nextAttempt}/${maxAttempts} em ${secs}s...`
        });
      },
      onItemFinalized: (id, result, attemptsUsed) => {
        if (result.outcome === 'error') {
          const errMsg = result.error.message;
          updateItem(id, {
            status: 'error',
            progress: 100,
            attempts: attemptsUsed,
            maxAttempts: MAX_UPLOAD_ATTEMPTS,
            errorDetail: errMsg,
            errorStatus: result.error.status,
            retryable: result.error.retryable,
            message: errMsg
          });
          if (result.error.status === 429 || errMsg.toLowerCase().includes('quota') || errMsg.toLowerCase().includes('rate limit')) {
            addToast(
              'Limite de requisições da IA (Gemini) atingido. Aguarde alguns instantes e clique em "Tentar novamente".',
              'warning'
            );
          }
        }
      },
      processItem: (id, attempt, maxAttempts) => processSingleAttemptRef.current(id, attempt, maxAttempts)
    });
  }

  const addToQueue = useCallback(async (files: File[], options: any) => {
    if (!files || files.length === 0) return;

    const now = Date.now();
    const newItems: QueueItem[] = files.map((file, idx) => ({
      id: `up_${now}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      name: file.name,
      status: 'pending',
      progress: 0,
      message: 'Aguardando na fila (1 por vez)...',
      attempts: 0,
      maxAttempts: MAX_UPLOAD_ATTEMPTS,
      options
    }));

    // Se a fila anterior já encerrou e não sobraram itens, zera os arquivados para iniciar um lote limpo
    if (!runnerRef.current?.isRunning() && queueRef.current.length === 0) {
      setArchivedCounts({ success: 0, duplicate: 0 });
    }

    setQueueSynced(prev => [...prev, ...newItems]);

    await runnerRef.current?.enqueue(newItems.map(i => i.id), false);
  }, [setQueueSynced]);

  const retryFailed = useCallback(async () => {
    const failedIds = queueRef.current
      .filter(item => item.status === 'error' && !processedItemIdsRef.current.has(item.id))
      .map(item => item.id);
    if (failedIds.length === 0) return;

    const retrySet = new Set(failedIds);
    setQueueSynced(prev =>
      prev.map(item =>
        retrySet.has(item.id)
          ? {
              ...item,
              status: 'pending',
              progress: 0,
              attempts: 0,
              errorDetail: undefined,
              errorStatus: undefined,
              message: 'Aguardando nova tentativa...'
            }
          : item
      )
    );

    await runnerRef.current?.enqueue(failedIds, true);
  }, [setQueueSynced]);

  const retryItem = useCallback(async (id: string) => {
    const target = queueRef.current.find(item => item.id === id);
    if (!target || target.status !== 'error' || processedItemIdsRef.current.has(id)) return;

    updateItem(id, {
      status: 'pending',
      progress: 0,
      attempts: 0,
      errorDetail: undefined,
      errorStatus: undefined,
      message: 'Aguardando nova tentativa...'
    });

    await runnerRef.current?.enqueue([id], true);
  }, [updateItem]);

  const clearCompleted = useCallback(() => {
    setQueueSynced(prev => {
      const kept = prev.filter(item =>
        item.status === 'pending' ||
        item.status === 'compressing' ||
        item.status === 'ocr' ||
        item.status === 'saving' ||
        item.status === 'error'
      );
      if (kept.length === 0 && !runnerRef.current?.isRunning()) {
        setArchivedCounts({ success: 0, duplicate: 0 });
        runnerRef.current?.clearState();
      }
      return kept;
    });
  }, [setQueueSynced]);

  const removeItem = useCallback((id: string) => {
    const timer = autoRemoveTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      autoRemoveTimersRef.current.delete(id);
    }
    preparedImagesRef.current.delete(id);
    runnerRef.current?.forget(id);

    setQueueSynced(prev => {
      const next = prev.filter(item => item.id !== id);
      if (next.length === 0 && !runnerRef.current?.isRunning()) {
        setArchivedCounts({ success: 0, duplicate: 0 });
      }
      return next;
    });
  }, [setQueueSynced]);

  const batchStats = useMemo<BatchStats>(() => {
    const counts = computeQueueCounters(queue, archivedCounts.success, archivedCounts.duplicate);
    return {
      total: counts.total,
      success: counts.success,
      duplicate: counts.duplicate,
      error: counts.error,
      completed: counts.completed,
      remaining: counts.remaining,
      round: currentRound,
      maxRounds: MAX_UPLOAD_ATTEMPTS,
      activeItemId
    };
  }, [queue, archivedCounts, currentRound, activeItemId]);

  const isProcessing = runnerRunning;

  return (
    <UploadContext.Provider value={{ queue, batchStats, addToQueue, clearCompleted, retryFailed, retryItem, removeItem, isProcessing }}>
      {children}
    </UploadContext.Provider>
  );
}

export function useUpload() {
  const context = useContext(UploadContext);
  if (context === undefined) throw new Error('useUpload must be used within an UploadProvider');
  return context;
}
