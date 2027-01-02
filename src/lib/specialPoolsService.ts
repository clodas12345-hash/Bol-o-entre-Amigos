import {
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  limit,
  serverTimestamp
} from 'firebase/firestore';
import { db, isQuotaError } from './firebase';
import { normalizeBrazilianPhoneDigits } from './formatters';
import { phonesMatch, isLifetimeProtectedMember, isBolaoLotofacilName, LIFETIME_LOTOFACIL_MEMBER_ID } from './participantUtils';
import { MEGASENA_PRICES, calculateGamePrize } from './prizes';

export type SpecialPoolStatus = 'open' | 'closed';

export interface SpecialPoolParticipant {
  id: string;
  linkedMemberId?: string | null;
  source: 'annual' | 'external';
  displayName: string;
  phone: string;
  quotas: number;
  amountPaid: number;
  paymentStatus: 'Pago' | 'Parcial' | 'Pendente';
  paidAt?: string | null;
  receiptNote?: string | null;
  notes?: string | null;
  fundingSource?: 'lotofacil_prizes' | 'member' | null;
  prizeFundUsed?: number;
  addedAt: string;
}

export interface SpecialPoolBet {
  id: string;
  label?: string;
  numbers: number[];
  cost: number;
  participantIds: string[];
  createdAt: string;
}

export interface SpecialPoolOfficialResult {
  contest?: number | null;
  drawnNumbers: number[];
  prize4Amount: number;
  prize5Amount: number;
  prize6Amount: number;
  checkedAt: string;
}

export interface SpecialPool {
  id: string;
  poolId: string;
  title: string;
  eventType: 'mega_virada';
  lotteryType: 'megasena';
  year: number;
  contestNumber?: number | null;
  quotaValue: number;
  drawDate?: string;
  pixKey?: string;
  notes?: string;
  status: SpecialPoolStatus;
  participants: SpecialPoolParticipant[];
  bets: SpecialPoolBet[];
  officialResult?: SpecialPoolOfficialResult | null;
  closedAt?: string | null;
  createdAt: any;
  updatedAt: string;
}

const LOCAL_SPECIAL_POOLS_BACKUP_KEY = 'bolao_special_pools_cache';

export function buildSpecialPoolId(year: number): string {
  const safeYear = Math.max(2020, Math.min(2100, Math.floor(Number(year) || new Date().getFullYear())));
  const suffix = Math.random().toString(36).slice(2, 6);
  return `mega_virada_${safeYear}_${suffix}`;
}

export function validateMegaViradaBet(numbers: number[]): { valid: boolean; error?: string; normalized: number[]; cost: number } {
  const unique = Array.from(new Set(numbers.map(n => Math.floor(Number(n))).filter(n => Number.isFinite(n)))).sort((a, b) => a - b);
  if (unique.length < 6 || unique.length > 20) {
    return { valid: false, error: 'A aposta deve conter entre 6 e 20 dezenas únicas.', normalized: unique, cost: 0 };
  }
  const outOfRange = unique.filter(n => n < 1 || n > 60);
  if (outOfRange.length > 0) {
    return { valid: false, error: 'Todas as dezenas devem estar entre 01 e 60.', normalized: unique, cost: 0 };
  }
  const cost = MEGASENA_PRICES[unique.length] || 0;
  return { valid: true, normalized: unique, cost };
}

export function computeParticipantFinancials(p: SpecialPoolParticipant, quotaValue: number) {
  const q = Math.max(1, Number(p.quotas) || 1);
  const unit = Math.max(0, Number(quotaValue) || 0);
  const amountDue = q * unit;
  const amountPaid = Math.max(0, Number(p.amountPaid) || 0);
  const amountPending = Math.max(0, amountDue - amountPaid);
  let status: 'Pago' | 'Parcial' | 'Pendente' = 'Pendente';
  if (amountPaid >= amountDue && amountDue > 0) status = 'Pago';
  else if (amountPaid > 0) status = 'Parcial';
  return { quotas: q, amountDue, amountPaid, amountPending, status };
}

