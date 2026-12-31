import { doc, writeBatch, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db, isAIStudioPreview } from './firebase';
import { getBase64Size } from './imageUtils';
import { updatePreviewSandboxGames } from './previewSandbox';

export interface AnalyzedPdfItem {
  id: string;
  fileName: string;
  originalName: string;
  pageNumber: number;
  totalPages: number;
  mimeType: string;
  dataUrl: string;
  byteSize: number;
  error?: string;
  analysis: {
    documentKind: 'prize_receipt' | 'bet_receipt' | 'contest_result' | 'unknown';
    contest: string;
    date: string;
    lotteryType: string;
    games: number[][];
    drawnNumbers: number[];
    hitsCount: number;
    prizeAmount: number;
    summary: string;
  };
}

export interface MatchedGameCandidate {
  gameId: string;
  contestNumber: number | null;
  contestLabel: string;
  numbers: number[];
  score: number;
  reason: string;
}

export interface PdfMatchResult {
  matchedGameIds: string[];
  confidence: 'exact' | 'contest_all' | 'suggested' | 'none';
  matchReason: string;
  candidates: MatchedGameCandidate[];
}

export const extractContestNumFromGame = (g: any): number | null => {
  if (!g) return null;
  if (typeof g.contestNumber === 'number' && g.contestNumber > 0) return g.contestNumber;
  const raw = String(g.contestNumber || g.contest || '');
  const m = raw.match(/\d{3,6}/);
  return m ? Number(m[0]) : null;
};

export const extractNumbersFromGame = (g: any): number[] => {
  if (!g) return [];
  const arr = Array.isArray(g.numbers) ? g.numbers : Array.isArray(g.gameNumbers) ? g.gameNumbers : [];
  return Array.from(
    new Set<number>(arr.map((n: any) => Number(n)).filter((n: number) => !isNaN(n) && n > 0))
  ).sort((a, b) => a - b);
};

export function computeGameHitsForContest(
  game: any,
  drawnNumbersMap: Map<number, number[]>
): number | null {
  const gContest = extractContestNumFromGame(game);
  if (gContest && drawnNumbersMap.has(gContest)) {
    const drawn = drawnNumbersMap.get(gContest)!;
    if (drawn.length > 0) {
      const drawnSet = new Set(drawn);
      const gNums = extractNumbersFromGame(game);
      if (gNums.length > 0) {
        return gNums.filter((n) => drawnSet.has(n)).length;
      }
    }
  }
  if (typeof game?.prizeInfo?.hits === 'number' && game.prizeInfo.hits > 0) {
    return game.prizeInfo.hits;
  }
  if (typeof game?.hits === 'number' && game.hits > 0) {
    return game.hits;
  }
  return null;
}

export function buildDrawnNumbersMap(officialResults: any[] = []): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const res of officialResults) {
    const cNum = Number(String(res?.contest || res?.contestNumber || '').replace(/\D/g, ''));
    const nums = Array.isArray(res?.numbers)
      ? res.numbers.map((n: any) => Number(n)).filter((n: number) => !isNaN(n) && n > 0)
      : [];
    if (cNum > 0 && nums.length > 0) {
      map.set(cNum, nums);
    }
  }
  return map;
}

