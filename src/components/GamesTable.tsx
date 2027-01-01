import { useState, useEffect, useMemo, useRef } from 'react';
import { collection, onSnapshot, query, where, orderBy, limit, deleteDoc, doc, getDoc, getDocs, addDoc, setDoc, writeBatch, serverTimestamp } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { db, isQuotaError } from '../lib/firebase';
import { useToast } from './NotificationManager';
import { usePool } from '../lib/PoolContext';
import { useResponsiveLayout, formatAnyDateBR, buildWhatsAppUrl } from '../lib/formatters';
import { calculateGamePrize, MEGASENA_STATS, LOTOFACIL_STATS, getCorrectGameCost } from '../lib/prizes';
import PrizeSplitModal from './PrizeSplitModal';
import ContestHistoryChecker from './ContestHistoryChecker';
import StatsThermometer from './StatsThermometer';
import LottoFlyerGenerator from './LottoFlyerGenerator';
import VolantesHistoryComparator from './VolantesHistoryComparator';
import GameHistory, { parseDateSafely } from './GameHistory';
import EditGameModal from './EditGameModal';
import { triggerResultNotification } from '../lib/autoNotificationService';
import { notifyWinningPrize, sendAppNotification, requestNotificationPermission, syncMissingGamesTwoHourReminders } from '../lib/notifications';
import { usePermissions } from '../lib/PermissionsContext';
import { fetchLotteryResultDirectly } from '../lib/apiHelper';
import {
  isDrawDay,
  getNextDrawDate,
  isNationalHoliday,
  formatDateBR,
  getDrawHourForDate,
  getDrawTimeTextForDate,
  getGoogleCalendarByDay,
  calculateNextTenDaysForecast,
  CustomBlockedDatesMap,
  getStoredCustomBlockedDates,
  saveStoredCustomBlockedDates
} from '../lib/drawCalendar';
import { CalendarClock, CalendarCheck, CalendarX, Plus, X } from 'lucide-react';
import { useData } from '../lib/DataContext';
import TenDayGamePlanner from './TenDayGamePlanner';
import TicketAndResultModal from './TicketAndResultModal';
import SafeModal from './SafeModal';
import LiveManualChecker, { LiveCheckerTicket, buildLiveCheckerWhatsAppMessage } from './LiveManualChecker';

interface GamesTableProps {
  onOpenNewGame?: () => void;
}

