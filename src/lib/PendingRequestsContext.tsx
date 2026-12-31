import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, ReactNode } from 'react';
import { collection, onSnapshot } from 'firebase/firestore';
import { db, isNativeApk } from './firebase';
import { usePool } from './PoolContext';
import {
  mergeParticipantsLists,
  getPoolQuotaRequest,
  getPoolPaymentState,
  isPrincipalLotofacilPoolCheck
} from './participantUtils';
import { subscribePreviewSandboxMembers } from './previewSandbox';

export interface PendingMember {
  id: string;
  uid?: string;
  email?: string;
  displayName?: string;
  phone?: string;
  approved?: boolean;
  rejected?: boolean;
  status?: string;
  role?: string;
  quotas?: number;
  poolQuotas?: Record<string, number>;
  poolPaymentStatus?: Record<string, { paymentStatus?: string; lastPaidMonth?: string; updatedAt?: string }>;
  poolQuotaRequests?: Record<string, { requestedQuotas: number; status: string; requestedAt?: string }>;
  paymentStatus?: string;
  quotaRequest?: {
    requestedQuotas: number;
    status: string;
    requestedAt?: string;
  };
  userDocId?: string;
  memberDocId?: string;
  linkedDocs?: Array<{ col: 'users' | 'members'; id: string }>;
  collectionName?: 'users' | 'members';
  isLocalOnly?: boolean;
}

interface PendingRequestsContextType {
  allMembers: PendingMember[];
  pendingJoinRequests: PendingMember[];
  pendingQuotaRequests: PendingMember[];
  unpaidMembers: PendingMember[];
  totalPendingCount: number;
  loading: boolean;
  refresh: () => void;
}

const PendingRequestsContext = createContext<PendingRequestsContextType | undefined>(undefined);

export function PendingRequestsProvider({ children }: { children: ReactNode }) {
  const { activePool, selectedModality } = usePool();
  const activeLotteryType = activePool?.lotteryType || selectedModality || 'lotofacil';
  const activePoolId = activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool = isPrincipalLotofacilPoolCheck(activePoolId, activeLotteryType, activePool?.name);

  const [usersList, setUsersList] = useState<PendingMember[]>([]);
  const [membersList, setMembersList] = useState<PendingMember[]>([]);
  const [previewMembers, setPreviewMembers] = useState<PendingMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [localVersion, setLocalVersion] = useState(0);

  const refresh = useCallback(() => {
    setLocalVersion(v => v + 1);
  }, []);

  useEffect(() => {
    const handleMembersUpdated = () => setLocalVersion(v => v + 1);
    window.addEventListener('bolao-members-updated', handleMembersUpdated);
    window.addEventListener('storage', handleMembersUpdated);
    return () => {
      window.removeEventListener('bolao-members-updated', handleMembersUpdated);
      window.removeEventListener('storage', handleMembersUpdated);
    };
  }, []);

  useEffect(() => {
    if (!isNativeApk) {
      setUsersList([]);
      setMembersList([]);
      setLoading(false);
      return subscribePreviewSandboxMembers((list) => {
        setPreviewMembers(list as PendingMember[]);
      });
    }

    let unsubUsers = () => {};
    let unsubMembers = () => {};

    try {
      unsubUsers = onSnapshot(collection(db, 'users'), (snapshot) => {
        const list = snapshot.docs.map(d => ({
          id: d.id,
          collectionName: 'users' as const,
          ...d.data()
        })) as PendingMember[];
        setUsersList(list);
        setLoading(false);
      }, (err) => {
        console.warn('Erro ao escutar users para pedidos pendentes:', err);
        setLoading(false);
      });
    } catch (e) {
      console.warn('Falha no snapshot de users:', e);
    }

    try {
      unsubMembers = onSnapshot(collection(db, 'members'), (snapshot) => {
        const list = snapshot.docs.map(d => ({
          id: d.id,
          collectionName: 'members' as const,
          ...d.data()
        })) as PendingMember[];
        setMembersList(list);
        setLoading(false);
      }, (err) => {
        console.warn('Erro ao escutar members para pedidos pendentes:', err);
        setLoading(false);
      });
    } catch (e) {
      console.warn('Falha no snapshot de members:', e);
    }

    return () => {
      unsubUsers();
      unsubMembers();
    };
  }, []);

  const allMembers = useMemo(() => {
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

    let localList: any[] = [];
    if (isNativeApk) {
      try {
        const localSaved = localStorage.getItem('bolao_local_members');
        if (localSaved) {
          const parsed = JSON.parse(localSaved);
          if (Array.isArray(parsed)) localList = parsed;
        }
      } catch (err) {
        console.warn('Erro ao ler bolao_local_members:', err);
      }
    }

    const merged = isNativeApk
      ? mergeParticipantsLists(usersList, membersList, localList)
      : mergeParticipantsLists([], previewMembers, []);

    return merged.filter((m: any) => {
      if (m.rejected === true || m.status === 'recusado') return false;
      const ids = [m.id, m.userDocId, m.memberDocId].filter(Boolean).map(String);
      if (m.approved === true && ids.some(id => rejectedSet.has(id))) {
        return true;
      }
      return !ids.some(id => rejectedSet.has(id));
    }) as PendingMember[];
  }, [usersList, membersList, previewMembers, localVersion]);

  const pendingJoinRequests = useMemo(() => {
    return allMembers.filter(
      (m: any) =>
        m.approved === false &&
        m.rejected !== true &&
        m.active !== false &&
        m.archived !== true &&
        m.status !== 'inativo' &&
        m.status !== 'recusado'
    );
  }, [allMembers]);

  // Solicitações de alteração de cotas isoladas pelo bolão ativo (suporta Mega-Sena e Lotofácil)
  const pendingQuotaRequests = useMemo(() => {
    return allMembers.filter((m: any) => {
      if (
        m.approved === false ||
        m.rejected === true ||
        m.active === false ||
        m.archived === true ||
        m.status === 'inativo' ||
        m.status === 'recusado'
      ) {
        return false;
      }
      const req = getPoolQuotaRequest(m, activePoolId, isPrincipalLotofacilPool);
      return Boolean(req && req.status === 'Pendente');
    });
  }, [allMembers, activePoolId, isPrincipalLotofacilPool]);

  // Membros ativos com pagamento pendente no bolão ativo
  const unpaidMembers = useMemo(() => {
    return allMembers.filter((m: any) => {
      if (
        m.approved === false ||
        m.rejected === true ||
        m.active === false ||
        m.archived === true ||
        m.status === 'inativo' ||
        m.status === 'recusado'
      ) {
        return false;
      }
      const payState = getPoolPaymentState(m, activePoolId, isPrincipalLotofacilPool);
      return payState.paymentStatus === 'Pendente';
    });
  }, [allMembers, activePoolId, isPrincipalLotofacilPool]);

  const totalPendingCount = pendingJoinRequests.length + pendingQuotaRequests.length;

  return (
    <PendingRequestsContext.Provider
      value={{
        allMembers,
        pendingJoinRequests,
        pendingQuotaRequests,
        unpaidMembers,
        totalPendingCount,
        loading,
        refresh
      }}
    >
      {children}
    </PendingRequestsContext.Provider>
  );
}

export function usePendingRequests() {
  const context = useContext(PendingRequestsContext);
  if (!context) {
    throw new Error('usePendingRequests deve ser utilizado dentro de um PendingRequestsProvider');
  }
  return context;
}
