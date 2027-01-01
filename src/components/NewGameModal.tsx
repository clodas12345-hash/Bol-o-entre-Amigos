import { useState, useEffect } from 'react';
import { collection, doc, writeBatch, serverTimestamp, Timestamp } from 'firebase/firestore';
import { Ticket, FileText, Upload, X, Dices, Sparkles, CheckCircle2 } from 'lucide-react';
import { db, isQuotaError } from '../lib/firebase';
import { useToast } from './NotificationManager';
import { usePool } from '../lib/PoolContext';
import { useData } from '../lib/DataContext';
import { validateGameSchema } from '../lib/formatters';
import { LOTOFACIL_PRICES, MEGASENA_PRICES, LOTOFACIL_STATS, MEGASENA_STATS } from '../lib/prizes';
import { PRIME_NUMBERS, FRAME_NUMBERS } from './StatsThermometer';
import { ACCEPT_PDF_AND_ANY_IMAGE } from '../lib/imageUtils';
import ResultPdfUploadPanel from './ResultPdfUploadPanel';
import {
  useUpload,
  checkGameDuplicateInFirestore,
  fetchExistingGameSignaturesForContests,
  buildGameDocId,
  normalizeGameNumbersKey
} from '../lib/UploadContext';
import { triggerNewContestNotification } from '../lib/autoNotificationService';
import { getValidDrawSequence, getNextDrawDate, formatDateToYYYYMMDD, isDrawDay, getDrawTimeTextForDate, getDayNameBR } from '../lib/drawCalendar';

export type NewGameModalMode = 'bet' | 'result';

interface NewGameModalProps {
  onClose: () => void;
  onGameAdded?: () => void;
  initialContest?: string | number;
  initialDate?: string;
  initialMonthRef?: string;
  initialMode?: NewGameModalMode;
}

const parseDateSafely = (dateStr: string): Date => {
  const normalizeYear = (y: number): number => {
    if (y >= 0 && y < 100) return 2000 + y;
    return y;
  };
  if (!dateStr) return new Date();
  
  if (dateStr.includes('-')) {
    const parts = dateStr.trim().split('T')[0].split(' ')[0].split('-');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
        if (!isNaN(d.getTime())) return d;
      } else {
        const d = new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
        if (!isNaN(d.getTime())) return d;
      }
    }
  }
  
  if (dateStr.includes('/')) {
    const parts = dateStr.trim().split(' ')[0].split('/');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
        if (!isNaN(d.getTime())) return d;
      } else {
        const d = new Date(normalizeYear(Number(parts[2])), Number(parts[1]) - 1, Number(parts[0]), 12, 0, 0);
        if (!isNaN(d.getTime())) return d;
      }
    }
  }

  const fallback = new Date(dateStr);
  return isNaN(fallback.getTime()) ? new Date() : fallback;
};

