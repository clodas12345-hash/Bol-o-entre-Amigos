import React, { createContext, useContext, useState, useEffect, useRef, useMemo } from 'react';
import { collection, query, onSnapshot, orderBy, addDoc, updateDoc, deleteDoc, doc, serverTimestamp, getDocs, setDoc } from 'firebase/firestore';
import { db, isQuotaError } from './firebase';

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

const PoolContext = createContext<PoolContextType | undefined>(undefined);

export function PoolProvider({ children }: { children: React.ReactNode }) {
  const [pools, setPools] = useState<Pool[]>([]);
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

    if (creatingModalityRef.current.has(lotteryType)) {
      return fallbackId;
    }
    creatingModalityRef.current.add(lotteryType);
    try {
      // Verifica diretamente no servidor antes de criar qualquer bolão padrão (evita duplicatas)
      const existingSnap = await getDocs(collection(db, 'pools'));
      const existingForModality = existingSnap.docs
        .map(d => ({ id: d.id, ...d.data() } as Pool))
        .filter(p => (p.lotteryType || 'lotofacil') === lotteryType);

      if (existingForModality.length > 0) {
        const chosen = existingForModality.find(p => p.active) || existingForModality[0];
        setActivePoolId(chosen.id);
        try { localStorage.setItem('activePoolId', chosen.id); } catch {}
        return chosen.id;
      }

      await setDoc(doc(db, 'pools', fallbackId), {
        name: isMega ? 'Bolão Principal - Mega-Sena' : 'Bolão Principal - Lotofácil',
        description: isMega ? 'Bolão oficial da Mega-Sena' : 'Bolão oficial da Lotofácil',
        type: 'monthly',
        lotteryType,
        active: true,
        createdAt: serverTimestamp()
      }, { merge: true });
      setActivePoolId(fallbackId);
      try { localStorage.setItem('activePoolId', fallbackId); } catch {}
      return fallbackId;
    } catch (e) {
      console.warn('Erro ao criar bolão padrão no Firestore:', e);
      if (isQuotaError(e)) setIsQuotaExceeded(true);
      return fallbackId;
    } finally {
      creatingModalityRef.current.delete(lotteryType);
    }
  };

  useEffect(() => {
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
      } else if (!snapshot.metadata.fromCache) {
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
    } else if (pools.length > 0) {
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
    await updateDoc(doc(db, 'pools', id), patch);
  };

  const deletePool = async (id: string): Promise<void> => {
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