export function computeSpecialPoolSummary(pool: SpecialPool) {
  const quotaValue = Math.max(0, Number(pool.quotaValue) || 0);
  let totalQuotas = 0;
  let totalExpected = 0;
  let totalCollected = 0;
  let totalPending = 0;
  let paidCount = 0;
  let partialCount = 0;
  let pendingCount = 0;
  let externalCount = 0;
  let annualCount = 0;

  pool.participants.forEach(p => {
    const fin = computeParticipantFinancials(p, quotaValue);
    totalQuotas += fin.quotas;
    totalExpected += fin.amountDue;
    totalCollected += Math.min(fin.amountPaid, fin.amountDue);
    totalPending += fin.amountPending;
    if (fin.status === 'Pago') paidCount++;
    else if (fin.status === 'Parcial') partialCount++;
    else pendingCount++;
    if (p.source === 'external') externalCount++;
    else annualCount++;
  });

  const totalBetsCost = pool.bets.reduce((sum, b) => sum + (Number(b.cost) || 0), 0);
  const balanceAfterBets = totalCollected - totalBetsCost;

  return {
    totalParticipants: pool.participants.length,
    annualCount,
    externalCount,
    totalQuotas,
    totalExpected,
    totalCollected,
    totalPending,
    paidCount,
    partialCount,
    pendingCount,
    totalBetsCount: pool.bets.length,
    totalBetsCost,
    balanceAfterBets
  };
}

export function evaluateSpecialPoolResults(pool: SpecialPool) {
  const result = pool.officialResult;
  if (!result || !Array.isArray(result.drawnNumbers) || result.drawnNumbers.length !== 6) {
    return {
      hasResult: false,
      totalPrize: 0,
      betResults: [] as Array<{
        bet: SpecialPoolBet;
        hits: number;
        isWinner: boolean;
        prizeAmount: number;
        statusText: string;
        explanation?: string;
        matchedNumbers: number[];
      }>,
      participantPrizes: new Map<string, number>()
    };
  }

  let totalPrize = 0;
  const participantPrizes = new Map<string, number>();

  const betResults = pool.bets.map(bet => {
    const calc = calculateGamePrize(bet.numbers, result.drawnNumbers, undefined, {
      prize4Amount: result.prize4Amount,
      prize5Amount: result.prize5Amount,
      prize6Amount: result.prize6Amount
    });

    totalPrize += calc.prizeAmount;

    if (calc.prizeAmount > 0) {
      // Rateio proporcional às cotas apenas dos participantes que entraram neste jogo
      const eligible = pool.participants.filter(p =>
        bet.participantIds.length === 0 ? true : bet.participantIds.includes(p.id)
      );
      const totalEligibleQuotas = eligible.reduce((s, p) => s + (Number(p.quotas) || 1), 0);
      if (totalEligibleQuotas > 0) {
        eligible.forEach(p => {
          const share = (calc.prizeAmount * (Number(p.quotas) || 1)) / totalEligibleQuotas;
          participantPrizes.set(p.id, (participantPrizes.get(p.id) || 0) + share);
        });
      }
    }

    return {
      bet,
      hits: calc.hits,
      isWinner: calc.isWinner,
      prizeAmount: calc.prizeAmount,
      statusText: calc.statusText,
      explanation: calc.explanation,
      matchedNumbers: calc.matchedNumbers
    };
  });

  return {
    hasResult: true,
    totalPrize,
    betResults,
    participantPrizes
  };
}

export function participantAlreadyInSpecialPool(
  pool: SpecialPool,
  candidate: { linkedMemberId?: string | null; phone?: string; displayName?: string }
): boolean {
  const normPhone = normalizeBrazilianPhoneDigits(candidate.phone || '');
  return pool.participants.some(p => {
    if (candidate.linkedMemberId && p.linkedMemberId && p.linkedMemberId === candidate.linkedMemberId) {
      return true;
    }
    if (normPhone && p.phone && phonesMatch(p.phone, normPhone)) {
      return true;
    }
    if (
      (candidate.linkedMemberId === LIFETIME_LOTOFACIL_MEMBER_ID || isBolaoLotofacilName(candidate.displayName)) &&
      (isLifetimeProtectedMember(p) || p.fundingSource === 'lotofacil_prizes' || isBolaoLotofacilName(p.displayName))
    ) {
      return true;
    }
    return false;
  });
}

