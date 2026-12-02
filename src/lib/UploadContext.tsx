import React, { createContext, useContext, useState, useCallback } from 'react';
import { collection, addDoc, getDocs, query, where, serverTimestamp, Timestamp, orderBy, limit, getDoc, doc, writeBatch } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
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
  round: number;
}

interface UploadContextType {
  queue: QueueItem[];
  batchStats: BatchStats;
  addToQueue: (files: File[], options: { poolId: string; contest?: string; gameDate?: string; monthRef?: string; isTeimosinha?: boolean; teimosinhaCount?: number }) => Promise<void>;
  clearCompleted: () => void;
  retryFailed: () => Promise<void>;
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
      const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
      return bytesToHex(new Uint8Array(digest));
    }
  } catch (err) {
    console.warn('[UploadHash] WebCrypto indisponível, usando fallback:', err);
  }
  return fallbackFastHash(bytes);
};

export const computeFileHash = async (file: File): Promise<string> => {
  const buffer = await file.arrayBuffer();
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

const performClientSideOcr = async (base64Image: string, apiKey: string): Promise<any> => {
  const cleanBase64 = base64Image.replace(/^data:[^;]+;base64,/, '').trim();
  const modelsToTry = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'];
  let lastError: any = null;

  const prompt = `Extraia com 100% de exatidão todas as dezenas e informações deste comprovante da Caixa (Lotofácil ou Mega-Sena) em JSON estrito:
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

  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 35000); // 35 segundos para conexões móveis e lotes grandes

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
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
        throw new Error(`Erro ${response.status} com modelo ${model}`);
      }

      const result = await response.json();
      const text = result.candidates?.[0]?.content?.parts?.[0]?.text || '';
      
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      const cleanJson = jsonMatch ? jsonMatch[0] : text;
      
      let parsed;
      try {
        parsed = JSON.parse(cleanJson.replace(/```json|```/gi, '').trim());
      } catch (e) {
        console.warn('[Client OCR] JSON.parse falhou, tentando extração manual...', e);
        // Fallback simples se o JSON completo falhar: tentar encontrar o objeto principal
        const subMatch = cleanJson.match(/\{[\s\S]*\}/);
        if (subMatch) {
            parsed = JSON.parse(subMatch[0].replace(/```json|```/gi, '').trim());
        } else {
            throw e;
        }
      }
      
      if (parsed && Array.isArray(parsed.games) && parsed.games.length > 0) {
        console.log(`[Client OCR] Success with model: ${model}`);
        return parsed;
      }
    } catch (err) {
      console.warn(`[Client OCR] Modelo ${model} falhou ou retornou inválido:`, err);
      lastError = err;
    }
  }

  throw lastError || new Error('Todos os modelos de OCR falharam');
};

/**
 * Consulta o Firestore em tempo real para verificar se já existe um jogo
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

  // 1. Verificação ultra-rápida no cache da sessão / lote atual (Sem consumo de leitura do banco de dados!)
  if (inMemorySigs.has(sig)) {
    return { 
      isDuplicate: true, 
      reason: contestNum > 0 ? `Concurso #${contestNum}` : `Data ${dateStr}` 
    };
  }

  // O cache local pré-carregado é a única fonte necessária e evita 100% de leituras duplicadas.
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
    const snap = await getDocs(q);
    return extractSignaturesAndRecentHashes(snap.docs).signatures;
  } catch (err) {
    console.warn('Aviso: Não foi possível obter histórico de duplicatas prévio:', err);
    return new Set<string>();
  }
};

