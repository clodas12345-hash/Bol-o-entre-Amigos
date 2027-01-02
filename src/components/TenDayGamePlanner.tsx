import { useState, useEffect, useMemo, useCallback } from 'react';
import { collection, doc, onSnapshot, setDoc, writeBatch, serverTimestamp, Timestamp } from 'firebase/firestore';
import { db, isQuotaError } from '../lib/firebase';
import { usePool } from '../lib/PoolContext';
import { useData } from '../lib/DataContext';
import { useToast } from './NotificationManager';
import { LOTOFACIL_PRICES, MEGASENA_PRICES, LOTOFACIL_STATS, MEGASENA_STATS } from '../lib/prizes';
import { PRIME_NUMBERS, FRAME_NUMBERS } from './StatsThermometer';
import { fetchLotteryResultDirectly } from '../lib/apiHelper';
import {
  checkGameDuplicateInFirestore,
  fetchExistingGameSignaturesForContests,
  buildGameDocId,
  normalizeGameNumbersKey
} from '../lib/UploadContext';
import { triggerNewContestNotification } from '../lib/autoNotificationService';
import {
  CustomBlockedDatesMap,
  formatDateToYYYYMMDD,
  getNextDrawDate,
  generateTenDayDrawPlan,
  getStoredCustomBlockedDates,
  saveStoredCustomBlockedDates,
  parseToYYYYMMDD,
  PlannedDrawDay
} from '../lib/drawCalendar';
import {
  CalendarCheck,
  CalendarX,
  Plus,
  Copy,
  MessageCircle,
  Sparkles,
  Check,
  Ban,
  RefreshCw,
  Layers,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2
} from 'lucide-react';

interface TenDayGamePlannerProps {
  onSelectDayForNewGame?: (prefill: { contest: string; gameDate: string; monthRef: string }) => void;
  compact?: boolean;
  initialStartDateStr?: string;
  initialStartContest?: number;
}

interface LiveNextContestInfo {
  lastContest: number;
  nextContest: number;
  lastDrawDate?: string;
  nextDrawDate?: string;
  nextDrawDateISO?: string | null;
  nextEstimatedPrize?: number;
  accumulated?: boolean;
}