export interface LotofacilPrizeFundUsage {
  poolId: string;
  poolTitle: string;
  participantId: string;
  amountUsed: number;
}

export interface LotofacilPrizeFundStats {
  totalPrizesEarned: number;
  totalUsedInSpecialPools: number;
  availableBalance: number;
  usageBreakdown: LotofacilPrizeFundUsage[];
}

export function isParticipantFundedByLotofacilPrizes(p?: Partial<SpecialPoolParticipant> | null): boolean {
  if (!p) return false;
  return Boolean(
    p.fundingSource === 'lotofacil_prizes' ||
    p.linkedMemberId === LIFETIME_LOTOFACIL_MEMBER_ID ||
    isBolaoLotofacilName(p.displayName) ||
    isLifetimeProtectedMember(p)
  );
}

/**
 * Calcula o saldo real de prêmios do Bolão da LotoFacil e quanto já foi abatido
 * em todos os bolões especiais (abertos ou encerrados).
 */
export function computeLotofacilPrizeFundStats(params: {
  allGames: any[];
  lotofacilResults: any[];
  specialPools: SpecialPool[];
  exclude?: { poolId?: string; participantId?: string };
}): LotofacilPrizeFundStats {
  const { allGames = [], lotofacilResults = [], specialPools = [], exclude } = params;

  // 1. Soma todos os prêmios oficiais dos jogos da Lotofácil (mesma lógica do FinancialDashboard)
  const seenIds = new Set<string>();
  let totalPrizesEarned = 0;

  for (const game of allGames) {
    if (!game) continue;
    const gIsMega =
      game.lotteryType === 'megasena' ||
      game.type === 'megasena' ||
      game.poolId === 'default_megasena_pool';
    if (gIsMega) continue;

    if (game.id) {
      if (seenIds.has(game.id)) continue;
      seenIds.add(game.id);
    }

    const rawContest = String(game.contestNumber || game.contest || '');
    const m = rawContest.match(/\d{3,6}/);
    const contestNumber = typeof game.contestNumber === 'number' && game.contestNumber > 0
      ? game.contestNumber
      : m ? Number(m[0]) : null;

    const targetResult = contestNumber
      ? lotofacilResults.find((r: any) => Number(r.contest) === contestNumber)
      : null;

    const savedPrize = Number(game.prizeAmount || game.customPrize || game.prize || 0);
    if (targetResult && Array.isArray(targetResult.numbers) && targetResult.numbers.length > 0) {
      const resDrawn = targetResult.numbers.map((n: any) => Number(n));
      const gameNumbers: number[] = Array.isArray(game.numbers)
        ? game.numbers.map((n: any) => Number(n))
        : [];
      const prizeInfo = calculateGamePrize(gameNumbers, resDrawn, game.customPrize, targetResult);
      totalPrizesEarned += Number(prizeInfo?.prizeAmount) || 0;
    } else {
      totalPrizesEarned += savedPrize;
    }
  }

  // 2. Soma tudo o que já foi abatido pelo membro "Bolão da LotoFacil" nos bolões especiais
  let totalUsedInSpecialPools = 0;
  const usageBreakdown: LotofacilPrizeFundUsage[] = [];

  for (const pool of specialPools) {
    if (!pool || !Array.isArray(pool.participants)) continue;
    for (const p of pool.participants) {
      if (!isParticipantFundedByLotofacilPrizes(p)) continue;
      if (
        exclude?.poolId &&
        exclude?.participantId &&
        pool.id === exclude.poolId &&
        p.id === exclude.participantId
      ) {
        continue;
      }
      const used = typeof p.prizeFundUsed === 'number'
        ? Math.max(0, p.prizeFundUsed)
        : Math.max(0, Number(p.amountPaid) || 0);
      if (used > 0) {
        totalUsedInSpecialPools += used;
        usageBreakdown.push({
          poolId: pool.id,
          poolTitle: pool.title || `Bolão Especial ${pool.year}`,
          participantId: p.id,
          amountUsed: used
        });
      }
    }
  }

  const roundedEarned = Math.round(totalPrizesEarned * 100) / 100;
  const roundedUsed = Math.round(totalUsedInSpecialPools * 100) / 100;
  const availableBalance = Math.max(0, Math.round((roundedEarned - roundedUsed) * 100) / 100);

  return {
    totalPrizesEarned: roundedEarned,
    totalUsedInSpecialPools: roundedUsed,
    availableBalance,
    usageBreakdown
  };
}