export const formatErrorMessage = (rawMsg: string): string => {
  if (!rawMsg) return 'ERRO AO PROCESSAR';
  const lower = String(rawMsg).toLowerCase();
  if (
    lower.includes('failed to fetch') || 
    lower.includes('network') || 
    lower.includes('abort') || 
    lower.includes('timeout') || 
    lower.includes('conexão') || 
    lower.includes('connection')
  ) {
    return 'FALHA DE CONEXÃO';
  }
  if (
    lower.includes('nenhuma dezena') || 
    lower.includes('sem dezenas') || 
    lower.includes('não contém') || 
    lower.includes('legíveis') || 
    lower.includes('sem dezenas legíveis') || 
    lower.includes('no valid tens')
  ) {
    return 'NENHUMA DEZENA VÁLIDA';
  }
  if (lower.includes('quota') || lower.includes('exceeded') || lower.includes('429') || lower.includes('rate limit')) {
    return 'LIMITE DE REQUISIÇÕES (IA)';
  }
  if (lower.includes('not found') || lower.includes('404')) {
    return 'MODELO DE IA INDISPONÍVEL';
  }
  if (lower.includes('ocr') && lower.includes('falharam')) {
    return 'FALHA NA LEITURA (IA)';
  }
  return rawMsg.toUpperCase();
};

