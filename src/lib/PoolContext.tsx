import React, { createContext, useContext, useState, useEffect, useRef, useMemo } from 'react';
import { collection, query, onSnapshot, orderBy, addDoc, updateDoc, deleteDoc, doc, serverTimestamp } from 'firebase/firestore';
import { db, isQuotaError, isNativeApk } from './firebase';

export interface Pool {
  id: string;
  name: string;
  description?: string;
  type: 'monthly' | 'special' | 'daily';
  lotteryType?: 'lotofacil' | 'megasena';
  active: boolean;
  createdAt: any;
  currentContest?: number | null;
}

interface PoolInput {
  name: string;
  description?: string;
  type: 'monthly' | 'special' | 'daily';
  lotteryType: 'lotofacil' | 'megasena';
}

interface PoolContextType {
  pools: Pool[];
  filteredPools: Pool[];
  activePool: Pool;
  setActivePoolId: (id: string) => void;
  selectedModality: 'lotofacil' | 'megasena';
  setSelectedModality: (modality: 'lotofacil' | 'megasena') => void;
  loading: boolean;
  ensureDefaultPool: (lotteryType?: 'lotofacil' | 'megasena') => Promise<string>;
  createPool: (data: PoolInput) => Promise<string>;
  updatePool: (id: string, patch: Partial<Pick<Pool, 'name' | 'description' | 'type' | 'active'>>) => Promise<void>;
  deletePool: (id: string) => Promise<void>;
  isQuotaExceeded: boolean;
  setIsQuotaExceeded: (val: boolean) => void;
}

export const DEFAULT_LOTOFACIL_POOL: Pool = {
  id: 'default_lotofacil_pool',
  name: 'Bolão Principal - Lotofácil',
  description: 'Bolão oficial da Lotofácil',
  type: 'monthly',
  lotteryType: 'lotofacil',
  active: true,
  createdAt: new Date(0)
};

export const DEFAULT_MEGASENA_POOL: Pool = {
  id: 'default_megasena_pool',
  name: 'Bolão Principal - Mega-Sena',
  description: 'Bolão oficial da Mega-Sena',
  type: 'monthly',
  lotteryType: 'megasena',
  active: true,
  createdAt: new Date(0)
};

const PREVIEW_POOLS_KEY = 'bolao_preview_sandbox_pools';

function readPreviewPools(): Pool[] {
  try {
    const raw = localStorage.getItem(PREVIEW_POOLS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const hasLoto = parsed.some(p => (p.lotteryType || 'lotofacil') === 'lotofacil');
        const hasMega = parsed.some(p => p.lotteryType === 'megasena');
        const result = [...parsed];
        if (!hasLoto) result.push(DEFAULT_LOTOFACIL_POOL);
        if (!hasMega) result.push(DEFAULT_MEGASENA_POOL);
        return result;
      }
    }
  } catch {}
  return [DEFAULT_LOTOFACIL_POOL, DEFAULT_MEGASENA_POOL];
}

function savePreviewPools(list: Pool[]) {
  try {
    localStorage.setItem(PREVIEW_POOLS_KEY, JSON.stringify(list));
  } catch {}
}

const PoolContext = createContext<PoolContextType | undefined>(undefined);

