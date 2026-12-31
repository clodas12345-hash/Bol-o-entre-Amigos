import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { collection, onSnapshot, query, orderBy, limit } from 'firebase/firestore';
import { db, isQuotaError, isNativeApk } from './firebase';
import { usePool } from './PoolContext';
import { usePermissions } from './PermissionsContext';
import { useToast } from '../components/NotificationManager';
import { fetchLotteryResultDirectly } from './apiHelper';
import {
  getPreviewSandboxGames,
  subscribePreviewSandboxGames,
  getPreviewSandboxMembers,
  subscribePreviewSandboxMembers,
  getPreviewSandboxPayments,
  subscribePreviewSandboxPayments
} from './previewSandbox';
import { mergeParticipantsLists } from './participantUtils';

export interface CollectionCapacity {
  key: string;
  name: string;
  count: number;
  maxLimit: number;
  percentage: number;
}

export interface CapacityStatus {
  isNearLimit: boolean;
  maxLimit: number;
  collections: CollectionCapacity[];
  warningMessage: string | null;
}

interface DataContextType {
  games: any[];
  members: any[];
  payments: any[];
  lotofacilResults: any[];
  megasenaResults: any[];
  latestLotofacil: any | null;
  latestMegasena: any | null;
  isSyncing: boolean;
  gamesReady: boolean;
  capacityStatus: CapacityStatus;
}

const MAX_STORAGE_LIMIT = 10000;

const DataContext = createContext<DataContextType | undefined>(undefined);

function getSortableTime(item: any): number {
  const val = item?.createdAt || item?.updatedAt || item?.date;
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (typeof val?.toMillis === 'function') {
    try { return val.toMillis(); } catch { return 0; }
  }
  if (typeof val?.seconds === 'number') return val.seconds * 1000;
  return 0;
}