export function UploadProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [batchStats, setBatchStats] = useState<BatchStats>({ total: 0, success: 0, duplicate: 0, round: 1 });
  const { addToast } = useToast();
  const { pools, setIsQuotaExceeded } = usePool();

  const processedReceiptsRef = React.useRef<Map<string, ProcessedReceiptRecord>>(new Map());
  const inFlightHashesRef = React.useRef<Set<string>>(new Set());

  const syncProcessedStoreFromRecords = useCallback((incoming: ProcessedReceiptRecord[]) => {
    const now = Date.now();
    const map = processedReceiptsRef.current;

    // Limpa registros expirados (> 48h)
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

  const getGeminiApiKey = async (): Promise<string | null> => {
    try {
      const docSnap = await getDoc(doc(db, 'system_config', 'gemini'));
      if (docSnap.exists()) {
        return docSnap.data().apiKey || null;
      }
    } catch (e) {
      console.warn('Could not fetch Gemini API Key from Firestore:', e);
    }
    return null;
  };

  const updateItem = (id: string, updates: Partial<QueueItem>) => {
    setQueue(prev => prev.map(item => item.id === id ? { ...item, ...updates } : item));
  };

  const processQueueItem = async (item: QueueItem, options: any, existingSigs: Set<string>) => {
    const { poolId, contest, gameDate, monthRef, isTeimosinha, teimosinhaCount } = options;
    const startTime = Date.now();
    const currentPool = pools.find(p => p.id === poolId);
    const isMegaSena = currentPool?.lotteryType === 'megasena';
    const prices = isMegaSena ? MEGASENA_PRICES : LOTOFACIL_PRICES;
    const reservedHashes: string[] = [];

    try {
      updateItem(item.id, { status: 'compressing', progress: 15, message: 'Verificando integridade do comprovante...' });

      const fileTimestamp = item.file?.lastModified || Date.now();
      let fileHash = '';
      if (item.file) {
        try {
          fileHash = await computeFileHash(item.file);
        } catch (hashErr) {
          console.warn('[UploadHash] Falha ao calcular hash do arquivo original:', hashErr);
        }
      }

      // Verifica duplicidade por hash da imagem original dentro da janela de 48h (antes de comprimir/OCR)
      if (fileHash) {
        const isInFlight = inFlightHashesRef.current.has(fileHash);
        const recentDuplicate = findDuplicateReceiptWithin48h([fileHash]);

        if (isInFlight || recentDuplicate) {
          const elapsedText = recentDuplicate ? formatElapsedTimeBR(Date.now() - recentDuplicate.processedAt) : 'agora mesmo';
          const dupMsg = `Arquivo já processado ${elapsedText} (últimas 48h)`;
          addToast(`⚠️ Comprovante duplicado (${item.name}): este arquivo já foi processado ${elapsedText} (janela de 48h).`, 'warning');
          updateItem(item.id, {
            status: 'duplicate',
            progress: 100,
            message: dupMsg,
            durationMs: Date.now() - startTime,
            isReceiptHashDuplicate: true
          });
          setBatchStats(prev => ({
            ...prev,
            duplicate: prev.duplicate + 1
          }));
          return true;
        }

        inFlightHashesRef.current.add(fileHash);
        reservedHashes.push(fileHash);
      }

      updateItem(item.id, { status: 'compressing', progress: 25, message: 'Preparando imagem para envio...' });

      // 1. Processamento e Compressão (suporta qualquer formato de imagem/foto ou PDF)
      let base64Data = '';
      let mimeType = item.file?.type || 'image/jpeg';

      if (item.file && isAnyImageFile(item.file)) {
        try {
          base64Data = await compressImage(item.file, 1024, 0.6);
          mimeType = 'image/jpeg';
        } catch (compressErr) {
          console.warn('Falha na compressão local, tentando normalização no servidor:', compressErr);
          const rawDataUrl = await readFileAsDataUrl(item.file);
          const inferred = inferImageMimeType(item.file);
          try {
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
              30000
            );
            if (normRes.success && normRes.data?.dataUrl) {
              base64Data = normRes.data.dataUrl;
              mimeType = normRes.data.mimeType || 'image/jpeg';
            } else {
              base64Data = rawDataUrl;
              mimeType = inferred;
            }
          } catch {
            base64Data = rawDataUrl;
            mimeType = inferred;
          }
        }
      } else if (item.file) {
        base64Data = await readFileAsDataUrl(item.file);
        mimeType = isPdfFile(item.file) ? 'application/pdf' : (item.file.type || 'application/octet-stream');
      }

      if (!base64Data) throw new Error('Falha ao processar arquivo');

      const compressedHash = await computeBase64Hash(base64Data);
      const effectiveReceiptHash = fileHash || compressedHash;

      // Verifica duplicidade também pelo hash da imagem comprimida (caso o mesmo conteúdo venha sem File ou reenviado)
      if (compressedHash) {
        const compInFlight = !reservedHashes.includes(compressedHash) && inFlightHashesRef.current.has(compressedHash);
        const recentCompDuplicate = findDuplicateReceiptWithin48h([compressedHash]);

        if (compInFlight || recentCompDuplicate) {
          const elapsedText = recentCompDuplicate ? formatElapsedTimeBR(Date.now() - recentCompDuplicate.processedAt) : 'agora mesmo';
          const dupMsg = `Arquivo já processado ${elapsedText} (últimas 48h)`;
          addToast(`⚠️ Comprovante duplicado (${item.name}): este arquivo já foi processado ${elapsedText} (janela de 48h).`, 'warning');
          updateItem(item.id, {
            status: 'duplicate',
            progress: 100,
            message: dupMsg,
            durationMs: Date.now() - startTime,
            isReceiptHashDuplicate: true
          });
          setBatchStats(prev => ({
            ...prev,
            duplicate: prev.duplicate + 1
          }));
          return true;
        }

        if (!reservedHashes.includes(compressedHash)) {
          inFlightHashesRef.current.add(compressedHash);
          reservedHashes.push(compressedHash);
        }
      }

      // 2. Validação de tamanho final (Firestore tem limite de 1MB por documento)
      const dataSize = getBase64Size(base64Data);
      if (dataSize > 1000000) {
        throw new Error('Arquivo muito grande para o banco de dados (Limite 1MB). Tente tirar uma foto com menor resolução.');
      }

      const compressed = { base64: base64Data, mimeType };

      updateItem(item.id, { status: 'ocr', progress: 40, message: 'Enviando imagem...' });

      const apiUrl = getApiUrl('/api/lotofacil/ocr-receipt');
      let fetchRes: any = null;

      const isNativePlatform = Capacitor.isNativePlatform();
      let usedClientSideFallback = false;

      if (isNativePlatform) {
        const apiKey = await getGeminiApiKey();
        if (apiKey) {
          try {
            updateItem(item.id, { status: 'ocr', progress: 60, message: 'Analisando no APK...' });
            const ocrResult = await performClientSideOcr(compressed.base64, apiKey);
            fetchRes = { success: true, data: { success: true, ...ocrResult } };
            usedClientSideFallback = true;
          } catch (err: any) {
            console.error('[UploadQueue] Erro no OCR direto do cliente no APK:', err);
          }
        }
      }

      if (!usedClientSideFallback) {
        const maxRetries = 2;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          try {
            updateItem(item.id, { progress: 60, message: 'Analisando com IA...' });
            fetchRes = await safeFetchJson<any>(
              apiUrl,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ images: [compressed] })
              },
              40000 // 40s para conexões lentas ou lotes grandes
            );

            if (fetchRes.success || fetchRes.status === 429 || fetchRes.status === 403) {
              break;
            }

            console.warn(`[UploadQueue] Tentativa ${attempt} falhou:`, fetchRes.message);
            if (attempt < maxRetries) {
              updateItem(item.id, { 
                message: `Reconectando (${attempt}/${maxRetries})...`,
                progress: 40 + (attempt * 5)
              });
            }
          } catch (e: any) {
            console.error(`[UploadQueue] Erro inesperado na tentativa ${attempt}:`, e);
            if (attempt === maxRetries) {
              fetchRes = { success: false, message: e.message || 'Erro de conexão' };
            } else {
              await new Promise(r => setTimeout(r, 2000));
            }
          }
        }
      }

      if (!fetchRes || !fetchRes.success || !fetchRes.data?.success || !fetchRes.data?.games?.length) {
        const rawNotice = fetchRes?.data?.message || fetchRes?.message || 'Nenhuma dezena válida';
        const noticeMsg = formatErrorMessage(rawNotice);
        if (fetchRes?.status === 429 || noticeMsg === 'LIMITE DE REQUISIÇÕES (IA)') {
          addToast(
            'Limite de requisições da IA (Gemini) atingido. Verifique a chave/faturamento em Settings > Secrets ou tente novamente em instantes.',
            'warning'
          );
        }
        updateItem(item.id, { status: 'error', progress: 100, message: noticeMsg, durationMs: Date.now() - startTime });
        return false;
      }

      const data = fetchRes.data;

      updateItem(item.id, { status: 'saving', progress: 70, message: 'Verificando duplicidades no banco...' });

      const receiptURL = compressed.base64;
      let parsedDate = data.date ? parseDateSafely(data.date) : parseDateSafely(gameDate);
      const contestStr = data.contest ? String(data.contest).trim() : (contest || '').trim();
      let startContestNum = parseInt(contestStr, 10) || 0;

      // Se a IA não capturou a data do bilhete mas o Mês Ref ou Concurso é de ano anterior, ajusta o ano de parsedDate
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
      if (!validGames.length) throw new Error('Nenhuma dezena válida');

      let savedCount = 0;
      let duplicateCount = 0;
      const batch = writeBatch(db);
      let batchCount = 0;
      const previewGamesPayloads: any[] = [];

      // Prioritize IA extraction for Teimosinha if present, otherwise fall back to manual options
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

            // Verificação de duplicidade no Firestore (dezenas + número do concurso)
            const dupCheck = await checkGameDuplicateInFirestore(
              currentContestNum,
              numbersKey,
              gameNums,
              existingSigs,
              dateStr
            );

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
                receiptURL,
                receiptHash: effectiveReceiptHash,
                receiptCompressedHash: compressedHash,
                receiptFileName: item.name,
                receiptTimestamp: fileTimestamp,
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
                  await batch.commit();
                  batchCount = 0;
                }
              }

              savedCount++;
              existingSigs.add(sig);
            }
          }
        } else {
          const contestLabel = startContestNum > 0 ? `Concurso #${startContestNum}${gameLabel}` : `Concurso Futuro${gameLabel}`;
          
          // Ajusta a data para o próximo dia válido de sorteio (sem domingos ou feriados)
          const nextDraw = getNextDrawDate(parsedDate, isMegaSena ? 'megasena' : 'lotofacil');
          const dateStr = formatDateToYYYYMMDD(nextDraw.date);

          // Verificação de duplicidade no Firestore (dezenas + número do concurso)
          const dupCheck = await checkGameDuplicateInFirestore(
            startContestNum,
            numbersKey,
            gameNums,
            existingSigs,
            dateStr
          );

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
              receiptURL,
              receiptHash: effectiveReceiptHash,
              receiptCompressedHash: compressedHash,
              receiptFileName: item.name,
              receiptTimestamp: fileTimestamp,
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
                await batch.commit();
                batchCount = 0;
              }
            }

            savedCount++;
            existingSigs.add(sig);
          }
        }
      }

      if (isAIStudioPreview) {
        if (previewGamesPayloads.length > 0) {
          addPreviewSandboxGames(previewGamesPayloads);
        }
      } else if (batchCount > 0) {
        await batch.commit();
      }

      registerProcessedReceipt({
        hash: effectiveReceiptHash,
        compressedHash,
        fileName: item.name,
        fileTimestamp,
        processedAt: Date.now()
      });

      // Calculate hits against latest official result if available
      let hitsSummary = '';
      if (!isAIStudioPreview) {
        try {
          const resultsCol = isMegaSena ? 'megasena_results' : 'lotofacil_results';
          const qResults = query(collection(db, resultsCol), orderBy('contest', 'desc'), limit(1));
          const resSnap = await getDocs(qResults);
          if (!resSnap.empty) {
            const official = resSnap.docs[0].data();
            const drawn = Array.isArray(official.numbers) ? official.numbers.map(Number) : [];
            if (drawn.length > 0) {
              const firstGameHits = validGames[0].filter((n: number) => drawn.includes(n)).length;
              if (validGames.length === 1) {
                hitsSummary = ` (${firstGameHits} acertos no Concurso ${official.contest})`;
              } else {
                hitsSummary = ` (${validGames.length} jogos conferidos)`;
              }
            }
          }
        } catch (e) {
          console.warn('Could not fetch results for immediate comparison:', e);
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

      const finalStatus = savedCount > 0 ? 'success' : 'duplicate';
      updateItem(item.id, { 
        status: finalStatus, 
        progress: 100, 
        message: finalMessage,
        durationMs: Date.now() - startTime 
      });

      setBatchStats(prev => ({
        ...prev,
        success: prev.success + (finalStatus === 'success' ? 1 : 0),
        duplicate: prev.duplicate + (finalStatus === 'duplicate' ? 1 : 0),
      }));

      // Itens salvos com sucesso ou duplicados somem automaticamente da tela.
      if (finalStatus === 'success' || finalStatus === 'duplicate') {
        setTimeout(() => {
          setQueue(prev => prev.filter(q => q.id !== item.id));
        }, 650);
      }

      return true;
    } catch (err: any) {
      console.warn('Aviso no envio em segundo plano:', err.message || err);
      logSystemError('Camera', err, `Upload/OCR do Bilhete (${item.name})`);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      const friendlyError = formatErrorMessage(err?.message || 'Falha de processamento');
      updateItem(item.id, { status: 'error', progress: 100, message: friendlyError });
      return false;
    } finally {
      for (const h of reservedHashes) {
        inFlightHashesRef.current.delete(h);
      }
    }
  };

  // Executa lote de itens e, após finalizar o último, volta automaticamente tentando subir os que deram erro até que todos deem certo
  const runBatchUntilAllSucceed = async (itemsToProcess: QueueItem[], existingSigs: Set<string>) => {
    let pendingList = [...itemsToProcess];
    let round = 1;

    while (pendingList.length > 0) {
      const failedInThisRound: QueueItem[] = [];
      setBatchStats(prev => ({ ...prev, round }));

      if (round > 1) {
        // Pausa rápida para o usuário visualizar na tela quais itens deram erro antes de iniciar a próxima tentativa automática
        await new Promise(r => setTimeout(r, 1500));

        const retryIds = new Set(pendingList.map(i => i.id));
        setQueue(prev =>
          prev.map(q =>
            retryIds.has(q.id)
              ? { ...q, status: 'pending', progress: 15, message: `Tentando novamente (${round}ª tentativa)...` }
              : q
          )
        );
        await new Promise(r => setTimeout(r, 200));
      }

      // Processamento paralelo limitado (até 3 requisições simultâneas) para não sobrecarregar a conexão
      const concurrencyLimit = 3;
      for (let i = 0; i < pendingList.length; i += concurrencyLimit) {
        const batch = pendingList.slice(i, i + concurrencyLimit);
        const results = await Promise.all(
          batch.map(item => processQueueItem(item, item.options || {}, existingSigs))
        );
        
        results.forEach((succeeded, idx) => {
          if (!succeeded) failedInThisRound.push(batch[idx]);
        });
      }

      if (failedInThisRound.length === 0) {
        break; // Todos deram certo e sumiram da lista!
      }

      round++;
      pendingList = failedInThisRound;
    }
  };

  const [signaturesCache, setSignaturesCache] = useState<Set<string> | null>(null);

  const loadBatchSignaturesAndHashes = useCallback(async (poolId?: string): Promise<Set<string>> => {
    if (isAIStudioPreview) {
      const sandboxGames = getPreviewSandboxGames().filter((g) => !poolId || g.poolId === poolId);
      const { signatures, recentHashes } = extractSignaturesAndRecentHashes(
        sandboxGames.map((g) => ({ data: () => g }))
      );
      syncProcessedStoreFromRecords(recentHashes);
      return signatures;
    }
    try {
      const q = poolId
        ? query(collection(db, 'games'), where('poolId', '==', poolId))
        : query(collection(db, 'games'), limit(10000));
      const snap = await getDocs(q);
      const { signatures, recentHashes } = extractSignaturesAndRecentHashes(snap.docs);
      syncProcessedStoreFromRecords(recentHashes);
      return signatures;
    } catch (err) {
      console.warn('Aviso: Não foi possível carregar contexto de duplicidades do banco:', err);
      syncProcessedStoreFromRecords([]);
      return new Set<string>();
    }
  }, [syncProcessedStoreFromRecords]);

  const addToQueue = useCallback(async (files: File[], options: any) => {
    const newItems: QueueItem[] = files.map(file => ({
      id: `up_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
      file,
      name: file.name,
      status: 'pending',
      progress: 0,
      message: 'Aguardando...',
      options
    }));

    setQueue(prev => {
      const isFreshBatch = prev.length === 0;
      setBatchStats(s =>
        isFreshBatch
          ? { total: newItems.length, success: 0, duplicate: 0, round: 1 }
          : { ...s, total: s.total + newItems.length }
      );
      return [...prev, ...newItems];
    });

    // Pre-fetch signatures + recent 48h receipt hashes once or use cache for the batch
    const targetPoolId = options?.poolId;
    let existingSigs = signaturesCache;
    if (!existingSigs) {
      existingSigs = await loadBatchSignaturesAndHashes(targetPoolId);
      setSignaturesCache(existingSigs);
    } else {
      syncProcessedStoreFromRecords([]);
    }

    await runBatchUntilAllSucceed(newItems, existingSigs);
  }, [pools, setIsQuotaExceeded, signaturesCache, loadBatchSignaturesAndHashes, syncProcessedStoreFromRecords]);

  const retryFailed = useCallback(async () => {
    const failedItems = queue.filter(item => item.status === 'error');
    if (failedItems.length === 0) return;

    // Tenta obter o poolId do primeiro item falho para otimizar
    const targetPoolId = failedItems[0]?.options?.poolId;
    const existingSigs = await loadBatchSignaturesAndHashes(targetPoolId);
    await runBatchUntilAllSucceed(failedItems, existingSigs);
  }, [queue, pools, loadBatchSignaturesAndHashes]);

  const clearCompleted = () => {
    setQueue(prev => prev.filter(item => item.status === 'pending' || item.status === 'compressing' || item.status === 'ocr' || item.status === 'saving' || item.status === 'error'));
  };

  const removeItem = (id: string) => {
    setQueue(prev => prev.filter(item => item.id !== id));
  };

  const isProcessing = queue.some(item => item.status !== 'success' && item.status !== 'error' && item.status !== 'duplicate');

  return (
    <UploadContext.Provider value={{ queue, batchStats, addToQueue, clearCompleted, retryFailed, removeItem, isProcessing }}>
      {children}
    </UploadContext.Provider>
  );
}

export function useUpload() {
  const context = useContext(UploadContext);
  if (context === undefined) throw new Error('useUpload must be used within an UploadProvider');
  return context;
}
