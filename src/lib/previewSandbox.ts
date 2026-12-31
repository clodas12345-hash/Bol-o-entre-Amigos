/**
 * Sandbox local para testes completos no Web Preview (AI Studio / Navegador)
 * sem escrever, alterar ou consumir cota do banco Cloud Firestore oficial do APK.
 */

export const PREVIEW_SANDBOX_GAMES_KEY = 'bolao_preview_sandbox_games';
export const PREVIEW_GAMES_EVENT = 'bolao_preview_games_updated';
const PROCESSED_RECEIPTS_STORAGE_KEY = 'bolao_processed_receipt_hashes';

let inMemoryFallbackGames: any[] | null = null;

function serializeValueForPreview(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;

  // Firestore Timestamp ou objeto com toDate()
  if (typeof val.toDate === 'function') {
    try {
      const d = val.toDate();
      return { seconds: Math.floor(d.getTime() / 1000), nanoseconds: 0 };
    } catch {
      return { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 };
    }
  }

  // Date nativa
  if (val instanceof Date) {
    return { seconds: Math.floor(val.getTime() / 1000), nanoseconds: 0 };
  }

  // Sentinel serverTimestamp() do Firestore
  if (val._methodName === 'serverTimestamp' || (Object.keys(val).length === 0 && val.constructor?.name !== 'Object')) {
    return { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 };
  }

  if (Array.isArray(val)) {
    return val.map(serializeValueForPreview);
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = serializeValueForPreview(v);
  }
  return out;
}

function notifyPreviewGamesChanged(games: any[]) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PREVIEW_GAMES_EVENT, { detail: games }));
  }
}

