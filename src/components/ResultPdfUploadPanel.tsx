import { useState, useMemo } from 'react';
import {
  FileText,
  Upload,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  X,
  Loader2,
  Link2,
  Trash2
} from 'lucide-react';
import { useToast } from './NotificationManager';
import { usePool } from '../lib/PoolContext';
import { useData } from '../lib/DataContext';
import { getApiUrl, safeFetchJson } from '../lib/apiHelper';
import { isQuotaError } from '../lib/firebase';
import {
  ACCEPT_PDF_AND_ANY_IMAGE,
  compressImage,
  inferImageMimeType,
  isAnyImageFile,
  isPdfFile,
  readFileAsDataUrl
} from '../lib/imageUtils';
import {
  AnalyzedPdfItem,
  PdfMatchResult,
  buildDrawnNumbersMap,
  computeGameHitsForContest,
  matchAnalyzedPdfToGames,
  attachResultPdfToGames,
  extractContestNumFromGame,
  extractNumbersFromGame
} from '../lib/pdfReceiptMatcher';

export interface ResultPdfUploadPanelProps {
  games: any[];
  onClose: () => void;
  onAttached?: (count: number) => void;
  embedded?: boolean;
}

interface AnalyzedEntry {
  item: AnalyzedPdfItem;
  match: PdfMatchResult;
}

