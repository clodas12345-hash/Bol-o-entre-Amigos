import { useState, useEffect, useMemo } from 'react';
import { collection, doc, onSnapshot, setDoc, writeBatch, serverTimestamp, Timestamp } from 'firebase/firestore';
import { db, isQuotaError, isAIStudioPreview } from '../lib/firebase';
import { addPreviewSandboxGames } from '../lib/previewSandbox';
import { usePool } from '../lib/PoolContext';
import { useData } from '../lib/DataContext';
import { useToast } from './NotificationManager';
import { LOTOFACIL_PRICES, MEGASENA_PRICES, LOTOFACIL_STATS, MEGASENA_STATS } from '../lib/prizes';
import { PRIME_NUMBERS, FRAME_NUMBERS } from './StatsThermometer';
import { checkGameDuplicateInFirestore, getExistingSignatures } from '../lib/UploadContext';
import { triggerNewContestNotification } from '../lib/autoNotificationService';
import {
  CustomBlockedDatesMap,
  formatDateToYYYYMMDD,
  getNextDrawDate,
  generateTenDayDrawPlan,
  getStoredCustomBlockedDates,
  saveStoredCustomBlockedDates,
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
  RotateCcw,
  Layers,
  ChevronDown,
  ChevronUp,
  Info
} from 'lucide-react';

interface TenDayGamePlannerProps {
  onSelectDayForNewGame?: (prefill: { contest: string; gameDate: string; monthRef: string }) => void;
  compact?: boolean;
  initialStartDateStr?: string;
  initialStartContest?: number;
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
  const [targetDrawDaysCount, setTargetDrawDaysCount] = useState<number>(10);
  const [viewMode, setViewMode] = useState<'valid_only' | 'timeline'>('timeline');
  const [startDateStr, setStartDateStr] = useState<string>(() => {
    if (initialStartDateStr) return initialStartDateStr;
    const next = getNextDrawDate(new Date(), lotteryType);
    return formatDateToYYYYMMDD(next.date);
  });

  // Sugestão automática de concurso inicial baseada no último sorteio ou maior aposta cadastrada
  const suggestedStartContest = useMemo(() => {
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
  }, [initialStartContest, activePool?.currentContest, games, isMegaSena, latestLotofacil, latestMegasena]);

  const [startContestInput, setStartContestInput] = useState<string>(() => String(suggestedStartContest));
  const [hasEditedContest, setHasEditedContest] = useState(false);

  useEffect(() => {
    if (!hasEditedContest && suggestedStartContest > 0) {
      setStartContestInput(String(suggestedStartContest));
    }
  }, [suggestedStartContest, hasEditedContest]);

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

  // Estado para Gerador em Lote (Teimosinha para os 10 concursos)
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

  const startContestNum = Math.max(1, parseInt(startContestInput, 10) || suggestedStartContest);

  const plan = useMemo(() => {
    return generateTenDayDrawPlan({
      startDate: parsedStartDate,
      startContestNumber: startContestNum,
      targetDrawDaysCount,
      lotteryType,
      customBlockedDates,
      existingGames: poolGames
    });
  }, [parsedStartDate, startContestNum, targetDrawDaysCount, lotteryType, customBlockedDates, poolGames]);

  const persistBlockedDates = async (nextMap: CustomBlockedDatesMap) => {
    setCustomBlockedDates(nextMap);
    saveStoredCustomBlockedDates(nextMap);
    if (isAIStudioPreview) return;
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
    let text = `📅 *ROTEIRO DE CONCURSOS — ${plan.summary.totalDrawDays} DIAS LETIVOS (${modality.toUpperCase()})*\n`;
    text += `🎯 *Concursos:* #${plan.summary.startContest} ao #${plan.summary.endContest}\n`;
    text += `🗓️ *Período:* ${plan.summary.startDateFormatted} até ${plan.summary.endDateFormatted} (${plan.summary.totalCalendarSpanDays} dias corridos)\n\n`;

    text += `✅ *DIAS LETIVOS DE JOGOS:*\n`;
    plan.validDays.forEach((d) => {
      const statusLabel = d.existingGamesCount > 0 ? ` [${d.existingGamesCount} jogo(s)]` : '';
      text += `${String(d.drawIndex).padStart(2, '0')}. ${d.shortDayName} ${d.dateFormatted} (${d.drawTime}) — *Conc. #${d.contestNumber}*${statusLabel}\n`;
    });

    if (plan.skippedDays.length > 0) {
      text += `\n🚫 *DIAS ELIMINADOS NO PERÍODO (${plan.skippedDays.length}):*\n`;
      plan.skippedDays.forEach((s) => {
        text += `• ${s.shortDayName} ${s.dateFormatted} — ${s.reason}\n`;
      });
    }

    text += `\n📊 _Orientação automática baseada no calendário oficial da Caixa para prestação de contas de 10 em 10 dias._`;
    return text;
  };