export function PoolProvider({ children }: { children: React.ReactNode }) {
  const [pools, setPools] = useState<Pool[]>(() => (isNativeApk ? [] : readPreviewPools()));
  const [selectedModality, setSelectedModalityState] = useState<'lotofacil' | 'megasena'>(() => {
    try {
      const saved = localStorage.getItem('bolao_selected_modality');
      return saved === 'megasena' ? 'megasena' : 'lotofacil';
    } catch {
      return 'lotofacil';
    }
  });

  const [activePoolId, setActivePoolId] = useState<string | null>(() => {
    try {
      return localStorage.getItem('activePoolId');
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(true);
  const [isQuotaExceeded, setIsQuotaExceeded] = useState(false);
  const creatingModalityRef = useRef<Set<string>>(new Set());

  const ensureDefaultPool = async (lotteryType: 'lotofacil' | 'megasena' = 'lotofacil'): Promise<string> => {
    const isMega = lotteryType === 'megasena';
    const fallbackId = isMega ? DEFAULT_MEGASENA_POOL.id : DEFAULT_LOTOFACIL_POOL.id;

    if (!isNativeApk) {
      const current = readPreviewPools();
      const existing = current.find(p => (p.lotteryType || 'lotofacil') === lotteryType);
      if (existing) {
        setActivePoolId(existing.id);
        try { localStorage.setItem('activePoolId', existing.id); } catch {}
        return existing.id;
      }
      const nextPool = isMega ? DEFAULT_MEGASENA_POOL : DEFAULT_LOTOFACIL_POOL;
      const next = [...current, nextPool];
      savePreviewPools(next);
      setPools(next);
      setActivePoolId(nextPool.id);
      try { localStorage.setItem('activePoolId', nextPool.id); } catch {}
      return nextPool.id;
    }

    if (creatingModalityRef.current.has(lotteryType)) {
      return fallbackId;
    }
    creatingModalityRef.current.add(lotteryType);
    try {
      const docRef = await addDoc(collection(db, 'pools'), {
        name: isMega ? 'Bolão Principal - Mega-Sena' : 'Bolão Principal - Lotofácil',
        description: isMega ? 'Bolão oficial da Mega-Sena' : 'Bolão oficial da Lotofácil',
        type: 'monthly',
        lotteryType,
        active: true,
        createdAt: serverTimestamp()
      });
      setActivePoolId(docRef.id);
      try { localStorage.setItem('activePoolId', docRef.id); } catch {}
      return docRef.id;
    } catch (e) {
      console.warn('Erro ao criar bolão padrão no Firestore:', e);
      if (isQuotaError(e)) setIsQuotaExceeded(true);
      return fallbackId;
    } finally {
      creatingModalityRef.current.delete(lotteryType);
    }
  };

  useEffect(() => {
    if (!isNativeApk) {
      const list = readPreviewPools();
      setPools(list);
      const matching =
        list.find(p => p.id === activePoolId && (p.lotteryType || 'lotofacil') === selectedModality) ||
        list.find(p => (p.lotteryType || 'lotofacil') === selectedModality && p.active) ||
        list.find(p => (p.lotteryType || 'lotofacil') === selectedModality) ||
        (selectedModality === 'megasena' ? DEFAULT_MEGASENA_POOL : DEFAULT_LOTOFACIL_POOL);
      setActivePoolId(matching.id);
      setLoading(false);
      return;
    }

    const q = query(collection(db, 'pools'), orderBy('createdAt', 'desc'));
    const unsubscribe = onSnapshot(q, async (snapshot) => {
      const poolsList = snapshot.docs.map(d => ({ id: d.id, ...d.data() } as Pool));
      setPools(poolsList);

      const modalityPools = poolsList.filter(p => (p.lotteryType || 'lotofacil') === selectedModality);
      if (modalityPools.length > 0) {
        const found = modalityPools.find(p => p.id === activePoolId);
        if (!found) {
          const firstActive = modalityPools.find(p => p.active) || modalityPools[0];
          setActivePoolId(firstActive.id);
          try { localStorage.setItem('activePoolId', firstActive.id); } catch {}
        }
      } else {
        await ensureDefaultPool(selectedModality);
      }
      setLoading(false);
    }, (error) => {
      console.warn('Erro ao escutar coleção de pools:', error);
      if (isQuotaError(error)) setIsQuotaExceeded(true);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [selectedModality]);

  const setSelectedModality = (modality: 'lotofacil' | 'megasena') => {
    setSelectedModalityState(modality);
    try {
      localStorage.setItem('bolao_selected_modality', modality);
    } catch {}

    const modalityPools = pools.filter(p => (p.lotteryType || 'lotofacil') === modality);
    const matchingPool = modalityPools.find(p => p.active) || modalityPools[0];
    if (matchingPool) {
      setActivePoolId(matchingPool.id);
      try {
        localStorage.setItem('activePoolId', matchingPool.id);
      } catch {}
    } else {
      void ensureDefaultPool(modality);
    }
  };

  const handleSetActivePoolId = (id: string) => {
    setActivePoolId(id);
    try { localStorage.setItem('activePoolId', id); } catch {}
    const target = pools.find(p => p.id === id);
    if (target) {
      const mod: 'lotofacil' | 'megasena' = target.lotteryType === 'megasena' ? 'megasena' : 'lotofacil';
      setSelectedModalityState(mod);
      try {
        localStorage.setItem('bolao_selected_modality', mod);
      } catch {}
    }
  };

  const createPool = async (data: PoolInput): Promise<string> => {
    if (!isNativeApk) {
      const newPool: Pool = {
        id: `preview_pool_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: data.name.trim(),
        description: (data.description || '').trim(),
        type: data.type,
        lotteryType: data.lotteryType,
        active: true,
        createdAt: new Date().toISOString()
      };
      const next = [newPool, ...pools];
      savePreviewPools(next);
      setPools(next);
      return newPool.id;
    }

    const docRef = await addDoc(collection(db, 'pools'), {
      name: data.name.trim(),
      description: (data.description || '').trim(),
      type: data.type,
      lotteryType: data.lotteryType,
      active: true,
      createdAt: serverTimestamp()
    });
    return docRef.id;
  };

  const updatePool = async (
    id: string,
    patch: Partial<Pick<Pool, 'name' | 'description' | 'type' | 'active'>>
  ): Promise<void> => {
    if (!isNativeApk) {
      const next = pools.map(p => (p.id === id ? { ...p, ...patch } : p));
      savePreviewPools(next);
      setPools(next);
      return;
    }
    await updateDoc(doc(db, 'pools', id), patch);
  };

  const deletePool = async (id: string): Promise<void> => {
    if (!isNativeApk) {
      const next = pools.filter(p => p.id !== id);
      savePreviewPools(next);
      setPools(next);
      if (activePoolId === id) {
        const remaining = next.filter(p => (p.lotteryType || 'lotofacil') === selectedModality);
        const nextActive = remaining[0] || (selectedModality === 'megasena' ? DEFAULT_MEGASENA_POOL : DEFAULT_LOTOFACIL_POOL);
        setActivePoolId(nextActive.id);
        try { localStorage.setItem('activePoolId', nextActive.id); } catch {}
      }
      return;
    }
    await deleteDoc(doc(db, 'pools', id));
  };

  // Nunca faz fallback cruzado para bolão da outra modalidade
  const filteredPools = useMemo(
    () => pools.filter(p => (p.lotteryType || 'lotofacil') === selectedModality),
    [pools, selectedModality]
  );

  const activePool: Pool = useMemo(
    () =>
      filteredPools.find(p => p.id === activePoolId) ||
      filteredPools.find(p => p.active) ||
      filteredPools[0] ||
      (selectedModality === 'megasena' ? DEFAULT_MEGASENA_POOL : DEFAULT_LOTOFACIL_POOL),
    [filteredPools, activePoolId, selectedModality]
  );

  return (
    <PoolContext.Provider
      value={{
        pools,
        filteredPools,
        activePool,
        setActivePoolId: handleSetActivePoolId,
        selectedModality,
        setSelectedModality,
        loading,
        ensureDefaultPool,
        createPool,
        updatePool,
        deletePool,
        isQuotaExceeded,
        setIsQuotaExceeded
      }}
    >
      {children}
    </PoolContext.Provider>
  );
}

export function usePool() {
  const context = useContext(PoolContext);
  if (context === undefined) {
    throw new Error('usePool must be used within a PoolProvider');
  }
  return context;
}