function readLocalCache(): SpecialPool[] {
  try {
    const raw = localStorage.getItem(LOCAL_SPECIAL_POOLS_BACKUP_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalCache(list: SpecialPool[]): void {
  try {
    localStorage.setItem(LOCAL_SPECIAL_POOLS_BACKUP_KEY, JSON.stringify(list));
  } catch {}
}

const SETTINGS_DOC_PREFIX = 'special_pool_';
const poolBackendMap = new Map<string, 'special_pools' | 'settings'>();

function isFirestorePermOrUnavail(err: any): boolean {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  return (
    code.includes('permission-denied') ||
    code.includes('unauthenticated') ||
    msg.includes('permission') ||
    msg.includes('insufficient')
  );
}

export function subscribeSpecialPools(
  onData: (pools: SpecialPool[]) => void,
  onError?: (err: any) => void
): () => void {

  // Emite cache imediato para não piscar vazio
  const cached = readLocalCache().filter((p: any) => p?.deleted !== true);
  if (cached.length > 0) {
    onData(cached);
  }

  let primaryList: SpecialPool[] = [];
  let settingsList: SpecialPool[] = [];

  const emitMerged = () => {
    const byId = new Map<string, SpecialPool>();
    settingsList.forEach(p => {
      if ((p as any).deleted !== true) byId.set(p.id, p);
    });
    primaryList.forEach(p => {
      if ((p as any).deleted !== true) byId.set(p.id, p);
    });
    const merged = Array.from(byId.values()).sort(
      (a, b) => (Number(b.year) - Number(a.year)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
    writeLocalCache(merged);
    onData(merged);
  };

  // Fonte sempre liberada nas regras de produção: settings com flag isSpecialPool
  const settingsQ = query(collection(db, 'settings'), limit(100));
  const unsubSettings = onSnapshot(
    settingsQ,
    (snap) => {
      settingsList = snap.docs
        .filter(d => {
          const data = d.data() as any;
          return (data?.isSpecialPool === true || d.id.startsWith(SETTINGS_DOC_PREFIX)) && data?.deleted !== true;
        })
        .map(d => {
          const data = d.data() as any;
          const cleanId = data.id || d.id.replace(/^special_pool_/, '');
          poolBackendMap.set(cleanId, 'settings');
          return {
            ...data,
            id: cleanId,
            poolId: data.poolId || cleanId,
            participants: Array.isArray(data.participants) ? data.participants : [],
            bets: Array.isArray(data.bets) ? data.bets : []
          } as SpecialPool;
        });
      emitMerged();
    },
    (err) => {
      console.warn('[SpecialPools] Erro ao escutar settings:', err);
      onError?.(err);
      if (isQuotaError(err)) {
        onData(readLocalCache());
      }
    }
  );

  // Fonte dedicada special_pools (se já liberada nas regras do Firestore)
  const primaryQ = query(collection(db, 'special_pools'), limit(100));
  const unsubPrimary = onSnapshot(
    primaryQ,
    (snap) => {
      primaryList = snap.docs
        .filter(d => (d.data() as any)?.deleted !== true)
        .map(d => {
          const data = d.data() as any;
          poolBackendMap.set(d.id, 'special_pools');
          return {
            ...data,
            id: d.id,
            poolId: data.poolId || d.id,
            participants: Array.isArray(data.participants) ? data.participants : [],
            bets: Array.isArray(data.bets) ? data.bets : []
          } as SpecialPool;
        });
      emitMerged();
    },
    (err) => {
      // Se special_pools ainda não estiver publicada nas regras de produção, mantém settings silenciosamente
      if (!isFirestorePermOrUnavail(err)) {
        console.warn('[SpecialPools] Erro ao escutar special_pools:', err);
      }
      if (isQuotaError(err)) {
        onData(readLocalCache());
      }
    }
  );

  return () => {
    unsubSettings();
    unsubPrimary();
  };
}

export async function createSpecialPool(input: {
  title: string;
  year: number;
  quotaValue: number;
  contestNumber?: number | null;
  drawDate?: string;
  pixKey?: string;
  notes?: string;
}): Promise<SpecialPool> {
  const nowIso = new Date().toISOString();
  const id = buildSpecialPoolId(input.year);
  const newPool: SpecialPool = {
    id,
    poolId: id,
    title: input.title.trim() || `Mega da Virada ${input.year}`,
    eventType: 'mega_virada',
    lotteryType: 'megasena',
    year: Math.floor(Number(input.year)),
    contestNumber: input.contestNumber ? Number(input.contestNumber) : null,
    quotaValue: Math.max(0, Number(input.quotaValue) || 0),
    drawDate: input.drawDate || `${input.year}-12-31`,
    pixKey: (input.pixKey || '').trim(),
    notes: (input.notes || '').trim(),
    status: 'open',
    participants: [],
    bets: [],
    officialResult: null,
    closedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  try {
    await setDoc(doc(db, 'special_pools', id), {
      ...newPool,
      createdAt: serverTimestamp()
    });
    poolBackendMap.set(id, 'special_pools');
  } catch (err: any) {
    if (!isFirestorePermOrUnavail(err)) {
      throw err;
    }
    // Fallback automático para settings/special_pool_{id} quando special_pools ainda não foi publicada em produção
    await setDoc(doc(db, 'settings', `${SETTINGS_DOC_PREFIX}${id}`), {
      ...newPool,
      isSpecialPool: true,
      deleted: false,
      createdAt: serverTimestamp()
    });
    poolBackendMap.set(id, 'settings');
  }

  const currentCache = readLocalCache().filter(p => p.id !== id);
  writeLocalCache([newPool, ...currentCache]);
  return newPool;
}

export async function updateSpecialPool(
  poolId: string,
  patch: Partial<Omit<SpecialPool, 'id' | 'poolId' | 'createdAt'>>
): Promise<void> {
  const nowIso = new Date().toISOString();
  const fullPatch = { ...patch, updatedAt: nowIso };

  const backend = poolBackendMap.get(poolId);
  if (backend !== 'settings') {
    try {
      await updateDoc(doc(db, 'special_pools', poolId), fullPatch);
      return;
    } catch (err: any) {
      const code = String(err?.code || '').toLowerCase();
      if (!isFirestorePermOrUnavail(err) && !code.includes('not-found')) {
        throw err;
      }
    }
  }

  await setDoc(
    doc(db, 'settings', `${SETTINGS_DOC_PREFIX}${poolId}`),
    {
      ...fullPatch,
      id: poolId,
      poolId,
      isSpecialPool: true
    },
    { merge: true }
  );
  poolBackendMap.set(poolId, 'settings');
}

export async function deleteSpecialPool(poolId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'special_pools', poolId));
  } catch {}

  try {
    await deleteDoc(doc(db, 'settings', `${SETTINGS_DOC_PREFIX}${poolId}`));
  } catch {
    // Caso delete exija isAdmin() pelo token Firebase, marca exclusão lógica via update/setDoc
    await setDoc(
      doc(db, 'settings', `${SETTINGS_DOC_PREFIX}${poolId}`),
      {
        isSpecialPool: true,
        deleted: true,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
  }

  writeLocalCache(readLocalCache().filter(p => p.id !== poolId));
}