const formatDateToMonthRef = (date: Date): string => {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${mm}/${yyyy}`;
};

export default function NewGameModal({
  onClose,
  onGameAdded,
  initialContest,
  initialDate,
  initialMonthRef,
  initialMode = 'bet'
}: NewGameModalProps) {
  const [modalMode, setModalMode] = useState<NewGameModalMode>(initialMode);
  const [selectedNumbers, setSelectedNumbers] = useState<number[]>([]);
  const [isNumbersExpanded, setIsNumbersExpanded] = useState(false);
  const [contest, setContest] = useState(() => (initialContest ? String(initialContest) : ''));
  const [gameDate, setGameDate] = useState(() => initialDate || formatDateToYYYYMMDD(new Date()));
  
  const getCurrentMonthStr = () => {
    const d = new Date();
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  };
  const [monthRef, setMonthRef] = useState(() => initialMonthRef || getCurrentMonthStr());

  const [isTeimosinha] = useState(false);
  const [teimosinhaCount] = useState<number>(3);

  const { addToQueue, isProcessing: isUploading } = useUpload();

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { addToast } = useToast();
  const { pools, activePool, selectedModality, setIsQuotaExceeded } = usePool();
  const { games } = useData();

  const modalityPools = pools.filter(p => (p.lotteryType || 'lotofacil') === selectedModality);
  const [selectedPoolId, setSelectedPoolId] = useState<string>(activePool?.id || '');

  useEffect(() => {
    setModalMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (activePool?.id) {
      const stillMatches = modalityPools.some(p => p.id === selectedPoolId);
      if (!selectedPoolId || !stillMatches) {
        setSelectedPoolId(activePool.id);
      }
    }
  }, [activePool?.id, selectedModality]);

  const currentPool = modalityPools.find(p => p.id === selectedPoolId) || activePool;
  const isMegaSena = (currentPool?.lotteryType || selectedModality) === 'megasena';
  const currentLotteryType: 'lotofacil' | 'megasena' = isMegaSena ? 'megasena' : 'lotofacil';
  const stats = isMegaSena ? MEGASENA_STATS : LOTOFACIL_STATS;
  const prices = isMegaSena ? MEGASENA_PRICES : LOTOFACIL_PRICES;

  const oddCount = selectedNumbers.filter(n => n % 2 !== 0).length;
  const evenCount = selectedNumbers.filter(n => n % 2 === 0).length;
  const primeCount = selectedNumbers.filter(n => PRIME_NUMBERS.includes(n)).length;
  const frameCount = selectedNumbers.filter(n => FRAME_NUMBERS.includes(n)).length;
  const sumTotal = selectedNumbers.reduce((acc, curr) => acc + curr, 0);

  const unitPrice = prices[selectedNumbers.length] || (isMegaSena ? 6.00 : 3.50);
  const totalCalculatedCost = isTeimosinha ? unitPrice * teimosinhaCount : unitPrice;

  const toggleNumber = (num: number) => {
    let updated: number[];
    if (selectedNumbers.includes(num)) {
      updated = selectedNumbers.filter(n => n !== num);
    } else {
      if (selectedNumbers.length >= stats.maxNumbers) {
        addToast(`O limite máximo é de ${stats.maxNumbers} dezenas por aposta.`, 'error');
        return;
      }
      updated = [...selectedNumbers, num].sort((a, b) => a - b);
    }
    setSelectedNumbers(updated);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length === 0) return;

    const options = {
      poolId: selectedPoolId || activePool?.id || 'default_lotofacil_pool',
      contest,
      gameDate,
      monthRef,
      isTeimosinha,
      teimosinhaCount
    };

    addToQueue(files, options);
    addToast(`${files.length} arquivo(s) adicionado(s) à fila de processamento em segundo plano.`, 'info');
    onClose();
  };

  const handleGenerateBalancedGame = () => {
    if (isMegaSena) {
      const odds = Array.from({ length: 60 }, (_, i) => i + 1).filter(n => n % 2 !== 0);
      const evens = Array.from({ length: 60 }, (_, i) => i + 1).filter(n => n % 2 === 0);
      let bestGame: number[] = [];
      let attempts = 0;

      while (attempts < 200) {
        attempts++;
        const candidate = [
          ...[...odds].sort(() => 0.5 - Math.random()).slice(0, 3),
          ...[...evens].sort(() => 0.5 - Math.random()).slice(0, 3)
        ].sort((a, b) => a - b);
        const lowCount = candidate.filter(n => n <= 30).length;
        const sum = candidate.reduce((acc, curr) => acc + curr, 0);
        if (lowCount >= 2 && lowCount <= 4 && sum >= 140 && sum <= 225) {
          bestGame = candidate;
          break;
        }
        if (bestGame.length === 0) bestGame = candidate;
      }

      setSelectedNumbers(bestGame);
      setIsNumbersExpanded(true);
      addToast('Jogo balanceado da Mega-Sena gerado (3 Ímpares / 3 Pares, 01 a 60).', 'info');
      return;
    }

    const odds = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25];
    const evens = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];

    let bestGame: number[] = [];
    let attempts = 0;

    while (attempts < 200) {
      attempts++;
      const shuffledOdds = [...odds].sort(() => 0.5 - Math.random());
      const shuffledEvens = [...evens].sort(() => 0.5 - Math.random());
      const candidate = [...shuffledOdds.slice(0, 8), ...shuffledEvens.slice(0, 7)].sort((a, b) => a - b);

      const pCount = candidate.filter(n => PRIME_NUMBERS.includes(n)).length;
      const fCount = candidate.filter(n => FRAME_NUMBERS.includes(n)).length;
      const sum = candidate.reduce((acc, curr) => acc + curr, 0);

      if (pCount >= 5 && pCount <= 6 && fCount >= 9 && fCount <= 11 && sum >= 180 && sum <= 220) {
        bestGame = candidate;
        break;
      }
      if (bestGame.length === 0) bestGame = candidate;
    }

    setSelectedNumbers(bestGame);
    setIsNumbersExpanded(true);
    addToast('Jogo balanceado gerado com sucesso (8 Ímpares / 7 Pares / 5-6 Primos).', 'info');
  };

  const handleSurpresinha = () => {
    const totalNumbersToPick = stats.minNumbers;
    const allNums = Array.from({ length: stats.totalNumbers }, (_, i) => i + 1);
    const shuffled = allNums.sort(() => 0.5 - Math.random());
    const picked = shuffled.slice(0, totalNumbersToPick).sort((a, b) => a - b);
    setSelectedNumbers(picked);
    setIsNumbersExpanded(true);
  };

  // Salvamento manual caso o usuário marque as dezenas no volante sem enviar foto
  const handleSaveManualGame = async (e: React.FormEvent) => {
    e.preventDefault();

    if (selectedNumbers.length < stats.minNumbers) {
      addToast(`Selecione ao menos ${stats.minNumbers} dezenas para registrar a aposta.`, 'error');
      return;
    }

    const validation = validateGameSchema({ numbers: selectedNumbers, lotteryType: currentLotteryType }, currentLotteryType);
    if (!validation.isValid) {
      addToast(validation.error || 'Jogo inválido.', 'error');
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const targetPoolId = selectedPoolId || activePool?.id || (isMegaSena ? 'default_megasena_pool' : 'default_lotofacil_pool');
      const receiptURL = null;
      let parsedDate = parseDateSafely(gameDate);
      const startContestNum = parseInt(contest.trim(), 10) || 0;

      // Se o usuário digitou um Mês Ref de ano anterior (ex: 08/2025) ou um concurso de ano anterior, mas manteve a data de hoje, ajusta o ano de parsedDate
      const currentCalendarYear = new Date().getFullYear();
      const todayIso = new Date().toISOString().split('T')[0];
      if (gameDate === todayIso && monthRef && monthRef.includes('/')) {
        const [mPart, yPart] = monthRef.trim().split('/').map(Number);
        const normY = yPart > 0 && yPart < 100 ? 2000 + yPart : yPart;
        if (normY >= 2000 && normY < currentCalendarYear) {
          parsedDate = new Date(normY, (mPart >= 1 && mPart <= 12 ? mPart : 1) - 1, Math.min(parsedDate.getDate(), 28), 12, 0, 0);
        }
      }

      const resolvedMonthRef = parsedDate.getFullYear() < currentCalendarYear
        ? formatDateToMonthRef(parsedDate)
        : (monthRef.trim() || formatDateToMonthRef(parsedDate));

      const unitTotal = prices[selectedNumbers.length] || (isMegaSena ? 6.00 : 3.50);
      const numbersKey = normalizeGameNumbersKey(selectedNumbers);

      const targetContests: number[] = [];
      if (isTeimosinha && startContestNum > 0) {
        let seqStart = new Date(parsedDate);
        if (isNaN(seqStart.getTime())) seqStart = new Date();
        const previewSeq = getValidDrawSequence(seqStart, teimosinhaCount, isMegaSena ? 'megasena' : 'lotofacil');
        for (let i = 0; i < previewSeq.length; i++) targetContests.push(startContestNum + i);
      } else if (startContestNum > 0) {
        targetContests.push(startContestNum);
      }
      const existingSigs = await fetchExistingGameSignaturesForContests(
        targetContests,
        targetPoolId,
        currentLotteryType,
        startContestNum > 0 ? [] : [numbersKey]
      );

      const gamesToSave: Array<{ docId: string | null; payload: any }> = [];
      let savedCount = 0;
      let duplicateCount = 0;

      if (isTeimosinha && startContestNum > 0) {
        let startDate = new Date(parsedDate);
        if (isNaN(startDate.getTime())) startDate = new Date();

        const sequence = getValidDrawSequence(startDate, teimosinhaCount, isMegaSena ? 'megasena' : 'lotofacil');

        for (let i = 0; i < sequence.length; i++) {
          const seqItem = sequence[i];
          const currentContestNum = startContestNum + i;
          const dateStr = formatDateToYYYYMMDD(seqItem.date);

          const dupCheck = await checkGameDuplicateInFirestore(
            currentContestNum,
            numbersKey,
            selectedNumbers,
            existingSigs,
            dateStr
          );

          if (dupCheck.isDuplicate) {
            duplicateCount++;
          } else {
            const sig = `contest::${currentContestNum}::${numbersKey}`;
            existingSigs.add(sig);
            savedCount++;
            gamesToSave.push({
              docId: buildGameDocId(currentLotteryType, targetPoolId, currentContestNum, numbersKey),
              payload: {
                poolId: targetPoolId,
                lotteryType: currentLotteryType,
                numbers: selectedNumbers,
                numbersKey,
                contest: `Concurso #${currentContestNum} (Teimosinha ${i + 1}/${teimosinhaCount})`,
                contestNumber: currentContestNum,
                month: formatDateToMonthRef(seqItem.date),
                cost: unitTotal,
                date: Timestamp.fromDate(seqItem.date),
                receiptURL,
                createdAt: serverTimestamp(),
              }
            });
          }
        }
      } else {
        const contestTrimmed = contest.trim();
        const contestLabel = contestTrimmed ? `Concurso #${contestTrimmed}` : `Concurso Futuro`;
        
        const nextDraw = getNextDrawDate(parsedDate, isMegaSena ? 'megasena' : 'lotofacil');
        const dateIso = formatDateToYYYYMMDD(nextDraw.date);

        const dupCheck = await checkGameDuplicateInFirestore(
          startContestNum,
          numbersKey,
          selectedNumbers,
          existingSigs,
          dateIso
        );

        if (dupCheck.isDuplicate) {
          duplicateCount++;
        } else {
          const sig = startContestNum > 0 ? `contest::${startContestNum}::${numbersKey}` : `date::${dateIso}::${numbersKey}`;
          existingSigs.add(sig);
          savedCount++;
          gamesToSave.push({
            docId: buildGameDocId(currentLotteryType, targetPoolId, startContestNum, numbersKey),
            payload: {
              poolId: targetPoolId,
              lotteryType: currentLotteryType,
              numbers: selectedNumbers,
              numbersKey,
              contest: contestLabel,
              contestNumber: startContestNum > 0 ? startContestNum : null,
              month: resolvedMonthRef,
              cost: isTeimosinha ? unitTotal * teimosinhaCount : unitTotal,
              date: Timestamp.fromDate(parsedDate),
              receiptURL,
              createdAt: serverTimestamp(),
            }
          });
        }
      }

      if (gamesToSave.length > 0) {
        const batch = writeBatch(db);
        gamesToSave.forEach(({ docId, payload }) => {
          const docRef = docId ? doc(db, 'games', docId) : doc(collection(db, 'games'));
          batch.set(docRef, payload);
        });
        await batch.commit();

        if (duplicateCount > 0) {
          addToast(`${savedCount} aposta(s) salva(s)! (${duplicateCount} duplicata(s) ignorada(s)).`, 'success');
        } else {
          addToast('Aposta salva com sucesso no bolão!', 'success');
        }

        if (startContestNum > 0) {
          triggerNewContestNotification(startContestNum);
        }
      } else {
        addToast('Esta aposta já estava cadastrada para este concurso no bolão. Não foi duplicada.', 'info');
      }

      if (onGameAdded) onGameAdded();
      onClose();
    } catch (err: any) {
      console.error(err);
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        setSubmitError('Limite de cota atingido no banco de dados.');
        addToast('Limite de cota diária atingido.', 'error');
      } else {
        setSubmitError(err.message || 'Erro ao registrar aposta.');
        addToast('Erro ao salvar o jogo. Verifique sua conexão.', 'error');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 animate-in fade-in duration-150">
      <div
        className={`bg-white rounded-2xl w-full ${
          modalMode === 'result' ? 'max-w-3xl' : 'max-w-xl'
        } max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden transition-[max-width] duration-200`}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-slate-900">
              {modalMode === 'result'
                ? 'Subir Resultados & Comprovantes (IA)'
                : isMegaSena
                ? 'Adicionar Aposta · Mega-Sena'
                : 'Adicionar Aposta ou Resultado'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {modalMode === 'result'
                ? 'Envie PDFs ou fotos em qualquer formato; a IA reconhece o concurso e vincula ao volante certo.'
                : 'Envie fotos/PDFs dos bilhetes para leitura automática com IA ou registre as dezenas manualmente.'}
            </p>
          </div>
          <button
            onClick={onClose}
            type="button"
            className="min-h-[36px] min-w-[36px] rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition cursor-pointer shrink-0"
            aria-label="Fechar"
            title="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Seletor de Modo Unificado */}
        <div className="px-4 sm:px-5 py-2.5 bg-slate-50 border-b border-slate-200 shrink-0">
          <div role="tablist" aria-label="Tipo de envio" className="grid grid-cols-2 gap-1.5 p-1 bg-slate-200/80 rounded-xl">
            <button
              type="button"
              role="tab"
              aria-selected={modalMode === 'bet'}
              onClick={() => setModalMode('bet')}
              className={`min-h-[40px] px-3 py-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                modalMode === 'bet'
                  ? 'bg-white text-purple-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Ticket className="w-4 h-4 shrink-0" />
              <span className="truncate">Nova Aposta / Bilhete</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={modalMode === 'result'}
              onClick={() => setModalMode('result')}
              className={`min-h-[40px] px-3 py-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                modalMode === 'result'
                  ? 'bg-white text-emerald-800 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-4 h-4 shrink-0" />
              <span className="truncate">Subir Resultados (PDF / Foto)</span>
            </button>
          </div>
        </div>

        {modalMode === 'result' ? (
          <ResultPdfUploadPanel
            games={games}
            onClose={onClose}
            onAttached={() => {
              if (onGameAdded) onGameAdded();
            }}
            embedded
          />
        ) : (
          <form onSubmit={handleSaveManualGame} className="flex flex-col flex-1 min-h-0">
            <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4">
              {/* Seção de Upload Background (Bilhetes) */}
              <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl space-y-2.5">
                <div className="flex justify-between items-center">
                  <span className="text-xs font-bold text-purple-950 flex items-center gap-1.5">
                    <Upload className="w-3.5 h-3.5 text-purple-700" />
                    <span>Enviar Bilhetes por Foto ou PDF (Leitura com IA)</span>
                  </span>
                </div>

                <label className="block w-full border-2 border-dashed border-purple-300 hover:border-purple-500 bg-white rounded-xl p-3.5 text-center cursor-pointer transition group">
                  <span className="text-xs font-bold text-purple-900 block">
                    Clique para selecionar fotos ou PDF dos bilhetes
                  </span>
                  <span className="text-[11px] text-slate-500 block mt-0.5">
                    Aceita PDF e qualquer foto/imagem (JPG, PNG, WEBP, HEIC, etc.)
                  </span>
                  <input
                    type="file"
                    multiple
                    accept={ACCEPT_PDF_AND_ANY_IMAGE}
                    onChange={handleFileChange}
                    className="hidden"
                  />
                </label>
              </div>

              {/* Seletor de Bolão */}
              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">
                  Bolão de Destino
                </label>
                <select
                  value={selectedPoolId}
                  onChange={(e) => setSelectedPoolId(e.target.value)}
                  className="w-full border border-slate-300 bg-white rounded-xl p-2.5 text-xs font-semibold text-slate-900 focus:outline-purple-600"
                >
                  {modalityPools.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.lotteryType === 'megasena' ? 'Mega-Sena' : 'Lotofácil'})
                    </option>
                  ))}
                </select>
              </div>

              {/* Número do Concurso em Destaque no Volante */}
              <div className="bg-amber-50 border border-amber-300 rounded-xl p-3 flex items-center justify-between gap-3">
                <div>
                  <label className="text-xs font-bold text-amber-950 block">
                    Número do Concurso no Volante *
                  </label>
                  <p className="text-[11px] text-amber-800">
                    Extraído automaticamente pela IA ou preenchido manualmente
                  </p>
                </div>
                <input
                  type="text"
                  placeholder="Ex: 3790"
                  value={contest}
                  onChange={(e) => setContest(e.target.value)}
                  className="w-28 sm:w-32 border-2 border-amber-400 bg-white rounded-lg p-2 text-sm font-black text-amber-950 text-center tabular-nums focus:outline-purple-600"
                  required
                />
              </div>

              {/* Gerador Rápido / Surpresinha / Balanceado */}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleGenerateBalancedGame}
                  className="flex-1 min-h-[40px] bg-purple-700 hover:bg-purple-800 text-white font-bold py-2 px-3 rounded-xl text-xs transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Dices className="w-4 h-4 shrink-0" />
                  <span className="truncate">Jogo Balanceado (IA)</span>
                </button>
                <button
                  type="button"
                  onClick={handleSurpresinha}
                  className="flex-1 min-h-[40px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold py-2 px-3 rounded-xl text-xs transition border border-slate-200 flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Sparkles className="w-4 h-4 shrink-0 text-purple-700" />
                  <span className="truncate">Surpresinha ({stats.minNumbers} dez.)</span>
                </button>
              </div>

              {/* Volante de Dezenas (Retraído por Padrão) */}
              <div className="bg-slate-50 border border-slate-200 rounded-2xl overflow-hidden transition">
                <div 
                  onClick={() => setIsNumbersExpanded(!isNumbersExpanded)}
                  className="p-3 bg-slate-100/80 hover:bg-slate-200/70 cursor-pointer select-none flex items-center justify-between gap-2 border-b border-slate-200 transition"
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold text-slate-900">
                      Escolher Dezenas Manualmente
                    </span>
                    <span className="text-xs font-semibold text-purple-900 tabular-nums">
                      · {selectedNumbers.length}/{stats.maxNumbers} {selectedNumbers.length === 1 ? 'dezena' : 'dezenas'}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {selectedNumbers.length > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedNumbers([]);
                        }}
                        className="text-xs text-red-600 hover:underline font-bold cursor-pointer mr-1"
                      >
                        Limpar
                      </button>
                    )}
                    <button
                      type="button"
                      className="text-xs font-bold px-2.5 py-1 rounded-lg bg-white text-slate-800 border border-slate-300 transition"
                    >
                      {isNumbersExpanded ? '▲ Recolher' : '▼ Escolher Dezenas'}
                    </button>
                  </div>
                </div>

                {/* Preview Resumido das Dezenas quando Retraído */}
                {!isNumbersExpanded && selectedNumbers.length > 0 && (
                  <div 
                    onClick={() => setIsNumbersExpanded(true)}
                    className="p-3 bg-white hover:bg-slate-50 cursor-pointer transition flex items-center justify-between gap-2 border-t border-slate-100"
                  >
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[11px] font-semibold text-slate-500">Marcadas:</span>
                      <div className="flex flex-wrap gap-1">
                        {selectedNumbers.map(n => (
                          <span key={n} className="w-5 h-5 rounded bg-purple-900 text-white font-black text-[10px] tabular-nums flex items-center justify-center">
                            {String(n).padStart(2, '0')}
                          </span>
                        ))}
                      </div>
                    </div>
                    <span className="text-[11px] text-purple-700 font-bold hover:underline shrink-0">Ajustar</span>
                  </div>
                )}

                {/* Grid do Volante de Dezenas (Expandido) */}
                {isNumbersExpanded && (
                  <div className="p-3 space-y-2 bg-white">
                    <div className={`grid ${isMegaSena ? 'grid-cols-10' : 'grid-cols-5'} gap-1.5 p-2 bg-slate-50 border border-slate-200 rounded-xl max-h-56 overflow-y-auto`}>
                      {Array.from({ length: stats.totalNumbers }, (_, i) => i + 1).map((num) => {
                        const isSelected = selectedNumbers.includes(num);
                        return (
                          <button
                            key={num}
                            type="button"
                            onClick={() => toggleNumber(num)}
                            className={`aspect-square rounded-lg font-black text-xs tabular-nums transition flex items-center justify-center cursor-pointer ${
                              isSelected
                                ? 'bg-purple-700 text-white shadow-sm ring-2 ring-purple-400'
                                : 'bg-white text-slate-800 hover:bg-purple-50 border border-slate-200'
                            }`}
                          >
                            {String(num).padStart(2, '0')}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Estatísticas em Tempo Real do Jogo Selecionado */}
              {selectedNumbers.length >= stats.minNumbers && (
                <div className="bg-slate-900 text-white p-3 rounded-xl text-xs space-y-1.5">
                  <div className="font-bold text-slate-200 flex items-center justify-between border-b border-slate-800 pb-1">
                    <span>Análise Tática do Jogo Selecionado</span>
                    <span className="text-emerald-300 tabular-nums">
                      {selectedNumbers.length} dezenas
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-[11px] tabular-nums">
                    <div>Ímpares: <strong className="text-emerald-300">{oddCount}</strong></div>
                    <div>Pares: <strong className="text-blue-300">{evenCount}</strong></div>
                    <div>Primos: <strong className="text-amber-300">{primeCount}</strong></div>
                    <div>Moldura: <strong className="text-purple-300">{frameCount}</strong></div>
                  </div>
                  <div className="flex justify-between items-center pt-1 border-t border-slate-800 text-[11px] tabular-nums">
                    <span>Soma Total: <strong>{sumTotal}</strong></span>
                    <span>Custo: <strong className="text-emerald-300">R$ {totalCalculatedCost.toFixed(2)}</strong></span>
                  </div>
                </div>
              )}

              {/* Configuração de Concurso */}
              <div className="space-y-3 pt-2 border-t border-slate-200">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">
                      Mês Ref *
                    </label>
                    <input
                      type="text"
                      placeholder="MM/AAAA (ex: 11/2026)"
                      value={monthRef}
                      onChange={(e) => setMonthRef(e.target.value)}
                      className="w-full border border-slate-300 bg-white rounded-lg p-2 text-xs focus:outline-purple-600 font-bold text-slate-900 tabular-nums"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">
                      Concurso Inicial *
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: 3787"
                      value={contest}
                      onChange={(e) => setContest(e.target.value)}
                      className="w-full border border-slate-300 bg-white rounded-lg p-2 text-xs focus:outline-purple-600 font-bold text-slate-900 tabular-nums"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Data ({gameDate ? gameDate.split('-').reverse().join('/') : 'DD/MM/AAAA'})
                    </label>
                    <input
                      type="date"
                      lang="pt-BR"
                      value={gameDate}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setGameDate(nextVal);
                        if (nextVal && nextVal.includes('-')) {
                          const [y, m] = nextVal.split('-');
                          if (y && m) setMonthRef(`${m}/${y}`);
                        }
                      }}
                      className="w-full border border-slate-300 bg-white rounded-lg p-2 text-xs font-bold text-slate-800 focus:outline-purple-600 tabular-nums"
                      required
                    />
                  </div>
                </div>

                {(() => {
                  const checkDate = parseDateSafely(gameDate);
                  const lType = isMegaSena ? 'megasena' : 'lotofacil';
                  const drawStatus = isDrawDay(checkDate, lType);
                  if (drawStatus.isDraw) {
                    return (
                      <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-900">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        <span className="font-semibold">
                          Dia letivo Caixa ({getDayNameBR(checkDate)} · sorteio às {getDrawTimeTextForDate(checkDate)})
                        </span>
                      </div>
                    );
                  }
                  const nextValid = getNextDrawDate(checkDate, lType);
                  const nextIso = formatDateToYYYYMMDD(nextValid.date);
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950">
                      <span className="font-semibold">
                        Sem sorteio nesta data ({drawStatus.reason}). Próximo dia letivo: <strong>{nextValid.dateFormatted}</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setGameDate(nextIso);
                          setMonthRef(formatDateToMonthRef(nextValid.date));
                        }}
                        className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[10px] cursor-pointer transition shrink-0"
                      >
                        Ajustar para {nextValid.dateFormatted}
                      </button>
                    </div>
                  );
                })()}
              </div>

              {submitError && (
                <div className="p-3 bg-red-50 text-red-800 border border-red-200 text-xs font-bold rounded-lg leading-relaxed">
                  Erro ao salvar: {submitError}
                </div>
              )}
            </div>

            {/* Footer fixo */}
            <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                disabled={isSubmitting || isUploading}
                className="flex-1 min-h-[44px] bg-slate-200/80 hover:bg-slate-200 text-slate-800 font-bold py-2.5 rounded-xl text-xs transition cursor-pointer"
              >
                Fechar
              </button>
              <button
                type="submit"
                disabled={isSubmitting || isUploading}
                className="flex-[2] min-h-[44px] bg-purple-700 hover:bg-purple-800 text-white font-bold py-2.5 rounded-xl text-xs transition shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {isSubmitting
                  ? 'Salvando...'
                  : isUploading
                  ? 'Processando...'
                  : selectedNumbers.length >= stats.minNumbers
                  ? `Salvar Aposta (${selectedNumbers.length} dezenas)`
                  : 'Salvar Aposta'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
