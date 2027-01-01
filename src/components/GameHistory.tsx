import { useState, useMemo, useEffect } from 'react';
import { doc, deleteDoc, writeBatch } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { calculateGamePrize, getCorrectGameCost } from '../lib/prizes';
import { useToast } from './NotificationManager';
import PrizeSplitModal from './PrizeSplitModal';
import { usePermissions } from '../lib/PermissionsContext';
import { formatAnyDateBR } from '../lib/formatters';
import EditGameModal from './EditGameModal';
import TicketAndResultModal from './TicketAndResultModal';
import ResultPdfBatchModal from './ResultPdfBatchModal';
import { isDrawDay } from '../lib/drawCalendar';

interface GameHistoryProps {
  games: any[];
  savedResultsList?: any[];
  members?: any[];
  isMegaSena?: boolean;
  onClose?: () => void;
  onOpenNewGame?: () => void;
  onDeleteGame?: (id: string) => void;
  onDeleteAllArchived?: () => void;
  onGoToToday?: () => void;
}

export const parseDateSafely = (dateVal: any, fallbackMonthStr?: string, contestNum?: number | null): Date => {
  const normalizeYear = (y: number): number => {
    if (y >= 0 && y < 100) return 2000 + y;
    return y;
  };

  if (dateVal) {
    if (typeof dateVal.toDate === 'function') return dateVal.toDate();
    if (typeof dateVal === 'object' && typeof dateVal.seconds === 'number') {
      return new Date(dateVal.seconds * 1000);
    }
    if (typeof dateVal === 'object' && typeof dateVal._seconds === 'number') {
      return new Date(dateVal._seconds * 1000);
    }
    if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;
    if (typeof dateVal === 'string') {
      const trimmed = dateVal.trim();
      if (trimmed.includes('-')) {
        const parts = trimmed.split('T')[0].split(' ')[0].split('-');
        if (parts.length === 3) {
          if (parts[0].length === 4) {
            return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
          } else {
            return new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
          }
        }
      }
      if (trimmed.includes('/')) {
        const parts = trimmed.split(' ')[0].split('/');
        if (parts.length === 3) {
          if (parts[0].length === 4) {
            return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
          } else {
            return new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
          }
        }
      }
      const d = new Date(trimmed);
      if (!isNaN(d.getTime())) return d;
    }
  }

  // Se não houver data válida mas houver mês de referência (ex: "05/2025" ou "11/2024")
  if (fallbackMonthStr && typeof fallbackMonthStr === 'string' && fallbackMonthStr.includes('/')) {
    const [m, y] = fallbackMonthStr.split('/').map(Number);
    if (m >= 1 && m <= 12 && y > 1900) {
      return new Date(normalizeYear(y), m - 1, 15, 12, 0, 0);
    }
  }

  return new Date();
};

export const extractContestNumber = (contestVal: any): number | null => {
  if (!contestVal) return null;
  if (typeof contestVal === 'number' && !isNaN(contestVal)) return contestVal;
  const match = String(contestVal).match(/\b(\d{3,5})\b/);
  return match ? Number(match[1]) : null;
};