export default function GamesTable({ onOpenNewGame }: GamesTableProps) {
  const { addToast } = useToast();
  const { activePool, isQuotaExceeded, setIsQuotaExceeded } = usePool();
  const { isMobile } = useResponsiveLayout(640);
  const { can, isAdmin, isCounselor } = usePermissions();
  const isAdminOrCounselor = isAdmin || isCounselor;

  const canCreateGames = can('games_create');
  const canDeleteGames = can('games_delete');
  const canEditOfficialResult = can('games_official_result_edit');

  const { 
    games: cloudGames, 
    members: cloudMembers, 
    lotofacilResults, 
    megasenaResults, 
    latestLotofacil, 
    latestMegasena,
    gamesReady: cloudGamesReady
  } = useData();

  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const isMegaSena = activePool?.lotteryType === 'megasena';
  
  const currentLotteryType: 'lotofacil' | 'megasena' = isMegaSena ? 'megasena' : 'lotofacil';
  const isDefaultOrPrincipalPool = Boolean(
    !activePool?.id ||
    activePool.id === 'default_lotofacil_pool' ||
    activePool.id === 'default_megasena_pool' ||
    activePool.name?.toLowerCase().includes('principal')
  );

  const games = useMemo(() => {
    return cloudGames.filter(g => {
      if (deletedIds.has(g.id)) return false;
      const gIsMega = g.lotteryType === 'megasena' || g.type === 'megasena' || g.poolId === 'default_megasena_pool';
      if (isMegaSena) {
        if (!gIsMega) return false;
        if (activePool?.id && !isDefaultOrPrincipalPool) {
          return g.poolId === activePool.id;
        }
        if (activePool?.id === 'default_megasena_pool') {
          return !g.poolId || g.poolId === 'default_megasena_pool';
        }
        return true;
      } else {
        if (gIsMega) return false;
        // Preserva jogos legados da Lotofácil sem poolId/lotteryType no bolão principal
        if (activePool?.id && !isDefaultOrPrincipalPool && !activePool.name?.toLowerCase().includes('lotofácil')) {
          return g.poolId === activePool.id;
        }
        return true;
      }
    });
  }, [cloudGames, deletedIds, isMegaSena, activePool?.id, activePool?.name, isDefaultOrPrincipalPool]);

  const members = cloudMembers;
  const savedResultsList = isMegaSena ? megasenaResults : lotofacilResults;
  const [latestResult, setLatestResult] = useState<any | null>(null);

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [gameToEdit, setGameToEdit] = useState<any | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<any | null>(null);
  const [isDeletingGroup, setIsDeletingGroup] = useState(false);
  const [selectedTicketModal, setSelectedTicketModal] = useState<{ game: any; initialTab: 'ticket' | 'result_pdf' } | null>(null);

  const baselineBetsRef = useRef<{ initialized: boolean; activeCount: number; maxTs: number }>({
    initialized: false,
    activeCount: 0,
    maxTs: 0
  });

  useEffect(() => {
    setLatestResult(isMegaSena ? latestMegasena : latestLotofacil);
  }, [isMegaSena, latestLotofacil, latestMegasena]);

  const [gamesReady, setGamesReady] = useState(false);
  useEffect(() => {
    if (cloudGamesReady) setGamesReady(true);
  }, [cloudGamesReady]);

  const [renewalPopupDismissed, setRenewalPopupDismissed] = useState(() => {
    try {
      const storedDate = localStorage.getItem('bolao_renewal_dismissed_date');
      const todayKey = new Date().toISOString().split('T')[0];
      return storedDate === todayKey;
    } catch {
      return false;
    }
  });
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [showVolantesComparator, setShowVolantesComparator] = useState(false);
  const [showThermometer, setShowThermometer] = useState(false);
  const [showPrizeTable, setShowPrizeTable] = useState(false);
  const [isUpdatingResult, setIsUpdatingResult] = useState(false);
  const [showManualResultModal, setShowManualResultModal] = useState(false);
  const [showFlyerModal, setShowFlyerModal] = useState(false);
  const [showAlertsModal, setShowAlertsModal] = useState(false);
  const [showTenDayPlanner, setShowTenDayPlanner] = useState(false);
  const [plannerPrefill, setPlannerPrefill] = useState<{ startDateStr?: string; startContest?: number } | null>(null);
  const [customBlockedDates, setCustomBlockedDates] = useState<CustomBlockedDatesMap>(() => getStoredCustomBlockedDates());
  const [pushEnabled, setPushEnabled] = useState(() => {
    return typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted';
  });
  const [manualContest, setManualContest] = useState('');
  const [manualNumbers, setManualNumbers] = useState<number[]>([]);
  const [manualScope, setManualScope] = useState<'contest' | 'all'>('contest');
  const [jumpContestInput, setJumpContestInput] = useState('');

  useEffect(() => {
    const openChecker = () => {
      try {
        sessionStorage.removeItem('bolao_open_manual_checker');
      } catch {}
      setManualContest(prev => prev || (latestResult?.contest ? String(Number(latestResult.contest) + 1) : ''));
      setShowManualResultModal(true);
    };

    try {
      if (sessionStorage.getItem('bolao_open_manual_checker') === '1') {
        openChecker();
      }
    } catch {}

    window.addEventListener('bolao_open_manual_checker', openChecker);
    return () => window.removeEventListener('bolao_open_manual_checker', openChecker);
  }, [latestResult?.contest]);

  const [nextDrawInfo, setNextDrawInfo] = useState<{
    text: string;
    isToday: boolean;
    timeLeft: string;
    statusBadge: string;
  }>(() => {
    const now = new Date();
    const timeText = getDrawTimeTextForDate(now);
    return {
      text: `Hoje às ${timeText}`,
      isToday: true,
      timeLeft: timeText,
      statusBadge: 'Hoje'
    };
  });

  const [currentDayStr, setCurrentDayStr] = useState(() => formatDateBR(new Date()));

  // Calcula o próximo sorteio e mantém o jogo/sorteio do dia ativo até o último minuto do dia (23:59:59)
  useEffect(() => {
    const parseBRDateOnly = (val?: string | null): Date | null => {
      if (!val) return null;
      const clean = String(val).trim().split('T')[0];
      if (clean.includes('/')) {
        const [d, m, y] = clean.split('/').map(Number);
        if (d > 0 && m > 0 && y > 2000) return new Date(y, m - 1, d, 0, 0, 0, 0);
      } else if (clean.includes('-')) {
        const [y, m, d] = clean.split('-').map(Number);
        if (d > 0 && m > 0 && y > 2000) return new Date(y, m - 1, d, 0, 0, 0, 0);
      }
      return null;
    };

    const calculateNextDraw = () => {
      const now = new Date();
      const todayKey = formatDateBR(now);
      setCurrentDayStr(prev => (prev !== todayKey ? todayKey : prev));

      const todayMid = new Date(now);
      todayMid.setHours(0, 0, 0, 0);

      const currentHour = now.getHours();
      const currentMinute = now.getMinutes();

      const lotteryType = (activePool?.lotteryType === 'megasena' ? 'megasena' : 'lotofacil') as 'lotofacil' | 'megasena';

      const apiNextDate = parseBRDateOnly(latestResult?.nextDrawDate);
      const apiNextMatchesToday = Boolean(apiNextDate && apiNextDate.getTime() === todayMid.getTime());
      const apiNextIsFuture = Boolean(apiNextDate && apiNextDate.getTime() > todayMid.getTime());

      const todayDrawCheck = isDrawDay(now, lotteryType);
      const isDrawToday = todayDrawCheck.isDraw || apiNextMatchesToday;
      const todayDrawHour = getDrawHourForDate(now, lotteryType);
      const todayDrawTimeText = getDrawTimeTextForDate(now, lotteryType);

      let targetDate = new Date(now);
      targetDate.setHours(todayDrawHour, 0, 0, 0);

      const isBeforeDrawTime = currentHour < todayDrawHour;
      const isDuringDraw = currentHour === todayDrawHour && currentMinute <= 45;

      let isToday = false;
      let statusBadge = 'Próximo';

      const dayNames = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

      if (isDrawToday) {
        // Mantém como sorteio de hoje até o último minuto do dia (23h59m59s), só mudando na virada do dia (00h00)
        isToday = true;
        if (isBeforeDrawTime) {
          statusBadge = `Hoje às ${todayDrawTimeText}`;
        } else if (isDuringDraw) {
          statusBadge = 'Sorteio em Apuração!';
          setNextDrawInfo({
            text: `Sorteio das ${todayDrawTimeText} em apuração pela Caixa!`,
            isToday: true,
            timeLeft: 'Em andamento',
            statusBadge
          });
          return;
        } else {
          statusBadge = `Sorteio de Hoje (${formatDateBR(now)})`;
          setNextDrawInfo({
            text: `Sorteio de Hoje às ${todayDrawTimeText} (${formatDateBR(now)})`,
            isToday: true,
            timeLeft: 'Até 23h59',
            statusBadge
          });
          return;
        }
      } else {
        const nextDraw = getNextDrawDate(now, lotteryType);
        targetDate = apiNextIsFuture && apiNextDate && apiNextDate.getTime() < nextDraw.date.getTime()
          ? new Date(apiNextDate)
          : new Date(nextDraw.date);
        const nextHour = getDrawHourForDate(targetDate, lotteryType);
        targetDate.setHours(nextHour, 0, 0, 0);
        statusBadge = `${dayNames[targetDate.getDay()]} (${formatDateBR(targetDate)})`;
      }

      const targetTimeText = getDrawTimeTextForDate(targetDate, lotteryType);
      const diffMs = targetDate.getTime() - now.getTime();
      const totalHours = Math.floor(diffMs / (1000 * 60 * 60));
      const totalMinutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

      setNextDrawInfo({
        text: isToday ? `Hoje às ${targetTimeText}` : `${statusBadge} às ${targetTimeText}`,
        isToday,
        timeLeft: totalHours > 0 ? `Faltam ${totalHours}h ${totalMinutes}m` : `Faltam ${Math.max(0, totalMinutes)}m`,
        statusBadge
      });
    };

    calculateNextDraw();
    const interval = setInterval(calculateNextDraw, 15000);
    return () => clearInterval(interval);
  }, [activePool?.lotteryType, latestResult?.nextDrawDate]);

  const handleRequestPushPermission = async () => {
    try {
      const granted = await requestNotificationPermission();
      if (granted) {
        setPushEnabled(true);
        addToast('🔔 Notificações push ativadas com sucesso!', 'success');
        await sendAppNotification('🍀 Bolão Lotofácil: Notificações Ativadas!', {
          body: 'Você receberá avisos automáticos nos dias de sorteio.'
        });
      } else {
        addToast('Permissão de notificações não concedida pelo dispositivo.', 'info');
      }
    } catch {
      addToast('Não foi possível solicitar permissão de notificações.', 'error');
    }
  };

  const handleAddToGoogleCalendar = () => {
    const lotteryType = (isMegaSena ? 'megasena' : 'lotofacil') as 'lotofacil' | 'megasena';
    const nextDraw = getNextDrawDate(new Date(), lotteryType);
    const drawHour = getDrawHourForDate(nextDraw.date, lotteryType);
    const year = nextDraw.date.getFullYear();
    const month = String(nextDraw.date.getMonth() + 1).padStart(2, '0');
    const day = String(nextDraw.date.getDate()).padStart(2, '0');
    const startH = String(drawHour).padStart(2, '0');
    const lotLabel = isMegaSena ? 'Mega-Sena' : 'Lotofácil';
    const title = encodeURIComponent(`🍀 Sorteio Oficial ${lotLabel} - Bolão`);
    const details = encodeURIComponent(
      `Horário oficial Caixa (${isMegaSena ? 'Ter/Qui às 21h e Dom às 11h' : 'Seg a Sex às 21h e Dom às 11h'}). Abra o app do Bolão para conferir!`
    );
    const location = encodeURIComponent('Bolão dos Amigos');
    const dates = `${year}${month}${day}T${startH}0000/${year}${month}${day}T${startH}3000`;
    const recur = encodeURIComponent(`RRULE:FREQ=WEEKLY;BYDAY=${getGoogleCalendarByDay(lotteryType)}`);
    const googleCalendarUrl = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${title}&dates=${dates}&ctz=America%2FSao_Paulo&details=${details}&location=${location}&recur=${recur}`;
    window.open(googleCalendarUrl, '_blank', 'noopener,noreferrer');
    addToast('Abrindo Google Agenda com evento recorrente...', 'info');
  };

  const stats = isMegaSena ? MEGASENA_STATS : LOTOFACIL_STATS;
  const resultsCollection = isMegaSena ? 'megasena_results' : 'lotofacil_results';
  const resultsApi = isMegaSena ? '/api/megasena/results' : '/api/lotofacil/results';

  const handleManualResultSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const expectedCount = isMegaSena ? 6 : 15;
    if (manualNumbers.length !== expectedCount) {
      addToast(`Selecione exatamente ${expectedCount} números para o concurso.`, 'error');
      return;
    }
    const contestNum = Number(manualContest) || 0;
    if (!contestNum) {
      addToast('Informe o número do concurso.', 'error');
      return;
    }
    
    setIsUpdatingResult(true);
    try {
      const formattedData = {
        contest: contestNum,
        date: formatDateBR(new Date()),
        numbers: [...manualNumbers].sort((a, b) => a - b),
        accumulated: false,
        createdAt: new Date(),
        isManual: true
      };

      await setDoc(doc(db, resultsCollection, String(contestNum)), {
        ...formattedData,
        updatedAt: new Date()
      }, { merge: true });
      try {
        localStorage.setItem(
          isMegaSena ? 'bolao_cache_megasena_latest_result' : 'bolao_cache_latest_result',
          JSON.stringify(formattedData)
        );
      } catch {}
      window.dispatchEvent(
        new CustomEvent(isMegaSena ? 'bolao_mega_result_synced' : 'bolao_lottery_result_synced', {
          detail: formattedData
        })
      );

      setLatestResult(formattedData);
      addToast(`Resultado do Concurso #${contestNum} salvo e conferido com sucesso!`, 'success');

      if (formattedData.contest > 0) {
        triggerResultNotification(formattedData.contest);
      }

      setShowManualResultModal(false);
      setManualNumbers([]);
      setManualContest('');
    } catch (err) {
      console.error(err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      addToast('Erro ao salvar resultado manual.', 'error');
    } finally {
      setIsUpdatingResult(false);
    }
  };

  // Filtro de mês de referência para gerenciar meses anteriores e atuais (mantendo mês vigente ativo por padrão)
  const currentMonthStr = useMemo(() => {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${mm}/${yyyy}`;
  }, []);

  const [selectedMonthFilter, setSelectedMonthFilter] = useState<string>(currentMonthStr);

  // Aba selecionada: 'today' (apenas jogos de hoje), 'future' (apostas futuras) ou 'history' (jogos de dias passados)
  const [gamesTab, setGamesTab] = useState<'today' | 'future' | 'history'>('today');

  // Controle de grupos de concursos expandidos/retraídos e limites de renderização rápida (sempre retraído por padrão)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedLimits, setExpandedLimits] = useState<Record<string, number>>({});

  useEffect(() => {
    setExpandedGroups({});
  }, [gamesTab]);

  const isGroupExpanded = (groupKey: string, _isToday?: boolean, _isFirstGroup?: boolean): boolean => {
    return Boolean(expandedGroups[groupKey]);
  };

  const toggleGroup = (groupKey: string, isToday: boolean, isFirstGroup?: boolean) => {
    const current = isGroupExpanded(groupKey, isToday, isFirstGroup);
    setExpandedGroups(prev => ({ ...prev, [groupKey]: !current }));
  };

  // Estado para o Modal de Rateio Automático
  const [splitModalData, setSplitModalData] = useState<{
    totalPrize: number;
    contestName?: string;
  } | null>(null);

  // Busca e navegação com busca prioritária na memória salva local/Firestore
  const handleNavigateContest = async (target: 'prev' | 'next' | number) => {
    if (isUpdatingResult) return;
    const currentNum = Number(latestResult?.contest || 0);
    let targetNum: number;

    if (target === 'prev') {
      targetNum = currentNum > 1 ? currentNum - 1 : currentNum;
    } else if (target === 'next') {
      targetNum = currentNum + 1;
    } else {
      targetNum = target;
    }

    if (!targetNum || targetNum <= 0) {
      addToast('Informe um número de concurso válido.', 'error');
      return;
    }

    if (targetNum === currentNum && currentNum > 0) {
      addToast(`Você já está no Concurso #${currentNum}.`, 'info');
      return;
    }

    // 1. Prioridade absoluta: Buscar na memória salva (Firestore / Cache de resultados)
    const foundInMemory = savedResultsList.find(r => Number(r.contest) === targetNum);
    if (foundInMemory) {
      setLatestResult(foundInMemory);
      return;
    }

    // 2. Se não estiver na memória salva, consulta a API e salva automaticamente no banco para as próximas consultas
    setIsUpdatingResult(true);
    try {
      const data = await fetchLotteryResultDirectly(isMegaSena ? 'megasena' : 'lotofacil', targetNum);
      if (data && Array.isArray(data.numbers) && data.numbers.length === (isMegaSena ? 6 : 15)) {
        setLatestResult(data);
        addToast(`Concurso #${data.contest} carregado com sucesso!`, 'success');
        if (data.contest > 0) {
          triggerResultNotification(data.contest);
        }
      } else {
        addToast(`Aviso: Concurso #${targetNum} ainda não foi apurado ou não está disponível.`, 'info');
      }
    } catch (err: any) {
      console.error("Erro ao buscar concurso:", err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      addToast(`Erro ao carregar Concurso #${targetNum}.`, 'error');
    } finally {
      setIsUpdatingResult(false);
    }
  };

  const handleFetchLatestCaixa = async () => {
    if (isUpdatingResult) return;
    setIsUpdatingResult(true);
    addToast('🔄 Buscando resultado oficial mais recente da Caixa...', 'info');
    try {
      const data = await fetchLotteryResultDirectly(isMegaSena ? 'megasena' : 'lotofacil', 'latest');
      if (data && Array.isArray(data.numbers) && data.numbers.length === (isMegaSena ? 6 : 15)) {
        setLatestResult(data);
        addToast(`🎉 Concurso #${data.contest} atualizado com sucesso!`, 'success');
        if (data.contest > 0) {
          triggerResultNotification(data.contest);
        }
      } else {
        addToast('Não foi possível obter o resultado oficial mais recente no momento. Tente novamente em instantes.', 'error');
      }
    } catch (err: any) {
      console.error("Erro ao buscar resultado da Caixa:", err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      addToast(`Erro ao atualizar resultado: ${err.message || 'Tente novamente.'}`, 'error');
    } finally {
      setIsUpdatingResult(false);
    }
  };

  // O carregamento e sincronização agora são feitos globalmente via DataContext.
  // GamesTable apenas consome e filtra os dados.

  // O carregamento e sincronização agora são feitos globalmente via DataProvider (DataContext.tsx).
  // GamesTable apenas consome e filtra os dados reativos.

  const drawnNumbers: number[] = Array.isArray(latestResult?.numbers)
    ? latestResult.numbers.map((n: any) => Number(n))
    : [];

  const handleDeleteGame = async (gameId: string) => {
    const target = uniqueGames.find((g: any) => g.id === gameId);
    const idsToDelete: string[] = Array.isArray(target?._duplicateIds) && target._duplicateIds.length > 0
      ? target._duplicateIds.map(String)
      : [String(gameId)];
    const idSet = new Set(idsToDelete);

    // Atualização otimista imediata da interface (0ms de latência percebida)
    setDeletedIds(prev => {
      const next = new Set(prev);
      idSet.forEach(id => next.add(id));
      return next;
    });
    setDeletingId(null);

    try {
      const cached = localStorage.getItem('bolao_cache_games');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          localStorage.setItem('bolao_cache_games', JSON.stringify(parsed.filter((g: any) => !idSet.has(String(g.id)))));
        }
      }
    } catch {}

    try {
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Timeout')), 3500)
      );
      if (idsToDelete.length === 1) {
        await Promise.race([deleteDoc(doc(db, 'games', idsToDelete[0])), timeoutPromise]);
      } else {
        const batch = writeBatch(db);
        idsToDelete.forEach(id => batch.delete(doc(db, 'games', id)));
        await Promise.race([batch.commit(), timeoutPromise]);
      }
      addToast('Aposta removida com sucesso.', 'info');
    } catch (err: any) {
      if (err?.message === 'Timeout') {
        console.warn('Timeout ao remover aposta no Firebase, mantida remoção local.');
        addToast('Aposta removida localmente (Modo Offline).', 'info');
      } else {
        console.warn('Aviso ao deletar jogo:', err);
        if (isQuotaError(err)) setIsQuotaExceeded(true);
        addToast('Aposta removida localmente.', 'info');
      }
    }
  };

  const handleConfirmDeleteGroup = async () => {
    if (!groupToDelete || !groupToDelete.games || groupToDelete.games.length === 0) {
      setGroupToDelete(null);
      return;
    }

    const currentGroup = groupToDelete;
    const idsToRemove = new Set<string>();
    currentGroup.games.forEach((g: any) => {
      if (Array.isArray(g._duplicateIds) && g._duplicateIds.length > 0) {
        g._duplicateIds.forEach((id: any) => idsToRemove.add(String(id)));
      } else if (g.id) {
        idsToRemove.add(String(g.id));
      }
    });
    const count = currentGroup.games.length;
    const title = currentGroup.contestTitle;

    // 1. FECHA O MODAL IMEDIATAMENTE - a tela NUNCA mais fica presa
    setGroupToDelete(null);
    setIsDeletingGroup(false);

    // 2. Atualização otimista imediata da lista na tela (0ms)
    setDeletedIds(prev => {
      const next = new Set(prev);
      idsToRemove.forEach(id => next.add(id));
      return next;
    });

    // 3. Atualiza cache local imediatamente
    try {
      const cached = localStorage.getItem('bolao_cache_games');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          const updated = parsed.filter((g: any) => !idsToRemove.has(g.id));
          localStorage.setItem('bolao_cache_games', JSON.stringify(updated));
        }
      }
    } catch {}

    addToast(`Excluindo ${count} aposta(s) do ${title}...`, 'info');

    // 4. Executa no banco com timeout seguro de 3.5s para evitar travamento em modo offline/desconectado
    try {
      const allIdsList = Array.from(idsToRemove).filter(Boolean);
      const BATCH_SIZE = 450;
      for (let i = 0; i < allIdsList.length; i += BATCH_SIZE) {
        const chunk = allIdsList.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);
        chunk.forEach((id: string) => {
          batch.delete(doc(db, 'games', id));
        });
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Timeout')), 3500)
        );
        await Promise.race([batch.commit(), timeoutPromise]);
      }

      addToast(`Todas as ${count} apostas do ${title} foram excluídas com sucesso.`, 'success');
    } catch (err: any) {
      if (err?.message === 'Timeout') {
        console.warn('Timeout ao excluir lote no Firebase, mantendo exclusão local.');
        addToast(`${count} apostas removidas localmente (Modo Offline).`, 'success');
      } else {
        console.warn('Aviso ao excluir grupo no Firestore:', err);
        if (isQuotaError(err)) setIsQuotaExceeded(true);
        addToast(`${count} apostas removidas localmente.`, 'info');
      }
    }
  };
  
  const handleDeleteAllArchived = async () => {
    try {
      const archivedGames = games.filter(g => !isGameActiveOrToday(g) && g.id);
      if (archivedGames.length === 0) return;

      const BATCH_SIZE = 450;
      for (let i = 0; i < archivedGames.length; i += BATCH_SIZE) {
        const chunk = archivedGames.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);
        chunk.forEach(g => {
          batch.delete(doc(db, 'games', g.id));
        });
        await batch.commit();
      }
      addToast(`${archivedGames.length} apostas arquivadas foram removidas com sucesso.`, 'success');
    } catch (err) {
      console.error('Erro ao excluir histórico de apostas:', err);
      if (isQuotaError(err)) setIsQuotaExceeded(true);
      addToast('Erro ao limpar histórico de apostas.', 'error');
    }
  };

  const extractContestNumber = (contestVal: any): number | null => {
    if (!contestVal) return null;
    if (typeof contestVal === 'number' && !isNaN(contestVal)) return contestVal;
    const match = String(contestVal).match(/\b(\d{3,5})\b/);
    return match ? Number(match[1]) : null;
  };

  // Determina se a aposta é ativa (sorteio hoje ou em data futura) ou arquivada (passada / anos anteriores)
  const getGameDateInfo = (game: any) => {
    const contestNumber = extractContestNumber(game?.contestNumber || game?.contest);
    const targetResult = contestNumber ? savedResultsList.find(r => Number(r.contest) === contestNumber) : null;
    const maxOfficialContest = savedResultsList.reduce((max, r) => {
      const c = Number(r?.contest) || 0;
      return c > max ? c : max;
    }, 0);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentYear = today.getFullYear();
    const currentMonth = today.getMonth() + 1;

    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    let gDate = parseDateSafely(game?.date || targetResult?.date, game?.month, contestNumber);

    // Se a aposta tiver month ou concurso de ano anterior mas data de hoje por engano, corrige para o ano correto
    if (game?.month && typeof game.month === 'string' && game.month.includes('/')) {
      const [mPart, yPart] = game.month.split('/').map(Number);
      const normY = yPart > 0 && yPart < 100 ? 2000 + yPart : yPart;
      if (normY >= 2000 && normY < currentYear && gDate.getFullYear() === currentYear) {
        gDate = new Date(normY, (mPart >= 1 && mPart <= 12 ? mPart : 1) - 1, Math.min(gDate.getDate(), 28), 12, 0, 0);
      }
    }

    if (!gDate || isNaN(gDate.getTime())) {
      return { 
        gDate: null, 
        dayTimestamp: today.getTime(),
        isToday: true, 
        isTomorrow: false,
        isFuture: false, 
        isPast: false, 
        isActive: true, 
        dateStr: 'Data não informada' 
      };
    }

    const gameDay = new Date(gDate);
    gameDay.setHours(0, 0, 0, 0);

    const dayTimestamp = gameDay.getTime();
    const isPastDate = dayTimestamp < today.getTime();

    let isPastMonthRef = false;
    if (game?.month && typeof game.month === 'string' && game.month.includes('/')) {
      const [mRef, yRef] = game.month.split('/').map(Number);
      const normYRef = yRef > 0 && yRef < 100 ? 2000 + yRef : yRef;
      if (normYRef > 2000 && (normYRef < currentYear || (normYRef === currentYear && mRef < currentMonth))) {
        isPastMonthRef = true;
      }
    }

    const isAlreadyDrawnContest = Boolean(
      (targetResult && Array.isArray(targetResult.numbers) && targetResult.numbers.length > 0) ||
      (contestNumber && maxOfficialContest > 0 && contestNumber < maxOfficialContest)
    );

    const isUpcomingUndrawnContest = Boolean(
      contestNumber &&
      maxOfficialContest > 0 &&
      contestNumber > maxOfficialContest &&
      !(targetResult && Array.isArray(targetResult.numbers) && targetResult.numbers.length > 0)
    );

    let isPast = isPastDate || isPastMonthRef || isAlreadyDrawnContest;
    let isToday = !isPast && dayTimestamp === today.getTime();
    let isTomorrow = !isPast && dayTimestamp === tomorrow.getTime();
    let isFuture = !isPast && dayTimestamp > today.getTime();

    if (isUpcomingUndrawnContest) {
      isPast = false;
      const isTodayDraw = isDrawDay(today, currentLotteryType).isDraw;
      const isImmediateNext = contestNumber === maxOfficialContest + 1;
      if (dayTimestamp === today.getTime() || (isImmediateNext && isTodayDraw && dayTimestamp <= today.getTime())) {
        isToday = true;
        isTomorrow = false;
        isFuture = false;
      } else {
        isToday = false;
        isFuture = true;
      }
    }

    // Arquivamento automático: jogos cuja data de sorteio já passou, são de anos anteriores ou concursos já sorteados vão para o Histórico!
    const isActive = isToday || isFuture;
    const dateStr = formatDateBR(gDate);
    const derivedMonth = `${String(gDate.getMonth() + 1).padStart(2, '0')}/${gDate.getFullYear()}`;
    const month = (game?.month && game.month.includes('/') && !game.month.endsWith(String(currentYear)) ? game.month : derivedMonth) || derivedMonth;

    return { gDate, dayTimestamp, isToday, isTomorrow, isFuture, isPast, isActive, dateStr, month };
  };

  const isGameActiveOrToday = (game: any): boolean => {
    return getGameDateInfo(game).isActive;
  };

  // Deduplicação visual por concurso/data + dezenas (evita somar apostas repetidas entre pools diferentes)
  // Mantém _duplicateIds para que a exclusão também remova cópias duplicadas no banco, preservando o doc mais completo.
  const uniqueGames = useMemo(() => {
    const scoreGameRichness = (item: any) => {
      let s = 0;
      if (item.receiptURL) s += 100;
      if (item.resultPdfUrl) s += 50;
      if (item.contestNumber) s += 20;
      if (Number(item.prizeAmount || item.customPrize || item.prize || 0) > 0) s += 15;
      if (item.poolId === '0DRBnlkx90Mmksh4fBiW' || item.poolId === 'rogpErtXy1dZNMrgN97X') s += 10;
      return s;
    };

    const map = new Map<string, any>();
    const result: any[] = [];
    games.forEach(g => {
      const cNum = extractContestNumber(g.contestNumber || g.contest);
      const dateInfo = getGameDateInfo(g);
      const rawNums = Array.isArray(g.numbers)
        ? g.numbers.map((n: any) => Number(n)).filter((n: number) => !isNaN(n)).sort((a: number, b: number) => a - b)
        : [];
      const numbersKey = rawNums.join('-');
      const gIsMega =
        g.lotteryType === 'megasena' ||
        g.type === 'megasena' ||
        g.poolId === 'default_megasena_pool' ||
        (rawNums.length > 0 && (rawNums.length <= 10 || rawNums.some(n => n > 25)));
      const gType = gIsMega ? 'megasena' : 'lotofacil';
      const sig = numbersKey ? `${gType}::${cNum || dateInfo.dateStr}::${numbersKey}` : `id::${g.id}`;
      const existing = map.get(sig);
      if (existing) {
        if (g.id && !existing._duplicateIds.includes(String(g.id))) {
          existing._duplicateIds.push(String(g.id));
        }
        if (scoreGameRichness(g) > scoreGameRichness(existing)) {
          const prevIds = existing._duplicateIds;
          const idx = result.indexOf(existing);
          const upgraded = { ...g, _duplicateIds: prevIds };
          map.set(sig, upgraded);
          if (idx >= 0) result[idx] = upgraded;
        }
        return;
      }
      const entry = { ...g, _duplicateIds: g.id ? [String(g.id)] : [] };
      map.set(sig, entry);
      result.push(entry);
    });
    return result;
  }, [games]);

  const gamesWithPrizes = useMemo(() => {
    return uniqueGames.map(game => {
      const gameNumbers: number[] = Array.isArray(game.numbers)
        ? game.numbers.map((n: any) => Number(n))
        : [];
      const dateInfo = getGameDateInfo(game);
      const contestNumber = extractContestNumber(game.contest);

      // Busca se existe o resultado sorteado específico deste concurso no banco
      let foundResultForContest: any = null;
      if (contestNumber) {
        foundResultForContest = savedResultsList.find(r => Number(r.contest) === contestNumber);
      }

      const latestContestNum = latestResult?.contest ? Number(latestResult.contest) : 0;

      // Uma aposta é FUTURA exclusivamente quando NÃO corre no dia de hoje (data estritamente futura)
      const isPendingFuture = Boolean(dateInfo.isFuture && !dateInfo.isToday);

      let targetResult = foundResultForContest || (contestNumber === latestContestNum ? latestResult : null);

      const resDrawn = (targetResult && Array.isArray(targetResult.numbers))
        ? targetResult.numbers.map((n: any) => Number(n))
        : [];

      const savedPrize = Number(game.prizeAmount || game.customPrize || game.prize || game.resultPdfPrizeAmount || 0);
      const savedHits = Number(game.hits || game.resultPdfHitsCount || 0);

      const prizeInfo = isPendingFuture && savedPrize <= 0
        ? {
            hits: 0,
            prizeAmount: 0,
            isWinner: false,
            hitsText: 'Aguardando Sorteio',
            statusText: 'Aposta Futura',
            badgeColor: 'bg-blue-50 text-blue-800 border border-blue-200 font-bold'
          }
        : resDrawn.length === 0
        ? (savedPrize > 0
            ? {
                hits: savedHits || (isMegaSena ? 4 : 11),
                prizeAmount: savedPrize,
                isWinner: true,
                hitsText: `${savedHits || (isMegaSena ? 4 : 11)} Acertos`,
                statusText: `🎉 ${savedHits || (isMegaSena ? 4 : 11)} Acertos (R$ ${savedPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})`,
                badgeColor: 'bg-emerald-600 text-white font-black shadow-xs'
              }
            : dateInfo.isToday
            ? {
                hits: 0,
                prizeAmount: 0,
                isWinner: false,
                hitsText: 'Corre Hoje',
                statusText: 'Aposta do Dia',
                badgeColor: 'bg-emerald-50 text-emerald-800 border border-emerald-300 font-bold'
              }
            : {
                hits: 0,
                prizeAmount: 0,
                isWinner: false,
                hitsText: contestNumber ? `Concurso #${contestNumber} Não Apurado` : 'Aguardando Sorteio',
                statusText: 'Pendente',
                badgeColor: 'bg-amber-50 text-amber-800 border border-amber-200'
              }
          )
        : calculateGamePrize(gameNumbers, resDrawn, game.customPrize ?? (savedPrize > 0 ? savedPrize : undefined), targetResult);

      return {
        ...game,
        gameNumbers,
        prizeInfo,
        contestNumber,
        isPendingFuture,
        contestResultNumbers: resDrawn,
        ...dateInfo
      };
    });
  }, [uniqueGames, savedResultsList, latestResult, currentDayStr]);

  // 1. Jogos exclusivamente de hoje (permanecem até 23:59:59, só mudando na virada do dia às 00:00:00)
  const todayGames = useMemo(() => {
    return gamesWithPrizes.filter(g => g.isToday);
  }, [gamesWithPrizes]);

  // 2. Apostas Futuras (agendadas para dias posteriores a hoje)
  const futureGames = useMemo(() => {
    return gamesWithPrizes.filter(g => g.isFuture && !g.isToday);
  }, [gamesWithPrizes]);

  // 3. Histórico de jogos passados (dias anteriores a hoje)
  const historyGames = useMemo(() => {
    return gamesWithPrizes.filter(g => g.isPast && !g.isToday);
  }, [gamesWithPrizes]);

  // Garante que o concurso mais recente oficial da Caixa fique sempre fixado e exibido na tela
  useEffect(() => {
    if (savedResultsList.length > 0) {
      const validResults = savedResultsList.filter((r: any) => !r.isSimulated && Number(r.contest) > 0);
      const latestOfficial = validResults.length > 0 ? validResults[0] : savedResultsList[0];
      if (latestOfficial && (!latestResult || Number(latestOfficial.contest) > Number(latestResult.contest))) {
        setLatestResult(latestOfficial);
      }
    }
  }, [savedResultsList, isMegaSena]);

  // Consulta automática do sorteio mais recente oficial na Caixa ao inicializar e em segundo plano
  useEffect(() => {
    const autoSyncResult = async () => {
      try {
        const data = await fetchLotteryResultDirectly(isMegaSena ? 'megasena' : 'lotofacil', 'latest');
        if (data && Array.isArray(data.numbers) && data.numbers.length === (isMegaSena ? 6 : 15)) {
          setLatestResult((prev: any) => {
            if (!prev || Number(data.contest) >= Number(prev.contest)) {
              return data;
            }
            return prev;
          });
        }
      } catch (err) {
        console.warn('Silently fetched latest contest error:', err);
      }
    };

    autoSyncResult();

    // Polling automático a cada 60 segundos
    const interval = setInterval(() => {
      autoSyncResult();
    }, 60000);

    return () => clearInterval(interval);
  }, [isMegaSena]);

  // Lista de jogos da aba selecionada ('today' | 'future' | 'history')
  const currentTabGames = useMemo(() => {
    if (gamesTab === 'today') return todayGames;
    if (gamesTab === 'future') return futureGames;
    return historyGames;
  }, [gamesTab, todayGames, futureGames, historyGames]);

  // Lista de meses disponíveis para filtro na aba atual (incluindo o mês vigente)
  const availableMonths = useMemo(() => {
    const monthSet = new Set<string>();
    monthSet.add(currentMonthStr);
    currentTabGames.forEach(g => {
      if (g.month) monthSet.add(g.month);
    });
    return Array.from(monthSet).sort((a, b) => {
      const [mA, yA] = a.split('/').map(Number);
      const [mB, yB] = b.split('/').map(Number);
      if (yA !== yB) return yB - yA;
      return mB - mA;
    });
  }, [currentTabGames, currentMonthStr]);

  // Se o mês vigente não possuir apostas cadastradas, ajusta automaticamente o filtro para 'all' para exibir os jogos
  useEffect(() => {
    if (availableMonths.length > 0 && selectedMonthFilter !== 'all') {
      const hasInSelected = currentTabGames.some(g => g.month === selectedMonthFilter);
      if (!hasInSelected) {
        setSelectedMonthFilter('all');
      }
    }
  }, [availableMonths, currentTabGames, selectedMonthFilter]);

  // Jogos filtrados pelo mês selecionado
  const filteredGames = selectedMonthFilter === 'all'
    ? currentTabGames
    : currentTabGames.filter(g => g.month === selectedMonthFilter);

  // AGRUPAMENTO DOS JOGOS POR CONCURSO / DATA EM ORDEM DE DIAS
  interface ContestGroup {
    key: string;
    contestNumber: number | null;
    contestTitle: string;
    dateStr: string;
    dayTimestamp: number;
    isToday: boolean;
    isTomorrow: boolean;
    isFuture: boolean;
    isPast: boolean;
    games: typeof filteredGames;
    totalCost: number;
    totalPrize: number;
    winningGamesCount: number;
  }

  const groupedGames = useMemo(() => {
    const map = new Map<string, ContestGroup>();

    filteredGames.forEach(game => {
      const cNum = game.contestNumber;
      const key = cNum ? `contest_${cNum}` : `date_${game.dateStr}`;
      
      if (!map.has(key)) {
        map.set(key, {
          key,
          contestNumber: cNum,
          contestTitle: cNum ? `Concurso #${cNum}` : `Sorteio de ${game.dateStr}`,
          dateStr: game.dateStr,
          dayTimestamp: game.dayTimestamp,
          isToday: !!game.isToday,
          isTomorrow: !!game.isTomorrow,
          isFuture: !!game.isFuture,
          isPast: !!game.isPast,
          games: [],
          totalCost: 0,
          totalPrize: 0,
          winningGamesCount: 0
        });
      }

      const group = map.get(key)!;
      group.games.push(game);
      group.totalCost += getCorrectGameCost(game, isMegaSena);
      group.totalPrize += Number(game.prizeInfo.prizeAmount) || 0;
      if (game.prizeInfo.isWinner) {
        group.winningGamesCount++;
      }
      if (game.isToday) group.isToday = true;
      if (game.isTomorrow) group.isTomorrow = true;
    });

    const list = Array.from(map.values());

    // Ordenação dos grupos RIGOROSA POR DIAS
    // Ordenação dos grupos RIGOROSA POR DIAS
    if (gamesTab === 'today' || gamesTab === 'future') {
      // Ordena cronologicamente do dia mais próximo para os dias seguintes
      list.sort((a, b) => {
        if (a.dayTimestamp !== b.dayTimestamp) {
          return a.dayTimestamp - b.dayTimestamp;
        }
        const numA = a.contestNumber || 0;
        const numB = b.contestNumber || 0;
        return numA - numB;
      });
    } else {
      // Histórico: Concursos e dias passados mais recentes primeiro
      list.sort((a, b) => {
        if (a.dayTimestamp !== b.dayTimestamp) {
          return b.dayTimestamp - a.dayTimestamp;
        }
        const numA = a.contestNumber || 0;
        const numB = b.contestNumber || 0;
        return numB - numA;
      });
    }

    return list;
  }, [filteredGames, gamesTab]);

  const expandAllGroups = () => {
    const next: Record<string, boolean> = {};
    groupedGames.forEach(g => { next[g.key] = true; });
    setExpandedGroups(next);
  };

  const collapseAllNonToday = () => {
    setExpandedGroups({});
  };

  const areAllExpanded = groupedGames.length > 0 && groupedGames.every((g, idx) => isGroupExpanded(g.key, !!g.isToday, idx === 0));

  const handleToggleExpandAll = () => {
    if (areAllExpanded) {
      collapseAllNonToday();
    } else {
      expandAllGroups();
    }
  };

  const totalBolaoPrize = gamesTab === 'future'
    ? 0
    : filteredGames.reduce((sum, g) => sum + (g.isPendingFuture ? 0 : (Number(g.prizeInfo?.prizeAmount) || 0)), 0);

  const winningGamesCount = gamesTab === 'future'
    ? 0
    : filteredGames.filter(g => !g.isPendingFuture && g.prizeInfo?.isWinner).length;

  // Estatísticas de faixas de acertos do bolão no concurso atual
  const bolaoTierStats = useMemo(() => {
    if (gamesTab === 'future' || !drawnNumbers || drawnNumbers.length === 0) return null;
    const tiers: Record<number, { count: number; prizeUnit: number; total: number }> = isMegaSena
      ? {
          6: { count: 0, prizeUnit: Number(latestResult?.prize6Amount) || 0, total: 0 },
          5: { count: 0, prizeUnit: Number(latestResult?.prize5Amount) || 0, total: 0 },
          4: { count: 0, prizeUnit: Number(latestResult?.prize4Amount) || 0, total: 0 },
        }
      : {
          15: { count: 0, prizeUnit: Number(latestResult?.prize15Amount) || 0, total: 0 },
          14: { count: 0, prizeUnit: Number(latestResult?.prize14Amount) || 0, total: 0 },
          13: { count: 0, prizeUnit: Number(latestResult?.prize13Amount) || 35.00, total: 0 },
          12: { count: 0, prizeUnit: Number(latestResult?.prize12Amount) || 14.00, total: 0 },
          11: { count: 0, prizeUnit: Number(latestResult?.prize11Amount) || 7.00, total: 0 },
        };

    filteredGames.forEach(g => {
      if (!g.isPendingFuture && g.prizeInfo && !g.isFuture) {
        const hits = g.prizeInfo.hits;
        if (tiers[hits]) {
          tiers[hits].count++;
          tiers[hits].total += g.prizeInfo.prizeAmount;
        }
      }
    });

    return tiers;
  }, [filteredGames, drawnNumbers, latestResult, gamesTab, isMegaSena]);

  const totalPaidQuotasCount = members
    .filter(m => m.paymentStatus === 'Pago')
    .reduce((sum, m) => sum + (Number(m.quotas) > 0 ? Number(m.quotas) : 1), 0);
  const prizePerCota = totalPaidQuotasCount > 0 ? totalBolaoPrize / totalPaidQuotasCount : 0;

  // Disparo automático de notificação nativa/web exclusivamente para as apostas únicas do concurso apurado
  useEffect(() => {
    const contestNum = Number(latestResult?.contest);
    if (!contestNum || !Array.isArray(latestResult?.numbers) || latestResult.numbers.length === 0) return;

    const storageKey = `bolao_prize_notified_contest_${currentLotteryType}_${contestNum}`;
    if (localStorage.getItem(storageKey)) return;

    // Filtra SOMENTE os jogos já deduplicados que pertencem a este concurso específico
    const contestWinningGames = uniqueGames
      .map(g => {
        const gContest = extractContestNumber(g.contestNumber || g.contest);
        if (gContest !== contestNum) return null;
        const nums: number[] = Array.isArray(g.numbers) ? g.numbers.map((n: any) => Number(n)) : [];
        if (nums.length === 0) return null;
        const prizeInfo = calculateGamePrize(nums, latestResult.numbers, g.customPrize, latestResult);
        return prizeInfo.isWinner && prizeInfo.prizeAmount > 0 ? prizeInfo : null;
      })
      .filter(Boolean) as Array<{ hits: number; prizeAmount: number }>;

    if (contestWinningGames.length === 0) return;

    const contestWinCount = contestWinningGames.length;
    const contestTotalPrize = contestWinningGames.reduce((sum, p) => sum + p.prizeAmount, 0);
    const highestHits = contestWinningGames.reduce((max, p) => Math.max(max, p.hits || 0), 0);

    // Trava imediata antes de chamadas assíncronas para evitar disparo duplo
    localStorage.setItem(storageKey, new Date().toISOString());

    const formattedPrize = `R$ ${contestTotalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
    const hitsText = highestHits > 0 ? ` (Maior acerto: ${highestHits} pontos)` : '';
    const betLabel = contestWinCount === 1
      ? `1 aposta premiada no valor de ${formattedPrize}`
      : `${contestWinCount} apostas premiadas somando ${formattedPrize}`;
    const modalityLabel = isMegaSena ? 'Mega-Sena' : 'Lotofácil';

    const prizeDocRef = doc(db, 'notifications', `prize_contest_${currentLotteryType}_${contestNum}`);
    (async () => {
      try {
        const existingSnap = await getDoc(prizeDocRef);
        if (existingSnap.exists()) return;
      } catch {
        // segue se offline
      }

      // 1. Gravação única no Sininho com ID determinístico por modalidade e concurso
      try {
        await setDoc(
          prizeDocRef,
          {
            userId: 'all',
            lotteryType: currentLotteryType,
            title: `🏆 Bolão Premiado na ${modalityLabel} (#${contestNum})!`,
            message: `🎉 Tivemos ${betLabel}${hitsText}. Abra o aplicativo para conferir a premiação e o rateio!`,
            type: 'prize',
            contestNumber: contestNum,
            winningCount: contestWinCount,
            totalPrize: contestTotalPrize,
            highestHits,
            read: false,
            createdAt: serverTimestamp()
          },
          { merge: true }
        );
      } catch (notifErr) {
        console.warn('Erro ao gravar notificação de prêmio no Firestore:', notifErr);
      }

      // 2. Notificação Nativa (Capacitor APK) e Web Push
      notifyWinningPrize(contestNum, contestWinCount, contestTotalPrize, highestHits);

      // 3. Notificação Visual na Tela (Toast)
      addToast(`🏆 PARABÉNS! ${betLabel} no Concurso #${contestNum} (${modalityLabel})!`, 'success');
    })();
  }, [latestResult?.contest, uniqueGames, currentLotteryType, isMegaSena]);

  // Informações sobre a última aposta cadastrada (para alertar 1 dia antes de correr a última aposta)
  const lastBetInfo = useMemo(() => {
    if (gamesWithPrizes.length === 0) {
      return {
        hasAnyBets: false,
        maxDayTimestamp: 0,
        lastDateStr: '',
        lastContestNum: null as number | null,
        diffDaysToLastBet: -999,
        activeOrFutureCount: 0
      };
    }

    let maxTs = 0;
    let lastDateStr = '';
    let lastContestNum: number | null = null;
    let activeOrFutureCount = 0;

    gamesWithPrizes.forEach(g => {
      if (g.isToday || g.isFuture) activeOrFutureCount++;
      const ts = g.dayTimestamp || 0;
      if (ts > maxTs || (ts === maxTs && (g.contestNumber || 0) > (lastContestNum || 0))) {
        maxTs = ts;
        lastDateStr = g.dateStr;
        lastContestNum = g.contestNumber;
      }
    });

    const todayMid = new Date();
    todayMid.setHours(0, 0, 0, 0);
    const diffDaysToLastBet = maxTs > 0
      ? Math.round((maxTs - todayMid.getTime()) / (1000 * 60 * 60 * 24))
      : -999;

    return {
      hasAnyBets: true,
      maxDayTimestamp: maxTs,
      lastDateStr,
      lastContestNum,
      diffDaysToLastBet,
      activeOrFutureCount
    };
  }, [gamesWithPrizes]);

  // Sincroniza datas bloqueadas extras (feriados/pausas) para que o pop-up use exatamente o calendário Caixa configurado
  useEffect(() => {
    const ref = doc(db, 'system_config', 'draw_calendar_overrides');
    const unsub = onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          const map = (data?.blockedDates && typeof data.blockedDates === 'object') ? data.blockedDates : {};
          setCustomBlockedDates(map);
          saveStoredCustomBlockedDates(map);
        }
      },
      () => {}
    );
    return unsub;
  }, []);

  // Previsão exata de quantos jogos fazer para os próximos 10 dias usando o Calendário da Caixa
  const nextTenDaysForecast = useMemo(() => {
    const lotteryType: 'lotofacil' | 'megasena' = isMegaSena ? 'megasena' : 'lotofacil';
    const windowStart = new Date();
    windowStart.setHours(0, 0, 0, 0);

    if (lastBetInfo.maxDayTimestamp > 0 && lastBetInfo.diffDaysToLastBet >= 0) {
      windowStart.setTime(lastBetInfo.maxDayTimestamp);
      windowStart.setDate(windowStart.getDate() + 1);
      windowStart.setHours(0, 0, 0, 0);
    }

    const latestResNum = Number(latestResult?.contest || latestResult?.concurso || 0);
    const poolContestNum = Number(activePool?.currentContest || 0);
    const baseContest = Math.max(
      (lastBetInfo.lastContestNum || 0) + 1,
      latestResNum > 0 ? latestResNum + 1 : 0,
      poolContestNum,
      isMegaSena ? 2800 : 3835
    );

    const forecast = calculateNextTenDaysForecast({
      windowStartDate: windowStart,
      startContestNumber: baseContest,
      calendarDaysCount: 10,
      lotteryType,
      customBlockedDates,
      existingGames: games
    });

    // Calcula média recente de volantes por concurso no bolão para referência adicional
    const contestCounts = new Map<number, number>();
    gamesWithPrizes.forEach((g: any) => {
      if (g.contestNumber) {
        contestCounts.set(g.contestNumber, (contestCounts.get(g.contestNumber) || 0) + 1);
      }
    });
    const recentCounts = Array.from(contestCounts.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, 5)
      .map(([, count]) => count);
    const avgGamesPerContest = recentCounts.length > 0
      ? Math.max(1, Math.round(recentCounts.reduce((s, c) => s + c, 0) / recentCounts.length))
      : 1;

    return {
      ...forecast,
      avgGamesPerContest,
      estimatedTotalFlyers: forecast.recommendedGamesCount * avgGamesPerContest
    };
  }, [isMegaSena, lastBetInfo, latestResult, activePool?.currentContest, customBlockedDates, games, gamesWithPrizes]);

  // Encerra automaticamente o pop-up assim que novas apostas forem subidas na sessão
  useEffect(() => {
    if (!gamesReady) return;
    if (!baselineBetsRef.current.initialized) {
      baselineBetsRef.current = {
        initialized: true,
        activeCount: lastBetInfo.activeOrFutureCount,
        maxTs: lastBetInfo.maxDayTimestamp
      };
      return;
    }

    // Se o admin/conselheiro acabou de subir novas apostas (aumentou a quantidade ativa ou a data final), fecha o pop-up na hora!
    if (
      lastBetInfo.activeOrFutureCount > baselineBetsRef.current.activeCount ||
      lastBetInfo.maxDayTimestamp > baselineBetsRef.current.maxTs ||
      lastBetInfo.diffDaysToLastBet > 1
    ) {
      setRenewalPopupDismissed(true);
      baselineBetsRef.current = {
        initialized: true,
        activeCount: lastBetInfo.activeOrFutureCount,
        maxTs: lastBetInfo.maxDayTimestamp
      };
    }
  }, [gamesReady, lastBetInfo]);

  // Sempre que o usuário reabrir o aplicativo (voltar do segundo plano), reexibe o pop-up se ainda faltar fazer os jogos
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && lastBetInfo.diffDaysToLastBet <= 1) {
        setRenewalPopupDismissed(false);
        baselineBetsRef.current = {
          initialized: true,
          activeCount: lastBetInfo.activeOrFutureCount,
          maxTs: lastBetInfo.maxDayTimestamp
        };
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [lastBetInfo]);

  // Exibe pop-up 1 dia antes de correr a última aposta (ou no dia da última aposta / sem apostas), exclusivo para Admin e Conselheiros no APK nativo
  const showLastBetReminderPopup =
    Capacitor.isNativePlatform() &&
    isAdminOrCounselor &&
    gamesReady &&
    !renewalPopupDismissed &&
    lastBetInfo.diffDaysToLastBet <= 1;

  // Sincroniza notificações nativas a cada 2h nos dias sem jogo feito e dispara lembrete a cada 2h com app aberto
  useEffect(() => {
    if (!gamesReady) return;

    const lotteryType = (isMegaSena ? 'megasena' : 'lotofacil') as 'lotofacil' | 'megasena';
    const coveredDates = Array.from(new Set(gamesWithPrizes.map(g => g.dateStr)));

    // 1. Agenda/cancela alarmes nativos do Android a cada 2h nos dias sem jogos
    syncMissingGamesTwoHourReminders(coveredDates, isAdminOrCounselor, lotteryType);

    if (!isAdminOrCounselor) return;

    const STORAGE_KEY_2H = `bolao_last_2h_missing_games_${activePool?.id || 'main'}`;

    // Se já tem jogo feito hoje, limpa o controle de 2h de hoje
    if (todayGames.length > 0) {
      localStorage.removeItem(STORAGE_KEY_2H);
      return;
    }

    // 2. Se hoje é dia de sorteio e NÃO tem jogo feito, dispara notificação a cada 2h
    const checkAndNotifyEveryTwoHours = () => {
      const now = new Date();
      const todayCheck = isDrawDay(now, lotteryType);
      if (!todayCheck.isDraw) return;

      const lastNotifiedRaw = localStorage.getItem(STORAGE_KEY_2H);
      const lastNotifiedMs = lastNotifiedRaw ? Number(lastNotifiedRaw) : 0;
      const twoHoursMs = 2 * 60 * 60 * 1000;

      if (!lastNotifiedMs || Date.now() - lastNotifiedMs >= twoHoursMs) {
        const todayBR = formatDateBR(now);
        sendAppNotification(`⚠️ Lembrete (2h): Realizar os Jogos do Bolão!`, {
          body: `Hoje (${todayBR}) ainda não há jogos feitos no sistema. Lembre-se de realizar e subir as apostas do bolão!`,
          category: 'missing_games'
        });
        localStorage.setItem(STORAGE_KEY_2H, String(Date.now()));
      }
    };

    checkAndNotifyEveryTwoHours();
    const interval2h = setInterval(checkAndNotifyEveryTwoHours, 60000);
    return () => clearInterval(interval2h);
  }, [gamesReady, gamesWithPrizes, todayGames.length, isAdminOrCounselor, isMegaSena, activePool?.id]);

  return (
    <div className="space-y-4">
      {/* Pop-up Exclusivo Admin e Conselheiros: 1 dia antes de os jogos acabarem com orientação dos próximos 10 dias (Calendário Caixa) */}
      {showLastBetReminderPopup && (
        <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 animate-in fade-in duration-200">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden border border-slate-200">
            <div className="px-5 pt-5 pb-4 border-b border-slate-100 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-xs font-medium text-amber-700 flex items-center gap-1.5">
                  <CalendarClock className="w-3.5 h-3.5 shrink-0" />
                  <span>Administração · Calendário Oficial Caixa</span>
                </p>
                <h3 className="text-lg sm:text-xl font-bold text-slate-900 mt-1 leading-snug">
                  {lastBetInfo.diffDaysToLastBet === 1
                    ? 'Falta 1 dia para os jogos acabarem'
                    : lastBetInfo.diffDaysToLastBet === 0
                    ? 'Hoje corre o último jogo cadastrado'
                    : 'Apostas encerradas — hora de renovar'}
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  {lastBetInfo.diffDaysToLastBet === 1 ? (
                    <>
                      Última aposta registrada corre <strong className="text-slate-900">amanhã ({lastBetInfo.lastDateStr})</strong>
                      {lastBetInfo.lastContestNum ? ` · Concurso #${lastBetInfo.lastContestNum}` : ''}.
                    </>
                  ) : lastBetInfo.diffDaysToLastBet === 0 ? (
                    <>
                      Última aposta registrada corre <strong className="text-slate-900">hoje ({lastBetInfo.lastDateStr})</strong>
                      {lastBetInfo.lastContestNum ? ` · Concurso #${lastBetInfo.lastContestNum}` : ''}.
                    </>
                  ) : (
                    <>
                      Não há apostas ativas para os próximos sorteios
                      {lastBetInfo.lastDateStr ? ` (última foi em ${lastBetInfo.lastDateStr})` : ''}.
                    </>
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRenewalPopupDismissed(true)}
                aria-label="Fechar aviso"
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {/* Destaque principal: Quantos jogos fazer nos próximos 10 dias */}
              <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl p-4">
                <div className="flex items-baseline justify-between gap-3 flex-wrap">
                  <div>
                    <p className="text-xs font-semibold text-emerald-800">
                      Jogos para os próximos 10 dias ({nextTenDaysForecast.windowStartFormatted} a {nextTenDaysForecast.windowEndFormatted})
                    </p>
                    <div className="flex items-baseline gap-2 mt-1">
                      <span className="text-3xl font-bold text-slate-900 tabular-nums">
                        {nextTenDaysForecast.recommendedGamesCount}
                      </span>
                      <span className="text-sm font-semibold text-slate-700">
                        {nextTenDaysForecast.recommendedGamesCount === 1 ? 'concurso válido da Caixa' : 'concursos válidos da Caixa'}
                      </span>
                    </div>
                  </div>
                  <div className="text-left sm:text-right text-xs text-slate-600 tabular-nums">
                    {nextTenDaysForecast.validDrawDays.length > 0 && (
                      <p className="font-semibold text-slate-800">
                        #{nextTenDaysForecast.validDrawDays[0].contestNumber} ao #{nextTenDaysForecast.validDrawDays[nextTenDaysForecast.validDrawDays.length - 1].contestNumber}
                      </p>
                    )}
                    <p>
                      {nextTenDaysForecast.skippedDays.length} {nextTenDaysForecast.skippedDays.length === 1 ? 'dia eliminado' : 'dias eliminados'}
                    </p>
                  </div>
                </div>

                {nextTenDaysForecast.avgGamesPerContest > 1 && (
                  <p className="text-xs text-emerald-900 mt-2 pt-2 border-t border-emerald-200/70 tabular-nums">
                    Média atual do bolão: <strong>{nextTenDaysForecast.avgGamesPerContest} volantes/concurso</strong> ({nextTenDaysForecast.estimatedTotalFlyers} volantes ao todo para esses {nextTenDaysForecast.recommendedGamesCount} concursos).
                  </p>
                )}
              </div>

              {/* Lista dos dias eliminados pelo calendário da Caixa nos próximos 10 dias */}
              {nextTenDaysForecast.skippedDays.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-slate-700 mb-2 flex items-center gap-1.5">
                    <CalendarX className="w-3.5 h-3.5 text-slate-500" />
                    <span>Dias eliminados nos próximos 10 dias (sem sorteio Caixa)</span>
                  </p>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl bg-slate-50/60">
                    {nextTenDaysForecast.skippedDays.map((day) => (
                      <div key={day.dateKey} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                          {day.shortDayName} {day.dateFormatted}
                        </span>
                        <span className="text-slate-600 text-right truncate">
                          {day.reason}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Comparativo com ciclo de 10 dias letivos */}
              <div className="flex items-start gap-2.5 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
                <CalendarCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                <div className="leading-relaxed">
                  <span className="font-semibold text-slate-800">Ciclo completo de 10 dias letivos:</span>{' '}
                  <span className="tabular-nums">
                    10 concursos (#{nextTenDaysForecast.tenDrawDaysCycle.startContest} ao #{nextTenDaysForecast.tenDrawDaysCycle.endContest}) cobrindo até {nextTenDaysForecast.tenDrawDaysCycle.endDateFormatted} ({nextTenDaysForecast.tenDrawDaysCycle.calendarSpanDays} dias corridos).
                  </span>
                </div>
              </div>

              {todayGames.length === 0 && (
                <p className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                  <strong>Hoje sem jogo cadastrado:</strong> lembretes automáticos continuam ativos a cada 2 horas até o próximo registro.
                </p>
              )}
            </div>

            <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0">
              <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                  onChange={(e) => {
                    if (e.target.checked) {
                      try {
                        const todayKey = new Date().toISOString().split('T')[0];
                        localStorage.setItem('bolao_renewal_dismissed_date', todayKey);
                      } catch {}
                      setRenewalPopupDismissed(true);
                    }
                  }}
                />
                <span>Não lembrar mais hoje</span>
              </label>

              <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
                {(isAdmin || canCreateGames) && (
                  <button
                    type="button"
                    onClick={() => {
                      setRenewalPopupDismissed(true);
                      setPlannerPrefill({
                        startDateStr: nextTenDaysForecast.firstValidDrawDateKey,
                        startContest: nextTenDaysForecast.firstValidContestNumber
                      });
                      setShowTenDayPlanner(true);
                    }}
                    className="flex-1 min-h-[44px] py-2.5 px-4 bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-xs sm:text-sm rounded-xl transition flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <CalendarCheck className="w-4 h-4 shrink-0" />
                    <span>Planejar e Fazer Jogos</span>
                  </button>
                )}
                {canCreateGames && (
                  <button
                    type="button"
                    onClick={() => {
                      setRenewalPopupDismissed(true);
                      window.dispatchEvent(new CustomEvent('bolao_open_new_game_prefill', {
                        detail: {
                          contest: String(nextTenDaysForecast.firstValidContestNumber),
                          gameDate: nextTenDaysForecast.firstValidDrawDateKey,
                          monthRef: nextTenDaysForecast.firstValidMonthRef
                        }
                      }));
                    }}
                    className="min-h-[44px] py-2.5 px-4 bg-white hover:bg-slate-100 text-slate-900 font-semibold text-xs sm:text-sm rounded-xl border border-slate-300 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <Plus className="w-4 h-4 shrink-0" />
                    <span>Cadastrar 1º Jogo</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setRenewalPopupDismissed(true)}
                  className="min-h-[44px] py-2.5 px-4 bg-transparent hover:bg-slate-200/70 text-slate-600 font-medium text-xs sm:text-sm rounded-xl transition cursor-pointer whitespace-nowrap"
                >
                  Lembrar Depois
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Modal de Auditoria e Comparação Automática com Histórico */}
      {showVolantesComparator && (
        <VolantesHistoryComparator
          games={games}
          members={members}
          isMegaSena={isMegaSena}
          onClose={() => setShowVolantesComparator(false)}
          onOpenPrizeSplit={(totalPrize, contestName) => {
            setShowVolantesComparator(false);
            setSplitModalData({ totalPrize, contestName });
          }}
        />
      )}

      {/* Modal de Consulta e Histórico de Concursos */}
      {showHistoryModal && (
        <ContestHistoryChecker
          games={games}
          onClose={() => setShowHistoryModal(false)}
          onOpenVolantesComparator={isAdmin ? () => setShowVolantesComparator(true) : undefined}
          onApplyResultAsCurrent={(result) => {
            setLatestResult(result);
            addToast(`Concurso ${result.contest} aplicado na tela de conferência!`, 'success');
          }}
        />
      )}

      {/* Modal de Rateio Automático das Cotas */}
      {splitModalData && (
        <PrizeSplitModal
          totalPrize={splitModalData.totalPrize}
          members={members}
          contestName={splitModalData.contestName}
          onClose={() => setSplitModalData(null)}
        />
      )}

      {/* Modal de Planejamento dos Próximos 10 Dias Letivos Caixa */}
      {showTenDayPlanner && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl max-w-3xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden border border-slate-200">
            <div className="px-4 sm:px-5 py-3.5 bg-gradient-to-r from-emerald-700 to-teal-800 text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="font-black text-sm sm:text-base tracking-tight">
                  Planejador Caixa • Próximos 10 Dias Letivos
                </h3>
                <p className="text-[11px] text-emerald-100 font-medium">
                  Organize os concursos do ciclo eliminando feriados e dias sem sorteio
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowTenDayPlanner(false);
                  setPlannerPrefill(null);
                }}
                className="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-white cursor-pointer transition"
              >
                ✕ Fechar
              </button>
            </div>
            <div className="p-4 sm:p-5 overflow-y-auto flex-1">
              <TenDayGamePlanner
                compact
                initialStartDateStr={plannerPrefill?.startDateStr}
                initialStartContest={plannerPrefill?.startContest}
                onSelectDayForNewGame={(prefill) => {
                  setShowTenDayPlanner(false);
                  setPlannerPrefill(null);
                  window.dispatchEvent(new CustomEvent('bolao_open_new_game_prefill', { detail: prefill }));
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Modal Completo: Imagem do Bilhete Oficial & PDF do Resultado */}
      {selectedTicketModal && (
        <TicketAndResultModal
          game={selectedTicketModal.game}
          initialTab={selectedTicketModal.initialTab}
          canEdit={isAdminOrCounselor || canCreateGames}
          onClose={() => setSelectedTicketModal(null)}
          onOpenAiBatchUpload={() => {
            setSelectedTicketModal(null);
            window.dispatchEvent(new CustomEvent('bolao_open_new_game_prefill', { detail: { mode: 'result' } }));
          }}
        />
      )}

      {/* Confirmação de Exclusão */}
      {deletingId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white p-5 rounded-lg shadow-xl max-w-xs w-full">
            <h3 className="font-bold text-gray-800 text-sm mb-2">Excluir Jogo</h3>
            <p className="text-gray-600 text-xs mb-4">Tem certeza que deseja excluir esta aposta do bolão?</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDeletingId(null)}
                className="px-3 py-1.5 rounded text-xs text-gray-600 bg-gray-100 hover:bg-gray-200 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={() => handleDeleteGame(deletingId)}
                className="px-3 py-1.5 rounded text-xs text-white bg-red-600 hover:bg-red-700 font-semibold cursor-pointer"
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmação de Exclusão de Todos os Jogos do Concurso */}
      {groupToDelete && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-[70] backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-sm w-full p-5 sm:p-6 shadow-2xl border border-red-100 text-center space-y-4">
            <div className="w-14 h-14 rounded-full bg-red-100 text-red-600 font-black text-2xl flex items-center justify-center mx-auto shadow-xs">
              🗑️
            </div>

            <div>
              <h3 className="text-base sm:text-lg font-black text-gray-900">
                Excluir todas as apostas?
              </h3>
              <p className="text-xs text-gray-600 mt-1.5 leading-relaxed">
                Você está prestes a excluir todos os <strong className="text-red-600 font-black">{groupToDelete.games.length} jogo(s)</strong> do <strong className="text-gray-900 font-black">{groupToDelete.contestTitle}</strong> ({groupToDelete.dateStr}).
              </p>
            </div>

            <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-left">
              <p className="text-[11px] text-red-900 font-semibold leading-relaxed">
                ⚠️ <strong>Atenção:</strong> Essa ação removerá permanentemente todos esses jogos do bolão e não poderá ser desfeita.
              </p>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setGroupToDelete(null);
                  setIsDeletingGroup(false);
                }}
                className="flex-1 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteGroup}
                disabled={isDeletingGroup}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 text-white text-xs font-black rounded-xl shadow-xs transition cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1"
              >
                {isDeletingGroup ? 'Excluindo...' : `Excluir ${groupToDelete.games.length} Jogo(s)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 1. ORDEM PRIMÁRIA: PAINEL UNIFICADO - Sorteios, Próximo Concurso e Resultado Oficial Caixa */}
      <div className={`bg-gradient-to-r ${isMegaSena ? 'from-emerald-950 via-teal-900 to-emerald-900' : 'from-purple-950 via-indigo-950 to-purple-900'} text-white p-3.5 sm:p-5 rounded-2xl shadow-lg border border-purple-400/20 space-y-3`}>
        
        {/* Cabeçalho Unificado: Concurso Atual + Próximo Sorteio com Contagem Regressiva */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-white/10">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`text-[10px] uppercase tracking-wider font-extrabold ${isMegaSena ? 'bg-emerald-400 text-emerald-950' : 'bg-amber-400 text-gray-950'} px-2.5 py-0.5 rounded-full shadow-2xs whitespace-nowrap`}>
                Resultado Oficial Caixa
              </span>
              {latestResult?.isManual && (
                <span className="text-[10px] bg-amber-500/30 text-amber-200 px-1.5 py-0.5 rounded font-bold whitespace-nowrap">
                  ✏️ Manual
                </span>
              )}
            </div>
            <h3 className="font-black text-sm sm:text-xl mt-1.5 flex flex-wrap items-center gap-1.5 text-white">
              <span>🎰</span>
              <span>{isMegaSena ? 'Mega-Sena' : 'Lotofácil'} Concurso #{latestResult?.contest || '---'}</span>
              {latestResult?.date && (
                <span className="text-xs font-normal text-purple-200 font-sans whitespace-nowrap">
                  ({formatAnyDateBR(latestResult.date)})
                </span>
              )}
              {((isMegaSena && latestResult?.prize6Amount) || (!isMegaSena && latestResult?.prize15Amount)) && (
                <span className="bg-emerald-500/20 text-emerald-300 text-[10px] sm:text-xs px-2 py-0.5 rounded-lg border border-emerald-500/30 flex items-center gap-1 font-bold whitespace-nowrap tabular-nums">
                  💰 R$ {Number(isMegaSena ? latestResult.prize6Amount : latestResult.prize15Amount).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </span>
              )}
            </h3>
          </div>

          {/* Cartão Compacto Integrado do Próximo Sorteio */}
          <div className="bg-black/35 backdrop-blur-xs border border-white/15 px-3 py-2 rounded-xl flex items-center gap-2.5 shadow-inner w-full sm:w-auto">
            <span className="text-lg sm:text-xl animate-pulse shrink-0">🗓️</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between sm:justify-start gap-2 flex-wrap">
                <span className="text-[10px] font-black text-amber-300 uppercase tracking-wider whitespace-nowrap">
                  Próximo Concurso #{latestResult?.contest ? Number(latestResult.contest) + 1 : '---'}
                </span>
                {latestResult?.nextEstimatedPrize && (
                  <span className="bg-amber-400 text-gray-950 text-[9px] font-black px-1.5 py-0.5 rounded shadow-sm whitespace-nowrap tabular-nums">
                    R$ {Number(latestResult.nextEstimatedPrize).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                )}
              </div>
              <span className="text-[11px] sm:text-xs text-purple-100 font-bold block mt-0.5">
                {nextDrawInfo.isToday ? `${nextDrawInfo.text} • ${nextDrawInfo.timeLeft}` : `${nextDrawInfo.text} • ${nextDrawInfo.timeLeft}`}
              </span>
            </div>
          </div>
        </div>

        {/* Barra de Ações: Faixas de Premiação, Atualizar e Correção Manual */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowPrizeTable(!showPrizeTable)}
              className={`text-xs font-black px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 cursor-pointer shadow-2xs border ${
                showPrizeTable 
                  ? 'bg-amber-400 text-gray-950 border-amber-300 ring-2 ring-amber-300' 
                  : 'bg-white/15 hover:bg-white/25 text-white border-white/15'
              }`}
              title="Ver faixas de premiação da Caixa e acertos do bolão"
            >
              <span>🏆</span> {showPrizeTable ? 'Ocultar Faixas' : 'Faixas de Premiação'}
            </button>

            <button
              type="button"
              onClick={handleFetchLatestCaixa}
              disabled={isUpdatingResult}
              className="bg-white/15 hover:bg-white/25 text-white text-xs font-bold px-2.5 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer border border-white/15 disabled:opacity-50"
              title="Buscar resultado oficial mais recente na Caixa"
            >
              <span className={isUpdatingResult ? 'animate-spin inline-block' : ''}>🔄</span>
              <span>{isUpdatingResult ? 'Atualizando...' : 'Atualizar'}</span>
            </button>

            {(canEditOfficialResult || isAdminOrCounselor || latestResult?.isManual) && (
              <button
                type="button"
                onClick={() => {
                  if (!manualContest && latestResult?.contest) {
                    setManualContest(String(Number(latestResult.contest) + 1));
                  }
                  setShowManualResultModal(true);
                }}
                className="bg-amber-400/20 hover:bg-amber-400/30 text-amber-100 text-xs font-black px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 cursor-pointer border border-amber-300/40 shadow-2xs"
                title="Conferência manual ao vivo ou correção de resultado"
              >
                <span>🎯</span> Conferência Manual
              </button>
            )}

            {drawnNumbers.length > 0 && (() => {
              const cardContestNum = Number(latestResult?.contest || 0);
              const contestGames = cardContestNum > 0
                ? uniqueGames.filter(g => extractContestNumber(g.contestNumber || g.contest) === cardContestNum)
                : [];
              const targetGames = contestGames.length > 0 ? contestGames : uniqueGames;
              const cardTickets: LiveCheckerTicket[] = targetGames.map((g: any, index: number) => {
                const cNum = extractContestNumber(g.contestNumber || g.contest);
                const nums = Array.isArray(g.numbers)
                  ? g.numbers.map((n: any) => Number(n)).sort((a: number, b: number) => a - b)
                  : [];
                return {
                  id: String(g.id || `card_game_${index}`),
                  label: g.label || g.name || `Volante #${index + 1}`,
                  contestLabel: cNum ? `Concurso #${cNum}` : undefined,
                  subtitle: g.date ? `Data: ${formatAnyDateBR(g.date)}` : undefined,
                  numbers: nums
                };
              });
              const msg = buildLiveCheckerWhatsAppMessage({
                title: activePool?.name || (isMegaSena ? 'Bolão Mega-Sena' : 'Bolão Lotofácil'),
                contestLabel: cardContestNum ? `Concurso #${cardContestNum}` : undefined,
                drawnNumbers,
                tickets: cardTickets,
                isMegaSena
              });
              return (
                <a
                  href={buildWhatsAppUrl(null, msg)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-black px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 border border-emerald-300/40 shadow-2xs"
                  title="Enviar resultado e volantes com números sorteados para grupo no WhatsApp"
                >
                  <span>📲</span> WhatsApp
                </a>
              );
            })()}
          </div>
        </div>

        {/* Barra de Navegação Rápida entre Concursos */}
        <div className="bg-black/30 backdrop-blur-xs p-2 sm:p-2.5 rounded-xl flex flex-wrap items-center justify-between gap-2 border border-white/10 text-xs w-full overflow-hidden">
          <div className="flex items-center gap-1 sm:gap-2 flex-1 sm:flex-initial min-w-0 justify-between sm:justify-start">
            <button
              type="button"
              onClick={() => handleNavigateContest('prev')}
              disabled={isUpdatingResult || !latestResult?.contest}
              className="flex-1 sm:flex-initial bg-white/20 hover:bg-white/30 active:scale-95 text-white font-black px-2 sm:px-3.5 py-2 rounded-xl transition flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 shadow-sm border border-white/15 min-w-0"
              title="Voltar para o concurso anterior"
            >
              <span className="text-sm sm:text-base">◀</span>
              <span className="truncate">Anterior</span>
            </button>

            <div className="px-2 sm:px-3 py-1.5 bg-purple-950/90 rounded-xl border border-purple-400/40 text-center shrink-0">
              <span className="text-[9px] sm:text-[10px] text-purple-300 block uppercase font-bold tracking-wider">Concurso</span>
              <span className="text-xs sm:text-sm font-black text-amber-300">
                #{latestResult?.contest || '---'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => handleNavigateContest('next')}
              disabled={isUpdatingResult || !latestResult?.contest}
              className="flex-1 sm:flex-initial bg-white/20 hover:bg-white/30 active:scale-95 text-white font-black px-2 sm:px-3.5 py-2 rounded-xl transition flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 shadow-sm border border-white/15 min-w-0"
              title="Avançar para o próximo concurso"
            >
              <span className="truncate">Próximo</span>
              <span className="text-sm sm:text-base">▶</span>
            </button>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const num = parseInt(jumpContestInput.trim(), 10);
              if (num > 0) {
                handleNavigateContest(num);
                setJumpContestInput('');
              }
            }}
            className="flex items-center gap-1.5 w-full sm:w-auto justify-end min-w-0"
          >
            <input
              type="number"
              placeholder="Ir p/ Concurso..."
              value={jumpContestInput}
              onChange={(e) => setJumpContestInput(e.target.value)}
              className="flex-1 sm:flex-initial bg-black/40 text-white placeholder-purple-300/60 text-xs px-3 py-1.5 rounded-lg border border-white/20 focus:outline-none focus:border-amber-400 min-w-0 sm:w-32"
            />
            <button
              type="submit"
              disabled={!jumpContestInput.trim() || isUpdatingResult}
              className="bg-amber-400 hover:bg-amber-300 text-gray-950 font-black px-3 py-1.5 rounded-lg transition cursor-pointer disabled:opacity-40 shadow-sm shrink-0"
            >
              Ir
            </button>
          </form>
        </div>

        {/* Dezenas Sorteadas */}
        {drawnNumbers.length > 0 ? (
          <div>
            <div className={`${isMegaSena ? 'grid grid-cols-6 sm:flex sm:flex-wrap' : 'grid grid-cols-5 sm:flex sm:flex-wrap'} gap-1.5 sm:gap-2 justify-items-center sm:justify-start`}>
              {drawnNumbers.sort((a, b) => a - b).map(num => (
                <div
                  key={num}
                  className="w-10 h-10 sm:w-9 sm:h-9 rounded-full bg-white text-purple-950 font-black text-xs sm:text-sm flex items-center justify-center shadow-md border-2 border-purple-300 tabular-nums"
                >
                  {String(num).padStart(2, '0')}
                </div>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mt-3 pt-2.5 border-t border-white/10">
              <p className="text-[11px] text-purple-200 flex items-center gap-1.5 leading-snug">
                <span className="shrink-0">✅</span>
                <span>Dezenas sorteadas do Concurso #{latestResult?.contest} conferindo as apostas do bolão.</span>
              </p>

              {latestResult?.contest && (
                <div className="text-[11px] bg-amber-400/20 text-amber-200 border border-amber-400/30 px-2.5 py-1 rounded-lg font-bold flex flex-wrap items-center justify-between sm:justify-start gap-x-1.5 gap-y-0.5">
                  <span className="whitespace-nowrap">📅 Próximo: <strong>#{Number(latestResult.contest) + 1}</strong></span>
                  {latestResult?.nextEstimatedPrize ? (
                    <span className="text-amber-300 font-extrabold whitespace-nowrap tabular-nums">
                      • R$ {Number(latestResult.nextEstimatedPrize).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="text-xs text-purple-200 py-1">
            Nenhum resultado registrado ainda. Clique em <strong>"Atualizar"</strong> para puxar o sorteio mais recente da Caixa.
          </div>
        )}
      </div>

      {/* Seção Expansível: Quadro Oficial de Faixas de Premiação */}
      {showPrizeTable && (
        <div className="bg-white rounded-2xl p-4 sm:p-5 border border-purple-200 shadow-sm space-y-4 animate-in fade-in duration-200">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
            <div className="flex items-center gap-2">
              <span className="w-8 h-8 rounded-xl bg-amber-100 text-amber-900 flex items-center justify-center font-black text-base shadow-xs">
                🏆
              </span>
              <div>
                <h4 className="font-black text-gray-900 text-sm sm:text-base leading-tight">
                  Tabela Oficial de Faixas de Premiação {isMegaSena ? 'Mega-Sena' : 'Lotofácil'}
                </h4>
                <p className="text-xs text-gray-500">
                  {latestResult?.contest ? `Conferência baseada no Concurso #${latestResult.contest}` : 'Valores Oficiais da Caixa'}
                </p>
              </div>
            </div>

            <button
              onClick={() => setShowPrizeTable(false)}
              className="text-xs font-bold text-gray-400 hover:text-gray-600 px-2 py-1 rounded-lg hover:bg-gray-100 transition cursor-pointer"
            >
              ✕ Fechar
            </button>
          </div>

          {/* Grid de Faixas de Premiação */}
          <div className={`grid grid-cols-1 ${isMegaSena ? 'sm:grid-cols-3' : 'sm:grid-cols-5'} gap-3`}>
            {(isMegaSena
              ? [
                  { hits: 6, label: 'Sena (6 Acertos)', desc: 'Prêmio Principal', badge: 'bg-blue-700 text-white', prize: Number(latestResult?.prize6Amount) || 0 },
                  { hits: 5, label: 'Quina (5 Acertos)', desc: 'Faixa 2', badge: 'bg-emerald-600 text-white', prize: Number(latestResult?.prize5Amount) || 0 },
                  { hits: 4, label: 'Quadra (4 Acertos)', desc: 'Faixa 3', badge: 'bg-teal-600 text-white', prize: Number(latestResult?.prize4Amount) || 0 },
                ]
              : [
                  { hits: 15, label: '15 Acertos', desc: 'Prêmio Principal', badge: 'bg-purple-600 text-white', prize: Number(latestResult?.prize15Amount) || 0 },
                  { hits: 14, label: '14 Acertos', desc: 'Faixa 2', badge: 'bg-blue-600 text-white', prize: Number(latestResult?.prize14Amount) || 0 },
                  { hits: 13, label: '13 Acertos', desc: 'Fixo Caixa', badge: 'bg-emerald-600 text-white', prize: 35.00 },
                  { hits: 12, label: '12 Acertos', desc: 'Fixo Caixa', badge: 'bg-emerald-500 text-white', prize: 14.00 },
                  { hits: 11, label: '11 Acertos', desc: 'Fixo Caixa', badge: 'bg-teal-600 text-white', prize: 7.00 },
                ]
            ).map(tier => {
              const bolaoCount = bolaoTierStats ? bolaoTierStats[tier.hits]?.count || 0 : 0;
              const bolaoTotal = bolaoTierStats ? bolaoTierStats[tier.hits]?.total || 0 : 0;

              return (
                <div
                  key={tier.hits}
                  className={`p-3 rounded-xl border transition flex flex-col justify-between ${
                    bolaoCount > 0
                      ? 'bg-emerald-50/80 border-emerald-300 ring-2 ring-emerald-300/60 shadow-xs'
                      : 'bg-gray-50/70 border-gray-200'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1.5">
                      <span className={`text-[11px] font-black px-2 py-0.5 rounded-full ${tier.badge}`}>
                        {tier.label}
                      </span>
                      <span className="text-[10px] text-gray-500 font-medium">
                        {tier.desc}
                      </span>
                    </div>

                    <div className="text-sm font-black text-gray-900 mt-1">
                      {tier.prize > 0
                        ? `R$ ${tier.prize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                        : 'Aguardando rateio oficial'}
                    </div>
                  </div>

                  <div className="mt-3 pt-2 border-t border-gray-200/60 flex items-center justify-between text-xs">
                    <span className="text-gray-500">No Bolão:</span>
                    <span className={`font-black ${bolaoCount > 0 ? 'text-emerald-700 font-extrabold' : 'text-gray-400'}`}>
                      {bolaoCount} {bolaoCount === 1 ? 'aposta' : 'apostas'}
                      {bolaoTotal > 0 && ` (R$ ${bolaoTotal.toFixed(2)})`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {totalBolaoPrize > 0 && (
            <div className="flex justify-end pt-1">
              <button
                onClick={() => setSplitModalData({
                  totalPrize: totalBolaoPrize,
                  contestName: latestResult?.contest ? `Concurso #${latestResult.contest}` : 'Concurso Atual'
                })}
                className="bg-purple-900 hover:bg-purple-800 text-white font-black px-3.5 py-2 rounded-lg shadow-xs transition cursor-pointer"
              >
                📊 Ratear Total (R$ {totalBolaoPrize.toFixed(2)})
              </button>
            </div>
          )}
        </div>
      )}

      {/* Seção Expansível: Termômetro das 25 Dezenas */}
      {showThermometer && (
        <div className="animate-in fade-in duration-200">
          <StatsThermometer />
        </div>
      )}

      {/* 2. ORDEM SECUNDÁRIA: Tabela / Lista de Apostas do Bolão com Abas (Hoje vs Futuras vs Histórico) */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-xs">
        <div className="flex items-center border-b border-gray-200 bg-gray-100/80 p-1 gap-1 text-[11px] sm:text-xs">
          <button
            type="button"
            onClick={() => setGamesTab('today')}
            className={`flex-none py-2 px-1.5 sm:px-3 rounded-lg flex items-center justify-center gap-1 transition cursor-pointer font-bold ${
              gamesTab === 'today'
                ? 'bg-purple-900 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span className="whitespace-nowrap">Hoje ({todayGames.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setGamesTab('future')}
            className={`flex-none py-2 px-1.5 sm:px-3 rounded-lg flex items-center justify-center gap-1 transition cursor-pointer font-bold ${
              gamesTab === 'future'
                ? 'bg-purple-900 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span className="whitespace-nowrap">Futuras ({futureGames.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setGamesTab('history')}
            className={`flex-1 py-2 px-2 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold min-w-0 ${
              gamesTab === 'history'
                ? 'bg-purple-900 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span className="truncate">Histórico ({historyGames.length})</span>
            {isAdmin && (
              <span className={`text-[9px] font-black px-1.5 py-0.5 rounded-md ${gamesTab === 'history' ? 'bg-white/20 text-white' : 'bg-indigo-100 text-indigo-700'}`}>
                NUVEM: {uniqueGames.length}
              </span>
            )}
          </button>
        </div>

        {gamesTab === 'history' ? (
          <GameHistory
            games={uniqueGames}
            savedResultsList={savedResultsList}
            members={members}
            isMegaSena={isMegaSena}
            onOpenNewGame={onOpenNewGame}
            onDeleteGame={handleDeleteGame}
            onDeleteAllArchived={handleDeleteAllArchived}
            onGoToToday={() => setGamesTab(todayGames.length > 0 ? 'today' : 'future')}
          />
        ) : (
          <>

            <div className="p-3 bg-gray-50 border-b flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-2.5 w-full overflow-hidden">
              <div className="flex items-center justify-between sm:justify-start gap-2 flex-wrap">
                <span className="text-xs font-bold text-gray-700 uppercase tracking-wide">
                  {gamesTab === 'today' ? `Jogos de Hoje (${filteredGames.length})` : `Apostas Futuras (${filteredGames.length})`}
                </span>

                {availableMonths.length > 0 && (
                  <div className="flex items-center gap-1.5 bg-purple-50 border border-purple-300 rounded-xl px-2.5 py-1 shadow-2xs">
                    <span className="text-xs font-bold text-purple-900">Mês:</span>
                    <select
                      value={selectedMonthFilter}
                      onChange={(e) => setSelectedMonthFilter(e.target.value)}
                      className="text-xs font-bold text-purple-900 bg-transparent focus:outline-none cursor-pointer"
                    >
                      {availableMonths.map(m => (
                        <option key={m} value={m}>
                          {m === currentMonthStr ? `${m} (Mês Vigente)` : m}
                        </option>
                      ))}
                      <option value="all">Todos os Meses</option>
                    </select>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 sm:flex sm:items-center gap-1.5 sm:gap-2 flex-wrap w-full sm:w-auto">
                {onOpenNewGame && (canCreateGames || isAdminOrCounselor) && (
                  <button
                    onClick={onOpenNewGame}
                    className="text-xs font-black text-white bg-purple-700 hover:bg-purple-800 border border-purple-600 px-2.5 py-1.5 rounded-xl flex items-center justify-center gap-1 cursor-pointer transition shadow-2xs active:scale-95"
                    title="Adicionar nova aposta (foto/manual) ou subir resultados (PDF/imagem com IA)"
                  >
                    <span>➕</span> <span className="truncate">Adicionar Aposta</span>
                  </button>
                )}
                {(isAdmin || canCreateGames) && (
                  <button
                    type="button"
                    onClick={() => {
                      setPlannerPrefill(null);
                      setShowTenDayPlanner(true);
                    }}
                    className="text-xs font-black text-emerald-800 hover:text-emerald-950 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2.5 py-1.5 rounded-xl flex items-center justify-center gap-1 cursor-pointer transition shadow-2xs active:scale-95"
                    title="Planejar os concursos dos próximos 10 dias letivos da Caixa (eliminando feriados e dias sem sorteio)"
                  >
                    <span>🗓️</span> <span className="truncate">Planejar 10 Dias</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleToggleExpandAll}
                  className="text-xs font-bold text-gray-700 hover:text-gray-950 bg-white hover:bg-gray-100 border border-gray-300 px-2.5 py-1.5 rounded-xl flex items-center justify-center gap-1 cursor-pointer transition shadow-2xs active:scale-95"
                  title={areAllExpanded ? "Recolher concursos e focar apenas no sorteio do dia" : "Expandir todos os concursos para ver as apostas completas"}
                >
                  <span className="truncate">{areAllExpanded ? '🔒 Recolher' : '🔓 Expandir Todos'}</span>
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => setShowVolantesComparator(true)}
                    className="text-xs font-black text-white bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 border border-emerald-500/50 px-2.5 py-1.5 rounded-xl flex items-center justify-center gap-1 cursor-pointer transition shadow-xs active:scale-95"
                    title="Auditar, varrer e conferir todos os volantes contra os concursos oficiais da Caixa"
                  >
                    <span>🎯</span> <span className="truncate">Auditor de Apostas</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowFlyerModal(true)}
                  className="text-xs font-bold text-indigo-700 hover:text-indigo-900 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-2.5 py-1.5 rounded-xl flex items-center justify-center gap-1 cursor-pointer transition shadow-2xs active:scale-95"
                  title="Gerar PDF para imprimir volantes oficiais"
                >
                  <span>🖨️</span> <span className="truncate">Imprimir Volantes</span>
                </button>
              </div>
            </div>

        {groupedGames.length === 0 ? (
          <div className="p-8 text-center">
            {gamesTab === 'today' ? (
              <div>
                <span className="text-3xl block mb-2">🎯</span>
                <p className="text-gray-800 text-sm font-bold mb-3">
                  Nenhuma aposta cadastrada para o sorteio de hoje {selectedMonthFilter !== 'all' ? `no mês ${selectedMonthFilter}` : ''}.
                </p>
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  {futureGames.length > 0 && (
                    <button
                      onClick={() => setGamesTab('future')}
                      className="px-4 py-2 bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer active:scale-95 flex items-center gap-1.5"
                    >
                      <span>⏳</span> Ver Apostas Futuras ({futureGames.length})
                    </button>
                  )}
                  {onOpenNewGame && (canCreateGames || isAdminOrCounselor) && (
                    <button
                      onClick={onOpenNewGame}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer active:scale-95 flex items-center gap-1.5"
                    >
                      <span>➕</span> Cadastrar Jogo de Hoje
                    </button>
                  )}
                  {historyGames.length > 0 && (
                    <button
                      onClick={() => setGamesTab('history')}
                      className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-semibold rounded-xl border border-gray-300 transition cursor-pointer active:scale-95"
                    >
                      Ver Histórico ({historyGames.length})
                    </button>
                  )}
                </div>
              </div>
            ) : gamesTab === 'future' ? (
              <div>
                <span className="text-3xl block mb-2">⏳</span>
                <p className="text-gray-800 text-sm font-bold mb-3">
                  Nenhuma aposta futura agendada no momento {selectedMonthFilter !== 'all' ? `no mês ${selectedMonthFilter}` : ''}.
                </p>
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  {onOpenNewGame && (
                    <button
                      onClick={onOpenNewGame}
                      className="px-4 py-2 bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer active:scale-95 flex items-center gap-1.5"
                    >
                      <span>➕</span> Cadastrar Aposta Futura
                    </button>
                  )}
                  {todayGames.length > 0 && (
                    <button
                      onClick={() => setGamesTab('today')}
                      className="px-4 py-2 bg-purple-100 hover:bg-purple-200 text-purple-900 text-xs font-bold rounded-xl border border-purple-300 transition cursor-pointer active:scale-95"
                    >
                      Ver Jogos de Hoje ({todayGames.length})
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div>
                <span className="text-3xl block mb-2">📜</span>
                <p className="text-gray-500 text-sm mb-3">Nenhum jogo arquivado no histórico para os filtros selecionados.</p>
                {selectedMonthFilter !== 'all' && historyGames.length > 0 && (
                  <button
                    onClick={() => setSelectedMonthFilter('all')}
                    className="px-4 py-2 bg-purple-100 hover:bg-purple-200 text-purple-900 text-xs font-bold rounded-xl border border-purple-300 transition cursor-pointer active:scale-95"
                  >
                    Ver Histórico de Todos os Meses ({historyGames.length})
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="p-3 sm:p-4 space-y-4 bg-gray-50/50">
            {groupedGames.map((group: any, idx: number) => {
              const isGroupOfCurrentResult = latestResult?.contest && Number(latestResult.contest) === group.contestNumber;
              const isFirstGroup = idx === 0;
              const isDayGroup = group.isToday || (gamesTab === 'today' && !group.isFuture);
              const isExpanded = isGroupExpanded(group.key, !!group.isToday, isFirstGroup);

              return (
                <div 
                  key={group.key} 
                  className={`bg-white rounded-xl border shadow-xs overflow-hidden transition ${
                    isDayGroup 
                      ? 'border-emerald-400 ring-2 ring-emerald-400/20' 
                      : group.isFuture 
                        ? 'border-blue-300' 
                        : 'border-gray-200'
                  }`}
                >
                  {/* Cabeçalho do Grupo do Concurso - Layout Estruturado e Responsivo */}
                  <div 
                    onClick={() => toggleGroup(group.key, !!group.isToday, isFirstGroup)}
                    className={`p-3.5 sm:px-5 sm:py-4 flex flex-col gap-3 border-b cursor-pointer select-none transition ${
                      isDayGroup 
                        ? 'bg-gradient-to-br from-emerald-950 via-teal-900 to-emerald-950 text-white border-emerald-700/50 hover:brightness-105' 
                        : group.isFuture 
                          ? 'bg-gradient-to-br from-blue-950 via-indigo-900 to-slate-900 text-white border-blue-700/50 hover:brightness-105' 
                          : 'bg-slate-100 text-gray-800 border-gray-200 hover:bg-slate-200/70'
                    }`}
                    title={isExpanded ? "Clique para recolher este concurso" : "Clique para expandir as apostas deste concurso"}
                  >
                    {/* Linha 1: Status + Título do Concurso + Data */}
                    <div className="flex items-start sm:items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 flex-wrap">
                        {isDayGroup ? (
                          <span className="bg-emerald-500 text-white text-[10px] sm:text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg flex items-center gap-1.5 shadow-xs whitespace-nowrap">
                            <span className="w-2 h-2 rounded-full bg-white animate-ping inline-block"></span>
                            Aposta do Dia
                          </span>
                        ) : group.isTomorrow ? (
                          <span className="bg-amber-400 text-gray-950 text-[10px] sm:text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg flex items-center gap-1 shadow-xs whitespace-nowrap">
                            <span>⏳</span> Próximo Sorteio
                          </span>
                        ) : group.isFuture ? (
                          <span className="bg-blue-500 text-white text-[10px] sm:text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg flex items-center gap-1 shadow-xs whitespace-nowrap">
                            <span>📅</span> Aposta Futura
                          </span>
                        ) : (
                          <span className="bg-gray-300 text-gray-800 text-[10px] sm:text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg flex items-center gap-1 whitespace-nowrap">
                            <span>📁</span> Histórico
                          </span>
                        )}

                        <span className={`font-black text-base sm:text-lg tracking-tight whitespace-nowrap ${isDayGroup || group.isFuture ? 'text-amber-300' : 'text-purple-950'}`}>
                          {group.contestTitle}
                        </span>
                      </div>

                      <span className={`text-xs font-bold px-2.5 py-1 rounded-lg flex items-center gap-1.5 whitespace-nowrap tabular-nums ${
                        isDayGroup || group.isFuture
                          ? 'bg-black/25 text-white border border-white/10'
                          : 'bg-white text-gray-700 border border-gray-200'
                      }`}>
                        <span>📅</span>
                        <span>{formatAnyDateBR(group.dateStr)}</span>
                      </span>
                    </div>

                    {/* Linha 2: Métricas (Qtd Apostas, Custo, Prêmio) + Botões de Ação */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className={`text-xs px-2.5 py-1 rounded-lg font-bold whitespace-nowrap ${
                          isDayGroup || group.isFuture 
                            ? 'bg-white/15 text-white border border-white/15' 
                            : 'bg-white text-gray-700 border border-gray-200'
                        }`}>
                          🎟️ {group.games.length} {group.games.length === 1 ? 'aposta' : 'apostas'}
                        </span>

                        {group.totalCost > 0 && (
                          <span className={`text-xs px-2.5 py-1 rounded-lg font-bold whitespace-nowrap tabular-nums ${
                            isDayGroup || group.isFuture 
                              ? 'bg-emerald-500/25 text-emerald-100 border border-emerald-400/30' 
                              : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                          }`}>
                            💰 R$ {group.totalCost.toFixed(2).replace('.', ',')}
                          </span>
                        )}

                        {group.totalPrize > 0 && (
                          <span className="bg-amber-400 text-gray-950 font-black text-xs px-2.5 py-1 rounded-lg shadow-xs flex items-center gap-1 whitespace-nowrap tabular-nums">
                            <span>🎉</span> R$ {group.totalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap w-full sm:w-auto justify-end" onClick={e => e.stopPropagation()}>
                        {!isDayGroup && !group.isFuture && group.contestNumber && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleNavigateContest(group.contestNumber!);
                            }}
                            disabled={isUpdatingResult}
                            className={`flex-1 sm:flex-initial justify-center text-xs font-black px-3 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer disabled:opacity-40 shadow-xs whitespace-nowrap ${
                              isGroupOfCurrentResult
                                ? 'bg-amber-400 text-gray-950 ring-2 ring-amber-300'
                                : 'bg-purple-900 hover:bg-purple-800 text-white'
                            }`}
                            title={`Conferir resultados do Concurso #${group.contestNumber}`}
                          >
                            <span>{isGroupOfCurrentResult ? '✓ Conferindo' : '🎯 Conferir'}</span>
                          </button>
                        )}

                        {isAdminOrCounselor && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const text = encodeURIComponent(
                                `🍀 *BALANÇO DO BOLÃO - ${group.contestTitle}* 🍀\n\n` +
                                `📅 Data: ${formatAnyDateBR(group.dateStr)}\n` +
                                `🎟️ Total de Apostas: ${group.games.length}\n` +
                                `💰 Custo Total: R$ ${group.totalCost.toFixed(2)}\n` +
                                `🏆 Prêmios Ganhos: R$ ${group.totalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}\n` +
                                `⭐ Apostas Premiadas: ${group.winningGamesCount}\n\n` +
                                `📊 Confira o balanço completo no aplicativo do Bolão!`
                              );
                              window.open(`https://wa.me/?text=${text}`, '_blank');
                            }}
                            className="flex-1 sm:flex-initial justify-center bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs px-2.5 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1 cursor-pointer whitespace-nowrap"
                            title="Enviar balanço deste concurso no WhatsApp"
                          >
                            <span>📲</span> WhatsApp
                          </button>
                        )}

                        {canDeleteGames && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setGroupToDelete(group);
                            }}
                            className={`flex-1 sm:flex-initial justify-center text-xs font-black px-2.5 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer shadow-xs border whitespace-nowrap ${
                              isDayGroup || group.isFuture
                                ? 'bg-red-600/90 hover:bg-red-500 text-white border-red-400/50'
                                : 'bg-red-100 hover:bg-red-200 text-red-800 border-red-300'
                            }`}
                            title="Excluir todas as apostas cadastradas para este concurso"
                          >
                            <span>🗑️</span> Excluir
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleGroup(group.key, !!group.isToday, isFirstGroup);
                          }}
                          className={`flex-1 sm:flex-initial justify-center text-xs font-black px-3 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer shadow-xs whitespace-nowrap ${
                            isDayGroup || group.isFuture
                              ? 'bg-white text-slate-900 hover:bg-slate-100'
                              : 'bg-purple-900 hover:bg-purple-800 text-white'
                          }`}
                          title={isExpanded ? "Recolher apostas deste concurso" : "Expandir para ver as dezenas"}
                        >
                          <span>{isExpanded ? '▲ Recolher' : `▼ Ver Apostas (${group.games.length})`}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Visualização Expandida ou Retraída das Apostas */}
                  {isExpanded ? (() => {
                    const displayLimit = expandedLimits[group.key] || 15;
                    const visibleGames = group.games.slice(0, displayLimit);
                    const hasMore = group.games.length > displayLimit;

                    return (
                      <div className="divide-y divide-gray-100 animate-fadeIn">
                        {visibleGames.map((game: any, gameIndex: number) => {
                          const hitsInfo = game.prizeInfo;

                        return (
                          <div 
                            key={game.id} 
                            onDoubleClick={() => {
                              if (isAdminOrCounselor) setGameToEdit(game);
                            }}
                            title={isAdminOrCounselor ? "💡 Dica: Clique 2 vezes nesta aposta para editá-la" : undefined}
                            className={`p-3.5 sm:p-5 transition rounded-xl ${
                              hitsInfo.isWinner 
                                ? 'bg-gradient-to-r from-emerald-100 via-amber-50 to-teal-100 border-2 border-emerald-500 shadow-xl ring-4 ring-emerald-300/50' 
                                : gameIndex % 2 === 1 
                                  ? 'bg-slate-100/80 border border-slate-200 hover:bg-slate-200/70' 
                                  : 'bg-white border border-gray-100 hover:bg-gray-50'
                            }`}
                          >
                            {/* Destaque Eminente para Aposta Premiada */}
                            {hitsInfo.isWinner && (
                              <div className="mb-3 bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 text-white px-3.5 py-2 rounded-lg flex flex-wrap items-center justify-between shadow-md gap-2">
                                <div className="flex items-center gap-2 font-black text-xs sm:text-sm tracking-wide">
                                  <span className="text-base animate-bounce">🏆</span>
                                  <span>APOSTA PREMIADA COM {hitsInfo.hits} PONTOS!</span>
                                </div>
                                {hitsInfo.prizeAmount > 0 && (
                                  <span className="bg-white text-emerald-900 px-2.5 py-1 rounded font-black text-xs shadow-xs border border-emerald-200">
                                    Prêmio: R$ {hitsInfo.prizeAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                                  </span>
                                )}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="w-6 h-6 rounded-md bg-purple-100 text-purple-900 text-xs font-black flex items-center justify-center shrink-0">
                                  #{gameIndex + 1}
                                </span>
                                <span className="font-bold text-sm text-gray-800">
                                  Aposta {gameIndex + 1}
                                </span>
                                {game.month && (
                                  <span className="text-[10px] bg-purple-50 text-purple-800 border border-purple-200 font-bold px-1.5 py-0.5 rounded">
                                    Mês: {game.month}
                                  </span>
                                )}
                                {game.cost && (
                                  <span className="text-xs text-gray-500">
                                    • R$ {Number(game.cost).toFixed(2)}
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                                <span className={`text-xs px-2.5 sm:px-3 py-1 rounded-md shadow-xs whitespace-nowrap ${hitsInfo.badgeColor}`}>
                                  {hitsInfo.statusText}
                                </span>

                                {hitsInfo.prizeAmount > 0 && (
                                  <button
                                    onClick={() => setSplitModalData({
                                      totalPrize: hitsInfo.prizeAmount,
                                      contestName: `Jogo #${gameIndex + 1} (${group.contestTitle})`
                                    })}
                                    className="text-xs bg-amber-500 hover:bg-amber-600 text-white font-black px-2.5 py-1 rounded shadow transition cursor-pointer flex items-center gap-1 whitespace-nowrap"
                                    title="Ratear este prêmio entre as cotas"
                                  >
                                    <span>💰</span> Dividir Cota
                                  </button>
                                )}

                                {game.receiptURL && (
                                  <button
                                    onClick={() => setSelectedTicketModal({ game, initialTab: 'ticket' })}
                                    className="text-xs text-blue-600 hover:text-blue-800 font-bold underline cursor-pointer whitespace-nowrap"
                                  >
                                    Ver Bilhete
                                  </button>
                                )}
                                {(hitsInfo.isWinner || Number(game.resultPdfPrizeAmount || 0) > 0) && (
                                  <button
                                    onClick={() => setSelectedTicketModal({ game, initialTab: 'result_pdf' })}
                                    className="text-xs text-emerald-700 hover:text-emerald-900 font-bold underline cursor-pointer whitespace-nowrap"
                                    title={
                                      game.resultPdfUrl
                                        ? 'Ver resultado anexado a este bilhete premiado'
                                        : 'Ver ou anexar o resultado deste bilhete premiado'
                                    }
                                  >
                                    Ver Resultado
                                  </button>
                                )}
                                {isAdminOrCounselor && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setGameToEdit(game);
                                    }}
                                    className="text-xs text-purple-600 hover:text-purple-800 p-1 font-bold cursor-pointer"
                                    title="Editar aposta (ou clique 2 vezes na aposta)"
                                  >
                                    ✏️
                                  </button>
                                )}
                                {canDeleteGames && (
                                  <button
                                    onClick={() => setDeletingId(game.id)}
                                    className="text-xs text-red-500 hover:text-red-700 p-1 font-bold cursor-pointer"
                                    title="Excluir aposta"
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* Dezenas do Jogo com Destaque de Acertos */}
                            <div className="mt-2.5">
                              <div className="flex flex-wrap gap-1.5 items-center">
                                {game.gameNumbers.sort((a: number, b: number) => a - b).map((num: number) => {
                                  const contestDrawn = Array.isArray(game.contestResultNumbers) ? game.contestResultNumbers : [];
                                  const isHit = !game.isPendingFuture && contestDrawn.includes(num);
                                  return (
                                    <span
                                      key={num}
                                      title={contestDrawn.length === 0 ? `Número ${num} (Aguardando Sorteio)` : (isHit ? `Número ${num} sorteado!` : `Número ${num}`)}
                                      className={`w-7 h-7 sm:w-8 sm:h-8 rounded-full font-bold text-xs flex items-center justify-center transition shadow-sm ${
                                        isHit
                                          ? 'bg-emerald-600 text-white ring-4 ring-emerald-400 font-black scale-110 shadow-lg animate-pulse'
                                          : 'bg-gray-100 text-gray-700 border border-gray-200'
                                      }`}
                                    >
                                      {String(num).padStart(2, '0')}
                                    </span>
                                  );
                                })}
                              </div>
                              
                              {!game.isPendingFuture && Array.isArray(game.contestResultNumbers) && game.contestResultNumbers.length > 0 && (
                                <button
                                  onClick={() => setShowVolantesComparator(true)}
                                  className="mt-2.5 text-[10px] font-black uppercase text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2 py-1 rounded-md flex items-center gap-1 transition cursor-pointer"
                                >
                                  <span>🔍</span> Detalhar Acertos do Concurso #{game.contestNumber || latestResult?.contest}
                                </button>
                              )}
                            </div>

                            {/* Detalhamento Completo da Premiação e Números */}
                            {!game.isPendingFuture && Array.isArray(game.contestResultNumbers) && game.contestResultNumbers.length > 0 && (
                              <div className="mt-3 pt-2.5 border-t border-gray-100 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                                {hitsInfo.matchedNumbers && hitsInfo.matchedNumbers.length > 0 ? (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-emerald-800 flex items-center gap-1">
                                      <span>🎯</span> Acertos ({hitsInfo.matchedNumbers.length}):
                                    </span>
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {hitsInfo.matchedNumbers.map((n: number) => (
                                        <span key={n} className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 font-black text-[11px] border border-emerald-300">
                                          {String(n).padStart(2, '0')}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-gray-500 font-medium">Nenhum acerto neste concurso.</span>
                                )}

                                {hitsInfo.missedGameNumbers && hitsInfo.missedGameNumbers.length > 0 && (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-gray-600 flex items-center gap-1">
                                      <span>❌</span> Não saíram ({hitsInfo.missedGameNumbers.length}):
                                    </span>
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {hitsInfo.missedGameNumbers.map((n: number) => (
                                        <span key={n} className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 font-medium text-[11px] border border-gray-200">
                                          {String(n).padStart(2, '0')}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {hitsInfo.missingDrawnNumbers && hitsInfo.missingDrawnNumbers.length > 0 && (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-amber-800 flex items-center gap-1">
                                      <span>⏳</span> Faltaram do sorteio ({hitsInfo.missingDrawnNumbers.length}):
                                    </span>
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {hitsInfo.missingDrawnNumbers.map((n: number) => (
                                        <span key={n} className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-900 font-bold text-[11px] border border-amber-200">
                                          {String(n).padStart(2, '0')}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}

                        {hasMore && (
                          <div className="p-3 text-center bg-purple-50/60 border-t border-purple-100">
                            <button
                              type="button"
                              onClick={() => setExpandedLimits(prev => ({ ...prev, [group.key]: group.games.length }))}
                              className="px-4 py-2 bg-purple-900 hover:bg-purple-950 text-white text-xs font-black rounded-xl transition shadow-xs cursor-pointer inline-flex items-center gap-1.5"
                            >
                              <span>⚡</span> Exibir todas as {group.games.length} apostas (mais {group.games.length - displayLimit} restantes)
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })() : (
                    <div 
                      onClick={() => toggleGroup(group.key, !!group.isToday, isFirstGroup)}
                      className="px-4 py-3 bg-slate-50 hover:bg-purple-50/60 cursor-pointer flex items-center justify-between gap-2 text-xs text-slate-700 transition"
                      title="Clique para expandir as dezenas deste concurso"
                    >
                      <div className="flex items-center gap-2 font-medium">
                        <span className="w-6 h-6 rounded-lg bg-purple-100 text-purple-800 flex items-center justify-center text-xs shrink-0">🎟️</span>
                        <span>
                          <strong>{group.games.length}</strong> {group.games.length === 1 ? 'aposta pronta para conferência' : 'apostas prontas para conferência'}
                        </span>
                      </div>
                      <span className="font-black text-purple-700 bg-purple-100/80 hover:bg-purple-200/80 px-2.5 py-1 rounded-lg flex items-center gap-1 whitespace-nowrap shrink-0 transition">
                        Ver dezenas ▼
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </>
    )}
  </div>


      {/* Modal de Conferência Manual ao Vivo & Correção de Resultado */}
      {showManualResultModal && (() => {
        const targetContestNum = Number(manualContest) || 0;
        const contestMatchedGames = targetContestNum > 0
          ? uniqueGames.filter(g => extractContestNumber(g.contestNumber || g.contest) === targetContestNum)
          : [];
        const effectiveScope =
          manualScope === 'contest' && contestMatchedGames.length > 0 ? 'contest' : 'all';
        const scopedGames = effectiveScope === 'contest' ? contestMatchedGames : uniqueGames;
        const checkerTickets: LiveCheckerTicket[] = scopedGames.map((g: any, index: number) => {
          const cNum = extractContestNumber(g.contestNumber || g.contest);
          const nums = Array.isArray(g.numbers) ? g.numbers.map((n: any) => Number(n)).sort((a: number, b: number) => a - b) : [];
          return {
            id: String(g.id || `game_${index}`),
            label: g.label || g.name || `Volante #${index + 1}`,
            contestLabel: cNum ? `Concurso #${cNum}` : undefined,
            subtitle: g.date ? `Data: ${formatAnyDateBR(g.date)}` : undefined,
            numbers: nums
          };
        });

        return (
          <SafeModal
            maxWidthClass="max-w-lg"
            zIndexClass="z-[60]"
            backdropClass="bg-black/80 backdrop-blur-sm"
            panelClassName="bg-white rounded-3xl shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-200"
            onBackdropClick={() => setShowManualResultModal(false)}
          >
            <div className={`${isMegaSena ? 'bg-emerald-800' : 'bg-purple-700'} px-5 py-4 text-white flex justify-between items-center shrink-0`}>
              <div>
                <h3 className="font-black text-base sm:text-lg">Conferência Manual ao Vivo</h3>
                <p className="text-[10px] text-white/80 uppercase font-bold tracking-widest">
                  {isMegaSena ? 'Mega-Sena (6 dezenas)' : 'Lotofácil (15 dezenas)'} • Filtra volantes em tempo real
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowManualResultModal(false)}
                className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition cursor-pointer font-bold"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleManualResultSubmit} className="flex-1 min-h-0 flex flex-col">
              <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div className="space-y-1">
                    <label className="text-[11px] font-black text-gray-600 uppercase block">
                      Número do Concurso
                    </label>
                    <input
                      type="number"
                      required
                      placeholder={isMegaSena ? 'Ex: 3100' : 'Ex: 3786'}
                      className="w-full bg-gray-50 border-2 border-gray-200 rounded-xl px-3.5 py-2 font-bold text-sm text-gray-800 focus:border-emerald-600 focus:outline-none transition"
                      value={manualContest}
                      onChange={(e) => setManualContest(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-black text-gray-600 uppercase block">
                      Volantes na Conferência
                    </label>
                    <div className="flex bg-gray-100 p-1 rounded-xl gap-1">
                      <button
                        type="button"
                        disabled={contestMatchedGames.length === 0}
                        onClick={() => setManualScope('contest')}
                        className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition cursor-pointer disabled:opacity-40 ${
                          effectiveScope === 'contest'
                            ? 'bg-white text-gray-900 shadow-xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Concurso ({contestMatchedGames.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setManualScope('all')}
                        className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                          effectiveScope === 'all'
                            ? 'bg-white text-gray-900 shadow-xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Todos ({uniqueGames.length})
                      </button>
                    </div>
                  </div>
                </div>

                <LiveManualChecker
                  numbers={manualNumbers}
                  onChangeNumbers={setManualNumbers}
                  maxSelectable={isMegaSena ? 6 : 15}
                  maxNumber={stats.totalNumbers}
                  isMegaSena={isMegaSena}
                  tickets={checkerTickets}
                  emptyScopeMessage="Nenhum volante cadastrado nesta modalidade para conferir."
                  shareTitle={activePool?.name || (isMegaSena ? 'Bolão Mega-Sena' : 'Bolão Lotofácil')}
                  contestLabel={manualContest ? `Concurso #${manualContest}` : undefined}
                />

                <div className="bg-amber-50 border border-amber-200 p-2.5 rounded-xl">
                  <p className="text-[10px] text-amber-900 leading-relaxed">
                    Ao completar as {isMegaSena ? 6 : 15} dezenas e clicar em <strong>Confirmar e Salvar</strong>, o resultado oficial fica salvo para todo o grupo.
                  </p>
                </div>
              </div>

              <div className="p-3.5 sm:p-4 border-t border-gray-200 bg-gray-50 flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowManualResultModal(false)}
                  className="px-4 py-3 bg-gray-200 hover:bg-gray-300 text-gray-800 font-bold text-xs rounded-xl transition cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={manualNumbers.length !== (isMegaSena ? 6 : 15) || !manualContest || isUpdatingResult}
                  className={`flex-1 ${isMegaSena ? 'bg-emerald-700 hover:bg-emerald-800' : 'bg-purple-700 hover:bg-purple-800'} text-white font-black text-xs sm:text-sm py-3 rounded-xl shadow-md transition active:scale-95 disabled:opacity-45 disabled:active:scale-100 cursor-pointer`}
                >
                  {isUpdatingResult
                    ? 'Salvando...'
                    : `Confirmar e Salvar (${manualNumbers.length}/${isMegaSena ? 6 : 15})`}
                </button>
              </div>
            </form>
          </SafeModal>
        );
      })()}
      {/* Modal de Impressão de Volantes */}
      {showFlyerModal && (
        <LottoFlyerGenerator
          games={filteredGames}
          onClose={() => setShowFlyerModal(false)}
        />
      )}

      {/* Modal de Alertas e Notificações dos Sorteios */}
      {showAlertsModal && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center p-4 z-[60] backdrop-blur-xs animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl w-full max-w-md overflow-hidden shadow-2xl border border-gray-100 animate-in zoom-in-95 duration-200">
            <div className="bg-gradient-to-r from-purple-900 via-indigo-900 to-purple-800 p-5 text-white flex justify-between items-center">
              <div className="flex items-center gap-2.5">
                <span className="text-2xl">🔔</span>
                <div>
                  <h3 className="font-black text-base sm:text-lg">Alertas de Sorteio</h3>
                  <p className="text-[11px] text-purple-200">Notificações e Lembretes na Agenda</p>
                </div>
              </div>
              <button 
                onClick={() => setShowAlertsModal(false)} 
                className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center font-black transition cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-5 sm:p-6 space-y-4 text-xs">
              <div className="bg-purple-50 border border-purple-200 rounded-2xl p-4 flex items-center justify-between gap-3">
                <div>
                  <h4 className="font-bold text-purple-950 text-sm">Notificações Push no Celular</h4>
                  <p className="text-gray-600 text-[11px] mt-0.5">
                    Receba avisos automáticos 30 min antes, na hora do sorteio (21h seg-sex / 11h dom) e quando o resultado for publicado.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleRequestPushPermission}
                  className={`px-3 py-2 rounded-xl font-black transition cursor-pointer shadow-xs whitespace-nowrap ${
                    pushEnabled
                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                      : 'bg-purple-700 hover:bg-purple-800 text-white'
                  }`}
                >
                  {pushEnabled ? '✓ Ativado' : '🔔 Ativar'}
                </button>
              </div>

              <div className="space-y-2">
                <h5 className="font-black text-gray-700 uppercase tracking-wider text-[11px]">Lembretes de Calendário</h5>
                <button
                  type="button"
                  onClick={handleAddToGoogleCalendar}
                  className="w-full py-3 px-4 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-xl font-bold text-gray-800 flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <span className="text-base">📅</span>
                    <span>Adicionar ao Google Agenda</span>
                  </span>
                  <span className="text-purple-700 font-black">Adicionar →</span>
                </button>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowAlertsModal(false)}
                  className="w-full py-2.5 bg-gray-900 hover:bg-gray-800 text-white font-bold rounded-xl transition cursor-pointer"
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Edição de Aposta por Duplo Clique ou Botão */}
      {gameToEdit && (
        <EditGameModal
          game={gameToEdit}
          onClose={() => setGameToEdit(null)}
        />
      )}
    </div>
  );
}