  const handleCopyChecklist = async () => {
    try {
      await navigator.clipboard.writeText(buildChecklistText());
      addToast('Roteiro dos 10 dias letivos copiado!', 'success');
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
      const existingSigs = await getExistingSignatures(targetPoolId, lotteryType);
      const numbersKey = [...selectedNumbers].sort((a, b) => a - b).join('-');
      const batch = writeBatch(db);
      const previewPayloads: any[] = [];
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
          contest: `Concurso #${day.contestNumber} (Ciclo 10D ${day.drawIndex}/${plan.validDays.length})`,
          contestNumber: day.contestNumber,
          month: day.monthRef,
          cost: unitPrice,
          date: Timestamp.fromDate(gameDateNoon),
          receiptURL: null,
          createdAt: serverTimestamp()
        };
        if (isAIStudioPreview) {
          previewPayloads.push(payload);
        } else {
          const docRef = doc(collection(db, 'games'));
          batch.set(docRef, payload);
        }
        savedCount++;
      }

      if (savedCount > 0) {
        if (isAIStudioPreview) {
          addPreviewSandboxGames(previewPayloads);
        } else {
          await batch.commit();
          triggerNewContestNotification(targetBatchDays[0].contestNumber);
        }
        addToast(
          duplicateCount > 0
            ? `${savedCount} concurso(s) cadastrado(s) e ${duplicateCount} duplicata(s) ignorada(s).`
            : `${savedCount} concurso(s) dos próximos dias letivos cadastrados com sucesso!`,
          'success'
        );
        setShowBatchGenerator(false);
        setSelectedNumbers([]);
      } else {
        addToast('Todas as apostas selecionadas já estavam cadastradas nestes concursos.', 'info');
      }
    } catch (err: any) {
      console.error('Erro ao salvar lote de 10 dias:', err);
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

  return (
    <div className={`w-full space-y-4 ${compact ? '' : 'bg-white rounded-2xl border border-slate-200 p-4 sm:p-5'}`}>
      {/* Cabeçalho e Resumo */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
        <div className="space-y-1">
          <h3 className="font-bold text-slate-900 text-base sm:text-lg tracking-tight flex items-center gap-2">
            <CalendarCheck className="w-5 h-5 text-emerald-600 shrink-0" />
            <span>Planejador de Concursos — {targetDrawDaysCount} Dias Letivos</span>
          </h3>
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
            <span className="font-medium text-slate-800">
              Conc. #{plan.summary.startContest} ao #{plan.summary.endContest}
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
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-50 p-3.5 rounded-2xl border border-slate-200/70">
        <div>
          <label className="block text-[11px] font-semibold text-slate-600 mb-1">
            Data inicial do ciclo
          </label>
          <input
            type="date"
            value={startDateStr}
            onChange={(e) => setStartDateStr(e.target.value)}
            className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-900 focus:outline-none focus:border-slate-400 tabular-nums"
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
                onClick={() => {
                  setHasEditedContest(false);
                  setStartContestInput(String(suggestedStartContest));
                }}
                title="Sincronizar com próximo concurso automático"
                className="h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-slate-600 hover:text-slate-900 text-xs cursor-pointer shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-600 mb-1">
            Dias letivos de sorteio
          </label>
          <select
            value={targetDrawDaysCount}
            onChange={(e) => setTargetDrawDaysCount(Number(e.target.value))}
            className="w-full h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-900 focus:outline-none focus:border-slate-400 cursor-pointer"
          >
            <option value={5}>5 dias letivos</option>
            <option value={10}>10 dias letivos (Decêndio)</option>
            <option value={12}>12 dias letivos</option>
            <option value={15}>15 dias letivos</option>
          </select>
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
            Somente {plan.validDays.length} Dias Letivos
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
            onClick={() => setShowBatchGenerator(!showBatchGenerator)}
            className="h-9 px-3.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Gerar Jogo nos {plan.validDays.length} Dias</span>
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

      {/* Gerador em Lote / Teimosinha para os 10 Dias Letivos */}
      {showBatchGenerator && (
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
                <span>Todos os {plan.validDays.length} dias</span>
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

      {/* Aviso Rápido de Dias Eliminados quando estiver no modo "Somente Dias Letivos" */}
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
        {(viewMode === 'timeline' ? plan.timeline : plan.validDays).map((entry) => {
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
                  title="Eliminar este dia caso não haja sorteio e avançar o concurso para o próximo dia letivo"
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
        })}
      </div>
    </div>
  );
}