export default function GameHistory({
  games,
  savedResultsList = [],
  members = [],
  isMegaSena = false,
  onClose,
  onOpenNewGame,
  onDeleteGame,
  onDeleteAllArchived,
  onGoToToday
}: GameHistoryProps) {
  const { can, isAdmin, isCounselor } = usePermissions();
  const isAdminOrCounselor = isAdmin || isCounselor;
  const { addToast } = useToast();

  const [searchContestQuery, setSearchContestQuery] = useState('');
  const [selectedMonthFilter, setSelectedMonthFilter] = useState('all');
  const [selectedYearFilter, setSelectedYearFilter] = useState('all');
  const [selectedPrizeFilter, setSelectedPrizeFilter] = useState<'all' | 'winning' | 'non_winning' | '15_hits' | '14_hits' | '13_hits' | '6_hits' | '5_hits' | '4_hits'>('all');
  const [selectedNumbersFilter, setSelectedNumbersFilter] = useState<number[]>([]);
  const [selectedTicketModal, setSelectedTicketModal] = useState<{ game: any; initialTab: 'ticket' | 'result_pdf' } | null>(null);
  const [showResultPdfBatchModal, setShowResultPdfBatchModal] = useState(false);
  const [splitModalData, setSplitModalData] = useState<{ totalPrize: number; contestName?: string } | null>(null);
  const [expandedContests, setExpandedContests] = useState<Record<string, boolean>>({});
  const [showDeleteAllConfirm, setShowDeleteAllConfirm] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [gameToEdit, setGameToEdit] = useState<any | null>(null);
  const [isDeletingAll, setIsDeletingAll] = useState(false);
  const [groupToDelete, setGroupToDelete] = useState<any>(null);
  const [isDeletingGroup, setIsDeletingGroup] = useState(false);
  const [showSweepModal, setShowSweepModal] = useState(false);
  const [sweepTargetContest, setSweepTargetContest] = useState<number>(3780);
  const [isExecutingSweep, setIsExecutingSweep] = useState(false);
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});

  const [isCleaningDuplicates, setIsCleaningDuplicates] = useState(false);

  const handleConfirmDeleteGroup = async () => {
    if (!groupToDelete || !groupToDelete.games || groupToDelete.games.length === 0) {
      setGroupToDelete(null);
      return;
    }

    const currentGroup = groupToDelete;
    const idsToRemove = new Set<string>();
    currentGroup.games.forEach((g: any) => {
      if (Array.isArray(g._duplicateIds) && g._duplicateIds.length > 0) {
        g._duplicateIds.forEach((id: any) => {
          if (id) idsToRemove.add(String(id));
        });
      } else if (g.id) {
        idsToRemove.add(String(g.id));
      }
    });
    setGroupToDelete(null);

    try {
      const cached = localStorage.getItem('bolao_cache_games');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          const updated = parsed.filter((g: any) => !idsToRemove.has(String(g.id)));
          localStorage.setItem('bolao_cache_games', JSON.stringify(updated));
        }
      }
    } catch {}

    addToast(`Excluindo ${currentGroup.contestTitle}...`, 'info');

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

      addToast(`Todas as ${currentGroup.games.length} apostas do ${currentGroup.contestTitle} foram excluídas com sucesso.`, 'success');
    } catch (err: any) {
      if (err?.message === 'Timeout') {
        console.warn('Timeout ao excluir lote no Firebase, mantida remoção local.');
        addToast(`${currentGroup.games.length} apostas removidas localmente (Modo Offline).`, 'success');
      } else {
        console.warn('Aviso ao excluir grupo no Firestore:', err);
        addToast(`${currentGroup.games.length} apostas removidas localmente.`, 'info');
      }
    }
  };

  // Deduplicação defensiva interna (preserva cópia mais completa com bilhete/PDF/prêmio e coleta extras duplicados para limpeza)
  const { dedupedInputGames, extraDuplicateIdsToClean } = useMemo(() => {
    const scoreRichness = (item: any) => {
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
    const extras: string[] = [];

    games.forEach(g => {
      const cNum = extractContestNumber(g.contestNumber || g.contest);
      const rawNums = Array.isArray(g.numbers)
        ? g.numbers.map((n: any) => Number(n)).filter((n: number) => !isNaN(n)).sort((a: number, b: number) => a - b)
        : [];
      const numbersKey = rawNums.join('-');
      const gIsMega =
        g.lotteryType === 'megasena' ||
        g.type === 'megasena' ||
        g.poolId === 'default_megasena_pool' ||
        isMegaSena ||
        (rawNums.length > 0 && (rawNums.length <= 10 || rawNums.some(n => n > 25)));
      const gType = gIsMega ? 'megasena' : 'lotofacil';
      const fallbackDate = formatAnyDateBR(parseDateSafely(g.date, g.month, cNum));
      const sig = numbersKey ? `${gType}::${cNum || fallbackDate}::${numbersKey}` : `id::${g.id}`;

      const existing = map.get(sig);
      if (existing) {
        const dupIds = Array.isArray(g._duplicateIds) && g._duplicateIds.length > 0
          ? g._duplicateIds.map(String)
          : (g.id ? [String(g.id)] : []);
        dupIds.forEach((id: string) => {
          if (!existing._duplicateIds.includes(id)) {
            existing._duplicateIds.push(id);
          }
        });
        if (scoreRichness(g) > scoreRichness(existing)) {
          if (existing.id) extras.push(String(existing.id));
          const mergedIds = existing._duplicateIds;
          const idx = result.indexOf(existing);
          const upgraded = { ...g, _duplicateIds: mergedIds };
          map.set(sig, upgraded);
          if (idx >= 0) result[idx] = upgraded;
        } else if (g.id) {
          extras.push(String(g.id));
        }
        return;
      }

      const initialIds = Array.isArray(g._duplicateIds) && g._duplicateIds.length > 0
        ? g._duplicateIds.map(String)
        : (g.id ? [String(g.id)] : []);
      if (initialIds.length > 1 && g.id) {
        initialIds.filter((id: string) => id !== String(g.id)).forEach((id: string) => extras.push(id));
      }
      const entry = { ...g, _duplicateIds: initialIds };
      map.set(sig, entry);
      result.push(entry);
    });

    return {
      dedupedInputGames: result,
      extraDuplicateIdsToClean: Array.from(new Set(extras))
    };
  }, [games, isMegaSena]);

  const handleCleanExactDuplicates = async () => {
    if (extraDuplicateIdsToClean.length === 0) return;
    setIsCleaningDuplicates(true);
    try {
      const BATCH_SIZE = 450;
      for (let i = 0; i < extraDuplicateIdsToClean.length; i += BATCH_SIZE) {
        const chunk = extraDuplicateIdsToClean.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);
        chunk.forEach(id => batch.delete(doc(db, 'games', id)));
        await batch.commit();
      }
      addToast(`🧹 ${extraDuplicateIdsToClean.length} jogo(s) duplicado(s) removido(s) com segurança!`, 'success');
    } catch (err) {
      console.error('Erro ao limpar duplicados:', err);
      addToast('Erro ao remover jogos duplicados do banco.', 'error');
    } finally {
      setIsCleaningDuplicates(false);
    }
  };

  // Avaliação dos jogos e filtragem para ARQUIVAMENTO AUTOMÁTICO (datas passadas, meses anteriores ou concursos já sorteados)
  const processedGames = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentYear = today.getFullYear();
    const currentMonth = today.getMonth() + 1;

    // Maior concurso já salvo nos resultados oficiais
    const maxOfficialContest = savedResultsList.reduce((max, r) => {
      const c = Number(r?.contest) || 0;
      return c > max ? c : max;
    }, 0);

    return dedupedInputGames.map(game => {
      const contestNumber = extractContestNumber(game.contestNumber || game.contest);

      // Encontra o resultado oficial gravado no histórico para este concurso
      let targetResult: any = null;
      if (contestNumber) {
        targetResult = savedResultsList.find(r => Number(r.contest) === contestNumber);
      }

      // Se o resultado oficial tiver data ou o jogo tiver mês/ano anterior, garantimos a data real
      let gDate = parseDateSafely(game.date || targetResult?.date, game.month, contestNumber);

      // Correção para apostas salvas com a data de hoje por engano, mas cujo month ou concurso é de ano anterior
      if (game.month && typeof game.month === 'string' && game.month.includes('/')) {
        const [mPart, yPart] = game.month.split('/').map(Number);
        const normY = yPart > 0 && yPart < 100 ? 2000 + yPart : yPart;
        if (normY >= 2000 && normY < currentYear && gDate.getFullYear() === currentYear) {
          gDate = new Date(normY, (mPart >= 1 && mPart <= 12 ? mPart : 1) - 1, Math.min(gDate.getDate(), 28), 12, 0, 0);
        }
      }

      const gameDay = new Date(gDate);
      gameDay.setHours(0, 0, 0, 0);

      const dayTimestamp = gameDay.getTime();
      const isPastDate = dayTimestamp < today.getTime();

      // Verifica também pelo mês de referência (ex: 12/2025, 05/2024) ou se o concurso já foi sorteado
      let isPastMonthRef = false;
      if (game.month && typeof game.month === 'string' && game.month.includes('/')) {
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
      let isFuture = !isPast && dayTimestamp > today.getTime();

      if (isUpcomingUndrawnContest) {
        isPast = false;
        const modalityType = (game.lotteryType === 'megasena' || game.type === 'megasena' || game.poolId === 'default_megasena_pool' || isMegaSena)
          ? 'megasena'
          : 'lotofacil';
        const isTodayDraw = isDrawDay(today, modalityType).isDraw;
        const isImmediateNext = contestNumber === maxOfficialContest + 1;
        if (dayTimestamp === today.getTime() || (isImmediateNext && isTodayDraw && dayTimestamp <= today.getTime())) {
          isToday = true;
          isFuture = false;
        } else {
          isToday = false;
          isFuture = true;
        }
      }

      const resDrawn = Array.isArray(targetResult?.numbers)
        ? targetResult.numbers.map((n: any) => Number(n))
        : [];

      const gameNumbers: number[] = Array.isArray(game.numbers)
        ? game.numbers.map((n: any) => Number(n)).sort((a: number, b: number) => a - b)
        : [];

      const savedPrize = Number(game.prizeAmount || game.customPrize || game.prize || game.resultPdfPrizeAmount || 0);
      const savedHits = Number(game.hits || game.resultPdfHitsCount || 0);

      const gameIsMega =
        game.lotteryType === 'megasena' ||
        game.type === 'megasena' ||
        game.poolId === 'default_megasena_pool' ||
        isMegaSena ||
        (gameNumbers.length > 0 && (gameNumbers.length <= 10 || gameNumbers.some(n => n > 25)));
      const prizeInfo = targetResult && targetResult.numbers?.length > 0
        ? calculateGamePrize(gameNumbers, resDrawn, game.customPrize ?? (savedPrize > 0 ? savedPrize : undefined), targetResult)
        : (savedPrize > 0
            ? {
                hits: savedHits || (gameIsMega ? 4 : 11),
                prizeAmount: savedPrize,
                isWinner: true,
                badgeColor: 'bg-emerald-600 text-white font-black shadow-xs',
                hitsText: `${savedHits || (gameIsMega ? 4 : 11)} Acertos`,
                statusText: `🎉 ${savedHits || (gameIsMega ? 4 : 11)} Acertos (R$ ${savedPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})`,
                matchedNumbers: [],
                missedGameNumbers: gameNumbers,
                missingDrawnNumbers: []
              }
            : { hits: 0, prizeAmount: 0, isWinner: false, hitsText: 'Aguardando Sorteio', statusText: 'Aguardando Apuração', badgeColor: 'bg-blue-50 text-blue-800 border border-blue-200' }
          );

      const derivedMonth = !isNaN(gDate.getTime())
        ? `${String(gDate.getMonth() + 1).padStart(2, '0')}/${gDate.getFullYear()}`
        : '';
      const monthStr = (game.month && game.month.includes('/') && !game.month.endsWith(String(currentYear)) ? game.month : derivedMonth) || game.month || `${String(gDate.getMonth() + 1).padStart(2, '0')}/${gDate.getFullYear()}`;
      const dateStr = formatAnyDateBR(gDate);

      return {
        ...game,
        gameIsMega,
        gDate,
        dayTimestamp,
        isToday,
        isFuture,
        isPast,
        // É arquivado se a data do sorteio já passou, pertence a mês/ano anterior ou concurso já sorteado
        isArchived: isPast,
        contestNumber,
        gameNumbers,
        prizeInfo,
        targetResult,
        monthStr,
        dateStr
      };
    });
  }, [dedupedInputGames, savedResultsList, isMegaSena]);

  // Apenas os jogos arquivados (sorteio já realizado ou de datas/anos anteriores)
  const archivedGames = useMemo(() => {
    return processedGames.filter(g => g.isArchived);
  }, [processedGames]);

  const currentMonthStr = useMemo(() => {
    const now = new Date();
    return `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
  }, []);

  const currentMonthTodayCount = useMemo(() => {
    return processedGames.filter(g => g.isToday && g.monthStr === currentMonthStr).length;
  }, [processedGames, currentMonthStr]);

  const currentMonthFutureCount = useMemo(() => {
    return processedGames.filter(g => g.isFuture && !g.isToday && g.monthStr === currentMonthStr).length;
  }, [processedGames, currentMonthStr]);

  const currentMonthActiveCount = currentMonthTodayCount + currentMonthFutureCount;

  // Lista de anos disponíveis no histórico (inclui anos das apostas e anos anteriores recentes para fácil consulta)
  const availableYears = useMemo(() => {
    const currentYear = new Date().getFullYear();
    const set = new Set<string>([
      String(currentYear),
      String(currentYear - 1),
      String(currentYear - 2)
    ]);
    archivedGames.forEach(g => {
      if (g.gDate && !isNaN(g.gDate.getTime())) {
        set.add(String(g.gDate.getFullYear()));
      }
      if (g.monthStr) {
        const parts = g.monthStr.split('/');
        if (parts.length === 2 && parts[1]) set.add(parts[1]);
      }
    });
    processedGames.forEach(g => {
      if (g.gDate && !isNaN(g.gDate.getTime())) {
        set.add(String(g.gDate.getFullYear()));
      }
      if (g.monthStr) {
        const parts = g.monthStr.split('/');
        if (parts.length === 2 && parts[1]) set.add(parts[1]);
      }
    });
    return Array.from(set).sort((a, b) => Number(b) - Number(a));
  }, [archivedGames, processedGames]);

  // Lista de meses disponíveis no histórico (filtrada pelo ano selecionado se houver)
  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    if (selectedYearFilter === 'all' || currentMonthStr.endsWith(selectedYearFilter)) {
      set.add(currentMonthStr);
    }
    archivedGames.forEach(g => {
      if (g.monthStr) {
        if (selectedYearFilter === 'all' || g.monthStr.endsWith(selectedYearFilter)) {
          set.add(g.monthStr);
        }
      }
    });
    processedGames.forEach(g => {
      if (g.monthStr) {
        if (selectedYearFilter === 'all' || g.monthStr.endsWith(selectedYearFilter)) {
          set.add(g.monthStr);
        }
      }
    });
    return Array.from(set).sort((a, b) => {
      const [mA, yA] = a.split('/').map(Number);
      const [mB, yB] = b.split('/').map(Number);
      if (yA !== yB) return yB - yA;
      return mB - mA;
    });
  }, [archivedGames, processedGames, currentMonthStr, selectedYearFilter]);

  // Quando o usuário troca o Ano no filtro, reseta o filtro de mês se ele não pertencer ao ano selecionado
  useEffect(() => {
    if (selectedYearFilter !== 'all' && selectedMonthFilter !== 'all') {
      if (!selectedMonthFilter.endsWith(selectedYearFilter)) {
        setSelectedMonthFilter('all');
      }
    }
  }, [selectedYearFilter, selectedMonthFilter]);

  // Filtros aplicados sobre o histórico
  const filteredArchivedGames = useMemo(() => {
    return archivedGames.filter(game => {
      // Filtro de Busca por Concurso ou Data
      if (searchContestQuery.trim()) {
        const query = searchContestQuery.trim().toLowerCase();
        const matchesContest = game.contestNumber && String(game.contestNumber).includes(query);
        const matchesLabel = game.contest && String(game.contest).toLowerCase().includes(query);
        const matchesDate = game.dateStr && game.dateStr.includes(query);
        if (!matchesContest && !matchesLabel && !matchesDate) return false;
      }

      // Filtro de Ano
      if (selectedYearFilter !== 'all') {
        const gameYear = game.gDate && !isNaN(game.gDate.getTime()) ? String(game.gDate.getFullYear()) : '';
        const matchesYear = gameYear === selectedYearFilter || (game.monthStr && game.monthStr.endsWith(selectedYearFilter));
        if (!matchesYear) return false;
      }

      // Filtro de Mês
      if (selectedMonthFilter !== 'all' && game.monthStr !== selectedMonthFilter) {
        return false;
      }

      // Filtro por Dezenas Selecionadas
      if (selectedNumbersFilter.length > 0) {
        const hasAllSelected = selectedNumbersFilter.every(num => game.gameNumbers.includes(num));
        if (!hasAllSelected) return false;
      }

      // Filtro de Premiação
      if (selectedPrizeFilter === 'winning' && !game.prizeInfo.isWinner) return false;
      if (selectedPrizeFilter === 'non_winning' && game.prizeInfo.isWinner) return false;
      if (selectedPrizeFilter === '15_hits' && game.prizeInfo.hits !== 15) return false;
      if (selectedPrizeFilter === '14_hits' && game.prizeInfo.hits !== 14) return false;
      if (selectedPrizeFilter === '13_hits' && game.prizeInfo.hits !== 13) return false;
      if (selectedPrizeFilter === '6_hits' && game.prizeInfo.hits !== 6) return false;
      if (selectedPrizeFilter === '5_hits' && game.prizeInfo.hits !== 5) return false;
      if (selectedPrizeFilter === '4_hits' && game.prizeInfo.hits !== 4) return false;

      return true;
    });
  }, [archivedGames, searchContestQuery, selectedYearFilter, selectedMonthFilter, selectedPrizeFilter, selectedNumbersFilter]);

  // Agrupamento dos Jogos Arquivados por Concurso
  interface GroupedArchivedContest {
    key: string;
    contestNumber: number | null;
    contestTitle: string;
    dateStr: string;
    dayTimestamp: number;
    monthStr: string;
    games: typeof filteredArchivedGames;
    totalCost: number;
    totalPrize: number;
    winningGamesCount: number;
    targetResult: any;
  }

  const groupedContests = useMemo(() => {
    const map = new Map<string, GroupedArchivedContest>();

    filteredArchivedGames.forEach(game => {
      const cNum = game.contestNumber;
      const key = cNum ? `contest_${cNum}` : `date_${game.dateStr}`;

      if (!map.has(key)) {
        map.set(key, {
          key,
          contestNumber: cNum,
          contestTitle: cNum ? `Concurso #${cNum}` : `Sorteio de ${game.dateStr}`,
          dateStr: game.dateStr,
          dayTimestamp: game.dayTimestamp,
          monthStr: game.monthStr,
          games: [],
          totalCost: 0,
          totalPrize: 0,
          winningGamesCount: 0,
          targetResult: game.targetResult
        });
      }

      const grp = map.get(key)!;
      grp.games.push(game);
      const gameIsMega = Boolean(game.gameIsMega);
      grp.totalCost += getCorrectGameCost(game, gameIsMega);
      grp.totalPrize += Number(game.prizeInfo.prizeAmount) || 0;
      if (game.prizeInfo.isWinner) grp.winningGamesCount++;
    });

    const list = Array.from(map.values());
    // Ordena do concurso mais recente para o mais antigo
    list.sort((a, b) => {
      if (a.dayTimestamp !== b.dayTimestamp) return b.dayTimestamp - a.dayTimestamp;
      const numA = a.contestNumber || 0;
      const numB = b.contestNumber || 0;
      return numB - numA;
    });

    return list;
  }, [filteredArchivedGames]);

  // Agrupa os concursos arquivados por Mês/Ano (pastas)
  const contestsByMonth = useMemo(() => {
    const map = new Map<string, typeof groupedContests>();
    groupedContests.forEach(group => {
      const month = group.monthStr || 'Outros';
      if (!map.has(month)) {
        map.set(month, []);
      }
      map.get(month)!.push(group);
    });
    return Array.from(map.entries()).sort((a, b) => {
      const [mA, yA] = a[0].split('/').map(Number);
      const [mB, yB] = b[0].split('/').map(Number);
      if (yA && yB && yA !== yB) return yB - yA;
      if (mA && mB) return mB - mA;
      return b[0].localeCompare(a[0]);
    });
  }, [groupedContests]);

  // Mantém todas as pastas de meses e concursos sempre retraídos por padrão ao abrir o Histórico

  // Identifica grupos de apostas replicados (mesmos jogos de 16 dezenas espalhados em vários concursos)
  const duplicatedContestsCluster = useMemo(() => {
    return groupedContests.filter(c => 
      c.games.length >= 10 && c.games.some(g => (g.gameNumbers?.length || 0) >= 16)
    );
  }, [groupedContests]);

  const handleExecuteSweep = async () => {
    if (!sweepTargetContest) return;

    setIsExecutingSweep(true);
    try {
      const targetNumber = Number(sweepTargetContest);
      const groupsToRemove = duplicatedContestsCluster.filter(c => c.contestNumber !== targetNumber);

      const gamesToDelete: any[] = [];
      groupsToRemove.forEach(grp => {
        grp.games.forEach(g => {
          if (g.id) gamesToDelete.push(g);
        });
      });

      if (gamesToDelete.length === 0) {
        addToast('Nenhum concurso replicado para remover.', 'info');
        setShowSweepModal(false);
        return;
      }

      const BATCH_SIZE = 450;
      for (let i = 0; i < gamesToDelete.length; i += BATCH_SIZE) {
        const chunk = gamesToDelete.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);
        chunk.forEach(g => {
          const ids = Array.isArray(g._duplicateIds) && g._duplicateIds.length > 0 ? g._duplicateIds : [g.id];
          ids.filter(Boolean).forEach((id: string) => batch.delete(doc(db, 'games', String(id))));
        });
        await batch.commit();
      }

      addToast(`🧹 Varredura concluída com sucesso! Mantido apenas o Concurso #${targetNumber} e removidos ${groupsToRemove.length} concursos duplicados (${gamesToDelete.length} apostas excluídas).`, 'success');
      setShowSweepModal(false);
    } catch (err) {
      console.error('Erro na varredura de concursos:', err);
      addToast('Erro ao executar varredura de concursos.', 'error');
    } finally {
      setIsExecutingSweep(false);
    }
  };

  // Estatísticas Gerais do Histórico Arquivado
  const statsSummary = useMemo(() => {
    const totalContests = groupedContests.length;
    const totalGamesCount = filteredArchivedGames.length;
    const totalPrizesAmount = filteredArchivedGames.reduce((sum, g) => sum + g.prizeInfo.prizeAmount, 0);
    const totalWinningGames = filteredArchivedGames.filter(g => g.prizeInfo.isWinner).length;
    const maxPrizeSingleContest = groupedContests.reduce((max, c) => Math.max(max, c.totalPrize), 0);

    return {
      totalContests,
      totalGamesCount,
      totalPrizesAmount,
      totalWinningGames,
      maxPrizeSingleContest
    };
  }, [groupedContests, filteredArchivedGames]);

  const toggleContestExpand = (key: string) => {
    setExpandedContests(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const expandAll = () => {
    const nextMonths: Record<string, boolean> = {};
    contestsByMonth.forEach(([m]) => { nextMonths[m] = true; });
    setExpandedMonths(nextMonths);

    const nextContests: Record<string, boolean> = {};
    groupedContests.forEach(c => { nextContests[c.key] = true; });
    setExpandedContests(nextContests);
  };

  const collapseAll = () => {
    setExpandedMonths({});
    setExpandedContests({});
  };

  const toggleNumberFilter = (num: number) => {
    if (selectedNumbersFilter.includes(num)) {
      setSelectedNumbersFilter(selectedNumbersFilter.filter(n => n !== num));
    } else {
      if (selectedNumbersFilter.length >= 15) {
        addToast('Você pode selecionar no máximo 15 dezenas para filtrar.', 'error');
        return;
      }
      setSelectedNumbersFilter([...selectedNumbersFilter, num].sort((a, b) => a - b));
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden space-y-0">
      
      {/* Modal Completo: Imagem do Bilhete Oficial & PDF do Resultado */}
      {selectedTicketModal && (
        <TicketAndResultModal
          game={selectedTicketModal.game}
          initialTab={selectedTicketModal.initialTab}
          canEdit={isAdminOrCounselor || can('games_create')}
          onClose={() => setSelectedTicketModal(null)}
          onOpenAiBatchUpload={() => setShowResultPdfBatchModal(true)}
        />
      )}

      {/* Modal de Reconhecimento por IA e Anexo em Lote de PDFs de Resultado */}
      {showResultPdfBatchModal && (
        <ResultPdfBatchModal
          games={games}
          onClose={() => setShowResultPdfBatchModal(false)}
        />
      )}

      {/* Modal de Rateio Automático */}
      {splitModalData && (
        <PrizeSplitModal
          totalPrize={splitModalData.totalPrize}
          members={members}
          contestName={splitModalData.contestName}
          onClose={() => setSplitModalData(null)}
        />
      )}

      {/* Cabeçalho do Componente */}
      <div className="bg-gradient-to-r from-purple-950 via-indigo-900 to-purple-900 text-white p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="bg-amber-400 text-gray-950 font-black text-[10px] uppercase px-2.5 py-0.5 rounded-full shadow-2xs">
              🏛️ Arquivamento Automático
            </span>
            <span className="bg-white/20 text-purple-100 font-bold text-[10px] px-2 py-0.5 rounded-full">
              {archivedGames.length} Apostas Arquivadas
            </span>
          </div>
          <h2 className="text-lg sm:text-xl font-black flex items-center gap-2">
            <span>📜</span> Histórico & Arquivo de Concursos
          </h2>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {(isAdminOrCounselor || can('games_create')) && (
            <button
              type="button"
              onClick={() => setShowResultPdfBatchModal(true)}
              className="px-3 py-1.5 bg-amber-400 hover:bg-amber-300 text-gray-950 text-xs font-black rounded-xl transition cursor-pointer flex items-center gap-1.5"
              title="Enviar PDFs ou fotos de resultado para a IA reconhecer e anexar ao volante correspondente"
            >
              <span>📄</span>
              <span>Subir Resultados (IA)</span>
            </button>
          )}
          {onClose && (
            <button
              onClick={onClose}
              className="px-3 py-1.5 bg-white/20 hover:bg-white/30 text-white text-xs font-bold rounded-xl transition cursor-pointer"
            >
              ✕ Fechar
            </button>
          )}
        </div>
      </div>

      {/* Cards com Resumo de Estatísticas do Histórico */}
      <div className="p-4 bg-purple-50/60 border-b border-purple-100 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="bg-white p-3 rounded-xl border border-purple-100 shadow-2xs">
          <span className="text-[10px] text-gray-500 uppercase font-bold block">Concursos Arquivados</span>
          <span className="text-base font-black text-purple-950">{statsSummary.totalContests}</span>
        </div>

        <div className="bg-white p-3 rounded-xl border border-purple-100 shadow-2xs">
          <span className="text-[10px] text-gray-500 uppercase font-bold block">Apostas no Histórico</span>
          <span className="text-base font-black text-indigo-900">{statsSummary.totalGamesCount}</span>
        </div>

        <div className="bg-white p-3 rounded-xl border border-purple-100 shadow-2xs">
          <span className="text-[10px] text-gray-500 uppercase font-bold block">Total em Prêmios Ganho</span>
          <span className="text-base font-black text-emerald-700">
            R$ {statsSummary.totalPrizesAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
          </span>
        </div>

        <div className="bg-white p-3 rounded-xl border border-purple-100 shadow-2xs">
          <span className="text-[10px] text-gray-500 uppercase font-bold block">Apostas Premiadas</span>
          <span className="text-base font-black text-amber-600">
            {statsSummary.totalWinningGames} {statsSummary.totalWinningGames === 1 ? 'jogo' : 'jogos'}
          </span>
        </div>
      </div>

      {/* Barra de Busca e Filtros Avançados */}
      <div className="p-3 sm:p-4 bg-gray-50/80 border-b space-y-3 w-full overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2">
          {/* Campo de Busca Rápida por Concurso / Data */}
          <div className="relative flex-1 min-w-[200px]">
            <span className="absolute left-3 top-2.5 text-gray-400 text-xs">🔎</span>
            <input
              type="text"
              placeholder={isMegaSena ? 'Buscar por Concurso (ex: 3100) ou Data (ex: 01/01)...' : 'Buscar por Concurso (ex: 3785) ou Data (ex: 20/09)...'}
              value={searchContestQuery}
              onChange={(e) => setSearchContestQuery(e.target.value)}
              className="w-full pl-8 pr-3 py-2 bg-white border border-gray-300 rounded-xl text-xs font-semibold focus:outline-purple-600"
            />
            {searchContestQuery && (
              <button
                onClick={() => setSearchContestQuery('')}
                className="absolute right-3 top-2.5 text-gray-400 hover:text-gray-600 text-xs font-bold"
              >
                ✕
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
            {/* Filtro por Ano */}
            {availableYears.length > 0 && (
              <div className="flex-1 sm:flex-initial flex items-center gap-1.5 bg-white border border-gray-300 rounded-xl px-2.5 py-1.5 shadow-2xs min-w-0">
                <span className="text-xs font-bold text-gray-600 shrink-0">Ano:</span>
                <select
                  value={selectedYearFilter}
                  onChange={(e) => setSelectedYearFilter(e.target.value)}
                  className="text-xs font-bold text-purple-900 bg-transparent focus:outline-none cursor-pointer w-full min-w-0"
                >
                  <option value="all">Todos os Anos</option>
                  {availableYears.map(y => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Filtro por Mês */}
            {availableMonths.length > 0 && (
              <div className="flex-1 sm:flex-initial flex items-center gap-1.5 bg-white border border-gray-300 rounded-xl px-2.5 py-1.5 shadow-2xs min-w-0">
                <span className="text-xs font-bold text-gray-600 shrink-0">Mês:</span>
                <select
                  value={selectedMonthFilter}
                  onChange={(e) => setSelectedMonthFilter(e.target.value)}
                  className="text-xs font-bold text-purple-900 bg-transparent focus:outline-none cursor-pointer w-full min-w-0"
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

            {/* Filtro por Faixa de Premiação */}
            <div className="flex-1 sm:flex-initial flex items-center gap-1.5 bg-white border border-gray-300 rounded-xl px-2.5 py-1.5 shadow-2xs min-w-0">
              <span className="text-xs font-bold text-gray-600 shrink-0">Status:</span>
              <select
                value={selectedPrizeFilter}
                onChange={(e: any) => setSelectedPrizeFilter(e.target.value)}
                className="text-xs font-bold text-purple-900 bg-transparent focus:outline-none cursor-pointer w-full min-w-0"
              >
                <option value="all">Todas as Apostas</option>
                <option value="winning">🎉 Apenas Premiadas</option>
                <option value="non_winning">Apenas Sem Prêmio</option>
                {isMegaSena ? (
                  <>
                    <option value="6_hits">🏆 Sena (6 Acertos)</option>
                    <option value="5_hits">⭐ Quina (5 Acertos)</option>
                    <option value="4_hits">🎯 Quadra (4 Acertos)</option>
                  </>
                ) : (
                  <>
                    <option value="15_hits">⭐ 15 Acertos</option>
                    <option value="14_hits">🏆 14 Acertos</option>
                    <option value="13_hits">🎯 13 Acertos</option>
                  </>
                )}
              </select>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap w-full sm:w-auto">
            {isAdminOrCounselor && extraDuplicateIdsToClean.length > 0 && (
              <button
                type="button"
                onClick={handleCleanExactDuplicates}
                disabled={isCleaningDuplicates}
                className="flex-1 sm:flex-initial justify-center px-3 py-2 bg-amber-500 hover:bg-amber-600 text-gray-950 font-black text-xs rounded-xl transition shadow-xs cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                title="Remove cópias exatas duplicadas preservando os jogos com bilhete/PDF"
              >
                <span>🧹</span> {isCleaningDuplicates ? 'Limpando...' : `Limpar Duplicados (${extraDuplicateIdsToClean.length})`}
              </button>
            )}

            {duplicatedContestsCluster.length > 1 && (
              <button
                type="button"
                onClick={() => setShowSweepModal(true)}
                className="flex-1 sm:flex-initial justify-center px-3 py-2 bg-amber-400 hover:bg-amber-500 text-gray-950 font-black text-xs rounded-xl transition shadow-xs cursor-pointer flex items-center gap-1.5 animate-pulse"
                title="Detectou concursos com apostas replicadas. Clique para manter apenas 1 concurso e remover as duplicatas."
              >
                <span>🧹</span> Varredura de Replicados ({duplicatedContestsCluster.length})
              </button>
            )}

            <button
              onClick={expandAll}
              className="flex-1 sm:flex-initial justify-center px-2.5 py-2 bg-white hover:bg-gray-100 text-purple-900 border border-gray-300 rounded-xl text-xs font-bold transition shadow-2xs cursor-pointer"
              title="Expandir todos os concursos arquivados"
            >
              🔓 Expandir
            </button>
            <button
              onClick={collapseAll}
              className="flex-1 sm:flex-initial justify-center px-2.5 py-2 bg-white hover:bg-gray-100 text-gray-700 border border-gray-300 rounded-xl text-xs font-bold transition shadow-2xs cursor-pointer"
              title="Recolher todos os concursos"
            >
              🔒 Recolher
            </button>
          </div>
        </div>

        {/* Mini Filtro Tático de Dezenas */}
        <div className="pt-2 border-t border-gray-200/70">
          <div className="flex flex-wrap justify-between items-center gap-1 mb-1.5">
            <span className="text-[11px] font-black text-purple-900 uppercase tracking-wide flex items-center gap-1">
              <span>🎯</span> Filtrar Jogos do Histórico que Contenham Dezenas Específicas:
            </span>
            {selectedNumbersFilter.length > 0 && (
              <button
                onClick={() => setSelectedNumbersFilter([])}
                className="text-[10px] text-red-600 font-bold hover:underline cursor-pointer"
              >
                Limpar Filtro ({selectedNumbersFilter.length} dezenas)
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-1">
            {Array.from({ length: isMegaSena ? 60 : 25 }, (_, i) => i + 1).map(num => {
              const isSelected = selectedNumbersFilter.includes(num);
              return (
                <button
                  key={num}
                  onClick={() => toggleNumberFilter(num)}
                  className={`w-6 h-6 sm:w-7 sm:h-7 rounded-md font-bold text-[11px] transition cursor-pointer flex items-center justify-center ${
                    isSelected
                      ? 'bg-purple-700 text-white font-black shadow-xs ring-2 ring-purple-400 scale-105'
                      : 'bg-white text-gray-700 border border-gray-200 hover:bg-purple-50'
                  }`}
                >
                  {String(num).padStart(2, '0')}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Lista de Concursos Arquivados */}
      <div className="p-3 sm:p-4 space-y-4 bg-gray-50/50">

        {/* Card informativo do Mês Vigente em Andamento se houver apostas ativas em Hoje/Futuras */}
        {currentMonthActiveCount > 0 && (selectedMonthFilter === 'all' || selectedMonthFilter === currentMonthStr) && (
          <div className="p-3.5 bg-gradient-to-r from-purple-50 via-indigo-50/70 to-purple-50 border border-purple-200 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-2xs">
            <div className="flex items-center gap-2.5">
              <span className="text-2xl sm:text-3xl shrink-0">🎯</span>
              <div>
                <h4 className="font-extrabold text-xs sm:text-sm text-purple-950 flex items-center gap-1.5 flex-wrap">
                  <span>Mês Vigente: {currentMonthStr}</span>
                  <span className="bg-emerald-500 text-white text-[9px] font-black uppercase px-2 py-0.5 rounded-full shadow-3xs">
                    {currentMonthActiveCount} {currentMonthActiveCount === 1 ? 'Aposta Ativa' : 'Apostas Ativas'}
                  </span>
                </h4>
                <p className="text-[11px] text-purple-800 mt-0.5">
                  {currentMonthTodayCount > 0 ? (
                    <>As apostas deste mês estão ativas na aba <strong>Hoje ({currentMonthTodayCount})</strong> e serão arquivadas aqui após a apuração dos sorteios.</>
                  ) : currentMonthFutureCount > 0 ? (
                    <>As apostas deste mês estão cadastradas na aba <strong>Apostas Futuras ({currentMonthFutureCount})</strong> para os próximos sorteios.</>
                  ) : (
                    <>As apostas deste mês estão registradas e serão arquivadas aqui após a apuração dos sorteios.</>
                  )}
                </p>
              </div>
            </div>
            {onGoToToday && (
              <button
                type="button"
                onClick={onGoToToday}
                className="px-3.5 py-2 bg-purple-900 hover:bg-purple-800 text-white text-xs font-black rounded-xl shadow-xs transition cursor-pointer flex items-center gap-1.5 shrink-0 active:scale-95 w-full sm:w-auto justify-center"
              >
                {currentMonthTodayCount > 0 ? (
                  <>
                    <span>🎯</span> Ver Jogos de Hoje ({currentMonthTodayCount})
                  </>
                ) : currentMonthFutureCount > 0 ? (
                  <>
                    <span>⏳</span> Ver Apostas Futuras ({currentMonthFutureCount})
                  </>
                ) : (
                  <>
                    <span>🎯</span> Ver Apostas ({currentMonthActiveCount})
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {groupedContests.length === 0 ? (
          <div className="p-8 text-center bg-white rounded-xl border border-gray-200 shadow-2xs">
            <span className="text-4xl block mb-2">📜</span>
            <h3 className="font-bold text-gray-800 text-base mb-1">Nenhum concurso arquivado encontrado.</h3>
            {(searchContestQuery || selectedYearFilter !== 'all' || selectedMonthFilter !== 'all' || selectedPrizeFilter !== 'all' || selectedNumbersFilter.length > 0) && (
              <button
                onClick={() => {
                  setSearchContestQuery('');
                  setSelectedYearFilter('all');
                  setSelectedMonthFilter('all');
                  setSelectedPrizeFilter('all');
                  setSelectedNumbersFilter([]);
                }}
                className="mt-4 px-4 py-2 bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold rounded-xl transition cursor-pointer shadow-xs"
              >
                Limpar Todos os Filtros
              </button>
            )}
          </div>
        ) : (
          contestsByMonth.map(([monthName, groups]) => {
            const isFiltering = selectedYearFilter !== 'all' || selectedMonthFilter !== 'all' || Boolean(searchContestQuery.trim());
            const isMonthExpanded = expandedMonths[monthName] ?? isFiltering;
            const totalGamesInMonth = groups.reduce((sum, g) => sum + g.games.length, 0);
            const totalPrizeInMonth = groups.reduce((sum, g) => sum + g.totalPrize, 0);

            return (
              <div key={monthName} className="space-y-2 border border-purple-100/60 bg-purple-50/10 p-2 sm:p-3 rounded-2xl shadow-3xs">
                {/* Pasta do Mês */}
                <div
                  onClick={() => setExpandedMonths(prev => ({ ...prev, [monthName]: !prev[monthName] }))}
                  className="flex flex-wrap items-center justify-between gap-2 p-3 bg-white hover:bg-purple-50/40 border border-purple-100 rounded-xl cursor-pointer select-none transition shadow-2xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-xl sm:text-2xl animate-pulse shrink-0">📁</span>
                    <div className="min-w-0">
                      <h4 className="font-extrabold text-sm sm:text-base text-purple-950 uppercase tracking-wide truncate">
                        {monthName}
                      </h4>
                      <p className="text-[10px] sm:text-xs text-gray-500 font-semibold mt-0.5">
                        {groups.length} {groups.length === 1 ? 'concurso' : 'concursos'} • {totalGamesInMonth} {totalGamesInMonth === 1 ? 'aposta' : 'apostas'}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
                    {totalPrizeInMonth > 0 && (
                      <span className="bg-emerald-100 text-emerald-800 text-[10px] sm:text-xs font-black px-2 py-0.5 rounded-lg border border-emerald-200 shadow-3xs whitespace-nowrap">
                        🏆 R$ {totalPrizeInMonth.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </span>
                    )}
                    <span className="text-purple-700 font-bold text-xs sm:text-sm whitespace-nowrap">
                      {isMonthExpanded ? '▲ Recolher' : '▼ Abrir'}
                    </span>
                  </div>
                </div>

                {/* Lista de Concursos dentro do Mês (quando pasta está aberta) */}
                {isMonthExpanded && (
                  <div className="pl-1 sm:pl-3 space-y-3 animate-in fade-in slide-in-from-top-1 duration-200 pt-1">
                    {groups.map(group => {
                      const isExpanded = expandedContests[group.key] ?? false;

                      return (
                        <div
                          key={group.key}
                          className="bg-white rounded-2xl border border-gray-200 shadow-xs overflow-hidden transition"
                        >
                          {/* Header do Concurso Arquivado */}
                          <div
                            onClick={() => toggleContestExpand(group.key)}
                            className="p-3.5 sm:px-4 sm:py-3.5 flex flex-col gap-2.5 bg-slate-100/90 hover:bg-slate-200/70 cursor-pointer select-none transition border-b border-gray-200"
                          >
                            <div className="flex items-start sm:items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="bg-gray-300 text-gray-800 text-[10px] sm:text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg flex items-center gap-1 whitespace-nowrap">
                                  <span>📁</span> Arquivado
                                </span>

                                <span className="font-black text-sm sm:text-base text-purple-950 whitespace-nowrap">
                                  {group.contestTitle}
                                </span>
                              </div>

                              <span className="text-xs font-bold bg-white text-gray-700 border border-gray-200 px-2.5 py-1 rounded-lg flex items-center gap-1.5 whitespace-nowrap tabular-nums">
                                <span>📅</span>
                                <span>{formatAnyDateBR(group.dateStr)}</span>
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gray-200/80">
                              <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                                <span className="text-xs bg-white text-gray-700 border border-gray-200 px-2.5 py-1 rounded-lg font-bold whitespace-nowrap">
                                  🎟️ {group.games.length} {group.games.length === 1 ? 'aposta' : 'apostas'}
                                </span>

                                {group.totalCost > 0 && (
                                  <span className="text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 px-2.5 py-1 rounded-lg font-bold whitespace-nowrap tabular-nums">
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
                                {isAdminOrCounselor && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const text = encodeURIComponent(
                                        `🍀 *HISTÓRICO DO BOLÃO - ${group.contestTitle}* 🍀\n\n` +
                                        `📅 Data do Sorteio: ${formatAnyDateBR(group.dateStr)}\n` +
                                        `🎟️ Total de Apostas Arquivadas: ${group.games.length}\n` +
                                        `💰 Custo Total: R$ ${group.totalCost.toFixed(2)}\n` +
                                        `🏆 Prêmios Conquistados: R$ ${group.totalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}\n` +
                                        `⭐ Apostas Premiadas: ${group.winningGamesCount}\n\n` +
                                        `📊 Veja o arquivo completo no app do Bolão!`
                                      );
                                      window.open(`https://wa.me/?text=${text}`, '_blank');
                                    }}
                                    className="flex-1 sm:flex-initial justify-center bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs px-2.5 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                    title="Enviar balanço deste concurso arquivado no WhatsApp"
                                  >
                                    <span>📲</span> WhatsApp
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setGroupToDelete(group);
                                  }}
                                  className="flex-1 sm:flex-initial justify-center bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 font-bold text-xs px-2.5 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                  title="Excluir todas as apostas deste concurso do histórico"
                                >
                                  <span>🗑️</span> Excluir
                                </button>

                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleContestExpand(group.key);
                                  }}
                                  className="flex-1 sm:flex-initial justify-center text-xs font-black px-3 py-1.5 rounded-lg transition cursor-pointer shadow-xs bg-purple-900 hover:bg-purple-800 text-white whitespace-nowrap"
                                >
                                  <span>{isExpanded ? '▲ Recolher' : `▼ Ver Apostas (${group.games.length})`}</span>
                                </button>
                              </div>
                            </div>
                          </div>

                          {/* Exibição dos Jogos Arquivados quando Expandido */}
                          {isExpanded && (
                            <div className="divide-y divide-gray-100 animate-fadeIn p-2 sm:p-3 space-y-3">
                              {group.targetResult && Array.isArray(group.targetResult.numbers) && (
                                <div className="p-3 bg-purple-50 border border-purple-200 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs">
                                  <div className="flex items-center gap-2">
                                    <span className="font-black text-purple-950">🎰 Resultado Oficial do Concurso:</span>
                                    <div className="flex flex-wrap gap-1">
                                      {group.targetResult.numbers.map((num: any) => (
                                        <span key={num} className="w-6 h-6 rounded-full bg-purple-900 text-white font-black text-[10px] flex items-center justify-center">
                                          {String(num).padStart(2, '0')}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                </div>
                              )}

                              {group.games.map((game, gameIndex) => {
                                const hitsInfo = game.prizeInfo;
                                const drawnNumbers = Array.isArray(game.targetResult?.numbers) ? game.targetResult.numbers.map((n: any) => Number(n)) : [];

                                return (
                                  <div
                                    key={game.id || gameIndex}
                                    onDoubleClick={() => {
                                      if (isAdminOrCounselor) setGameToEdit(game);
                                    }}
                                    title={isAdminOrCounselor ? "💡 Dica: Clique 2 vezes nesta aposta para editá-la" : undefined}
                                    className={`p-3.5 sm:p-4 transition rounded-xl ${
                                      hitsInfo.isWinner
                                        ? 'bg-gradient-to-r from-emerald-100 via-amber-50 to-teal-100 border-2 border-emerald-500 shadow-md'
                                        : 'bg-white border border-gray-200 hover:bg-gray-50'
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <span className="w-6 h-6 rounded-md bg-purple-100 text-purple-900 text-xs font-black flex items-center justify-center shrink-0">
                                          #{gameIndex + 1}
                                        </span>
                                        <span className="font-bold text-sm text-gray-800">
                                          Aposta {gameIndex + 1}
                                        </span>
                                        {game.monthStr && (
                                          <span className="text-[10px] bg-purple-50 text-purple-800 border border-purple-200 font-bold px-1.5 py-0.5 rounded">
                                            Mês: {game.monthStr}
                                          </span>
                                        )}
                                        <span className="text-xs text-gray-500">
                                          • R$ {getCorrectGameCost(game, Boolean(game.gameIsMega)).toFixed(2).replace('.', ',')}
                                        </span>
                                      </div>

                                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                                        <span className={`text-xs px-2.5 sm:px-3 py-1 rounded-md shadow-xs whitespace-nowrap ${hitsInfo.badgeColor}`}>
                                          {hitsInfo.statusText}
                                        </span>

                                        {hitsInfo.prizeAmount > 0 && (
                                          <button
                                            onClick={() => setSplitModalData({
                                              totalPrize: hitsInfo.prizeAmount,
                                              contestName: `Jogo Arquivado #${gameIndex + 1} (${group.contestTitle})`
                                            })}
                                            className="text-xs bg-amber-500 hover:bg-amber-600 text-white font-black px-2.5 py-1 rounded shadow transition cursor-pointer flex items-center gap-1 whitespace-nowrap"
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

                                        {onDeleteGame && can('games_delete') && (
                                          <button
                                            onClick={() => setDeletingId(game.id)}
                                            className="text-xs text-red-600 hover:text-red-800 font-bold underline cursor-pointer whitespace-nowrap"
                                          >
                                            Excluir
                                          </button>
                                        )}
                                      </div>
                                    </div>

                                    {/* Dezenas do Jogo Arquivado */}
                                    <div className="flex flex-wrap gap-1.5 items-center mt-2">
                                      {game.gameNumbers.map((num: number) => {
                                        const isHit = drawnNumbers.includes(num);
                                        return (
                                          <span
                                            key={num}
                                            className={`w-7 h-7 sm:w-8 sm:h-8 rounded-full font-bold text-xs flex items-center justify-center transition shadow-xs ${
                                              isHit
                                                ? 'bg-emerald-600 text-white ring-2 ring-emerald-400 font-black scale-105'
                                                : 'bg-gray-100 text-gray-700 border border-gray-200'
                                            }`}
                                          >
                                            {String(num).padStart(2, '0')}
                                          </span>
                                        );
                                      })}
                                    </div>

                                    {/* Detalhamento do Resultado */}
                                    {drawnNumbers.length > 0 && (
                                      <div className="mt-3 pt-2 border-t border-gray-100 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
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
                                          <span className="text-gray-500 font-medium">Nenhum acerto gravado para este concurso.</span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {/* Modais de Confirmação de Exclusão */}
      {deletingId && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[60] backdrop-blur-sm">
          <div className="bg-white rounded-2xl max-w-xs w-full p-5 shadow-2xl border border-red-100 text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto text-xl">
              🗑️
            </div>
            <div>
              <h3 className="font-black text-gray-900 text-sm">Excluir Jogo do Histórico?</h3>
              <p className="text-[10px] text-gray-500 mt-1">Esta ação removerá permanentemente esta aposta do arquivo.</p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => setDeletingId(null)}
                className="flex-1 py-2 bg-gray-100 hover:bg-gray-200 text-gray-800 text-[10px] font-bold rounded-lg transition cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={async () => {
                  if (onDeleteGame && deletingId) {
                    await onDeleteGame(deletingId);
                    setDeletingId(null);
                  }
                }}
                className="flex-1 py-2 bg-red-600 hover:bg-red-700 text-white text-[10px] font-black rounded-lg transition shadow-xs cursor-pointer"
              >
                Sim, Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {showDeleteAllConfirm && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-[60] backdrop-blur-sm">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-red-100 text-center space-y-5">
            <div className="w-16 h-16 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto text-3xl shadow-inner">
              ⚠️
            </div>
            <div>
              <h3 className="text-lg font-black text-gray-900">Limpar TODO o Histórico?</h3>
              <p className="text-xs text-gray-600 mt-2 leading-relaxed">
                Você está prestes a excluir permanentemente <strong className="text-red-600">{archivedGames.length} jogo(s)</strong> arquivados. 
                Esta ação <strong>NÃO PODE SER DESFEITA</strong>.
              </p>
            </div>
            <div className="bg-red-50 p-3 rounded-xl border border-red-200 text-left">
              <p className="text-[10px] text-red-900 font-bold leading-relaxed">
                * Todos os comprovantes e registros de apostas antigas serão removidos do banco de dados do bolão.
              </p>
            </div>
            <div className="flex gap-3 pt-1">
              <button
                onClick={() => setShowDeleteAllConfirm(false)}
                disabled={isDeletingAll}
                className="flex-1 py-3 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={async () => {
                  setIsDeletingAll(true);
                  if (onDeleteAllArchived) {
                    await onDeleteAllArchived();
                  }
                  setIsDeletingAll(false);
                  setShowDeleteAllConfirm(false);
                }}
                disabled={isDeletingAll}
                className="flex-1 py-3 bg-red-600 hover:bg-red-700 text-white text-xs font-black rounded-xl transition shadow-md cursor-pointer flex items-center justify-center gap-2"
              >
                {isDeletingAll ? 'Excluindo...' : 'Sim, Excluir Tudo'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Exclusão de Concurso Específico */}
      {groupToDelete && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-[65] backdrop-blur-sm">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-red-100 text-center space-y-4">
            <div className="w-14 h-14 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto text-2xl">
              🗑️
            </div>
            <div>
              <h3 className="font-black text-gray-900 text-base">Excluir {groupToDelete.contestTitle}?</h3>
              <p className="text-xs text-gray-600 mt-1">
                Deseja remover permanentemente este concurso com <strong>{groupToDelete.games.length} apostas</strong> do histórico?
              </p>
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setGroupToDelete(null)}
                disabled={isDeletingGroup}
                className="flex-1 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold rounded-xl cursor-pointer transition"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteGroup}
                disabled={isDeletingGroup}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 text-white text-xs font-black rounded-xl cursor-pointer transition shadow-xs flex items-center justify-center gap-1"
              >
                {isDeletingGroup ? 'Excluindo...' : 'Sim, Excluir Concurso'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Varredura de Concursos Replicados */}
      {showSweepModal && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center p-4 z-[65] backdrop-blur-sm">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-amber-200 space-y-4 text-left">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-900 flex items-center justify-center text-2xl font-black">
                🧹
              </div>
              <div>
                <h3 className="font-black text-gray-900 text-base">Varredura de Concursos Replicados</h3>
                <p className="text-xs text-gray-500">Detectados {duplicatedContestsCluster.length} concursos com jogos idênticos</p>
              </div>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-950 space-y-1">
              <p className="font-bold">Selecione qual Concurso Real você deseja MANTER:</p>
              <p className="text-[11px] text-amber-900">
                Os demais concursos serão automaticamente excluídos do banco de dados, corrigindo duplicatas acidentais.
              </p>
            </div>

            <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
              {duplicatedContestsCluster.map(grp => {
                const cNum = grp.contestNumber || 3780;
                const isSelected = sweepTargetContest === cNum;
                return (
                  <label
                    key={grp.key}
                    onClick={() => setSweepTargetContest(cNum)}
                    className={`flex items-center justify-between p-3 rounded-xl border transition cursor-pointer ${
                      isSelected
                        ? 'bg-purple-50 border-purple-600 ring-2 ring-purple-300'
                        : 'bg-gray-50 border-gray-200 hover:bg-gray-100'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="sweepContest"
                        checked={isSelected}
                        onChange={() => setSweepTargetContest(cNum)}
                        className="accent-purple-700 w-4 h-4 cursor-pointer"
                      />
                      <div>
                        <span className="font-black text-sm text-gray-900">{grp.contestTitle}</span>
                        <span className="text-[11px] text-gray-500 block">• Data: {grp.dateStr} ({grp.games.length} apostas)</span>
                      </div>
                    </div>
                    {isSelected && (
                      <span className="bg-purple-900 text-white text-[10px] font-black px-2 py-0.5 rounded-full uppercase">
                        Manter Este
                      </span>
                    )}
                  </label>
                );
              })}
            </div>

            <div className="flex gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setShowSweepModal(false)}
                disabled={isExecutingSweep}
                className="flex-1 py-3 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleExecuteSweep}
                disabled={isExecutingSweep || !sweepTargetContest}
                className="flex-1 py-3 bg-amber-500 hover:bg-amber-600 text-gray-950 text-xs font-black rounded-xl transition shadow-md cursor-pointer flex items-center justify-center gap-1.5"
              >
                {isExecutingSweep ? 'Limpando...' : '🧹 Limpar Outros Concursos'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Edição de Aposta por Duplo-Clique ou Botão no Histórico */}
      {gameToEdit && (
        <EditGameModal
          game={gameToEdit}
          onClose={() => setGameToEdit(null)}
        />
      )}
    </div>
  );
}