export function getPreviewSandboxGames(): any[] {
  if (inMemoryFallbackGames) return inMemoryFallbackGames;
  try {
    const raw = localStorage.getItem(PREVIEW_SANDBOX_GAMES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function setPreviewSandboxGames(games: any[]): void {
  const normalized = Array.isArray(games) ? games.map(serializeValueForPreview) : [];
  inMemoryFallbackGames = normalized;
  try {
    localStorage.setItem(PREVIEW_SANDBOX_GAMES_KEY, JSON.stringify(normalized));
  } catch (err) {
    // Se exceder a cota do localStorage com muitas fotos/PDFs base64, mantém em memória nesta sessão
    console.warn('[PreviewSandbox] Limite de localStorage atingido, mantendo testes em memória:', err);
  }
  notifyPreviewGamesChanged(normalized);
}

export function addPreviewSandboxGames(newGames: any[]): any[] {
  const existing = getPreviewSandboxGames();
  const created = newGames.map((g, idx) => {
    const id = g.id || `preview_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
    return serializeValueForPreview({ ...g, id });
  });
  const next = [...created, ...existing];
  setPreviewSandboxGames(next);
  return created;
}

export function updatePreviewSandboxGames(
  updates: Array<{ id: string; patch: Record<string, any> }>
): void {
  if (!updates.length) return;
  const updateMap = new Map(updates.map((u) => [String(u.id), serializeValueForPreview(u.patch)]));
  const existing = getPreviewSandboxGames();
  const next = existing.map((g) => {
    const patch = updateMap.get(String(g.id));
    return patch ? { ...g, ...patch } : g;
  });
  setPreviewSandboxGames(next);
}

function removeDeletedHashesFromLocalStore(deletedGames: any[]) {
  if (!deletedGames.length) return;
  const hashesToRemove = new Set<string>();
  deletedGames.forEach((g) => {
    if (typeof g?.receiptHash === 'string' && g.receiptHash) hashesToRemove.add(g.receiptHash);
    if (typeof g?.receiptCompressedHash === 'string' && g.receiptCompressedHash) {
      hashesToRemove.add(g.receiptCompressedHash);
    }
  });
  if (hashesToRemove.size === 0) return;

  try {
    const raw = localStorage.getItem(PROCESSED_RECEIPTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const filtered = parsed.filter(
      (rec: any) =>
        !hashesToRemove.has(String(rec?.hash || '')) &&
        !hashesToRemove.has(String(rec?.compressedHash || ''))
    );
    localStorage.setItem(PROCESSED_RECEIPTS_STORAGE_KEY, JSON.stringify(filtered));
  } catch {}
}

export function deletePreviewSandboxGames(ids: string[]): void {
  const idSet = new Set(ids.map(String));
  const existing = getPreviewSandboxGames();
  const removed = existing.filter((g) => idSet.has(String(g.id)));
  const remaining = existing.filter((g) => !idSet.has(String(g.id)));
  removeDeletedHashesFromLocalStore(removed);
  setPreviewSandboxGames(remaining);
}

export function clearPreviewSandboxGames(): void {
  inMemoryFallbackGames = [];
  try {
    localStorage.removeItem(PREVIEW_SANDBOX_GAMES_KEY);
    localStorage.removeItem(PROCESSED_RECEIPTS_STORAGE_KEY);
  } catch {}
  notifyPreviewGamesChanged([]);
}

export function subscribePreviewSandboxGames(callback: (games: any[]) => void): () => void {
  callback(getPreviewSandboxGames());

  const handleCustomEvent = (ev: Event) => {
    const detail = (ev as CustomEvent)?.detail;
    if (Array.isArray(detail)) {
      callback(detail);
    } else {
      callback(getPreviewSandboxGames());
    }
  };

  const handleStorage = (ev: StorageEvent) => {
    if (ev.key === PREVIEW_SANDBOX_GAMES_KEY) {
      inMemoryFallbackGames = null;
      callback(getPreviewSandboxGames());
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener(PREVIEW_GAMES_EVENT, handleCustomEvent);
    window.addEventListener('storage', handleStorage);
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(PREVIEW_GAMES_EVENT, handleCustomEvent);
      window.removeEventListener('storage', handleStorage);
    }
  };
}

// =====================================================================
// SANDBOX LOCAL DE PARTICIPANTES, PAGAMENTOS E BOLÕES ESPECIAIS (PREVIEW)
// =====================================================================
export const PREVIEW_MEMBERS_KEY = 'bolao_preview_sandbox_members';
export const PREVIEW_PAYMENTS_KEY = 'bolao_preview_sandbox_payments';
export const PREVIEW_SPECIAL_POOLS_KEY = 'bolao_preview_sandbox_special_pools';

export const PREVIEW_MEMBERS_EVENT = 'bolao_preview_members_updated';
export const PREVIEW_PAYMENTS_EVENT = 'bolao_preview_payments_updated';
export const PREVIEW_SPECIAL_POOLS_EVENT = 'bolao_preview_special_pools_updated';

function readPreviewArray(key: string): any[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writePreviewArray(key: string, eventName: string, list: any[]): void {
  const normalized = Array.isArray(list) ? list.map(serializeValueForPreview) : [];
  try {
    localStorage.setItem(key, JSON.stringify(normalized));
  } catch (err) {
    console.warn(`[PreviewSandbox] Erro ao salvar ${key}:`, err);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(eventName, { detail: normalized }));
  }
}

function subscribePreviewKey(key: string, eventName: string, callback: (items: any[]) => void): () => void {
  callback(readPreviewArray(key));
  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent)?.detail;
    callback(Array.isArray(detail) ? detail : readPreviewArray(key));
  };
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === key) callback(readPreviewArray(key));
  };
  if (typeof window !== 'undefined') {
    window.addEventListener(eventName, onCustom);
    window.addEventListener('storage', onStorage);
  }
  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(eventName, onCustom);
      window.removeEventListener('storage', onStorage);
    }
  };
}

export const getPreviewSandboxMembers = () => readPreviewArray(PREVIEW_MEMBERS_KEY);
export const setPreviewSandboxMembers = (items: any[]) => writePreviewArray(PREVIEW_MEMBERS_KEY, PREVIEW_MEMBERS_EVENT, items);
export const subscribePreviewSandboxMembers = (cb: (items: any[]) => void) => subscribePreviewKey(PREVIEW_MEMBERS_KEY, PREVIEW_MEMBERS_EVENT, cb);

export const getPreviewSandboxPayments = () => readPreviewArray(PREVIEW_PAYMENTS_KEY);
export const setPreviewSandboxPayments = (items: any[]) => writePreviewArray(PREVIEW_PAYMENTS_KEY, PREVIEW_PAYMENTS_EVENT, items);
export const subscribePreviewSandboxPayments = (cb: (items: any[]) => void) => subscribePreviewKey(PREVIEW_PAYMENTS_KEY, PREVIEW_PAYMENTS_EVENT, cb);

export const getPreviewSandboxSpecialPools = () => readPreviewArray(PREVIEW_SPECIAL_POOLS_KEY);
export const setPreviewSandboxSpecialPools = (items: any[]) => writePreviewArray(PREVIEW_SPECIAL_POOLS_KEY, PREVIEW_SPECIAL_POOLS_EVENT, items);
export const subscribePreviewSandboxSpecialPools = (cb: (items: any[]) => void) => subscribePreviewKey(PREVIEW_SPECIAL_POOLS_KEY, PREVIEW_SPECIAL_POOLS_EVENT, cb);

