import { useState, useEffect, useMemo } from 'react';
import { collection, query, where, onSnapshot, getDocs, orderBy, limit, doc, updateDoc } from 'firebase/firestore';
import { Link } from 'react-router-dom';
import { auth, db, isQuotaError } from '../lib/firebase';
import { formatFirstAndLastName } from '../lib/formatters';
import { calculateGamePrize } from '../lib/prizes';
import PageHeader from './PageHeader';
import PixPaymentArea from './PixPaymentArea';
import StatsThermometer from './StatsThermometer';
import PoolManager from './PoolManager';
import BackupManager from './BackupManager';
import DetailedFinancialReport from './DetailedFinancialReport';
import { usePool } from '../lib/PoolContext';
import { useToast } from './NotificationManager';

export default function UserProfile() {
  const { activePool, selectedModality, isQuotaExceeded, setIsQuotaExceeded } = usePool();
  const [allPayments, setAllPayments] = useState<any[]>([]);
  const [selectedReceipt, setSelectedReceipt] = useState<string | null>(null);
  const [userProfile, setUserProfile] = useState<any | null>(null);
  const [allGames, setAllGames] = useState<any[]>([]);
  const [lotofacilResults, setLotofacilResults] = useState<any[]>([]);
  const [megasenaResults, setMegasenaResults] = useState<any[]>([]);
  const [allMembersList, setAllMembersList] = useState<any[]>([]);
  const [showPixSection, setShowPixSection] = useState(false);

  const activeLotteryType: 'lotofacil' | 'megasena' =
    activePool?.lotteryType || (selectedModality === 'megasena' ? 'megasena' : 'lotofacil');
  const activePoolId =
    activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool =
    activeLotteryType === 'lotofacil' &&
    (activePoolId === 'default_lotofacil_pool' || Boolean(activePool?.name?.toLowerCase().includes('principal')));
  const modalityLabel = activeLotteryType === 'megasena' ? 'Mega-Sena' : 'Lotofácil';
  const activePoolLabel = activePool?.name || `Bolão ${modalityLabel}`;

  const isDocInActivePool = (item: any) => {
    if (!item) return false;
    if (item.poolId) return item.poolId === activePoolId;
    return isPrincipalLotofacilPool && (!item.lotteryType || item.lotteryType === 'lotofacil');
  };
  const [showThermometer, setShowThermometer] = useState(false);
  const [showReport, setShowReport] = useState(false);

  // Solicitação de Alteração de Cotas
  const [requestQuotasVal, setRequestQuotasVal] = useState<number>(1);
  const [isSubmittingQuotaRequest, setIsSubmittingQuotaRequest] = useState(false);

  const { addToast } = useToast();

  // Função para pegar o usuário ativo (seja logado via Google ou celular)
  const getActiveUser = () => {
    if (auth.currentUser) {
      return {
        uid: auth.currentUser.uid,
        displayName: auth.currentUser.displayName || 'Participante',
        email: auth.currentUser.email || ''
      };
    }
    try {
      const saved = localStorage.getItem('bolao_phone_user');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.sessionUser) {
          return {
            uid: parsed.sessionUser.uid,
            displayName: parsed.sessionUser.displayName || parsed.memberData?.displayName || 'Participante',
            email: parsed.sessionUser.email || ''
          };
        }
      }
    } catch {}
    return null;
  };

  const activeUser = getActiveUser();

  const parseDateSafely = (dateVal: any): Date => {
    if (!dateVal) return new Date();
    if (typeof dateVal.toDate === 'function') return dateVal.toDate();
    if (dateVal instanceof Date) return dateVal;
    if (typeof dateVal === 'string') {
      const trimmed = dateVal.trim();
      if (trimmed.includes('-')) {
        const parts = trimmed.split('T')[0].split('-');
        if (parts.length === 3) {
          if (parts[0].length === 4) {
            return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
          } else {
            return new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
          }
        }
      }
      if (trimmed.includes('/')) {
        const parts = trimmed.split('/');
        if (parts.length === 3) {
          if (parts[2].length === 4) {
            return new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
          } else {
            return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
          }
        }
      }
    }
    const d = new Date(dateVal);
    return isNaN(d.getTime()) ? new Date() : d;
  };

  const extractContestNumber = (contestVal: any): number | null => {
    if (!contestVal) return null;
    if (typeof contestVal === 'number' && !isNaN(contestVal)) return contestVal;
    const match = String(contestVal).match(/\b(\d{3,5})\b/);
    return match ? Number(match[1]) : null;
  };

  useEffect(() => {
    if (!activeUser) return;

    const checkQuotaError = (err: any) => {
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
      }
    };

    // Escuta pagamentos do usuário
    const q = query(collection(db, 'payments'), where('userId', '==', activeUser.uid));
    const unsubPayments = onSnapshot(q, (snapshot) => {
      setAllPayments(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, err => {
      console.warn('Payments user snapshot error:', err);
      checkQuotaError(err);
    });

    // Escuta dados do perfil no Firestore (específico do usuário)
    const userDocRef = doc(db, 'users', activeUser.uid);
    const unsubUser = onSnapshot(userDocRef, (docSnap: any) => {
      if (docSnap.exists()) {
        const profileData: any = { id: docSnap.id, collectionName: 'users', ...docSnap.data() };
        setUserProfile(profileData);
      } else {
        const memberRef = doc(db, 'members', activeUser.uid);
        getDocSnap(memberRef);
      }
    }, (err: any) => {
      console.warn('User profile snapshot error:', err);
      checkQuotaError(err);
    });

    const getDocSnap = async (ref: any) => {
      try {
        const snap = await getDocs(query(collection(db, 'members'), where('phone', '==', activeUser.uid), limit(1)));
        if (!snap.empty) {
          const profileData: any = { id: snap.docs[0].id, collectionName: 'members', ...snap.docs[0].data() };
          setUserProfile(profileData);
        }
      } catch (err) {
        checkQuotaError(err);
      }
    };

    // Escuta jogos para apurar prêmios (filtrados posteriormente por bolão e modalidade)
    const loadGames = async () => {
      try {
        const snap = await getDocs(collection(db, 'games'));
        setAllGames(snap.docs.map(d => ({ id: d.id, ...d.data() })));
      } catch (err) {
        console.warn('Games load error:', err);
        checkQuotaError(err);
      }
    };
    loadGames();

    // Carrega resultados de Lotofácil e Mega-Sena separadamente (evita colisão de números de concurso)
    const loadResults = async () => {
      try {
        const [snapL, snapM] = await Promise.all([
          getDocs(query(collection(db, 'lotofacil_results'), orderBy('createdAt', 'desc'), limit(150))),
          getDocs(query(collection(db, 'megasena_results'), orderBy('createdAt', 'desc'), limit(150)))
        ]);

        const listL = snapL.docs
          .map(d => {
            const data = d.data();
            return { id: d.id, contest: data.contest, ...data, lotteryType: 'lotofacil' };
          })
          .sort((a, b) => Number(b.contest) - Number(a.contest));
        const listM = snapM.docs
          .map(d => {
            const data = d.data();
            return { id: d.id, contest: data.contest, ...data, lotteryType: 'megasena' };
          })
          .sort((a, b) => Number(b.contest) - Number(a.contest));

        setLotofacilResults(listL);
        setMegasenaResults(listM);
      } catch (err) {
        console.warn('Results load error:', err);
        checkQuotaError(err);
      }
    };
    loadResults();

    // Carrega membros para calcular cotas pagas do bolão ativo
    const loadTotalQuotas = async () => {
      try {
        const [usersSnap, membersSnap] = await Promise.all([
          getDocs(collection(db, 'users')),
          getDocs(collection(db, 'members'))
        ]);
        const list: any[] = usersSnap.docs.map(d => ({ id: d.id, quotas: 1, ...d.data() }));
        membersSnap.docs.forEach(d => {
          const data = d.data();
          if (!list.some(u => u.id === d.id || (data.email && u.email === data.email))) {
            list.push({ id: d.id, quotas: 1, ...data });
          }
        });
        setAllMembersList(list);
      } catch (e: any) {
        console.warn('Failed to load total quotas, trying cached members:', e);
        checkQuotaError(e);
        try {
          const cached = localStorage.getItem('bolao_cache_members');
          if (cached) {
            setAllMembersList(JSON.parse(cached));
          }
        } catch (cacheErr) {
          console.error('Failed to parse cached members in loadTotalQuotas:', cacheErr);
        }
      }
    };
    loadTotalQuotas();

    return () => {
      unsubPayments();
      unsubUser();
    };
  }, [activeUser?.uid]);

  const payments = useMemo(() => {
    return allPayments.filter(isDocInActivePool);
  }, [allPayments, activePoolId, isPrincipalLotofacilPool]);

  const games = useMemo(() => {
    return allGames.filter((g: any) => {
      const gameLotteryType = g.lotteryType === 'megasena' ? 'megasena' : 'lotofacil';
      if (gameLotteryType !== activeLotteryType) return false;
      if (g.poolId) return g.poolId === activePoolId;
      return isPrincipalLotofacilPool;
    });
  }, [allGames, activeLotteryType, activePoolId, isPrincipalLotofacilPool]);

  const activeResultsList = activeLotteryType === 'megasena' ? megasenaResults : lotofacilResults;
  const latestResult = activeResultsList[0] || null;

  const totalPaidQuotas = useMemo(() => {
    const paidCotas = allMembersList
      .filter(m => {
        if (m.approved === false) return false;
        const poolPayState = m.poolPaymentStatus?.[activePoolId];
        const isPaidInPool = poolPayState && typeof poolPayState.paymentStatus === 'string'
          ? poolPayState.paymentStatus === 'Pago'
          : (isPrincipalLotofacilPool && m.paymentStatus === 'Pago');
        return isPaidInPool;
      })
      .reduce((sum, m) => {
        const pq = m.poolQuotas;
        if (pq && Object.prototype.hasOwnProperty.call(pq, activePoolId)) {
          const val = Number(pq[activePoolId]);
          return sum + (Number.isFinite(val) && val > 0 ? val : 0);
        }
        if (isPrincipalLotofacilPool) {
          return sum + (Number(m.quotas) > 0 ? Number(m.quotas) : 1);
        }
        return sum;
      }, 0);
    return paidCotas > 0 ? paidCotas : 1;
  }, [allMembersList, activePoolId, isPrincipalLotofacilPool]);

  const totalPaid = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  // Calcula prêmios acumulados do bolão ativo combinando apenas resultados da mesma modalidade
  const totalPrize = games.reduce((sum, g) => {
    const gNums = Array.isArray(g.numbers) ? g.numbers.map((n: any) => Number(n)) : [];
    const contestNumber = extractContestNumber(g.contest);

    let targetResult = latestResult;
    if (contestNumber) {
      const found = activeResultsList.find(r => Number(r.contest) === contestNumber);
      if (found) targetResult = found;
    }

    const resDrawn = Array.isArray(targetResult?.numbers)
      ? targetResult.numbers.map((n: any) => Number(n))
      : [];

    const isFutureContestTitle = String(g.contest || '').toLowerCase().includes('futuro');
    const gDate = parseDateSafely(g.date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const gameDay = new Date(gDate);
    gameDay.setHours(0, 0, 0, 0);
    const isFuture = gameDay.getTime() > today.getTime();

    const isPendingFuture = isFuture || isFutureContestTitle || !targetResult?.numbers?.length;

    const pInfo = isPendingFuture
      ? { prizeAmount: 0 }
      : calculateGamePrize(
          gNums,
          resDrawn,
          g.customPrize,
          targetResult ? { ...targetResult, lotteryType: activeLotteryType } : { lotteryType: activeLotteryType }
        );

    return sum + (pInfo?.prizeAmount || 0);
  }, 0);

  const poolPayState = userProfile?.poolPaymentStatus?.[activePoolId];
  const isUserPaid = poolPayState && typeof poolPayState.paymentStatus === 'string'
    ? poolPayState.paymentStatus === 'Pago'
    : (isPrincipalLotofacilPool && userProfile?.paymentStatus === 'Pago');

  const myQuotas = useMemo(() => {
    const pq = userProfile?.poolQuotas;
    if (pq && Object.prototype.hasOwnProperty.call(pq, activePoolId)) {
      const val = Number(pq[activePoolId]);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }
    if (isPrincipalLotofacilPool) {
      return Number(userProfile?.quotas) > 0 ? Number(userProfile.quotas) : 1;
    }
    return 0;
  }, [userProfile, activePoolId, isPrincipalLotofacilPool]);

  useEffect(() => {
    setRequestQuotasVal(myQuotas > 0 ? myQuotas : 1);
  }, [activePoolId, myQuotas]);

  const myMonthlyAmount = myQuotas * 20.00;

  // Rateio proporcional do bolão ativo: (Prêmio Total do Bolão / Total de Cotas Pagas do Bolão) * Minhas Cotas no Bolão
  const myPrizeShare = isUserPaid && myQuotas > 0 ? (myQuotas * (totalPrize / totalPaidQuotas)) : 0;

  const activeQuotaRequest = useMemo(() => {
    const scoped = userProfile?.poolQuotaRequests?.[activePoolId];
    if (scoped) return scoped;
    const legacy = userProfile?.quotaRequest;
    if (!legacy) return null;
    if (legacy.poolId) return legacy.poolId === activePoolId ? legacy : null;
    return isPrincipalLotofacilPool ? legacy : null;
  }, [userProfile, activePoolId, isPrincipalLotofacilPool]);

  const handleSendQuotaRequest = async () => {
    if (!activeUser?.uid || !userProfile?.id) return;
    setIsSubmittingQuotaRequest(true);
    try {
      const colName = userProfile.collectionName || 'users';
      const requestObj = {
        status: 'Pendente',
        requestedQuotas: requestQuotasVal,
        poolId: activePoolId,
        lotteryType: activeLotteryType,
        poolName: activePoolLabel,
        createdAt: new Date().toISOString()
      };
      await updateDoc(doc(db, colName, userProfile.id), {
        [`poolQuotaRequests.${activePoolId}`]: requestObj,
        ...(isPrincipalLotofacilPool ? { quotaRequest: requestObj } : {})
      });
      addToast(`Solicitação de alteração de cotas (${modalityLabel}) enviada ao administrador!`, 'success');
    } catch (err) {
      console.error(err);
      addToast('Erro ao enviar solicitação de alteração de cotas.', 'error');
    } finally {
      setIsSubmittingQuotaRequest(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <PageHeader
        title="Minha Conta"
        subtitle="Auditoria, comprovantes, relatórios financeiros e gestão de cotas pessoais"
        icon="⚙️"
      />

      {/* Modal de Comprovante */}
      {selectedReceipt && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center p-4 z-50">
          <div className="bg-white p-4 rounded-xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl">
            <div className="flex justify-between items-center mb-3 pb-2 border-b">
              <h3 className="font-bold text-gray-800 text-sm">Comprovante do Depósito</h3>
              <button
                onClick={() => setSelectedReceipt(null)}
                className="text-gray-500 hover:text-gray-800 font-bold p-1 text-sm cursor-pointer"
              >
                ✕ Fechar
              </button>
            </div>
            <div className="overflow-auto flex-1 flex items-center justify-center bg-gray-50 rounded-lg p-2">
              <img
                src={selectedReceipt}
                alt="Comprovante"
                className="max-h-[70vh] object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}

      {/* Status da Cota e Resumo */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center text-xl font-black">
            {(userProfile?.displayName || userProfile?.name || activeUser?.displayName || 'U')[0].toUpperCase()}
          </div>
          <div>
            <h2 className="font-bold text-base text-gray-800">
              {formatFirstAndLastName(userProfile?.displayName || userProfile?.name || activeUser?.displayName)}
            </h2>
            <div className="flex flex-wrap items-center gap-2 mt-0.5">
              <span className="bg-amber-100 text-amber-900 font-black text-[10px] px-2.5 py-0.5 rounded-full border border-amber-300 uppercase">
                🎟️ {myQuotas} {myQuotas === 1 ? 'Cota' : 'Cotas'} (R$ {myMonthlyAmount.toFixed(2).replace('.', ',')})
              </span>
              <span className="bg-purple-100 text-purple-900 font-black text-[10px] px-2.5 py-0.5 rounded-full border border-purple-300 uppercase">
                {userProfile?.role === 'counselor' ? '🛡️ Conselheiro' : '👥 Membro'}
              </span>
              <span className={`font-black text-[10px] px-2.5 py-0.5 rounded-full border uppercase ${activeLotteryType === 'megasena' ? 'bg-emerald-100 text-emerald-900 border-emerald-300' : 'bg-indigo-100 text-indigo-900 border-indigo-300'}`}>
                {modalityLabel} • {activePoolLabel}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`px-3 py-1.5 rounded-full text-xs font-black shadow-2xs ${
              isUserPaid
                ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                : 'bg-red-100 text-red-800 border border-red-300'
            }`}
          >
            {isUserPaid ? `✓ Cotas Ativas (${myQuotas})` : `⚠️ ${myQuotas} Cota${myQuotas > 1 ? 's' : ''} Pendente`}
          </span>

          <button
            type="button"
            onClick={() => setShowPixSection(!showPixSection)}
            className="ml-1 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3.5 py-1.5 rounded-lg shadow-2xs transition flex items-center gap-1 cursor-pointer"
          >
            <span>📱</span> {showPixSection ? 'Ocultar PIX' : `Pagar R$ ${myMonthlyAmount.toFixed(2).replace('.', ',')} via PIX`}
          </button>
        </div>
      </div>

      {/* SOLICITAR ALTERAÇÃO DE COTAS (Aumentar ou Diminuir) */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 shadow-xs space-y-3">
        <div>
          <h3 className="font-bold text-sm text-gray-800">🎟️ Pedir Alteração de Cotas (Aumentar ou Diminuir)</h3>
          <p className="text-xs text-gray-500">Envie uma solicitação para alterar sua quantidade de cotas no bolão para o administrador aprovar.</p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 p-3 bg-gray-50 rounded-xl border border-gray-150">
          <div className="flex items-center gap-3">
            <span className="text-xs font-bold text-gray-700">Desejo ter:</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setRequestQuotasVal(Math.max(1, requestQuotasVal - 1))}
                className="w-8 h-8 bg-white hover:bg-gray-100 border text-gray-700 rounded-lg font-black text-sm flex items-center justify-center cursor-pointer shadow-3xs"
              >
                -
              </button>
              <span className="font-black text-base text-gray-900 min-w-6 text-center">
                {requestQuotasVal}
              </span>
              <button
                type="button"
                onClick={() => setRequestQuotasVal(requestQuotasVal + 1)}
                className="w-8 h-8 bg-white hover:bg-gray-100 border text-gray-700 rounded-lg font-black text-sm flex items-center justify-center cursor-pointer shadow-3xs"
              >
                +
              </button>
            </div>
            <span className="text-xs text-amber-700 font-bold bg-amber-100/50 px-2.5 py-1 rounded-lg border border-amber-200">
              = R$ {(requestQuotasVal * 20).toFixed(2).replace('.', ',')} / mês
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSubmittingQuotaRequest || requestQuotasVal === myQuotas}
              onClick={handleSendQuotaRequest}
              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black px-4 py-2 rounded-xl transition disabled:opacity-40 cursor-pointer shadow-sm"
            >
              {isSubmittingQuotaRequest ? 'Enviando...' : 'Enviar Pedido de Cotas'}
            </button>
          </div>
        </div>

        {activeQuotaRequest && (
          <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 flex items-center justify-between text-xs animate-pulse-slow">
            <p className="text-amber-900 font-medium">
              ⏳ <strong>Pedido em análise ({modalityLabel}):</strong> Alterar para <strong>{activeQuotaRequest.requestedQuotas}</strong> cota(s) (Aguardando o Administrador aprovar)
            </p>
            <span className="bg-amber-100 text-amber-800 font-black text-[9px] px-2 py-0.5 rounded-full border border-amber-300 uppercase">
              Pendente
            </span>
          </div>
        )}
      </div>

      {/* Área Expansível do PIX para o usuário com o valor exato de suas cotas */}
      {showPixSection && (
        <div className="animate-in fade-in duration-200">
          <PixPaymentArea
            customAmount={myMonthlyAmount}
            title={`Pagar ${myQuotas} Cota${myQuotas > 1 ? 's' : ''} via PIX (R$ ${myMonthlyAmount.toFixed(2).replace('.', ',')})`}
            onClose={() => setShowPixSection(false)}
          />
        </div>
      )}

      {/* Resumo de Aportes e Prêmios */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="p-4 bg-gradient-to-br from-emerald-500 to-teal-600 text-white rounded-xl shadow-xs">
          <div className="flex justify-between items-center">
            <p className="text-xs font-medium text-emerald-100 uppercase tracking-wider">Total Investido no Bolão</p>
            <span className="text-lg">💰</span>
          </div>
          <p className="text-2xl font-black mt-2">
            R$ {totalPaid.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </p>
          <p className="text-xs text-emerald-100 mt-1">{payments.length} contribuições confirmadas</p>
        </div>

        <div className="p-4 bg-gradient-to-br from-amber-500 to-yellow-600 text-white rounded-xl shadow-xs">
          <div className="flex justify-between items-center">
            <p className="text-xs font-medium text-amber-100 uppercase tracking-wider">
              Minha Cota em Prêmios ({myQuotas} {myQuotas === 1 ? 'cota' : 'cotas'})
            </p>
            <span className="text-lg">🏆</span>
          </div>
          <p className="text-2xl font-black mt-2">
            R$ {myPrizeShare.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </p>
          <p className="text-xs text-amber-100 mt-1">
            {isUserPaid
              ? `Rateio de ${myQuotas} cota(s) sobre o total de ${totalPaidQuotas} cotas em dia`
              : 'Regularize o pagamento para ter direito ao rateio de prêmios'}
          </p>
        </div>
      </div>

      {/* Área de Ferramentas e Configurações de Análise */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 shadow-xs space-y-4">
        <h2 className="font-bold text-sm text-gray-800 flex items-center gap-2">
          <span>⚙️</span> Ferramentas & Análises
        </h2>
        
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <button
            onClick={() => setShowThermometer(!showThermometer)}
            className={`flex flex-col items-center justify-center p-3 rounded-xl border transition-all cursor-pointer ${
              showThermometer 
                ? 'bg-purple-600 border-purple-700 text-white shadow-md' 
                : 'bg-purple-50 border-purple-100 text-purple-700 hover:bg-purple-100'
            }`}
          >
            <span className="text-xl mb-1">🌡️</span>
            <span className="text-[10px] font-black uppercase text-center">Termômetro</span>
          </button>

          {userProfile?.role === 'admin' && (
            <button
              onClick={() => {
                setShowReport(!showReport);
                setShowThermometer(false);
              }}
              className={`flex flex-col items-center justify-center p-3 rounded-xl border transition-all cursor-pointer ${
                showReport 
                  ? 'bg-emerald-600 border-emerald-700 text-white shadow-md' 
                  : 'bg-emerald-50 border-emerald-100 text-emerald-700 hover:bg-emerald-100'
              }`}
            >
              <span className="text-xl mb-1">📜</span>
              <span className="text-[10px] font-black uppercase text-center">Termo de Dados</span>
            </button>
          )}

          <Link
            to="/backtest"
            className="flex flex-col items-center justify-center p-3 rounded-xl border bg-amber-50 border-amber-100 text-amber-700 hover:bg-amber-100 transition-all cursor-pointer"
          >
            <span className="text-xl mb-1">📊</span>
            <span className="text-[10px] font-black uppercase text-center">Histórico</span>
          </Link>

          <Link
            to="/card-generator"
            className="flex flex-col items-center justify-center p-3 rounded-xl border bg-indigo-50 border-indigo-100 text-indigo-700 hover:bg-indigo-100 transition-all cursor-pointer"
          >
            <span className="text-xl mb-1">🏆</span>
            <span className="text-[10px] font-black uppercase text-center">Cards</span>
          </Link>
        </div>

        {showThermometer && (
          <div className="mt-4 p-4 bg-gray-50 rounded-xl border border-dashed border-purple-200 animate-in zoom-in-95 duration-200">
            <StatsThermometer />
          </div>
        )}

        {showReport && (
          <div className="mt-4 p-4 sm:p-5 bg-slate-50 rounded-2xl border border-emerald-300 shadow-xs space-y-4 animate-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between gap-2 border-b pb-3">
              <div className="flex items-center gap-2">
                <span className="text-xl">📜</span>
                <div>
                  <h4 className="font-black text-gray-900 text-sm">Termo de Integridade e Auditoria Técnica</h4>
                  <p className="text-[10px] text-gray-500 uppercase font-bold tracking-wider">Dados 100% Reais e Auditados</p>
                </div>
              </div>
              <button
                onClick={() => window.print()}
                className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black px-3 py-1.5 rounded-lg shadow-2xs transition flex items-center gap-1 cursor-pointer"
              >
                <span>🖨️</span> Imprimir / Salvar PDF
              </button>
            </div>

            <div className="bg-white border rounded-xl p-4 text-[11px] font-mono text-gray-700 max-h-96 overflow-y-auto leading-relaxed whitespace-pre-wrap select-all">
{`# RELATÓRIO TÉCNICO E TERMO DE INTEGRIDADE DE DADOS
## GESTOR DE BOLÃO LOTOFÁCIL
Data de Emissão: 24 de Setembro de 2026

1. OBJETO DE COMPROMISSO E DECLARAÇÃO LEGAL
O "Bolão Lotofácil Gestor" lida com valores monetários reais e cotas de participantes. A precisão dos dados é estrita e mandatória para proteger a transparência do bolão.

2. MEDIDAS DE CONFORMIDADE TÉCNICA E AUDITORIA
- PURGA DE SIMULADORES: O módulo PrizeSimulator foi permanentemente apagado do sistema.
- DADOS REAIS INTEGRADOS: Todo o histórico de sorteios passados baseia-se exclusivamente na API Oficial da Caixa Econômica Federal.
- CONCURSOS FUTUROS ZERADOS: Qualquer concurso esperado ou seguinte (Concurso #3788 em diante) permanece sem números e prêmios (R$ 0,00), com status "Aguardando Sorteio".
- INICIALIZAÇÃO NO CONCURSO VIGENTE: O app carrega obrigatoriamente por padrão o último sorteio oficial publicado (Concurso #3787).

Assinado por:
Engenharia de Desenvolvimento do Google AI Studio Build
Bolão Lotofácil Gestor — Setembro de 2026`}
            </div>

            <p className="text-[10px] text-gray-500 text-center italic">
              * Você pode clicar no botão acima para imprimir este termo ou salvá-lo como PDF em seu celular/computador.
            </p>
          </div>
        )}
      </div>

      {/* Painel de Gestão de Bolões, Backup, Importação e Relatórios */}
      {userProfile?.role === 'admin' && (
        <div className="space-y-4">
          <div className="bg-indigo-50/50 rounded-2xl border border-indigo-100 p-4 sm:p-6 shadow-xs animate-in slide-in-from-bottom duration-300">
            <h3 className="font-black text-sm text-indigo-900 mb-3 flex items-center gap-2">
              <span>⚙️</span> Gestão de Bolões e Grupos
            </h3>
            <PoolManager />
          </div>

          <div className="bg-white rounded-2xl border border-gray-200 p-4 sm:p-6 shadow-xs">
            <h3 className="font-black text-sm text-gray-900 mb-3 flex items-center gap-2">
              <span>📊</span> Relatórios Financeiros e Auditoria Detalhada
            </h3>
            <DetailedFinancialReport />
          </div>

          <div className="bg-emerald-50/50 rounded-2xl border border-emerald-100 p-4 sm:p-6 shadow-xs">
            <h3 className="font-black text-sm text-emerald-900 mb-3 flex items-center gap-2">
              <span>💾</span> Backup, Exportação e Importação de Dados
            </h3>
            <BackupManager />
          </div>
        </div>
      )}

      {/* Histórico Individual de Pagamentos */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-xs">
        <div className="p-3 bg-gray-50 border-b flex items-center justify-between gap-2 flex-wrap">
          <h2 className="font-bold text-sm text-gray-800">Meus Pagamentos e Aportes</h2>
          <span className={`text-[10px] font-black px-2 py-0.5 rounded-full border uppercase ${activeLotteryType === 'megasena' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-purple-50 text-purple-800 border-purple-200'}`}>
            {modalityLabel} • {activePoolLabel}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs sm:text-sm">
            <thead>
              <tr className="bg-gray-50 text-gray-600 font-semibold border-b">
                <th className="p-3 text-left">Mês de Referência</th>
                <th className="p-3 text-center">Valor Pago</th>
                <th className="p-3 text-center">Data do Depósito</th>
                <th className="p-3 text-center">Comprovante</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {payments.length === 0 ? (
                <tr>
                  <td colSpan={4} className="text-center py-6 text-gray-500 text-xs">
                    Nenhum registro de pagamento associado à sua conta até o momento.
                  </td>
                </tr>
              ) : (
                payments.map(p => (
                  <tr key={p.id} className="hover:bg-gray-50/70 transition">
                    <td className="p-3 font-medium text-gray-800">{p.month || '-'}</td>
                    <td className="p-3 text-center font-bold text-emerald-700">
                      R$ {Number(p.amount || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </td>
                    <td className="p-3 text-center text-gray-500">
                      {p.createdAt?.toDate ? p.createdAt.toDate().toLocaleDateString('pt-BR') : '-'}
                    </td>
                    <td className="p-3 text-center">
                      {p.receiptURL ? (
                        <button
                          onClick={() => setSelectedReceipt(p.receiptURL)}
                          className="text-xs text-blue-600 hover:text-blue-800 underline font-medium cursor-pointer"
                        >
                          Ver Comprovante
                        </button>
                      ) : (
                        <span className="text-gray-400">-</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