export function matchAnalyzedPdfToGames(
  item: AnalyzedPdfItem,
  allGames: any[],
  officialResults: any[] = []
): PdfMatchResult {
  const aiContest = Number(String(item.analysis.contest || '').match(/\d{3,6}/)?.[0] || '') || null;
  const aiGames = Array.isArray(item.analysis.games) ? item.analysis.games : [];
  const aiHits = Number(item.analysis.hitsCount) || 0;
  const aiPrize = Number(item.analysis.prizeAmount) || 0;
  const docKind = item.analysis.documentKind;
  const isMegaSena = item.analysis.lotteryType === 'megasena';
  const minWinningHits = isMegaSena ? 4 : 11;

  const drawnMap = buildDrawnNumbersMap(officialResults);
  if (aiContest && Array.isArray(item.analysis.drawnNumbers) && item.analysis.drawnNumbers.length > 0 && !drawnMap.has(aiContest)) {
    drawnMap.set(aiContest, item.analysis.drawnNumbers);
  }

  const exactIds = new Set<string>();
  const suggestedIds = new Set<string>();
  const candidates: MatchedGameCandidate[] = [];

  for (const g of allGames) {
    if (!g?.id) continue;
    const gContest = extractContestNumFromGame(g);
    const gNumbers = extractNumbersFromGame(g);
    const gNumbersKey = gNumbers.join('-');
    const contestMatches = Boolean(aiContest && gContest && aiContest === gContest);

    let bestScore = 0;
    let bestReason = '';

    // 1. Compara cada conjunto de dezenas reconhecido no PDF/comprovante com o volante
    for (const aiNums of aiGames) {
      const sortedAi = [...aiNums].sort((a, b) => a - b);
      const aiKey = sortedAi.join('-');

      if (gNumbersKey && aiKey === gNumbersKey) {
        if (contestMatches) {
          bestScore = Math.max(bestScore, 100);
          bestReason = `Concurso #${gContest} e dezenas 100% idênticas`;
        } else if (!aiContest) {
          bestScore = Math.max(bestScore, 90);
          bestReason = 'Dezenas 100% idênticas (concurso não informado no documento)';
        } else {
          bestScore = Math.max(bestScore, 75);
          bestReason = `Dezenas idênticas (Doc.: #${aiContest} · Sistema: #${gContest || '?'})`;
        }
      } else if (contestMatches && gNumbers.length > 0 && sortedAi.length > 0) {
        const gSet = new Set(gNumbers);
        const overlap = sortedAi.filter((n) => gSet.has(n)).length;
        const minLen = Math.min(gNumbers.length, sortedAi.length);
        if (overlap >= minLen - 1 && overlap >= 5) {
          bestScore = Math.max(bestScore, 72);
          bestReason = `Mesmo concurso #${gContest} (${overlap}/${minLen} dezenas em comum)`;
        }
      }
    }

    // 2. Se for folha de resultado oficial do concurso (sem apostas individuais), vincula aos volantes do concurso
    if (bestScore === 0 && docKind === 'contest_result' && contestMatches) {
      bestScore = 92;
      bestReason = `Resultado oficial do Concurso #${gContest}`;
    } else if (bestScore === 0 && contestMatches) {
      // 3. Print do app Loterias Caixa ("Resultado da aposta" / Teimosinha sem dezenas visíveis):
      // cruza Concurso + Quantidade de Acertos contra o resultado oficial!
      const gHits = computeGameHitsForContest(g, drawnMap);
      if (aiHits > 0 && gHits !== null) {
        if (gHits === aiHits) {
          bestScore = 96;
          bestReason = `Concurso #${gContest} · ${gHits} acertos confirmados${aiPrize > 0 ? ` (R$ ${aiPrize.toFixed(2).replace('.', ',')})` : ''}`;
        } else if (gHits >= minWinningHits) {
          bestScore = 60;
          bestReason = `Concurso #${gContest} · ${gHits} acertos (comprovante indica ${aiHits})`;
        } else {
          bestScore = 20;
          bestReason = `Mesmo Concurso #${gContest} (${gHits} acertos)`;
        }
      } else {
        bestScore = 50;
        bestReason = `Mesmo Concurso #${gContest}`;
      }
    }

    if (bestScore > 0) {
      candidates.push({
        gameId: String(g.id),
        contestNumber: gContest,
        contestLabel: gContest ? `Conc. #${gContest}` : String(g.contest || 'Aposta'),
        numbers: gNumbers,
        score: bestScore,
        reason: bestReason
      });

      if (bestScore >= 90) {
        exactIds.add(String(g.id));
      } else if (bestScore >= 70) {
        suggestedIds.add(String(g.id));
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  if (exactIds.size > 0) {
    // Em prints sem dezenas (app Loterias Caixa), se mais de um volante teve exatamente os mesmos acertos,
    // seleciona apenas 1 automaticamente se for um único comprovante e sinaliza claramente, ou todos se forem poucos.
    const exactCandidates = candidates.filter((c) => exactIds.has(c.gameId));
    if (aiGames.length === 0 && docKind === 'prize_receipt' && exactCandidates.length > 1) {
      return {
        matchedGameIds: [exactCandidates[0].gameId],
        confidence: 'suggested',
        matchReason: `${exactCandidates[0].reason} (${exactCandidates.length} volantes com ${aiHits} acertos — confira o volante)`,
        candidates
      };
    }

    return {
      matchedGameIds: Array.from(exactIds),
      confidence: docKind === 'contest_result' ? 'contest_all' : 'exact',
      matchReason: exactCandidates[0]?.reason || 'Correspondência exata identificada pela IA',
      candidates
    };
  }

  if (suggestedIds.size > 0) {
    const topSuggested = candidates.filter((c) => suggestedIds.has(c.gameId));
    return {
      matchedGameIds: topSuggested.slice(0, 1).map((c) => c.gameId),
      confidence: 'suggested',
      matchReason: topSuggested[0]?.reason || 'Correspondência sugerida pela IA',
      candidates
    };
  }

  // Se só houver 1 jogo no concurso correspondente, auto-seleciona como sugestão
  const contestOnlyCandidates = candidates.filter((c) => c.score >= 50);
  if (contestOnlyCandidates.length === 1) {
    return {
      matchedGameIds: [contestOnlyCandidates[0].gameId],
      confidence: 'suggested',
      matchReason: contestOnlyCandidates[0].reason,
      candidates
    };
  }

  return {
    matchedGameIds: [],
    confidence: 'none',
    matchReason: aiContest
      ? `Concurso #${aiContest} identificado${aiHits > 0 ? ` (${aiHits} acertos)` : ''}, selecione o volante premiado`
      : 'Não foi possível vincular automaticamente — selecione o volante',
    candidates
  };
}

export async function attachResultPdfToGames(
  assignments: Array<{
    game: any;
    dataUrl: string;
    fileName: string;
    mimeType: string;
    summary?: string;
    hitsCount?: number;
    prizeAmount?: number;
  }>
): Promise<{ attachedCount: number; skippedOversize: string[] }> {
  const skippedOversize: string[] = [];
  const validUpdates: Array<{
    gameId: string;
    payload: Record<string, any>;
    localCachePayload: Record<string, any>;
  }> = [];

  for (const entry of assignments) {
    const { game, dataUrl, fileName, mimeType, summary, hitsCount, prizeAmount } = entry;
    if (!game?.id || !dataUrl) continue;

    const existingReceiptBytes = game.receiptURL ? getBase64Size(String(game.receiptURL)) : 0;
    const pdfBytes = getBase64Size(dataUrl);

    // Respeita limite seguro de 1MB por documento no Firestore (~950KB com metadados)
    if (existingReceiptBytes + pdfBytes > 950_000) {
      skippedOversize.push(`${fileName} (Concurso #${extractContestNumFromGame(game) || '?'})`);
      continue;
    }

    const baseFields: Record<string, any> = {
      resultPdfUrl: dataUrl,
      resultPdfName: fileName,
      resultPdfMimeType: mimeType || 'application/pdf',
      resultPdfSummary: summary || '',
      resultPdfHitsCount: hitsCount && hitsCount > 0 ? hitsCount : null,
      resultPdfPrizeAmount: prizeAmount && prizeAmount > 0 ? prizeAmount : null
    };

    if (prizeAmount && prizeAmount > 0 && !(Number(game.customPrize) > 0)) {
      baseFields.customPrize = prizeAmount;
      baseFields.prizeAmount = prizeAmount;
      if (hitsCount && hitsCount > 0) {
        baseFields.hits = hitsCount;
      }
    }

    validUpdates.push({
      gameId: String(game.id),
      payload: {
        ...baseFields,
        resultPdfAttachedAt: serverTimestamp()
      },
      localCachePayload: {
        ...baseFields,
        resultPdfAttachedAt: new Date().toISOString()
      }
    });
  }

  if (validUpdates.length > 0) {
    if (isAIStudioPreview) {
      updatePreviewSandboxGames(
        validUpdates.map((u) => ({ id: u.gameId, patch: u.localCachePayload }))
      );
    } else {
      const BATCH_LIMIT = 400;
      for (let i = 0; i < validUpdates.length; i += BATCH_LIMIT) {
        const slice = validUpdates.slice(i, i + BATCH_LIMIT);
        if (slice.length === 1) {
          await updateDoc(doc(db, 'games', slice[0].gameId), slice[0].payload);
        } else {
          const batch = writeBatch(db);
          slice.forEach((u) => {
            batch.update(doc(db, 'games', u.gameId), u.payload);
          });
          await batch.commit();
        }
      }

      // Atualiza cache local do APK/navegador imediatamente
      try {
        const cached = localStorage.getItem('bolao_cache_games');
        if (cached) {
          const list = JSON.parse(cached);
          if (Array.isArray(list)) {
            const updateMap = new Map(validUpdates.map((u) => [u.gameId, u.localCachePayload]));
            const updatedList = list.map((g: any) =>
              updateMap.has(String(g.id)) ? { ...g, ...updateMap.get(String(g.id)) } : g
            );
            localStorage.setItem('bolao_cache_games', JSON.stringify(updatedList));
          }
        }
      } catch {}
    }
  }

  return {
    attachedCount: validUpdates.length,
    skippedOversize
  };
}

export async function removeResultPdfFromGame(gameId: string): Promise<void> {
  const emptyFields = {
    resultPdfUrl: null,
    resultPdfName: null,
    resultPdfMimeType: null,
    resultPdfSummary: null,
    resultPdfHitsCount: null,
    resultPdfPrizeAmount: null,
    resultPdfAttachedAt: null
  };

  if (isAIStudioPreview) {
    updatePreviewSandboxGames([{ id: String(gameId), patch: emptyFields }]);
    return;
  }

  await updateDoc(doc(db, 'games', gameId), emptyFields);

  try {
    const cached = localStorage.getItem('bolao_cache_games');
    if (cached) {
      const list = JSON.parse(cached);
      if (Array.isArray(list)) {
        const updatedList = list.map((g: any) =>
          g.id === gameId
            ? {
                ...g,
                ...emptyFields
              }
            : g
        );
        localStorage.setItem('bolao_cache_games', JSON.stringify(updatedList));
      }
    }
  } catch {}
}