export default function ResultPdfUploadPanel({
  games,
  onClose,
  onAttached,
  embedded = false
}: ResultPdfUploadPanelProps) {
  const { addToast } = useToast();
  const { activePool, setIsQuotaExceeded } = usePool();
  const { lotofacilResults, megasenaResults } = useData();

  const lotteryType: 'lotofacil' | 'megasena' =
    activePool?.lotteryType === 'megasena' ? 'megasena' : 'lotofacil';

  const baseOfficialResults = lotteryType === 'megasena' ? megasenaResults : lotofacilResults;
  const [fetchedResults, setFetchedResults] = useState<any[]>([]);
  const allOfficialResults = useMemo(
    () => [...baseOfficialResults, ...fetchedResults],
    [baseOfficialResults, fetchedResults]
  );
  const drawnMap = useMemo(() => buildDrawnNumbersMap(allOfficialResults), [allOfficialResults]);

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [entries, setEntries] = useState<AnalyzedEntry[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<Record<string, string[]>>({});
  const [includedItems, setIncludedItems] = useState<Record<string, boolean>>({});

  // Lista ordenada de volantes para seleção manual/ajuste
  const sortedGames = useMemo(() => {
    return [...games].sort((a, b) => {
      const ca = extractContestNumFromGame(a) || 0;
      const cb = extractContestNumFromGame(b) || 0;
      if (cb !== ca) return cb - ca;
      return String(a.id).localeCompare(String(b.id));
    });
  }, [games]);

  const gamesById = useMemo(() => {
    const map = new Map<string, any>();
    games.forEach((g) => {
      if (g?.id) map.set(String(g.id), g);
    });
    return map;
  }, [games]);

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const validFiles = selectedFiles.filter((f) => isPdfFile(f) || isAnyImageFile(f));
    const skippedCount = selectedFiles.length - validFiles.length;
    if (skippedCount > 0) {
      addToast(`${skippedCount} arquivo(s) ignorado(s). Envie PDF ou imagens/fotos.`, 'warning');
    }
    if (validFiles.length === 0) return;

    setIsAnalyzing(true);
    setAnalyzeError(null);

    try {
      const preparedFiles = await Promise.all(
        validFiles.map(async (f) => {
          if (isPdfFile(f)) {
            return {
              name: f.name,
              mimeType: 'application/pdf',
              base64: await readFileAsDataUrl(f)
            };
          }

          // Comprime todas as imagens para garantir upload rápido e sem erros de payload
          try {
            const compressed = await compressImage(f, 1600, 0.8);
            return {
              name: f.name,
              mimeType: 'image/jpeg',
              base64: compressed
            };
          } catch {
            return {
              name: f.name,
              mimeType: inferImageMimeType(f),
              base64: await readFileAsDataUrl(f)
            };
          }
        })
      );

      const apiUrl = getApiUrl('/api/lotofacil/analyze-result-pdfs');
      const res = await safeFetchJson<{ success: boolean; items?: AnalyzedPdfItem[]; message?: string }>(
        apiUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files: preparedFiles,
            lotteryType
          })
        },
        95000
      );

      if (!res.success || !res.data?.success || !Array.isArray(res.data.items)) {
        let msg = res.data?.message || res.message || 'Não foi possível analisar os arquivos com IA.';
        if (msg.includes('Failed to fetch') || msg.includes('network') || msg.includes('timeout')) {
          msg = 'Erro de conexão ou tempo limite esgotado. Tente enviar uma imagem menor ou um arquivo por vez.';
        }
        setAnalyzeError(msg);
        addToast(msg, 'error');
        return;
      }

      // Para prints sem dezenas (ex: tela de premiação do app Loterias Caixa), busca rapidamente
      // o resultado oficial de concursos ainda não carregados para cruzar a quantidade exata de acertos.
      const existingContests = new Set(
        allOfficialResults
          .map((r) => Number(String(r?.contest || r?.contestNumber || '').replace(/\D/g, '')))
          .filter((n) => n > 0)
      );
      const missingContests = Array.from(
        new Set(
          res.data.items
            .map((it) => Number(String(it?.analysis?.contest || '').match(/\d{3,6}/)?.[0] || ''))
            .filter((c) => c > 0 && !existingContests.has(c))
        )
      ).slice(0, 6);

      let mergedResultsForMatch = allOfficialResults;
      if (missingContests.length > 0) {
        const endpoint = lotteryType === 'megasena' ? '/api/megasena/results' : '/api/lotofacil/results';
        const fetched = await Promise.all(
          missingContests.map(async (cNum) => {
            try {
              const r = await safeFetchJson<{ success: boolean; result?: any }>(
                getApiUrl(endpoint),
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ contest: cNum })
                },
                7000
              );
              return r.success && r.data?.success && r.data?.result ? r.data.result : null;
            } catch {
              return null;
            }
          })
        );
        const validFetched = fetched.filter(Boolean);
        if (validFetched.length > 0) {
          setFetchedResults((prev) => [...prev, ...validFetched]);
          mergedResultsForMatch = [...allOfficialResults, ...validFetched];
        }
      }

      const newEntries: AnalyzedEntry[] = res.data.items.map((item) => ({
        item,
        match: matchAnalyzedPdfToGames(item, games, mergedResultsForMatch)
      }));

      setEntries((prev) => [...prev, ...newEntries]);

      setSelectedTargets((prev) => {
        const next = { ...prev };
        newEntries.forEach(({ item, match }) => {
          next[item.id] = match.matchedGameIds;
        });
        return next;
      });

      setIncludedItems((prev) => {
        const next = { ...prev };
        newEntries.forEach(({ item }) => {
          next[item.id] = true;
        });
        return next;
      });

      const autoMatchedCount = newEntries.filter((e) => e.match.matchedGameIds.length > 0).length;
      addToast(
        `IA analisou ${newEntries.length} comprovante(s) e identificou ${autoMatchedCount} correspondência(s) automática(s).`,
        'success'
      );
    } catch (err: any) {
      console.error('[ResultPdfUploadPanel] Erro ao analisar:', err);
      setAnalyzeError(err?.message || 'Erro de comunicação ao processar arquivos.');
      addToast('Erro ao processar arquivos com a IA.', 'error');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleAddTargetGame = (itemId: string, gameId: string) => {
    if (!gameId) return;
    setSelectedTargets((prev) => {
      const current = prev[itemId] || [];
      if (current.includes(gameId)) return prev;
      return { ...prev, [itemId]: [...current, gameId] };
    });
    setIncludedItems((prev) => ({ ...prev, [itemId]: true }));
  };

  const handleRemoveTargetGame = (itemId: string, gameId: string) => {
    setSelectedTargets((prev) => {
      const current = prev[itemId] || [];
      return { ...prev, [itemId]: current.filter((id) => id !== gameId) };
    });
  };

  const handleAssignAllContest = (itemId: string, contestNum: number) => {
    const matchingIds = sortedGames
      .filter((g) => extractContestNumFromGame(g) === contestNum)
      .map((g) => String(g.id));
    if (matchingIds.length === 0) return;
    setSelectedTargets((prev) => ({ ...prev, [itemId]: matchingIds }));
    setIncludedItems((prev) => ({ ...prev, [itemId]: true }));
  };

  const handleRemoveEntry = (itemId: string) => {
    setEntries((prev) => prev.filter((e) => e.item.id !== itemId));
  };

  const totalAssignmentsCount = useMemo(() => {
    return entries.reduce((sum, { item }) => {
      if (!includedItems[item.id]) return sum;
      const targets = selectedTargets[item.id] || [];
      return sum + targets.length;
    }, 0);
  }, [entries, includedItems, selectedTargets]);

  const handleConfirmAttach = async () => {
    const assignments: Array<{
      game: any;
      dataUrl: string;
      fileName: string;
      mimeType: string;
      summary?: string;
      hitsCount?: number;
      prizeAmount?: number;
    }> = [];

    for (const { item } of entries) {
      if (!includedItems[item.id]) continue;
      const targetIds = selectedTargets[item.id] || [];
      for (const gId of targetIds) {
        const game = gamesById.get(gId);
        if (!game) continue;
        assignments.push({
          game,
          dataUrl: item.dataUrl,
          fileName: item.fileName,
          mimeType: item.mimeType,
          summary: item.analysis.summary,
          hitsCount: item.analysis.hitsCount,
          prizeAmount: item.analysis.prizeAmount
        });
      }
    }

    if (assignments.length === 0) {
      addToast('Selecione ao menos um volante de destino para anexar.', 'warning');
      return;
    }

    setIsSaving(true);
    try {
      const { attachedCount, skippedOversize } = await attachResultPdfToGames(assignments);

      if (skippedOversize.length > 0) {
        addToast(
          `${attachedCount} anexado(s). ${skippedOversize.length} excedeu(ram) o limite de 1MB por documento: ${skippedOversize.slice(0, 2).join(', ')}.`,
          'warning'
        );
      } else {
        addToast(`${attachedCount} comprovante(s) anexado(s) ao(s) volante(s) com sucesso!`, 'success');
      }

      if (onAttached) onAttached(attachedCount);
      onClose();
    } catch (err: any) {
      console.error('Erro ao salvar comprovantes nos volantes:', err);
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        addToast('Limite de cota diária atingido no banco de dados.', 'error');
      } else {
        addToast(err?.message || 'Erro ao anexar comprovantes aos volantes.', 'error');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const formatGameOptionLabel = (g: any): string => {
    const c = extractContestNumFromGame(g);
    const nums = extractNumbersFromGame(g);
    const preview = nums.slice(0, 5).map((n) => String(n).padStart(2, '0')).join(' ');
    const gHits = computeGameHitsForContest(g, drawnMap);
    const hitsLabel = gHits !== null ? ` · ${gHits} acertos` : '';
    const hasPdf = g.resultPdfUrl ? ' · [Já tem comprovante]' : '';
    return `${c ? `Conc. #${c}` : g.contest || 'Aposta'}${hitsLabel} · ${preview}${nums.length > 5 ? '...' : ''}${hasPdf}`;
  };

  const docKindLabel = (kind: string) => {
    if (kind === 'prize_receipt') return 'Comprovante de Conferência / Prêmio';
    if (kind === 'bet_receipt') return 'Comprovante de Aposta';
    if (kind === 'contest_result') return 'Resultado Oficial do Concurso';
    return 'Documento Caixa';
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Corpo rolável */}
      <div className={`${embedded ? 'p-4 sm:p-5' : 'p-4 sm:p-5'} overflow-y-auto flex-1 space-y-4`}>
        {embedded && (
          <div className="flex items-start gap-2.5 text-xs text-slate-600 bg-emerald-50/70 border border-emerald-200 rounded-xl px-3.5 py-2.5">
            <Sparkles className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-slate-900">
                Reconhecimento automático de resultados e comprovantes
              </p>
              <p className="text-slate-600 mt-0.5">
                Envie PDFs (únicos ou multipágina) ou fotos/imagens em qualquer formato. A IA lê o concurso e as dezenas e vincula ao volante certo.
              </p>
            </div>
          </div>
        )}

        {/* Área de upload */}
        <label className="block border-2 border-dashed border-slate-300 hover:border-emerald-600 bg-slate-50 hover:bg-emerald-50/40 rounded-xl p-5 text-center transition cursor-pointer">
          {isAnalyzing ? (
            <div className="flex flex-col items-center gap-2 py-2">
              <Loader2 className="w-7 h-7 text-emerald-700 animate-spin" />
              <p className="text-sm font-semibold text-slate-800">
                Lendo arquivos e identificando volantes com a IA...
              </p>
              <p className="text-xs text-slate-500">
                PDFs multipágina são separados automaticamente e fotos são otimizadas para leitura.
              </p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-1.5">
              <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center">
                <Upload className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-slate-900 mt-1">
                {entries.length > 0
                  ? 'Adicionar mais PDFs ou imagens/fotos'
                  : 'Selecionar PDF(s) ou Fotos de Resultado / Comprovantes'}
              </p>
              <p className="text-xs text-slate-500">
                Aceita PDF (único ou até 25 páginas) e qualquer formato de imagem ou foto (JPG, PNG, WEBP, HEIC, AVIF, etc.)
              </p>
            </div>
          )}
          <input
            type="file"
            multiple
            accept={ACCEPT_PDF_AND_ANY_IMAGE}
            onChange={handleFilesSelected}
            disabled={isAnalyzing || isSaving}
            className="hidden"
          />
        </label>

        {games.length === 0 && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
            <span>
              Ainda não há volantes cadastrados neste bolão para vincular. Você pode cadastrar a aposta na aba{' '}
              <strong>Nova Aposta / Bilhete</strong> primeiro.
            </span>
          </div>
        )}

        {analyzeError && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
            <span>{analyzeError}</span>
          </div>
        )}

        {/* Lista de comprovantes reconhecidos pela IA */}
        {entries.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                Comprovantes Reconhecidos ({entries.length})
              </h4>
              <span className="text-xs text-slate-500 tabular-nums">
                {totalAssignmentsCount} vínculo(s) selecionado(s)
              </span>
            </div>

            <div className="space-y-3">
              {entries.map(({ item, match }) => {
                const targets = selectedTargets[item.id] || [];
                const isIncluded = Boolean(includedItems[item.id]);
                const aiContestNum = Number(item.analysis.contest) || null;
                const contestGamesCount = aiContestNum
                  ? sortedGames.filter((g) => extractContestNumFromGame(g) === aiContestNum).length
                  : 0;

                return (
                  <div
                    key={item.id}
                    className={`border rounded-xl p-3.5 transition ${
                      isIncluded && targets.length > 0
                        ? 'bg-white border-emerald-300'
                        : 'bg-slate-50/70 border-slate-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <input
                            type="checkbox"
                            checked={isIncluded}
                            onChange={(e) =>
                              setIncludedItems((prev) => ({ ...prev, [item.id]: e.target.checked }))
                            }
                            className="w-4 h-4 rounded accent-emerald-700 cursor-pointer"
                          />
                          <FileText className="w-4 h-4 text-slate-700 shrink-0" />
                          <span className="text-sm font-bold text-slate-900 truncate">
                            {item.fileName}
                          </span>
                          {item.totalPages > 1 && (
                            <span className="text-xs text-slate-500 tabular-nums">
                              · Pág. {item.pageNumber}/{item.totalPages}
                            </span>
                          )}
                        </div>

                        <p className="text-xs text-slate-600 mt-1">
                          {docKindLabel(item.analysis.documentKind)}
                          {aiContestNum ? ` · Concurso #${aiContestNum}` : ''}
                          {item.analysis.date ? ` · ${item.analysis.date}` : ''}
                          {item.analysis.hitsCount > 0 ? ` · ${item.analysis.hitsCount} acertos` : ''}
                          {item.analysis.prizeAmount > 0
                            ? ` · R$ ${item.analysis.prizeAmount.toFixed(2)}`
                            : ''}
                        </p>

                        {item.analysis.summary && (
                          <p className="text-xs text-slate-500 mt-0.5">{item.analysis.summary}</p>
                        )}

                        {item.analysis.games.length > 0 && (
                          <div className="mt-2 space-y-1">
                            {item.analysis.games.slice(0, 3).map((gNums, gIdx) => (
                              <div key={gIdx} className="text-[11px] text-slate-700 font-mono tabular-nums">
                                Jogo {gIdx + 1}: {gNums.map((n) => String(n).padStart(2, '0')).join(' ')}
                              </div>
                            ))}
                            {item.analysis.games.length > 3 && (
                              <p className="text-[11px] text-slate-500">
                                + {item.analysis.games.length - 3} jogo(s) extraído(s) nesta página
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => handleRemoveEntry(item.id)}
                        title="Remover da lista"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Status da correspondência + seleção de volante(s) */}
                    <div className="mt-3 pt-3 border-t border-slate-100 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 text-xs">
                          {match.confidence === 'exact' || match.confidence === 'contest_all' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : match.confidence === 'suggested' ? (
                            <Link2 className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          )}
                          <span
                            className={
                              targets.length > 0
                                ? 'font-semibold text-emerald-800'
                                : 'font-medium text-amber-800'
                            }
                          >
                            {match.matchReason}
                          </span>
                        </div>

                        {aiContestNum && contestGamesCount > 1 && (
                          <button
                            type="button"
                            onClick={() => handleAssignAllContest(item.id, aiContestNum)}
                            className="text-[11px] font-semibold text-slate-700 hover:text-slate-950 underline cursor-pointer"
                          >
                            Vincular a todos os {contestGamesCount} volantes do #{aiContestNum}
                          </button>
                        )}
                      </div>

                      {/* Volantes selecionados */}
                      {targets.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {targets.map((gId) => {
                            const g = gamesById.get(gId);
                            if (!g) return null;
                            return (
                              <span
                                key={gId}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900 font-medium"
                              >
                                <span className="truncate max-w-[240px]">
                                  {formatGameOptionLabel(g)}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveTargetGame(item.id, gId)}
                                  className="text-emerald-700 hover:text-red-600 cursor-pointer"
                                  title="Remover vínculo"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {/* Seletor manual para ajustar ou adicionar volante */}
                      <select
                        value=""
                        onChange={(e) => handleAddTargetGame(item.id, e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-600 cursor-pointer"
                      >
                        <option value="">
                          {targets.length > 0
                            ? '+ Adicionar outro volante de destino...'
                            : 'Selecionar volante manualmente...'}
                        </option>
                        {sortedGames.map((g) => (
                          <option key={g.id} value={String(g.id)}>
                            {formatGameOptionLabel(g)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-2.5 shrink-0">
        <p className="text-xs text-slate-500">
          Cada comprovante é salvo diretamente no volante correspondente para consulta rápida.
        </p>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-200/70 rounded-xl transition cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleConfirmAttach}
            disabled={isSaving || isAnalyzing || totalAssignmentsCount === 0}
            className="flex-1 sm:flex-initial min-h-[44px] px-5 py-2 bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 disabled:text-slate-500 text-white text-xs sm:text-sm font-semibold rounded-xl transition flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
          >
            {isSaving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Anexando...</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4" />
                <span>Anexar aos Volantes ({totalAssignmentsCount})</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