export default function TenDayGamePlanner({
  onSelectDayForNewGame,
  compact = false,
  initialStartDateStr,
  initialStartContest
}: TenDayGamePlannerProps) {
  const { activePool, setIsQuotaExceeded } = usePool();
  const { games, latestLotofacil, latestMegasena } = useData();
  const { addToast } = useToast();

  const lotteryType: 'lotofacil' | 'megasena' = activePool?.lotteryType === 'megasena' ? 'megasena' : 'lotofacil';
  const isMegaSena = lotteryType === 'megasena';
  const stats = isMegaSena ? MEGASENA_STATS : LOTOFACIL_STATS;
  const prices = isMegaSena ? MEGASENA_PRICES : LOTOFACIL_PRICES;

  const [customBlockedDates, setCustomBlockedDates] = useState<CustomBlockedDatesMap>(() => getStoredCustomBlockedDates());
  const [planningMode, setPlanningMode] = useState<'by_days' | 'by_end_date'>('by_days');
  const [targetDrawDaysCount, setTargetDrawDaysCount] = useState<number>(10);
  const [viewMode, setViewMode] = useState<'valid_only' | 'timeline'>('timeline');
  const [startDateStr, setStartDateStr] = useState<string>(() => {
    if (initialStartDateStr) return initialStartDateStr;
    const next = getNextDrawDate(new Date(), lotteryType);
    return formatDateToYYYYMMDD(next.date);
  });
  const [endDateStr, setEndDateStr] = useState<string>('');
  const [hasEditedStartDate, setHasEditedStartDate] = useState<boolean>(Boolean(initialStartDateStr));

  // Dados buscados diretamente da Caixa / APIs de contingência
  const [liveNextInfo, setLiveNextInfo] = useState<LiveNextContestInfo | null>(null);
  const [isFetchingNext, setIsFetchingNext] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Estimativa de custo total do ciclo (dezenas x jogos por concurso x concursos planejados)
  const [estimateDozens, setEstimateDozens] = useState<number>(stats.minNumbers);
  const [estimateGamesPerContest, setEstimateGamesPerContest] = useState<number>(1);

  // Sugestão automática de concurso inicial baseada na busca ao vivo, último sorteio salvo ou maior aposta cadastrada
  const suggestedStartContest = useMemo(() => {
    if (liveNextInfo?.nextContest && liveNextInfo.nextContest > 0) {
      return liveNextInfo.nextContest;
    }
    if (initialStartContest && initialStartContest > 0) {
      return initialStartContest;
    }
    const latestRes = isMegaSena ? latestMegasena : latestLotofacil;
    const latestResNum = Number(latestRes?.contest || latestRes?.concurso || 0);
    const poolContestNum = Number(activePool?.currentContest || 0);
    const maxGameContest = games.reduce((max, g) => {
      const n = Number(g.contestNumber || String(g.contest || '').match(/\d{3,6}/)?.[0] || 0);
      return n > max ? n : max;
    }, 0);

    if (poolContestNum > 0 && poolContestNum >= latestResNum) {
      return poolContestNum;
    }
    if (latestResNum > 0) {
      return latestResNum + 1;
    }
    if (maxGameContest > 0) {
      return maxGameContest + 1;
    }
    return isMegaSena ? 2800 : 3835;
  }, [liveNextInfo, initialStartContest, activePool?.currentContest, games, isMegaSena, latestLotofacil, latestMegasena]);

  const [startContestInput, setStartContestInput] = useState<string>(() => String(suggestedStartContest));
  const [hasEditedContest, setHasEditedContest] = useState(false);

  useEffect(() => {
    if (!hasEditedContest && suggestedStartContest > 0) {
      setStartContestInput(String(suggestedStartContest));
    }
  }, [suggestedStartContest, hasEditedContest]);

  const fetchNextContestFromCaixa = useCallback(async (isManual = false) => {
    setIsFetchingNext(true);
    setFetchError(null);
    try {
      const res = await fetchLotteryResultDirectly(lotteryType, 'latest');
      if (res && Number(res.contest) > 0) {
        const nextContest = Number(res.contest) + 1;
        const nextDrawDateISO = parseToYYYYMMDD(res.nextDrawDate);
        const info: LiveNextContestInfo = {
          lastContest: Number(res.contest),
          nextContest,
          lastDrawDate: res.date,
          nextDrawDate: res.nextDrawDate,
          nextDrawDateISO,
          nextEstimatedPrize: Number(res.nextEstimatedPrize) || 0,
          accumulated: Boolean(res.accumulated)
        };
        setLiveNextInfo(info);

        if (isManual || (!hasEditedContest && !initialStartContest)) {
          setHasEditedContest(false);
          setStartContestInput(String(nextContest));
        }
        if (nextDrawDateISO && (isManual || (!hasEditedStartDate && !initialStartDateStr))) {
          setStartDateStr(nextDrawDateISO);
          setHasEditedStartDate(false);
          if (isManual && endDateStr && endDateStr < nextDrawDateISO) {
            setEndDateStr(nextDrawDateISO);
          }
        }
        if (isManual) {
          addToast(
            `Próximo concurso atualizado: #${nextContest}${res.nextDrawDate ? ` (${res.nextDrawDate})` : ''}.`,
            'success'
          );
        }
      } else {
        const fallbackMsg = 'Não foi possível consultar a Caixa agora. Usando último dado salvo.';
        setFetchError(fallbackMsg);
        if (isManual) {
          setHasEditedContest(false);
          setStartContestInput(String(suggestedStartContest));
          addToast(fallbackMsg, 'info');
        }
      }
    } catch {
      const fallbackMsg = 'Não foi possível consultar a Caixa agora. Usando último dado salvo.';
      setFetchError(fallbackMsg);
      if (isManual) {
        setHasEditedContest(false);
        setStartContestInput(String(suggestedStartContest));
        addToast(fallbackMsg, 'info');
      }
    } finally {
      setIsFetchingNext(false);
    }
  }, [
    lotteryType,
    hasEditedContest,
    hasEditedStartDate,
    initialStartContest,
    initialStartDateStr,
    endDateStr,
    suggestedStartContest,
    addToast
  ]);

  // Busca automaticamente os dados do próximo concurso ao abrir ou trocar de modalidade
  useEffect(() => {
    setLiveNextInfo(null);
    setHasEditedContest(false);
    setEstimateDozens(isMegaSena ? MEGASENA_STATS.minNumbers : LOTOFACIL_STATS.minNumbers);
    void fetchNextContestFromCaixa(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotteryType]);

  // Escuta bloqueios extras de calendário no Firestore (system_config/draw_calendar_overrides)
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
      (err) => {
        console.warn('Erro ao sincronizar bloqueios de calendário:', err);
      }
    );
    return unsub;
  }, []);

  // Estado para adicionar feriado/dia sem sorteio customizado
  const [showCustomBlockForm, setShowCustomBlockForm] = useState(false);
  const [blockDateInput, setBlockDateInput] = useState('');
  const [blockReasonInput, setBlockReasonInput] = useState('Feriado / Sem Sorteio Caixa');
  const [isSavingBlock, setIsSavingBlock] = useState(false);

  // Estado para Gerador em Lote (Teimosinha para os concursos do ciclo)
  const [showBatchGenerator, setShowBatchGenerator] = useState(false);
  const [selectedNumbers, setSelectedNumbers] = useState<number[]>([]);
  const [batchTargetMode, setBatchTargetMode] = useState<'missing_only' | 'all_days'>('missing_only');
  const [isSavingBatch, setIsSavingBatch] = useState(false);

  const poolGames = useMemo(() => {
    return games.filter((g: any) => {
      if (!activePool?.id) return true;
      if (g.poolId === activePool.id) return true;
      const isPrincipal = activePool.id === 'default_lotofacil_pool' ||
        activePool.name?.toLowerCase().includes('principal') ||
        activePool.name?.toLowerCase().includes('lotofácil');
      return !g.poolId && isPrincipal;
    });
  }, [games, activePool]);

  const parsedStartDate = useMemo(() => {
    if (!startDateStr || !startDateStr.includes('-')) return new Date();
    const [y, m, d] = startDateStr.split('-').map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1, 12, 0, 0);
    return isNaN(dt.getTime()) ? new Date() : dt;
  }, [startDateStr]);

  const parsedEndDate = useMemo(() => {
    if (planningMode !== 'by_end_date' || !endDateStr || !endDateStr.includes('-')) return undefined;
    const [y, m, d] = endDateStr.split('-').map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1, 12, 0, 0);
    return isNaN(dt.getTime()) ? undefined : dt;
  }, [planningMode, endDateStr]);

  const startContestNum = Math.max(1, parseInt(startContestInput, 10) || suggestedStartContest);

  const plan = useMemo(() => {
    return generateTenDayDrawPlan({
      startDate: parsedStartDate,
      endDate: parsedEndDate,
      startContestNumber: startContestNum,
      targetDrawDaysCount,
      lotteryType,
      customBlockedDates,
      existingGames: poolGames
    });
  }, [parsedStartDate, parsedEndDate, startContestNum, targetDrawDaysCount, lotteryType, customBlockedDates, poolGames]);

  const estimateDozenOptions = useMemo(() => {
    const list: number[] = [];
    for (let n = stats.minNumbers; n <= stats.maxNumbers; n++) {
      list.push(n);
    }
    return list;
  }, [stats.minNumbers, stats.maxNumbers]);

  const safeEstimateDozens = estimateDozenOptions.includes(estimateDozens) ? estimateDozens : stats.minNumbers;
  const safeEstimateGamesPerContest = Math.max(1, Math.min(999, Math.floor(Number(estimateGamesPerContest) || 1)));
  const estimateUnitPrice = prices[safeEstimateDozens] || (isMegaSena ? 6.0 : 3.5);
  const estimateCostPerContest = estimateUnitPrice * safeEstimateGamesPerContest;
  const estimateTotalCycleCost = estimateCostPerContest * plan.summary.totalDrawDays;
  const estimateMissingCount = useMemo(
    () => plan.validDays.filter((d) => d.existingGamesCount === 0).length,
    [plan.validDays]
  );
  const estimateMissingCost = estimateCostPerContest * estimateMissingCount;

  // Mantém o input de Data final sempre sincronizado visualmente quando estiver no modo por quantidade de dias
  const displayedEndDateStr = useMemo(() => {
    if (planningMode === 'by_end_date' && endDateStr) {
      return endDateStr;
    }
    const lastDay = plan.validDays[plan.validDays.length - 1];
    if (lastDay?.dateKey) return lastDay.dateKey;
    return startDateStr;
  }, [planningMode, endDateStr, plan.validDays, startDateStr]);

  const handleStartDateChange = (newStart: string) => {
    setHasEditedStartDate(true);
    setStartDateStr(newStart);
    if (planningMode === 'by_end_date' && endDateStr && newStart && endDateStr < newStart) {
      setEndDateStr(newStart);
    }
  };

  const handleEndDateChange = (newEnd: string) => {
    if (!newEnd) {
      setPlanningMode('by_days');
      setEndDateStr('');
      return;
    }
    setPlanningMode('by_end_date');
    if (startDateStr && newEnd < startDateStr) {
      setEndDateStr(startDateStr);
      addToast('A data final foi ajustada para não ser anterior à data inicial.', 'info');
    } else {
      setEndDateStr(newEnd);
    }
  };

  const handlePresetDaysChange = (val: string) => {
    if (val === 'custom') return;
    const count = Number(val);
    if (!Number.isFinite(count) || count <= 0) return;
    setPlanningMode('by_days');
    setTargetDrawDaysCount(count);
    setEndDateStr('');
  };

  const persistBlockedDates = async (nextMap: CustomBlockedDatesMap) => {
    setCustomBlockedDates(nextMap);
    saveStoredCustomBlockedDates(nextMap);
    setIsSavingBlock(true);
    try {
      await setDoc(
        doc(db, 'system_config', 'draw_calendar_overrides'),
        {
          blockedDates: nextMap,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
    } catch (err) {
      console.warn('Erro ao salvar bloqueio de data no Firestore:', err);
    } finally {
      setIsSavingBlock(false);
    }
  };

  const handleBlockDate = async (dateKey: string, reason: string) => {
    if (!dateKey) return;
    const cleanReason = reason.trim() || 'Dia eliminado manualmente (Sem sorteio)';
    const nextMap = { ...customBlockedDates, [dateKey]: cleanReason };
    await persistBlockedDates(nextMap);
    addToast(`Data ${dateKey.split('-').reverse().join('/')} eliminada dos dias letivos.`, 'info');
  };

  const handleUnblockDate = async (dateKey: string) => {
    const nextMap = { ...customBlockedDates };
    delete nextMap[dateKey];
    await persistBlockedDates(nextMap);
    addToast(`Data ${dateKey.split('-').reverse().join('/')} restaurada ao calendário.`, 'success');
  };

  const handleAddCustomBlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!blockDateInput) {
      addToast('Selecione a data que deseja eliminar.', 'error');
      return;
    }
    await handleBlockDate(blockDateInput, blockReasonInput);
    setBlockDateInput('');
    setShowCustomBlockForm(false);
  };

  const handleOpenNewGameForDay = (day: PlannedDrawDay) => {
    const payload = {
      contest: String(day.contestNumber),
      gameDate: day.dateKey,
      monthRef: day.monthRef
    };
    if (onSelectDayForNewGame) {
      onSelectDayForNewGame(payload);
    } else {
      window.dispatchEvent(new CustomEvent('bolao_open_new_game_prefill', { detail: payload }));
    }
  };

  const buildChecklistText = () => {
    const modality = isMegaSena ? 'Mega-Sena' : 'Lotofácil';
    let text = `📅 *ROTEIRO DE CONCURSOS — ${plan.summary.totalDrawDays} ${plan.summary.totalDrawDays === 1 ? 'CONCURSO' : 'CONCURSOS'} (${modality.toUpperCase()})*\n`;
    if (plan.validDays.length > 0) {
      text += `🎯 *Concursos:* #${plan.summary.startContest} ao #${plan.summary.endContest}\n`;
    }
    text += `🗓️ *Período:* ${plan.summary.startDateFormatted} até ${plan.summary.endDateFormatted} (${plan.summary.totalCalendarSpanDays} dias corridos)\n\n`;

    if (plan.validDays.length > 0) {
      text += `✅ *DIAS LETIVOS DE JOGOS (${plan.validDays.length}):*\n`;
      plan.validDays.forEach((d) => {
        const statusLabel = d.existingGamesCount > 0 ? ` [${d.existingGamesCount} jogo(s)]` : '';
        text += `${String(d.drawIndex).padStart(2, '0')}. ${d.shortDayName} ${d.dateFormatted} (${d.drawTime}) — *Conc. #${d.contestNumber}*${statusLabel}\n`;
      });
    } else {
      text += `⚠️ *Nenhum sorteio válido no período selecionado.*\n`;
    }

    if (plan.skippedDays.length > 0) {
      text += `\n🚫 *DIAS ELIMINADOS NO PERÍODO (${plan.skippedDays.length}):*\n`;
      plan.skippedDays.forEach((s) => {
        text += `• ${s.shortDayName} ${s.dateFormatted} — ${s.reason}\n`;
      });
    }

    text += `\n📊 _Orientação automática baseada no calendário oficial da Caixa._`;
    return text;
  };

  const handleCopyChecklist = async () => {
    try {
      await navigator.clipboard.writeText(buildChecklistText());
      addToast('Roteiro dos concursos copiado!', 'success');
    } catch {
      addToast('Não foi possível copiar automaticamente.', 'error');
    }
  };

  const handleShareWhatsApp = () => {
    const text = buildChecklistText();
    window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`, '_blank');
  };

  // Lógica do Gerador em Lote (Teimosinha)
  const toggleNumber = (num: number) => {
    if (selectedNumbers.includes(num)) {
      setSelectedNumbers(selectedNumbers.filter(n => n !== num));
    } else {
      if (selectedNumbers.length >= stats.maxNumbers) {
        addToast(`Limite máximo de ${stats.maxNumbers} dezenas.`, 'error');
        return;
      }
      setSelectedNumbers([...selectedNumbers, num].sort((a, b) => a - b));
    }
  };

  const handleBalancedNumbers = () => {
    if (isMegaSena) {
      const allNums = Array.from({ length: stats.totalNumbers }, (_, i) => i + 1);
      const picked = allNums.sort(() => 0.5 - Math.random()).slice(0, stats.minNumbers).sort((a, b) => a - b);
      setSelectedNumbers(picked);
      return;
    }
    const odds = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25];
    const evens = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];
    let best: number[] = [];
    for (let i = 0; i < 200; i++) {
      const candidate = [
        ...[...odds].sort(() => 0.5 - Math.random()).slice(0, 8),
        ...[...evens].sort(() => 0.5 - Math.random()).slice(0, 7)
      ].sort((a, b) => a - b);
      const pCount = candidate.filter(n => PRIME_NUMBERS.includes(n)).length;
      const fCount = candidate.filter(n => FRAME_NUMBERS.includes(n)).length;
      const sum = candidate.reduce((a, b) => a + b, 0);
      if (pCount >= 5 && pCount <= 6 && fCount >= 9 && fCount <= 11 && sum >= 180 && sum <= 220) {
        best = candidate;
        break;
      }
      if (best.length === 0) best = candidate;
    }
    setSelectedNumbers(best);
  };

  const handleSurpresinha = () => {
    const allNums = Array.from({ length: stats.totalNumbers }, (_, i) => i + 1);
    setSelectedNumbers(allNums.sort(() => 0.5 - Math.random()).slice(0, stats.minNumbers).sort((a, b) => a - b));
  };

  const targetBatchDays = useMemo(() => {
    if (batchTargetMode === 'missing_only') {
      return plan.validDays.filter(d => d.existingGamesCount === 0);
    }
    return plan.validDays;
  }, [plan.validDays, batchTargetMode]);

  const unitPrice = prices[selectedNumbers.length] || (isMegaSena ? 6.0 : 3.5);
  const batchTotalCost = unitPrice * targetBatchDays.length;

  const handleSaveBatchToCycle = async () => {
    if (selectedNumbers.length < stats.minNumbers) {
      addToast(`Selecione ao menos ${stats.minNumbers} dezenas para gerar o lote.`, 'error');
      return;
    }
    if (targetBatchDays.length === 0) {
      addToast('Todos os dias letivos deste ciclo já possuem jogos cadastrados.', 'info');
      return;
    }

    setIsSavingBatch(true);
    try {
      const targetPoolId = activePool?.id || (isMegaSena ? 'default_megasena_pool' : 'default_lotofacil_pool');
      const numbersKey = normalizeGameNumbersKey(selectedNumbers);
      const existingSigs = await fetchExistingGameSignaturesForContests(
        targetBatchDays.map(d => d.contestNumber),
        targetPoolId,
        lotteryType
      );
      const batch = writeBatch(db);
      let savedCount = 0;
      let duplicateCount = 0;

      for (const day of targetBatchDays) {
        const dup = await checkGameDuplicateInFirestore(
          day.contestNumber,
          numbersKey,
          selectedNumbers,
          existingSigs,
          day.dateKey
        );
        if (dup.isDuplicate) {
          duplicateCount++;
          continue;
        }
        existingSigs.add(`contest::${day.contestNumber}::${numbersKey}`);
        const gameDateNoon = new Date(day.date.getFullYear(), day.date.getMonth(), day.date.getDate(), 12, 0, 0);
        const payload = {
          poolId: targetPoolId,
          lotteryType,
          numbers: selectedNumbers,
          numbersKey,
          contest: `Concurso #${day.contestNumber} (Ciclo ${plan.validDays.length}D ${day.drawIndex}/${plan.validDays.length})`,
          contestNumber: day.contestNumber,
          month: day.monthRef,
          cost: unitPrice,
          date: Timestamp.fromDate(gameDateNoon),
          receiptURL: null,
          createdAt: serverTimestamp()
        };
        const deterministicId = buildGameDocId(lotteryType, targetPoolId, day.contestNumber, numbersKey);
        const docRef = deterministicId ? doc(db, 'games', deterministicId) : doc(collection(db, 'games'));
        batch.set(docRef, payload);
        savedCount++;
      }

      if (savedCount > 0) {
        await batch.commit();
        triggerNewContestNotification(targetBatchDays[0].contestNumber);
        addToast(
          duplicateCount > 0
            ? `${savedCount} concurso(s) cadastrado(s) e ${duplicateCount} duplicata(s) ignorada(s).`
            : `${savedCount} concurso(s) do ciclo cadastrados com sucesso!`,
          'success'
        );
        setShowBatchGenerator(false);
        setSelectedNumbers([]);
      } else {
        addToast('Todas as apostas selecionadas já estavam cadastradas nestes concursos.', 'info');
      }
    } catch (err: any) {
      console.error('Erro ao salvar lote do ciclo:', err);
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        addToast('Limite de cota diária atingido no banco.', 'error');
      } else {
        addToast('Erro ao cadastrar jogos em lote.', 'error');
      }
    } finally {
      setIsSavingBatch(false);
    }
  };

  const customBlockedEntries = Object.entries(customBlockedDates).sort(([a], [b]) => a.localeCompare(b));
  const fallbackLatest = isMegaSena ? latestMegasena : latestLotofacil;
  const displayNextDrawDate = liveNextInfo?.nextDrawDate || fallbackLatest?.nextDrawDate || '';
  const displayPrize = liveNextInfo?.nextEstimatedPrize || Number(fallbackLatest?.nextEstimatedPrize) || 0;
  const displayContestLabel = liveNextInfo?.nextContest || suggestedStartContest;

  return (
    <div className={`w-full space-y-4 ${compact ? '' : 'bg-white rounded-2xl border border-slate-200 p-4 sm:p-5'}`}>
      {/* Cabeçalho e Resumo */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
        <div className="space-y-1">
          <h3 className="font-bold text-slate-900 text-base sm:text-lg tracking-tight flex items-center gap-2">
            <CalendarCheck className="w-5 h-5 text-emerald-600 shrink-0" />
            <span>
              {planningMode === 'by_end_date'
                ? `Planejador de Concursos — ${plan.summary.totalDrawDays} ${plan.summary.totalDrawDays === 1 ? 'Concurso' : 'Concursos'}`
                : `Planejador de Concursos — ${targetDrawDaysCount} Dias Letivos`}
            </span>
          </h3>
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
            <span className="font-medium text-slate-800">
              {plan.validDays.length > 0
                ? `Conc. #${plan.summary.startContest} ao #${plan.summary.endContest}`
                : 'Nenhum sorteio no período'}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {plan.summary.startDateFormatted} até {plan.summary.endDateFormatted}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-emerald-700">
              {plan.summary.coveredDrawDays}/{plan.summary.totalDrawDays} com apostas
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-rose-600">
              {plan.summary.totalSkippedDays} eliminados (sem sorteio/feriados)
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleCopyChecklist}
            className="h-9 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Copiar Roteiro</span>
          </button>
          <button
            type="button"
            onClick={handleShareWhatsApp}
            className="h-9 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <MessageCircle className="w-3.5 h-3.5" />
            <span>WhatsApp</span>
          </button>
        </div>
      </div>

      {/* Parâmetros do Planejamento */}
      <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200/70 space-y-3">
        {/* Linha de dados do próximo concurso Caixa */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-200/70">
          <div className="text-xs text-slate-700 tabular-nums space-y-0.5">
            {isFetchingNext ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-600">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                Buscando dados do próximo concurso na Caixa...
              </span>
            ) : (
              <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5">
                <span className="font-bold text-slate-900">
                  Próximo {isMegaSena ? 'Mega-Sena' : 'Lotofácil'}: #{displayContestLabel}
                </span>
                {displayNextDrawDate && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="font-medium text-slate-700">{displayNextDrawDate}</span>
                  </>
                )}
                {displayPrize > 0 && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="font-semibold text-emerald-700">
                      Prêmio est. R$ {displayPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </span>
                  </>
                )}
                {liveNextInfo?.accumulated && (
                  <span className="text-[11px] font-bold text-amber-700">(Acumulado)</span>
                )}
              </div>
            )}
            {fetchError && !isFetchingNext && (
              <p className="text-[11px] text-amber-700">{fetchError}</p>
            )}
          </div>

          <button
            type="button"
            disabled={isFetchingNext}
            onClick={() => void fetchNextContestFromCaixa(true)}
            className="h-8 px-3 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-800 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer self-start sm:self-center shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isFetchingNext ? 'animate-spin' : ''}`} />
            <span>Buscar da Caixa</span>
          </button>
        </div>

        {/* Inputs: Data inicial, Data final, Concurso inicial e Quantidade/Atalho */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Data inicial
            </label>
            <input
              type="date"
              value={startDateStr}
              onChange={(e) => handleStartDateChange(e.target.value)}
              className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-900 focus:outline-none focus:border-slate-400 tabular-nums"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Data final
            </label>
            <input
              type="date"
              min={startDateStr || undefined}
              value={displayedEndDateStr}
              onChange={(e) => handleEndDateChange(e.target.value)}
              className={`w-full h-9 px-2.5 rounded-xl bg-white border text-xs font-semibold text-slate-900 focus:outline-none tabular-nums ${
                planningMode === 'by_end_date'
                  ? 'border-emerald-500 ring-1 ring-emerald-200'
                  : 'border-slate-200 focus:border-slate-400'
              }`}
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Concurso inicial (Caixa)
            </label>
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                placeholder={String(suggestedStartContest)}
                value={startContestInput}
                onChange={(e) => {
                  setHasEditedContest(true);
                  setStartContestInput(e.target.value);
                }}
                className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-900 focus:outline-none focus:border-slate-400 tabular-nums"
              />
              {hasEditedContest && (
                <button
                  type="button"
                  onClick={() => void fetchNextContestFromCaixa(true)}
                  title="Sincronizar com próximo concurso da Caixa"
                  className="h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-slate-600 hover:text-slate-900 text-xs cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Atalho de dias letivos
            </label>
            <select
              value={planningMode === 'by_end_date' ? 'custom' : String(targetDrawDaysCount)}
              onChange={(e) => handlePresetDaysChange(e.target.value)}
              className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-900 focus:outline-none focus:border-slate-400 cursor-pointer"
            >
              {planningMode === 'by_end_date' && (
                <option value="custom">
                  Pela data final ({plan.summary.totalDrawDays} conc.)
                </option>
              )}
              <option value="5">5 dias letivos</option>
              <option value="10">10 dias letivos (Decêndio)</option>
              <option value="12">12 dias letivos</option>
              <option value="15">15 dias letivos</option>
              <option value="20">20 dias letivos</option>
            </select>
          </div>
        </div>

        {/* Destaque do cálculo automático de concursos a fazer */}
        <div className="pt-2.5 border-t border-slate-200/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs tabular-nums">
          <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1">
            <span className="font-bold text-emerald-700 text-sm">
              {plan.summary.totalDrawDays === 0
                ? '0 concursos a fazer'
                : `${plan.summary.totalDrawDays} ${plan.summary.totalDrawDays === 1 ? 'concurso a fazer' : 'concursos a fazer'}`}
            </span>
            <span className="text-slate-500">
              {plan.validDays.length > 0
                ? `(${plan.summary.startDateFormatted} até ${plan.summary.endDateFormatted} · Conc. #${plan.summary.startContest} ao #${plan.summary.endContest})`
                : `(${plan.summary.startDateFormatted} até ${plan.summary.endDateFormatted})`}
            </span>
          </div>
          <span className="text-[11px] text-slate-500">
            {plan.summary.totalCalendarSpanDays} dias corridos · {plan.summary.totalSkippedDays} sem sorteio/feriado
          </span>
        </div>

        {/* Estimativa de valor total do ciclo */}
        <div className="pt-2.5 border-t border-slate-200/70 flex flex-col lg:flex-row lg:items-end justify-between gap-3">
          <div className="grid grid-cols-2 sm:flex sm:items-end gap-2.5">
            <div className="min-w-[160px]">
              <label
                htmlFor="planner-estimate-dozens"
                className="block text-[11px] font-semibold text-slate-600 mb-1"
              >
                Dezenas por aposta
              </label>
              <select
                id="planner-estimate-dozens"
                value={safeEstimateDozens}
                onChange={(e) => setEstimateDozens(Number(e.target.value))}
                className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-900 focus:outline-none focus:border-slate-400 cursor-pointer tabular-nums"
              >
                {estimateDozenOptions.map((qty) => (
                  <option key={qty} value={qty}>
                    {qty} dez. (R$ {(prices[qty] || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:w-28">
              <label
                htmlFor="planner-estimate-games"
                className="block text-[11px] font-semibold text-slate-600 mb-1"
              >
                Jogos/conc.
              </label>
              <input
                id="planner-estimate-games"
                type="number"
                min={1}
                max={999}
                value={safeEstimateGamesPerContest}
                onChange={(e) => setEstimateGamesPerContest(Math.max(1, Math.min(999, parseInt(e.target.value, 10) || 1)))}
                className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-900 focus:outline-none focus:border-slate-400 tabular-nums"
              />
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200/80 px-3 py-2 flex flex-col sm:items-end tabular-nums">
            <span className="text-[11px] font-medium text-slate-500">
              Valor total estimado ({plan.summary.totalDrawDays} conc. × {safeEstimateGamesPerContest} {safeEstimateGamesPerContest === 1 ? 'jogo' : 'jogos'})
            </span>
            <div className="flex items-baseline flex-wrap sm:justify-end gap-x-2">
              <span className="text-sm font-extrabold text-emerald-700">
                R$ {estimateTotalCycleCost.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
              {estimateMissingCount > 0 && estimateMissingCount < plan.summary.totalDrawDays && (
                <span className="text-[11px] text-slate-500">
                  ({estimateMissingCount} sem aposta: R$ {estimateMissingCost.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Barra de Modo de Visualização & Feriados Extras */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200/70 self-start">
          <button
            type="button"
            onClick={() => setViewMode('timeline')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer whitespace-nowrap ${
              viewMode === 'timeline'
                ? 'bg-white text-slate-900 shadow-xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Calendário Completo ({plan.timeline.length} dias)
          </button>
          <button
            type="button"
            onClick={() => setViewMode('valid_only')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer whitespace-nowrap ${
              viewMode === 'valid_only'
                ? 'bg-white text-slate-900 shadow-xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Somente {plan.validDays.length} {plan.validDays.length === 1 ? 'Concurso' : 'Concursos'}
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setShowCustomBlockForm(!showCustomBlockForm)}
            className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <CalendarX className="w-3.5 h-3.5 text-rose-600" />
            <span>Eliminar Feriado / Data Extra</span>
          </button>

          <button
            type="button"
            disabled={plan.validDays.length === 0}
            onClick={() => setShowBatchGenerator(!showBatchGenerator)}
            className="h-9 px-3.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Gerar Jogo nos {plan.validDays.length} {plan.validDays.length === 1 ? 'Concurso' : 'Concursos'}</span>
            {showBatchGenerator ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Formulário para Eliminar Data Extra (Feriado Regional / Sem Sorteio Caixa) */}
      {showCustomBlockForm && (
        <form
          onSubmit={handleAddCustomBlockSubmit}
          className="bg-rose-50/60 border border-rose-200 rounded-2xl p-3.5 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-rose-950">Eliminar data sem sorteio da Caixa</p>
              <p className="text-[11px] text-rose-800">
                Feriados nacionais, sábados{isMegaSena ? ', segundas, quartas e sextas' : ''} já são eliminados automaticamente. Use aqui apenas para datas extras ou feriados locais.
              </p>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="date"
              value={blockDateInput}
              onChange={(e) => setBlockDateInput(e.target.value)}
              className="h-9 px-2.5 rounded-xl bg-white border border-rose-200 text-xs font-semibold text-slate-900"
              required
            />
            <input
              type="text"
              value={blockReasonInput}
              onChange={(e) => setBlockReasonInput(e.target.value)}
              placeholder="Motivo (ex: Caixa sem sorteio / Feriado)"
              className="flex-1 h-9 px-3 rounded-xl bg-white border border-rose-200 text-xs text-slate-900"
            />
            <button
              type="submit"
              disabled={isSavingBlock}
              className="h-9 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer transition disabled:opacity-50"
            >
              {isSavingBlock ? 'Salvando...' : 'Eliminar Data'}
            </button>
          </div>

          {customBlockedEntries.length > 0 && (
            <div className="pt-2 border-t border-rose-200/70 space-y-1.5">
              <p className="text-[11px] font-semibold text-rose-900">Datas eliminadas manualmente:</p>
              <div className="flex flex-wrap gap-2">
                {customBlockedEntries.map(([dKey, reason]) => (
                  <div
                    key={dKey}
                    className="inline-flex items-center gap-2 bg-white border border-rose-200 rounded-lg px-2.5 py-1 text-[11px] text-slate-800"
                  >
                    <span className="font-mono font-semibold">{dKey.split('-').reverse().join('/')}</span>
                    <span className="text-slate-500">· {reason}</span>
                    <button
                      type="button"
                      onClick={() => handleUnblockDate(dKey)}
                      className="text-rose-600 hover:text-rose-800 font-bold cursor-pointer"
                      title="Restaurar data"
                    >
                      Restaurar
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </form>
      )}

      {/* Gerador em Lote / Teimosinha para os Concursos do Ciclo */}
      {showBatchGenerator && plan.validDays.length > 0 && (
        <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-3">
            <div>
              <h4 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-emerald-600" />
                <span>Cadastrar Jogo Único para os Concursos do Ciclo</span>
              </h4>
              <p className="text-xs text-slate-500">
                Escolha as dezenas uma vez e registre automaticamente nos dias letivos válidos (sem feriados e sem duplicatas).
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleBalancedNumbers}
                className="h-8 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer transition"
              >
                Jogo Balanceado
              </button>
              <button
                type="button"
                onClick={handleSurpresinha}
                className="h-8 px-3 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-800 text-xs font-semibold cursor-pointer transition"
              >
                Surpresinha ({stats.minNumbers})
              </button>
            </div>
          </div>

          <div className={`grid ${isMegaSena ? 'grid-cols-10' : 'grid-cols-5'} gap-1.5 max-h-52 overflow-y-auto p-1`}>
            {Array.from({ length: stats.totalNumbers }, (_, i) => i + 1).map(num => {
              const active = selectedNumbers.includes(num);
              return (
                <button
                  key={num}
                  type="button"
                  onClick={() => toggleNumber(num)}
                  className={`h-9 rounded-lg text-xs font-bold tabular-nums transition cursor-pointer ${
                    active
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'bg-white text-slate-800 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {String(num).padStart(2, '0')}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-200">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-slate-700">
                <input
                  type="radio"
                  name="batchTarget"
                  checked={batchTargetMode === 'missing_only'}
                  onChange={() => setBatchTargetMode('missing_only')}
                />
                <span>Somente dias sem apostas ({plan.validDays.filter(d => d.existingGamesCount === 0).length})</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-slate-700">
                <input
                  type="radio"
                  name="batchTarget"
                  checked={batchTargetMode === 'all_days'}
                  onChange={() => setBatchTargetMode('all_days')}
                />
                <span>Todos os {plan.validDays.length} {plan.validDays.length === 1 ? 'concurso' : 'concursos'}</span>
              </label>
            </div>

            <div className="flex items-center justify-between sm:justify-end gap-3">
              <div className="text-right tabular-nums">
                <span className="text-[11px] text-slate-500 block">
                  {selectedNumbers.length} dezenas × {targetBatchDays.length} concursos
                </span>
                <span className="text-sm font-bold text-slate-900">
                  Total: R$ {batchTotalCost.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </span>
              </div>
              <button
                type="button"
                disabled={isSavingBatch || selectedNumbers.length < stats.minNumbers || targetBatchDays.length === 0}
                onClick={handleSaveBatchToCycle}
                className="h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                {isSavingBatch ? 'Salvando...' : `Salvar ${targetBatchDays.length} Concursos`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Aviso Rápido de Dias Eliminados quando estiver no modo "Somente Concursos" */}
      {viewMode === 'valid_only' && plan.skippedDays.length > 0 && (
        <div className="rounded-xl bg-amber-50/70 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-950 flex items-start gap-2">
          <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">
              {plan.skippedDays.length} dia(s) eliminado(s) automaticamente pela agenda da Caixa:{' '}
            </span>
            <span className="text-amber-900">
              {plan.skippedDays.map(s => `${s.dateFormatted} (${s.reason})`).join(' · ')}
            </span>
          </div>
        </div>
      )}

      {/* Lista Orientada de Concursos e Dias Eliminados */}
      <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100 overflow-hidden">
        {viewMode === 'valid_only' && plan.validDays.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-600">
            Nenhum sorteio válido neste período (todos os dias selecionados são feriados ou sem sorteio).
          </div>
        ) : (
          (viewMode === 'timeline' ? plan.timeline : plan.validDays).map((entry) => {
            if (entry.type === 'skipped') {
              return (
                <div
                  key={`skip-${entry.dateKey}`}
                  className="px-3.5 py-2.5 bg-slate-50/90 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-rose-50 border border-rose-200/80 text-rose-600 flex items-center justify-center shrink-0">
                      <Ban className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-medium text-slate-600 line-through tabular-nums">
                        {entry.shortDayName} · {entry.dateFormatted}
                      </div>
                      <div className="text-[11px] font-medium text-rose-700 truncate">
                        Eliminado: {entry.reason}
                      </div>
                    </div>
                  </div>

                  {entry.isCustomBlocked && (
                    <button
                      type="button"
                      onClick={() => handleUnblockDate(entry.dateKey)}
                      className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 cursor-pointer shrink-0"
                    >
                      Restaurar dia
                    </button>
                  )}
                </div>
              );
            }

            const hasGames = entry.existingGamesCount > 0;
            return (
              <div
                key={`draw-${entry.dateKey}-${entry.contestNumber}`}
                className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 hover:bg-slate-50/70 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-xl flex items-center justify-center text-xs font-bold tabular-nums shrink-0 ${
                      hasGames
                        ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                        : 'bg-slate-900 text-white'
                    }`}
                  >
                    {String(entry.drawIndex).padStart(2, '0')}
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-slate-900 text-sm tabular-nums">
                        Concurso #{entry.contestNumber}
                      </span>
                      <span className="text-xs text-slate-500 tabular-nums">
                        {entry.dayName} · {entry.dateFormatted} · {entry.drawTime}
                      </span>
                    </div>
                    <div className="text-[11px] mt-0.5 tabular-nums flex items-center gap-2">
                      {hasGames ? (
                        <span className="font-semibold text-emerald-700 inline-flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" />
                          {entry.existingGamesCount} {entry.existingGamesCount === 1 ? 'jogo cadastrado' : 'jogos cadastrados'} (R$ {entry.existingGamesCost.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})
                        </span>
                      ) : (
                        <span className="text-amber-700 font-medium">
                          Aguardando cadastrar apostas para este concurso
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                  <button
                    type="button"
                    onClick={() => handleBlockDate(entry.dateKey, 'Sem sorteio Caixa (eliminado manualmente)')}
                    className="h-9 px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 text-slate-500 text-[11px] font-medium transition cursor-pointer"
                    title="Eliminar este dia caso não haja sorteio"
                  >
                    Sem sorteio
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenNewGameForDay(entry)}
                    className={`h-9 px-3.5 rounded-xl text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer ${
                      hasGames
                        ? 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                        : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs'
                    }`}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{hasGames ? '+ Jogo' : 'Fazer Jogo'}</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