export function DataProvider({ children, userId }: { children: React.ReactNode; userId?: string }) {
  const [games, setGames] = useState<any[]>(() => {
    if (!isNativeApk) {
      try {
        localStorage.removeItem('bolao_cache_games');
        localStorage.removeItem('bolao_cache_members');
        localStorage.removeItem('bolao_cache_results_lotofacil');
        localStorage.removeItem('bolao_cache_results_megasena');
        localStorage.removeItem('bolao_cache_payments');
        localStorage.removeItem('bolao_cache_latest_result');
      } catch {}
      return getPreviewSandboxGames();
    }
    try {
      const cached = localStorage.getItem('bolao_cache_games');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });

  const [members, setMembers] = useState<any[]>(() => {
    if (!isNativeApk) return mergeParticipantsLists([], getPreviewSandboxMembers(), []);
    try {
      const cached = localStorage.getItem('bolao_cache_members');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });

  const [lotofacilResults, setLotofacilResults] = useState<any[]>(() => {
    if (!isNativeApk) return [];
    try {
      const cached = localStorage.getItem('bolao_cache_results_lotofacil');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });

  const [megasenaResults, setMegasenaResults] = useState<any[]>(() => {
    if (!isNativeApk) return [];
    try {
      const cached = localStorage.getItem('bolao_cache_results_megasena');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });

  const [payments, setPayments] = useState<any[]>(() => {
    if (!isNativeApk) return getPreviewSandboxPayments();
    try {
      const cached = localStorage.getItem('bolao_cache_payments');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });

  const [isSyncing, setIsSyncing] = useState(false);
  const [gamesReady, setGamesReady] = useState(false);
  const [localMembersVersion, setLocalMembersVersion] = useState(0);

  const { setIsQuotaExceeded } = usePool();
  const { isAdmin } = usePermissions();
  const { addToast } = useToast();

  // Escuta atualizações locais disparadas por MembersList / PhoneLoginModal / EditProfileModal
  useEffect(() => {
    const bump = () => setLocalMembersVersion(v => v + 1);
    window.addEventListener('bolao-members-updated', bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener('bolao-members-updated', bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  // 1. Monitoramento de JOGOS - LIMITE 10.000
  useEffect(() => {
    if (!isNativeApk) {
      setIsSyncing(false);
      setGamesReady(true);
      return subscribePreviewSandboxGames((list) => {
        setGames(list);
        setGamesReady(true);
      });
    }
    if (!userId) return;

    setIsSyncing(true);
    const qGames = query(collection(db, 'games'), limit(MAX_STORAGE_LIMIT));

    const unsubGames = onSnapshot(qGames, (snapshot) => {
      const list = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      setGames(list);
      setGamesReady(true);
      setIsSyncing(false);
      try {
        localStorage.setItem('bolao_cache_games', JSON.stringify(list.slice(0, 2500)));
      } catch {}
    }, (err) => {
      console.warn('[Sync] Erro ao sincronizar jogos:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      setGamesReady(true);
      setIsSyncing(false);
    });

    return () => unsubGames();
  }, [userId]);

  // 2. Monitoramento unificado de MEMBROS e USUÁRIOS (com merge por identidade + telefone)
  useEffect(() => {
    const filterRejected = (list: any[]) => {
      const rejectedSet = new Set<string>();
      try {
        const rawRej = localStorage.getItem('bolao_rejected_join_ids');
        if (rawRej) {
          const parsedRej = JSON.parse(rawRej);
          if (Array.isArray(parsedRej)) {
            parsedRej.forEach((id: any) => {
              if (id) rejectedSet.add(String(id));
            });
          }
        }
      } catch {}

      // Se um participante voltou a ser explicitamente aprovado no servidor, não fica oculto localmente
      const reapprovedIds = new Set<string>();
      const filtered = list.filter(m => {
        const isRejectedOnServer = m.rejected === true || m.status === 'recusado';
        if (isRejectedOnServer) return false;
        const linkedIds = [m.id, m.userDocId, m.memberDocId].filter(Boolean).map(String);
        if (m.approved === true && linkedIds.some(id => rejectedSet.has(id))) {
          linkedIds.forEach(id => reapprovedIds.add(id));
          return true;
        }
        return !linkedIds.some(id => rejectedSet.has(id));
      });

      if (reapprovedIds.size > 0) {
        try {
          const next = Array.from(rejectedSet).filter(id => !reapprovedIds.has(id));
          localStorage.setItem('bolao_rejected_join_ids', JSON.stringify(next));
        } catch {}
      }

      filtered.sort((a, b) => {
        const nameA = (a.displayName || a.name || a.email || '').trim();
        const nameB = (b.displayName || b.name || b.email || '').trim();
        return nameA.localeCompare(nameB, 'pt-BR', { sensitivity: 'base' });
      });

      return filtered;
    };

    if (!isNativeApk) {
      return subscribePreviewSandboxMembers((previewList) => {
        const merged = mergeParticipantsLists([], previewList, []);
        setMembers(filterRejected(merged));
      });
    }
    if (!userId) return;

    let usersData: any[] = [];
    let membersData: any[] = [];

    const updateCombined = () => {
      let localList: any[] = [];
      try {
        const rawLocal = localStorage.getItem('bolao_local_members');
        if (rawLocal) {
          const parsed = JSON.parse(rawLocal);
          if (Array.isArray(parsed)) localList = parsed;
        }
      } catch {}

      const merged = mergeParticipantsLists(usersData, membersData, localList);
      const unificada = filterRejected(merged);
      setMembers(unificada);
      try {
        localStorage.setItem('bolao_cache_members', JSON.stringify(unificada));
      } catch {}
    };

    const unsubUsers = onSnapshot(collection(db, 'users'), (snap) => {
      usersData = snap.docs.map(d => ({ id: d.id, collectionName: 'users', ...d.data() }));
      updateCombined();
    }, (err) => {
      console.warn('[Sync] Erro no snapshot de users:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      updateCombined();
    });

    const unsubMembers = onSnapshot(collection(db, 'members'), (mSnap) => {
      membersData = mSnap.docs.map(d => ({ id: d.id, collectionName: 'members', ...d.data() }));
      updateCombined();
    }, (err) => {
      console.warn('[Sync] Erro no snapshot de members:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      updateCombined();
    });

    return () => {
      unsubUsers();
      unsubMembers();
    };
  }, [userId, localMembersVersion]);

  // 3. Monitoramento de RESULTADOS (Lotofácil e Mega-Sena) - LIMITE 10.000
  useEffect(() => {
    if (!isNativeApk) {
      let active = true;
      const upsertResult = (setter: React.Dispatch<React.SetStateAction<any[]>>, item: any) => {
        if (!item || !Number(item.contest)) return;
        setter((prev) => {
          const filtered = prev.filter((r) => Number(r.contest) !== Number(item.contest));
          return [item, ...filtered].sort((a, b) => Number(b.contest) - Number(a.contest));
        });
      };

      const onLotoSynced = (ev: Event) => upsertResult(setLotofacilResults, (ev as CustomEvent)?.detail);
      const onMegaSynced = (ev: Event) => upsertResult(setMegasenaResults, (ev as CustomEvent)?.detail);
      window.addEventListener('bolao_lottery_result_synced', onLotoSynced);
      window.addEventListener('bolao_mega_result_synced', onMegaSynced);

      Promise.all([
        fetchLotteryResultDirectly('lotofacil', 'latest').catch(() => null),
        fetchLotteryResultDirectly('megasena', 'latest').catch(() => null)
      ]).then(([loto, mega]) => {
        if (!active) return;
        if (loto) upsertResult(setLotofacilResults, loto);
        if (mega) upsertResult(setMegasenaResults, mega);
      });

      return () => {
        active = false;
        window.removeEventListener('bolao_lottery_result_synced', onLotoSynced);
        window.removeEventListener('bolao_mega_result_synced', onMegaSynced);
      };
    }

    if (!userId) return;

    const qLoto = query(collection(db, 'lotofacil_results'), orderBy('contest', 'desc'), limit(MAX_STORAGE_LIMIT));
    const unsubLoto = onSnapshot(qLoto, (snap) => {
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      setLotofacilResults(list);
      try {
        localStorage.setItem('bolao_cache_results_lotofacil', JSON.stringify(list));
        if (list.length > 0) {
          localStorage.setItem('bolao_cache_latest_result', JSON.stringify(list[0]));
        }
      } catch {}
    }, (err) => {
      console.warn('[Sync] Erro no snapshot lotofacil_results:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
    });

    const qMega = query(collection(db, 'megasena_results'), orderBy('contest', 'desc'), limit(MAX_STORAGE_LIMIT));
    const unsubMega = onSnapshot(qMega, (snap) => {
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      setMegasenaResults(list);
      try {
        localStorage.setItem('bolao_cache_results_megasena', JSON.stringify(list));
      } catch {}
    }, (err) => {
      console.warn('[Sync] Erro no snapshot megasena_results:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
    });

    return () => {
      unsubLoto();
      unsubMega();
    };
  }, [userId]);

  // 4. Monitoramento de PAGAMENTOS (sem orderBy rígido para não ocultar docs legados sem createdAt)
  useEffect(() => {
    if (!isNativeApk) {
      return subscribePreviewSandboxPayments((list) => {
        const sorted = [...list].sort((a, b) => getSortableTime(b) - getSortableTime(a));
        setPayments(sorted);
      });
    }
    if (!userId) return;

    const qPayments = query(collection(db, 'payments'), limit(MAX_STORAGE_LIMIT));
    const unsubPayments = onSnapshot(qPayments, (snap) => {
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => getSortableTime(b) - getSortableTime(a));
      setPayments(list);
      try {
        localStorage.setItem('bolao_cache_payments', JSON.stringify(list));
      } catch {}
    }, (err) => {
      console.warn('[Sync] Erro ao sincronizar pagamentos:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
    });

    return () => unsubPayments();
  }, [userId]);

  const latestLotofacil = useMemo(() => lotofacilResults[0] || null, [lotofacilResults]);
  const latestMegasena = useMemo(() => megasenaResults[0] || null, [megasenaResults]);

  const capacityStatus: CapacityStatus = useMemo(() => {
    const collections: CollectionCapacity[] = [
      { key: 'games', name: 'Jogos e Apostas', count: games.length, maxLimit: MAX_STORAGE_LIMIT, percentage: Math.round((games.length / MAX_STORAGE_LIMIT) * 100) },
      { key: 'lotofacil', name: 'Resultados Lotofácil', count: lotofacilResults.length, maxLimit: MAX_STORAGE_LIMIT, percentage: Math.round((lotofacilResults.length / MAX_STORAGE_LIMIT) * 100) },
      { key: 'megasena', name: 'Resultados Mega-Sena', count: megasenaResults.length, maxLimit: MAX_STORAGE_LIMIT, percentage: Math.round((megasenaResults.length / MAX_STORAGE_LIMIT) * 100) },
      { key: 'payments', name: 'Comprovantes e Pagamentos', count: payments.length, maxLimit: MAX_STORAGE_LIMIT, percentage: Math.round((payments.length / MAX_STORAGE_LIMIT) * 100) },
    ];

    const nearLimitList = collections.filter(c => c.percentage >= 80);
    const isNearLimit = nearLimitList.length > 0;

    let warningMessage: string | null = null;
    if (isNearLimit) {
      const highest = nearLimitList.sort((a, b) => b.percentage - a.percentage)[0];
      warningMessage = `⚠️ Alerta de Capacidade: A coleção de "${highest.name}" atingiu ${highest.percentage}% da capacidade (${highest.count} de 10.000). Quando estiver enchendo, solicite no chat para liberar mais limite de armazenamento!`;
    }

    return {
      isNearLimit,
      maxLimit: MAX_STORAGE_LIMIT,
      collections,
      warningMessage
    };
  }, [games.length, lotofacilResults.length, megasenaResults.length, payments.length]);

  useEffect(() => {
    if (!isAdmin || !capacityStatus.isNearLimit || !capacityStatus.warningMessage) return;

    const lastNotified = localStorage.getItem('bolao_capacity_warning_notified');
    const todayStr = new Date().toDateString();

    if (lastNotified !== todayStr) {
      addToast(capacityStatus.warningMessage, 'warning');
      localStorage.setItem('bolao_capacity_warning_notified', todayStr);
    }
  }, [isAdmin, capacityStatus]);

  const value = {
    games,
    members,
    payments,
    lotofacilResults,
    megasenaResults,
    latestLotofacil,
    latestMegasena,
    isSyncing,
    gamesReady,
    capacityStatus
  };

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData() {
  const context = useContext(DataContext);
  if (context === undefined) {
    throw new Error('useData must be used within a DataProvider');
  }
  return context;
}
