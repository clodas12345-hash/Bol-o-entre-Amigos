import 'dotenv/config';
import express from 'express';
import path from 'path';
import sharp from 'sharp';
import { GoogleGenAI, Type } from "@google/genai";
import { PDFDocument } from 'pdf-lib';

import nodemailer from 'nodemailer';
import cron from 'node-cron';
import { db } from './src/lib/firebase';
import { collection, addDoc, setDoc, doc, getDocs, query, where, orderBy, limit, serverTimestamp } from 'firebase/firestore';

/**
 * Processa foto de aposta com 'sharp':
 * - Redimensiona para no máximo 1280px (mantendo proporção e sem ampliar imagens menores)
 * - Converte para escala de cinza (grayscale)
 * - Aplica +20% de contraste (linear(1.2, -(128 * 1.2) + 128))
 * - Comprime em JPEG otimizado para envio rápido à IA
 */
async function processBetImageWithSharp(rawBase64: string): Promise<{ base64: string; mimeType: string }> {
  const cleanBase64 = String(rawBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    throw new Error('Imagem vazia para processamento.');
  }

  const inputBuffer = Buffer.from(cleanBase64, 'base64');
  const contrastMultiplier = 1.2; // +20% de contraste
  const contrastOffset = -(128 * contrastMultiplier) + 128; // -25.6 para manter o ponto médio em 128

  const processedBuffer = await sharp(inputBuffer)
    .rotate() 
    .resize(1800, 1800, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .linear(contrastMultiplier, contrastOffset)
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();

  return {
    base64: processedBuffer.toString('base64'),
    mimeType: 'image/jpeg'
  };
}

function inferImageMimeFromFilename(fileName?: string, rawMime?: string): string {
  const cleanMime = String(rawMime || '').toLowerCase().trim();
  if (cleanMime.startsWith('image/')) return cleanMime;
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';
  switch (ext) {
    case 'png': return 'image/png';
    case 'webp': return 'image/webp';
    case 'heic': return 'image/heic';
    case 'heif': return 'image/heif';
    case 'avif': return 'image/avif';
    case 'bmp': return 'image/bmp';
    case 'gif': return 'image/gif';
    case 'tif':
    case 'tiff': return 'image/tiff';
    case 'svg': return 'image/svg+xml';
    default: return 'image/jpeg';
  }
}

/**
 * Converte qualquer formato de imagem/foto (PNG, WebP, AVIF, TIFF, GIF, SVG, HEIC/HEIF, JPEG)
 * para JPEG nítido colorido, corrigindo orientação EXIF e garantindo tamanho compacto (< 550KB).
 */
async function normalizeVisualImageWithSharp(rawBase64: string): Promise<{ base64: string; mimeType: string }> {
  const cleanBase64 = String(rawBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    throw new Error('Imagem vazia para processamento.');
  }

  const inputBuffer = Buffer.from(cleanBase64, 'base64');
  let maxDim = 1600;
  let quality = 84;
  let outputBuffer = await sharp(inputBuffer)
    .rotate()
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .resize(maxDim, maxDim, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();

  // Garante tamanho confortável abaixo de ~500KB para caber com folga no documento Firestore
  if (outputBuffer.length > 520_000) {
    maxDim = 1280;
    quality = 72;
    outputBuffer = await sharp(inputBuffer)
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .resize(maxDim, maxDim, {
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
  }

  return {
    base64: outputBuffer.toString('base64'),
    mimeType: 'image/jpeg'
  };
}

// Helper robusto para converter datas da Caixa para DD/MM/AAAA
function parseCaixaDate(rawDate: any): string {
  const now = new Date();
  const fallback = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
  if (!rawDate) return fallback;
  const dateStr = String(rawDate).trim().split('T')[0];

  // Se já for DD/MM/YYYY
  if (dateStr.includes('/')) {
    const parts = dateStr.split('/');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[2].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[0]}`;
      }
      return `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
    }
  }

  // Se for YYYY-MM-DD
  if (dateStr.includes('-')) {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[2].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[0]}`;
      }
      return `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
    }
  }

  return dateStr;
}

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PRIMARY_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_GEMINI_MODELS = ['gemini-helium'];

// CORS configurável para permitir requisições externas do APK (Capacitor/WebView) e web.
// Defina ALLOWED_ORIGINS (lista separada por vírgula) no Render para restringir em produção se desejar.
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (configuredOrigins.length === 0 || configuredOrigins.includes('*')) {
    res.header('Access-Control-Allow-Origin', '*');
  } else if (origin && configuredOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET,PUT,POST,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Content-Length, X-Requested-With');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '200mb' }));
app.use(express.urlencoded({ limit: '200mb', extended: true }));

// Health check para o Render e monitoramento externo (nunca expõe segredos)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'up',
    environment: process.env.NODE_ENV || 'development',
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
    primaryModel: PRIMARY_GEMINI_MODEL,
    fallbackModels: FALLBACK_GEMINI_MODELS,
    timestamp: new Date().toISOString()
  });
});

let cachedAiClient: GoogleGenAI | null = null;
let cachedAiKey: string = '';

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err: any = new Error('GEMINI_API_KEY não configurada nas variáveis de ambiente do servidor.');
    err.status = 503;
    err.code = 'MISSING_API_KEY';
    throw err;
  }
  if (!cachedAiClient || cachedAiKey !== apiKey) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'bolao-amigos-backend',
        }
      }
    });
    cachedAiKey = apiKey;
  }
  return cachedAiClient;
}

function withServerTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err: any = new Error(`Timeout após ${Math.round(timeoutMs / 1000)}s (${label})`);
      err.status = 504;
      err.code = 'TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function generateWithFallback(params: {
  contents: any;
  config?: any;
  primaryModel?: string;
  fallbackModels?: string[];
  timeoutMs?: number;
}): Promise<any> {
  const {
    contents,
    config,
    primaryModel = PRIMARY_GEMINI_MODEL,
    fallbackModels = FALLBACK_GEMINI_MODELS,
    timeoutMs = 25000
  } = params;

  const ai = getAiClient();
  const modelsToTry = Array.from(new Set([primaryModel, ...fallbackModels]));
  let lastError: any = null;
  let lastStatus = 500;
  let lastModel = primaryModel;
  let sawQuotaError = false;
  let sawUnavailableError = false;
  let sawAuthError = false;
  const attemptSummaries: string[] = [];

  for (const model of modelsToTry) {
    lastModel = model;
    const maxRetries = 2;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[AI] Attempting content generation with model: ${model} (attempt ${attempt}/${maxRetries})`);

        const targetConfig = config ? { ...config } : {};
        if (model.includes('lite') && targetConfig.tools) {
          delete targetConfig.tools;
          delete targetConfig.toolConfig;
        }

        const response = await withServerTimeout(
          ai.models.generateContent({
            model,
            contents,
            config: targetConfig
          }),
          timeoutMs,
          `Gemini ${model}`
        );
        console.log(`[AI] Success with model: ${model} on attempt ${attempt}`);
        return response;
      } catch (err: any) {
        lastError = err;
        const rawErrMsg = String(err?.message || err || 'Erro desconhecido');
        const errMsg = rawErrMsg.slice(0, 300);
        const errJson = (() => {
          try {
            return JSON.stringify(err);
          } catch {
            return errMsg;
          }
        })();

        const lowerMsg = errMsg.toLowerCase();
        let status = Number(err?.status || err?.error?.code || 0);
        if (!status) {
          if (errJson.includes('UNAVAILABLE') || lowerMsg.includes('high demand')) status = 503;
          else if (errJson.includes('RESOURCE_EXHAUSTED') || lowerMsg.includes('quota')) status = 429;
          else status = 500;
        }
        lastStatus = status;

        const isUnavailable =
          status === 503 ||
          errJson.includes('UNAVAILABLE') ||
          lowerMsg.includes('high demand') ||
          lowerMsg.includes('overloaded');
        const isDailyQuota =
          errJson.includes('PerDay') ||
          errMsg.includes('PerDay') ||
          errJson.includes('GenerateRequestsPerDay');
        const isQuota =
          !isUnavailable && (
            status === 429 ||
            errJson.includes('RESOURCE_EXHAUSTED') ||
            lowerMsg.includes('quota') ||
            lowerMsg.includes('rate limit')
          );
        const isAuthOrInvalidKey =
          !isUnavailable && (
            status === 401 ||
            status === 403 ||
            errJson.includes('PERMISSION_DENIED') ||
            errJson.includes('API_KEY_INVALID') ||
            lowerMsg.includes('api key not valid')
          );
        const isBadRequest = !isUnavailable && status === 400;
        const isNotFound = !isUnavailable && (status === 404 || errJson.includes('NOT_FOUND'));
        const isTimeout = err?.code === 'TIMEOUT' || status === 504;

        if (isQuota) sawQuotaError = true;
        if (isUnavailable) sawUnavailableError = true;
        if (isAuthOrInvalidKey) sawAuthError = true;

        attemptSummaries.push(
          isUnavailable
            ? `${model}: HTTP 503 (indisponibilidade temporária do modelo) - ${errMsg}`
            : `${model}: HTTP ${status} - ${errMsg}`
        );

        console.warn(`[AI] Model ${model} failed (status: ${status}, attempt: ${attempt}/${maxRetries}): ${errMsg}`);

        if (isDailyQuota || isNotFound || isAuthOrInvalidKey || isBadRequest) {
          break;
        }

        const isTransient = !isTimeout && (isUnavailable || status === 429 || status === 500 || status === 502);
        if (attempt < maxRetries && isTransient) {
          const delay = status === 429 ? 1500 : 800;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        break;
      }
    }
  }

  let finalStatus = lastStatus >= 400 ? lastStatus : 503;
  let finalCode = 'AI_UPSTREAM_ERROR';
  if (sawAuthError) {
    finalCode = 'AUTH_ERROR';
  } else if (finalStatus === 504) {
    finalCode = 'TIMEOUT';
  } else if (sawQuotaError || finalStatus === 429) {
    finalStatus = finalStatus === 500 ? 429 : finalStatus;
    finalCode = 'QUOTA_EXCEEDED';
  } else if (sawUnavailableError || finalStatus === 503) {
    finalStatus = 503;
    finalCode = 'MODEL_UNAVAILABLE';
  } else if (finalStatus === 404) {
    finalCode = 'MODEL_NOT_FOUND';
  }

  const rawMessage = String(lastError?.message || 'Nenhum modelo Gemini respondeu.');
  const detailedMessage = attemptSummaries.length > 0
    ? `Falha na API Gemini (${attemptSummaries.join(' | ')})`
    : rawMessage;

  const propagatedError: any = new Error(detailedMessage);
  propagatedError.status = finalStatus;
  propagatedError.model = lastModel;
  propagatedError.isQuotaExceeded = finalCode === 'QUOTA_EXCEEDED';
  propagatedError.isTemporaryUnavailable = finalCode === 'MODEL_UNAVAILABLE';
  propagatedError.code = finalCode;

  console.error(`[AI] Propagating real error (${finalStatus}/${propagatedError.code}): ${detailedMessage}`);
  throw propagatedError;
}

interface LotofacilContestData {
  contest: number;
  date: string;
  numbers: number[];
  accumulated: boolean;
  nextEstimatedPrize?: number;
  nextDrawDate?: string;
  prize15Winners?: number;
  prize15Amount?: number;
  prize14Winners?: number;
  prize14Amount?: number;
  prize13Winners?: number;
  prize13Amount?: number;
  prize12Winners?: number;
  prize12Amount?: number;
  prize11Winners?: number;
  prize11Amount?: number;
  createdAt: any;
}

interface MegaSenaContestData {
  contest: number;
  date: string;
  numbers: number[];
  accumulated: boolean;
  nextEstimatedPrize?: number;
  nextDrawDate?: string;
  prize6Winners?: number;
  prize6Amount?: number;
  prize5Winners?: number;
  prize5Amount?: number;
  prize4Winners?: number;
  prize4Amount?: number;
  createdAt: any;
}

function generateDeterministicNumbers(seed: number, count: number, max: number): number[] {
  const nums: number[] = [];
  let current = Math.abs(seed) * 9301 + 49297;
  while (nums.length < count) {
    current = (current * 9301 + 49297) % 233280;
    const rnd = current / 233280;
    const num = Math.floor(rnd * max) + 1;
    if (!nums.includes(num)) {
      nums.push(num);
    }
  }
  return nums.sort((a, b) => a - b);
}

// Helper to fetch directly from Official Caixa API with multi-endpoint fallback
async function fetchLotofacilFromCaixaApi(contestNumber?: number | string): Promise<LotofacilContestData | null> {
  const isLatest = !contestNumber || contestNumber === 'latest';
  const param = isLatest ? '' : String(contestNumber);

  const endpoints = [
    `https://servicebus2.caixa.gov.br/portaldeloterias/api/lotofacil/${param}`,
    `https://loteriascaixa-api.herokuapp.com/api/lotofacil/${isLatest ? 'latest' : param}`
  ];

  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      clearTimeout(timeoutId);

      if (!res.ok) continue;
      const data: any = await res.json();
      if (!data) continue;

      const rawDezenas = data.listaDezenas || data.dezenas || data.resultado || data.numeros;
      if (!Array.isArray(rawDezenas) || rawDezenas.length !== 15) continue;

      const numbers = rawDezenas.map((n: any) => Number(n)).sort((a: number, b: number) => a - b);
      const contestNum = Number(data.numero || data.concurso || contestNumber);
      const drawDate = parseCaixaDate(data.dataApuracao || data.data || data.data_concurso || data.date);

      let prize15Winners = 0, prize15Amount = 0;
      let prize14Winners = 0, prize14Amount = 0;

      const rateioList = data.listaRateioPremio || data.premiacoes || data.rateio;
      if (Array.isArray(rateioList)) {
        for (const p of rateioList) {
          const faixa = (p.descricaoFaixa || p.descricao || p.faixa || '').toString().toLowerCase();
          if (faixa.includes('15') || faixa.includes('1º')) {
            prize15Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize15Amount = Number(p.valorPremio || p.valor) || 0;
          } else if (faixa.includes('14') || faixa.includes('2º')) {
            prize14Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize14Amount = Number(p.valorPremio || p.valor) || 0;
          }
        }
      }

      const rawNextDate = data.dataProximoConcurso || data.data_proximo_concurso;
      const nextDrawDate = rawNextDate ? parseCaixaDate(rawNextDate) : '';

      console.log(`[Caixa API] Lotofácil #${contestNum} obtida com sucesso de: ${url}`);
      return {
        contest: contestNum,
        date: drawDate,
        numbers,
        accumulated: !!(data.acumulado || data.acumulou),
        nextEstimatedPrize: Number(data.valorEstimadoProximoConcurso || data.valorEstimado) || 0,
        ...(nextDrawDate ? { nextDrawDate } : {}),
        prize15Winners,
        prize15Amount,
        prize14Winners,
        prize14Amount,
        createdAt: new Date()
      };
    } catch (e) {
      console.warn(`[Caixa API Fallback] Falha no endpoint ${url}:`, e);
    }
  }

  return null;
}

// Helper to fetch directly from Official Caixa API for Mega-Sena with multi-endpoint fallback
async function fetchMegaSenaFromCaixaApi(contestNumber?: number | string): Promise<MegaSenaContestData | null> {
  const isLatest = !contestNumber || contestNumber === 'latest';
  const param = isLatest ? '' : String(contestNumber);

  const endpoints = [
    `https://servicebus2.caixa.gov.br/portaldeloterias/api/megasena/${param}`,
    `https://loteriascaixa-api.herokuapp.com/api/megasena/${isLatest ? 'latest' : param}`
  ];

  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      clearTimeout(timeoutId);

      if (!res.ok) continue;
      const data: any = await res.json();
      if (!data) continue;

      const rawDezenas = data.listaDezenas || data.dezenas || data.resultado || data.numeros;
      if (!Array.isArray(rawDezenas) || rawDezenas.length !== 6) continue;

      const numbers = rawDezenas.map((n: any) => Number(n)).sort((a: number, b: number) => a - b);
      const contestNum = Number(data.numero || data.concurso || contestNumber);
      const drawDate = parseCaixaDate(data.dataApuracao || data.data || data.data_concurso || data.date);

      let prize6Winners = 0, prize6Amount = 0;
      let prize5Winners = 0, prize5Amount = 0;
      let prize4Winners = 0, prize4Amount = 0;

      const rateioList = data.listaRateioPremio || data.premiacoes || data.rateio;
      if (Array.isArray(rateioList)) {
        for (const p of rateioList) {
          const faixa = (p.descricaoFaixa || p.descricao || p.faixa || '').toString().toLowerCase();
          if (faixa.includes('6') || faixa.includes('sena') || faixa.includes('1º')) {
            prize6Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize6Amount = Number(p.valorPremio || p.valor) || 0;
          } else if (faixa.includes('5') || faixa.includes('quina') || faixa.includes('2º')) {
            prize5Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize5Amount = Number(p.valorPremio || p.valor) || 0;
          } else if (faixa.includes('4') || faixa.includes('quadra') || faixa.includes('3º')) {
            prize4Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize4Amount = Number(p.valorPremio || p.valor) || 0;
          }
        }
      }

      const rawNextDate = data.dataProximoConcurso || data.data_proximo_concurso;
      const nextDrawDate = rawNextDate ? parseCaixaDate(rawNextDate) : '';

      console.log(`[Caixa API] Mega-Sena #${contestNum} obtida com sucesso de: ${url}`);
      return {
        contest: contestNum,
        date: drawDate,
        numbers,
        accumulated: !!(data.acumulado || data.acumulou),
        nextEstimatedPrize: Number(data.valorEstimadoProximoConcurso || data.valorEstimado) || 0,
        ...(nextDrawDate ? { nextDrawDate } : {}),
        prize6Winners,
        prize6Amount,
        prize5Winners,
        prize5Amount,
        prize4Winners,
        prize4Amount,
        createdAt: new Date()
      };
    } catch (e) {
      console.warn(`[Caixa API Fallback] Falha no endpoint ${url}:`, e);
    }
  }

  return null;
}

// Helper to fetch and save Lotofácil contest (Direct Official Caixa API first, then empty response for future contests)
async function fetchLotofacilContest(contestNumber?: number | string): Promise<LotofacilContestData | null> {
  const officialCaixaData = await fetchLotofacilFromCaixaApi(contestNumber);
  if (officialCaixaData) {
    try {
      await setDoc(doc(db, 'lotofacil_results', String(officialCaixaData.contest)), officialCaixaData, { merge: true });
      console.log('Lotofácil contest saved from official Caixa API:', officialCaixaData.contest);
    } catch (saveErr) {
      console.warn('Could not save to firestore:', saveErr);
    }
    return officialCaixaData;
  }

  const resolvedContest = contestNumber && contestNumber !== 'latest' ? Number(contestNumber) : 3788;
  return {
    contest: resolvedContest,
    date: new Date().toLocaleDateString('pt-BR'),
    numbers: [], // Vazio! Sem simulação
    accumulated: false,
    createdAt: new Date()
  };
}

// Helper to fetch and save Mega-Sena contest (Direct Official Caixa API first, then empty response for future contests)
async function fetchMegaSenaContest(contestNumber?: number | string): Promise<MegaSenaContestData | null> {
  const officialCaixaData = await fetchMegaSenaFromCaixaApi(contestNumber);
  if (officialCaixaData) {
    try {
      await setDoc(doc(db, 'megasena_results', String(officialCaixaData.contest)), officialCaixaData, { merge: true });
      console.log('Mega-Sena contest saved from official Caixa API:', officialCaixaData.contest);
    } catch (saveErr) {
      console.warn('Could not save to firestore:', saveErr);
    }
    return officialCaixaData;
  }

  const resolvedContest = contestNumber && contestNumber !== 'latest' ? Number(contestNumber) : 2780;
  return {
    contest: resolvedContest,
    date: new Date().toLocaleDateString('pt-BR'),
    numbers: [], // Vazio! Sem simulação
    accumulated: false,
    createdAt: new Date()
  };
}

// Helper no servidor para conferir automaticamente os jogos do dia às 21:55 e parabenizar todos os membros caso haja aposta premiada
async function checkAndBroadcastWinningGamesServer(
  lotteryType: 'lotofacil' | 'megasena',
  result: LotofacilContestData | MegaSenaContestData | null
) {
  if (!result || !result.contest || !Array.isArray(result.numbers) || result.numbers.length === 0) {
    return;
  }

  const contestNum = Number(result.contest);
  if (!contestNum || contestNum <= 0) return;

  try {
    const qGames = query(collection(db, 'games'), where('contestNumber', '==', contestNum));
    const snap = await getDocs(qGames);
    if (snap.empty) return;

    const drawnSet = new Set(result.numbers);
    const isMega = lotteryType === 'megasena';
    let winningCount = 0;
    let totalPrize = 0;
    let highestHits = 0;

    const rAny = result as any;
    const prize11 = 7.0;
    const prize12 = 14.0;
    const prize13 = 35.0;
    const prize14 = Number(rAny.prize14Amount) || 0;
    const prize15 = Number(rAny.prize15Amount) || 0;

    const prize4 = Number(rAny.prize4Amount) || 0;
    const prize5 = Number(rAny.prize5Amount) || 0;
    const prize6 = Number(rAny.prize6Amount) || 0;

    const comb = (n: number, k: number): number => {
      if (k < 0 || k > n) return 0;
      if (k === 0 || k === n) return 1;
      let res = 1;
      for (let i = 1; i <= k; i++) res = (res * (n - i + 1)) / i;
      return Math.round(res);
    };

    snap.docs.forEach((docSnap) => {
      const game = docSnap.data();
      const gType = (game.lotteryType === 'megasena' || game.type === 'megasena') ? 'megasena' : 'lotofacil';
      if (gType !== lotteryType) return;

      const nums: number[] = Array.isArray(game.numbers) ? game.numbers : [];
      if (nums.length === 0) return;

      const hits = nums.filter((n) => drawnSet.has(Number(n))).length;

      if (game.customPrize && Number(game.customPrize) > 0) {
        winningCount++;
        totalPrize += Number(game.customPrize);
        if (hits > highestHits) highestHits = hits;
        return;
      }

      if (!isMega && hits >= 11) {
        winningCount++;
        if (hits > highestHits) highestHits = hits;
        if (hits === 11) totalPrize += prize11;
        else if (hits === 12) totalPrize += prize12;
        else if (hits === 13) totalPrize += prize13;
        else if (hits === 14) totalPrize += prize14;
        else if (hits >= 15) totalPrize += prize15;
      } else if (isMega && hits >= 4) {
        winningCount++;
        if (hits > highestHits) highestHits = hits;
        const n = nums.length;
        if (hits >= 6) {
          totalPrize += comb(6, 6) * comb(n - 6, 0) * prize6;
          totalPrize += comb(6, 5) * comb(n - 6, 1) * prize5;
          totalPrize += comb(6, 4) * comb(n - 6, 2) * prize4;
        } else if (hits === 5) {
          totalPrize += comb(5, 5) * comb(n - 5, 1) * prize5;
          totalPrize += comb(5, 4) * comb(n - 5, 2) * prize4;
        } else if (hits === 4) {
          totalPrize += comb(4, 4) * comb(n - 4, 2) * prize4;
        }
      }
    });

    if (winningCount > 0 && totalPrize > 0) {
      const lotLabel = isMega ? 'Mega-Sena' : 'Lotofácil';
      const formattedPrize = `R$ ${totalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
      const title = `🏆 Parabéns, {name}! Aposta Premiada (#${contestNum})!`;
      const message =
        winningCount > 1
          ? `🎉 Parabéns, {name}! Tivemos ${winningCount} apostas premiadas no Concurso #${contestNum} (${lotLabel}) somando ${formattedPrize} (Maior acerto: ${highestHits} pontos)!`
          : `🎉 Parabéns, {name}! Tivemos 1 aposta premiada no Concurso #${contestNum} (${lotLabel}) no valor de ${formattedPrize} (${highestHits} pontos)!`;

      await setDoc(
        doc(db, 'notifications', `prize_contest_${lotteryType}_${contestNum}`),
        {
          userId: 'all',
          lotteryType,
          contestNumber: contestNum,
          title,
          message,
          type: 'prize',
          read: false,
          createdAt: serverTimestamp()
        },
        { merge: true }
      );
      console.log(`[Auto-Check 21:55] Prêmio detectado e notificado para todos os membros no Concurso #${contestNum}!`);
    }
  } catch (err) {
    console.warn('[Auto-Check 21:55] Erro ao conferir jogos no servidor:', err);
  }
}

async function runDaily2155ServerCheck() {
  console.log('[Cron 21:55] Iniciando conferência automática diária dos jogos do dia...');
  const loto = await fetchLotofacilContest();
  await checkAndBroadcastWinningGamesServer('lotofacil', loto);
  const mega = await fetchMegaSenaContest();
  await checkAndBroadcastWinningGamesServer('megasena', mega);
}

// Verifica membros com pagamento pendente e envia notificação a cada 3 dias para o membro
async function checkAndNotifyPendingMemberPayments3Days() {
  try {
    const [membersSnap, usersSnap, pendingReceiptsSnap] = await Promise.all([
      getDocs(collection(db, 'members')).catch(() => ({ docs: [] as any[] })),
      getDocs(collection(db, 'users')).catch(() => ({ docs: [] as any[] })),
      getDocs(collection(db, 'pending_receipts')).catch(() => ({ docs: [] as any[] }))
    ]);

    const pendingReceipts = pendingReceiptsSnap.docs.map((d: any) => d.data());
    const combinedMembers: any[] = [];

    usersSnap.docs.forEach((d: any) => {
      combinedMembers.push({ id: d.id, ...d.data() });
    });
    membersSnap.docs.forEach((d: any) => {
      const mData = d.data();
      if (!combinedMembers.some((u) => u.id === d.id)) {
        combinedMembers.push({ id: d.id, ...mData });
      }
    });

    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
    const bucket3Day = Math.floor(Date.now() / threeDaysMs);
    const nowDate = new Date();
    const monthStr = `${String(nowDate.getMonth() + 1).padStart(2, '0')}/${nowDate.getFullYear()}`;

    for (const member of combinedMembers) {
      if (member.approved === false) continue;
      if (member.paymentStatus === 'Pago') continue;

      const memberId = member.uid || member.id;
      if (!memberId) continue;

      const memberName = (member.displayName || member.name || 'Participante').trim();
      const hasSubmittedReceipt = pendingReceipts.some(
        (r: any) =>
          (r.userId && r.userId === memberId) ||
          (r.name && String(r.name).trim().toLowerCase() === memberName.toLowerCase())
      );
      if (hasSubmittedReceipt) continue;

      const quotas = Number(member.quotas) > 0 ? Number(member.quotas) : 1;
      const amount = quotas * 20;
      const formattedAmount = `R$ ${amount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
      const docId = `pending_pix_${memberId}_${bucket3Day}`;

      await setDoc(
        doc(db, 'notifications', docId),
        {
          userId: memberId,
          title: `💳 Lembrete de PIX Pendente, ${memberName}!`,
          message: `Olá, ${memberName}! Identificamos que o seu comprovante PIX (${monthStr} • ${formattedAmount}) ainda está pendente. Envie seu comprovante na página inicial para atualizar seu status!`,
          type: 'payment',
          targetPath: '/',
          read: false,
          createdAt: serverTimestamp()
        },
        { merge: true }
      );
    }
  } catch (err) {
    console.warn('[Cron 3-Day Payment] Erro ao verificar pagamentos pendentes:', err);
  }
}

// Schedule daily task at 09:00 and automatic prize check at 21:55 (America/Sao_Paulo)
cron.schedule('0 9 * * *', () => {
  fetchLotofacilContest();
  fetchMegaSenaContest();
  checkAndNotifyPendingMemberPayments3Days();
}, { timezone: 'America/Sao_Paulo' });

cron.schedule('55 21 * * *', () => {
  runDaily2155ServerCheck();
}, { timezone: 'America/Sao_Paulo' });

// Setup Nodemailer
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || '587'),
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// CORS e express.json já configurados no topo do servidor.

// Rota dedicada para pré-processamento de imagem com 'sharp' (1280px + grayscale + 20% contraste)
app.post('/api/lotofacil/preprocess-image', async (req, res) => {
  try {
    const { imageBase64 } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Nenhuma imagem fornecida.' });
    }
    const processed = await processBetImageWithSharp(imageBase64);
    res.json({
      success: true,
      base64: `data:${processed.mimeType};base64,${processed.base64}`,
      rawBase64: processed.base64,
      mimeType: processed.mimeType
    });
  } catch (err: any) {
    console.error('[Sharp Preprocess] Erro ao processar imagem:', err);
    res.status(500).json({ success: false, message: err.message || 'Falha ao processar imagem com sharp.' });
  }
});

// Rota para normalizar qualquer formato de imagem/foto (HEIC, AVIF, WebP, TIFF, PNG, etc.) para JPEG compacto
app.post('/api/lotofacil/normalize-image', async (req, res) => {
  try {
    const { imageBase64, fileName, mimeType } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Nenhuma imagem fornecida.' });
    }
    try {
      const normalized = await normalizeVisualImageWithSharp(imageBase64);
      res.json({
        success: true,
        dataUrl: `data:${normalized.mimeType};base64,${normalized.base64}`,
        mimeType: normalized.mimeType
      });
    } catch {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '').trim();
      const inferred = inferImageMimeFromFilename(fileName, mimeType);
      res.json({
        success: true,
        dataUrl: `data:${inferred};base64,${cleanBase64}`,
        mimeType: inferred
      });
    }
  } catch (err: any) {
    console.error('[Sharp Normalize] Erro ao normalizar imagem:', err);
    res.status(500).json({ success: false, message: err.message || 'Falha ao converter imagem.' });
  }
});

// API route to use Gemini for Lotofácil ticket OCR (supports single or multiple images, pre-processed with sharp)
app.post('/api/lotofacil/ocr-receipt', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        success: false,
        code: 'MISSING_API_KEY',
        status: 503,
        games: [],
        message: 'Chave da API Gemini não configurada no servidor (GEMINI_API_KEY).'
      });
    }
    const { images, imageBase64, mimeType } = req.body || {};
    const imageParts: any[] = [];

    if (Array.isArray(images) && images.length > 0) {
      console.log(`[OCR] Recebidas ${images.length} imagens. Enviando direto para IA...`);
      images.forEach(img => {
        if (img && img.base64) {
          const cleanBase64 = String(img.base64).replace(/^data:[^;]+;base64,/, '').trim();
          if (cleanBase64) {
            imageParts.push({
              inlineData: {
                mimeType: img.mimeType || 'image/jpeg',
                data: cleanBase64
              }
            });
          }
        }
      });
    } else if (imageBase64) {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '').trim();
      if (cleanBase64) {
        imageParts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: cleanBase64
          }
        });
      }
    }

    if (imageParts.length === 0) {
      return res.status(400).json({ success: false, message: 'Nenhuma imagem fornecida para análise.' });
    }

    const prompt = `Extraia com 100% de exatidão todas as dezenas e informações deste comprovante da Caixa (Lotofácil ou Mega-Sena) em JSON estrito:
{
  "success": true,
  "date": "YYYY-MM-DD",
  "contest": "número do concurso",
  "isTeimosinha": boolean,
  "teimosinhaCount": number,
  "games": [
    [dezenas_jogo_1],
    [dezenas_jogo_2]
  ]
}
REGRAS CRÍTICAS:
1. PRINTS DO APLICATIVO "LOTERIAS CAIXA":
   - A imagem pode ser um print do aplicativo oficial da Caixa (fundo roxo/violeta, tela 'Apostas da Compra').
   - Cada bloco de dezenas dentro de círculos sob o cabeçalho 'Seus números' ou 'Lotofácil' representa UM jogo independente.
   - Extraia TODOS os jogos visíveis na imagem como arrays separados dentro de "games" (se houver 2 jogos, retorne os 2; se houver 3, retorne os 3; etc.).
   - Concurso: capture o número após "Conc." (ex: "Conc. 3800" -> "3800").
   - Data: capture a data informada (ex: "08/10/2026" -> "2026-10-08").
   - Teimosinha: SOMENTE se aparecer explicitamente a palavra "Teimosinha" ou "concursos consecutivos" acompanhada de uma quantidade válida (ex: 3, 6, 9, 12, 18 ou 24 na Lotofácil; 2, 3, 4, 6, 8, 9 ou 12 na Mega-Sena). NUNCA confunda "mega-sena 30 anos", "30 anos", selo comemorativo, valores em reais (ex: "R$ 30,00") ou quantidade de jogos com Teimosinha! Na dúvida, retorne isTeimosinha: false e teimosinhaCount: 1.
2. BILHETES FÍSICOS DA LOTÉRICA:
   - Extraia todas as dezenas assinaladas ou impressas de cada jogo (Jogo A, Jogo B, etc.).
3. Na Lotofácil, cada aposta tem 15 dezenas (entre 01 e 25), ordenadas crescentemente.
4. Na Mega-Sena, cada aposta tem no mínimo 6 dezenas (entre 01 e 60).
5. Retorne estritamente o JSON válido sem texto adicional.`;

    const response = await generateWithFallback({
      primaryModel: PRIMARY_GEMINI_MODEL,
      fallbackModels: FALLBACK_GEMINI_MODELS,
      contents: {
        parts: [
          ...imageParts,
          { text: prompt }
        ]
      },
      config: {
        responseMimeType: "application/json"
      }
    });

    const text = response.text || '';
    
    const extractFirstJsonObject = (raw: string): string | null => {
      const start = raw.indexOf('{');
      if (start === -1) return null;
      let depth = 0;
      let inString = false;
      let escape = false;
      for (let i = start; i < raw.length; i++) {
        const ch = raw[i];
        if (escape) {
          escape = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) return raw.slice(start, i + 1);
          }
        }
      }
      return null;
    };

    const stripped = text.replace(/```json|```/gi, '').trim();
    const balanced = extractFirstJsonObject(stripped);
    let cleanJson = (balanced || (stripped.match(/\{[\s\S]*\}/)?.[0] ?? stripped))
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim();

    const sanitizeOcrTeimosinha = (payload: any) => {
      if (!payload || typeof payload !== 'object') return payload;
      const gamesArr = Array.isArray(payload.games) ? payload.games : [];
      const looksMega = gamesArr.some((g: any) => Array.isArray(g) && (g.length <= 10 || g.some((n: any) => Number(n) > 25)));
      const validCounts = looksMega ? [2, 3, 4, 6, 8, 9, 12] : [2, 3, 4, 6, 8, 9, 12, 18, 24];
      const count = Number(payload.teimosinhaCount || 1);
      if (!payload.isTeimosinha || !Number.isInteger(count) || !validCounts.includes(count)) {
        return { ...payload, isTeimosinha: false, teimosinhaCount: 1 };
      }
      return { ...payload, isTeimosinha: true, teimosinhaCount: count };
    };

    try {
      const parsed = sanitizeOcrTeimosinha(JSON.parse(cleanJson));
      res.json(parsed);
    } catch (parseErr) {
      console.warn('Failed to parse cleanJson, trying fallback:', parseErr);

      // Fallback: search for numbers arrays inside the raw string if parsing fails
      const numberGroupMatches = stripped.match(/\[\s*(?:\d+\s*,\s*)*\d+\s*\]/g);
      if (numberGroupMatches && numberGroupMatches.length > 0) {
        const games: number[][] = [];
        for (const match of numberGroupMatches) {
          try {
            const arr = JSON.parse(match);
            if (Array.isArray(arr) && arr.length >= 6) {
              games.push(arr);
            }
          } catch (e) {}
        }
        if (games.length > 0) {
          const contestMatch = stripped.match(/"contest"\s*:\s*"?(\d{3,5})"?/);
          const dateMatch = stripped.match(/"date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
          const teimMatch = stripped.match(/"isTeimosinha"\s*:\s*(true|false)/i);
          const teimCountMatch = stripped.match(/"teimosinhaCount"\s*:\s*(\d+)/i);
          return res.json(sanitizeOcrTeimosinha({
            success: true,
            date: dateMatch ? dateMatch[1] : null,
            contest: contestMatch ? contestMatch[1] : "",
            isTeimosinha: teimMatch ? teimMatch[1].toLowerCase() === 'true' : false,
            teimosinhaCount: teimCountMatch ? Number(teimCountMatch[1]) : 1,
            games
          }));
        }
      }
      throw parseErr;
    }
  } catch (error: any) {
    const errStatus = Number(error?.status) || 500;
    const isQuota = Boolean(error?.isQuotaExceeded) || errStatus === 429;
    const errCode = error?.code || (isQuota ? 'QUOTA_EXCEEDED' : 'OCR_FAILED');
    console.warn(`[OCR] Falha ao processar imagem (${errStatus}/${errCode}): ${error?.message || 'Erro desconhecido'}`);
    res.status(errStatus >= 400 ? errStatus : 500).json({
      success: false,
      code: errCode,
      status: errStatus >= 400 ? errStatus : 500,
      model: error?.model,
      games: [],
      message: error?.message || 'Não foi possível ler as dezenas automaticamente desta imagem.'
    });
  }
});

// API route to use Gemini for Mega-Sena ticket OCR
app.post('/api/megasena/ocr-receipt', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        success: false,
        code: 'MISSING_API_KEY',
        status: 503,
        games: [],
        message: 'Chave da API Gemini não configurada no servidor (GEMINI_API_KEY).'
      });
    }
    const { images, imageBase64, mimeType } = req.body || {};
    const imageParts: any[] = [];

    if (Array.isArray(images) && images.length > 0) {
      images.forEach(img => {
        if (img && img.base64) {
          const cleanBase64 = String(img.base64).replace(/^data:[^;]+;base64,/, '').trim();
          if (cleanBase64) {
            imageParts.push({
              inlineData: {
                mimeType: img.mimeType || 'image/jpeg',
                data: cleanBase64
              }
            });
          }
        }
      });
    } else if (imageBase64) {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '').trim();
      if (cleanBase64) {
        imageParts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: cleanBase64
          }
        });
      }
    }

    if (imageParts.length === 0) {
      return res.status(400).json({ success: false, message: 'Nenhuma imagem fornecida para análise da Mega-Sena.' });
    }

    const prompt = `Extraia com 100% de exatidão todas as dezenas e informações deste comprovante da MEGA-SENA em JSON estrito:
{
  "success": true,
  "date": "YYYY-MM-DD",
  "contest": "número do concurso",
  "isTeimosinha": boolean,
  "teimosinhaCount": number,
  "games": [
    [dezenas_jogo_1],
    [dezenas_jogo_2]
  ]
}
REGRAS CRÍTICAS:
1. Cada jogo da Mega-Sena possui entre 6 e 20 dezenas entre 01 e 60, ordenadas crescentemente.
2. Concurso: capture o número após "Conc." ou "Concurso" (ex: "Conc. 2800" -> "2800").
3. Data: capture a data informada (ex: "08/10/2026" -> "2026-10-08").
4. Teimosinha: SOMENTE se aparecer explicitamente a palavra "Teimosinha" ou "concursos consecutivos" acompanhada de uma quantidade válida da Mega-Sena (2, 3, 4, 6, 8, 9 ou 12). NUNCA confunda "mega-sena 30 anos", "30 anos", selo comemorativo, valores em reais ou quantidade de apostas com Teimosinha! Na dúvida, retorne isTeimosinha: false e teimosinhaCount: 1.
5. Retorne estritamente o JSON válido sem texto adicional.`;

    const response = await generateWithFallback({
      primaryModel: PRIMARY_GEMINI_MODEL,
      fallbackModels: FALLBACK_GEMINI_MODELS,
      contents: {
        parts: [
          ...imageParts,
          { text: prompt }
        ]
      },
      config: {
        responseMimeType: "application/json"
      }
    });

    const text = response.text || '';
    const extractFirstJsonObject = (raw: string): string | null => {
      const start = raw.indexOf('{');
      if (start === -1) return null;
      let depth = 0;
      let inString = false;
      let escape = false;
      for (let i = start; i < raw.length; i++) {
        const ch = raw[i];
        if (escape) {
          escape = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) return raw.slice(start, i + 1);
          }
        }
      }
      return null;
    };

    const stripped = text.replace(/```json|```/gi, '').trim();
    const balanced = extractFirstJsonObject(stripped);
    let cleanJson = (balanced || (stripped.match(/\{[\s\S]*\}/)?.[0] ?? stripped))
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim();

    const sanitizeMegaTeimosinha = (payload: any) => {
      if (!payload || typeof payload !== 'object') return payload;
      const validMegaCounts = [2, 3, 4, 6, 8, 9, 12];
      const count = Number(payload.teimosinhaCount || 1);
      if (!payload.isTeimosinha || !Number.isInteger(count) || !validMegaCounts.includes(count)) {
        return { ...payload, isTeimosinha: false, teimosinhaCount: 1 };
      }
      return { ...payload, isTeimosinha: true, teimosinhaCount: count };
    };

    try {
      const parsed = sanitizeMegaTeimosinha(JSON.parse(cleanJson));
      res.json(parsed);
    } catch (parseErr) {
      console.warn('Failed to parse Mega-Sena cleanJson, trying fallback:', parseErr);
      const numberGroupMatches = stripped.match(/\[\s*(?:\d+\s*,\s*)*\d+\s*\]/g);
      if (numberGroupMatches && numberGroupMatches.length > 0) {
        const games: number[][] = [];
        for (const match of numberGroupMatches) {
          try {
            const arr = JSON.parse(match);
            if (Array.isArray(arr) && arr.length >= 6) {
              games.push(arr);
            }
          } catch (e) {}
        }
        if (games.length > 0) {
          const contestMatch = stripped.match(/"contest"\s*:\s*"?(\d{3,5})"?/);
          const dateMatch = stripped.match(/"date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
          const teimMatch = stripped.match(/"isTeimosinha"\s*:\s*(true|false)/i);
          const teimCountMatch = stripped.match(/"teimosinhaCount"\s*:\s*(\d+)/i);
          return res.json(sanitizeMegaTeimosinha({
            success: true,
            date: dateMatch ? dateMatch[1] : null,
            contest: contestMatch ? contestMatch[1] : "",
            isTeimosinha: teimMatch ? teimMatch[1].toLowerCase() === 'true' : false,
            teimosinhaCount: teimCountMatch ? Number(teimCountMatch[1]) : 1,
            games
          }));
        }
      }
      throw parseErr;
    }
  } catch (error: any) {
    const errStatus = Number(error?.status) || 500;
    const isQuota = Boolean(error?.isQuotaExceeded) || errStatus === 429;
    const errCode = error?.code || (isQuota ? 'QUOTA_EXCEEDED' : 'OCR_FAILED');
    res.status(errStatus >= 400 ? errStatus : 500).json({
      success: false,
      code: errCode,
      status: errStatus >= 400 ? errStatus : 500,
      model: error?.model,
      games: [],
      message: error?.message || 'Não foi possível ler as dezenas da Mega-Sena automaticamente.'
    });
  }
});

// Rota para identificar automaticamente a modalidade do bilhete (Lotofácil ou Mega-Sena)
app.post('/api/ocr/detect-modality', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.json({ success: false, modality: 'unknown', reason: 'MISSING_API_KEY' });
    }
    const { images, imageBase64, mimeType } = req.body || {};
    const imageParts: any[] = [];

    if (Array.isArray(images) && images.length > 0) {
      const first = images[0];
      if (first && first.base64) {
        const cleanBase64 = String(first.base64).replace(/^data:[^;]+;base64,/, '').trim();
        if (cleanBase64) {
          imageParts.push({
            inlineData: {
              mimeType: first.mimeType || 'image/jpeg',
              data: cleanBase64
            }
          });
        }
      }
    } else if (imageBase64) {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '').trim();
      if (cleanBase64) {
        imageParts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: cleanBase64
          }
        });
      }
    }

    if (imageParts.length === 0) {
      return res.status(400).json({ success: false, modality: 'unknown', message: 'Nenhuma imagem fornecida.' });
    }

    const prompt = `Analise este comprovante/bilhete de loteria da Caixa e identifique a modalidade.
Responda APENAS JSON válido:
{"modality":"lotofacil" | "megasena" | "unknown","confidence":"high" | "medium" | "low","reason":"breve motivo"}
Critérios:
- Se contiver texto "MEGA-SENA", "MEGA SENA", "MEGASENA" ou apostas com 6 a 20 números indo acima de 25 (até 60), retorne "megasena".
- Se contiver texto "LOTOFÁCIL", "LOTOFACIL" ou apostas com 15 a 20 números todos entre 01 e 25, retorne "lotofacil".
- Caso não seja possível confirmar, retorne "unknown".`;

    const response = await generateWithFallback({
      primaryModel: PRIMARY_GEMINI_MODEL,
      fallbackModels: FALLBACK_GEMINI_MODELS,
      contents: {
        parts: [
          ...imageParts,
          { text: prompt }
        ]
      },
      config: {
        responseMimeType: "application/json"
      }
    });

    const raw = (response.text || '').replace(/```json|```/gi, '').trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw);
    const modality = parsed?.modality === 'megasena'
      ? 'megasena'
      : parsed?.modality === 'lotofacil'
      ? 'lotofacil'
      : 'unknown';

    return res.json({
      success: true,
      modality,
      confidence: parsed?.confidence || 'low',
      reason: parsed?.reason || ''
    });
  } catch (error: any) {
    console.warn('[OCR Detect Modality] Falha ao detectar modalidade:', error?.message || error);
    return res.json({ success: false, modality: 'unknown' });
  }
});

// Rota dedicada para leitura por IA de PDFs / imagens de resultados e comprovantes da Caixa,
// separando PDFs multi-página em comprovantes individuais e extraindo concurso, dezenas e premiação.
app.post('/api/lotofacil/analyze-result-pdfs', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        success: false,
        message: 'Chave da API Gemini não configurada no servidor (Settings > Secrets).'
      });
    }

    const { files, lotteryType } = req.body || {};
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Nenhum arquivo PDF ou imagem enviado para análise.'
      });
    }

    interface PreparedUnit {
      id: string;
      fileName: string;
      originalName: string;
      pageNumber: number;
      totalPages: number;
      mimeType: string;
      rawBase64: string;
      dataUrl: string;
      byteSize: number;
    }

    const units: PreparedUnit[] = [];

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const f = files[fIdx];
      if (!f || !f.base64) continue;

      const origName = String(f.name || `arquivo_${fIdx + 1}`).trim();
      const rawMime = String(f.mimeType || '').toLowerCase();
      const cleanBase64 = String(f.base64).replace(/^data:[^;]+;base64,/, '').trim();
      if (!cleanBase64) continue;

      const isPdf = rawMime === 'application/pdf' || origName.toLowerCase().endsWith('.pdf');

      if (isPdf) {
        try {
          const pdfBytes = Buffer.from(cleanBase64, 'base64');
          const srcDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const totalPages = srcDoc.getPageCount();
          const pagesToProcess = Math.min(totalPages, 25);

          if (pagesToProcess <= 1) {
            const dataUrl = `data:application/pdf;base64,${cleanBase64}`;
            units.push({
              id: `unit_${fIdx}_1_${Date.now()}`,
              fileName: origName,
              originalName: origName,
              pageNumber: 1,
              totalPages: Math.max(1, totalPages),
              mimeType: 'application/pdf',
              rawBase64: cleanBase64,
              dataUrl,
              byteSize: pdfBytes.length
            });
          } else {
            for (let p = 0; p < pagesToProcess; p++) {
              const singleDoc = await PDFDocument.create();
              const [copiedPage] = await singleDoc.copyPages(srcDoc, [p]);
              singleDoc.addPage(copiedPage);
              const singleBytes = await singleDoc.save();
              const pageB64 = Buffer.from(singleBytes).toString('base64');
              const baseLabel = origName.replace(/\.pdf$/i, '');
              units.push({
                id: `unit_${fIdx}_${p + 1}_${Date.now()}`,
                fileName: `${baseLabel}_pag${p + 1}.pdf`,
                originalName: origName,
                pageNumber: p + 1,
                totalPages,
                mimeType: 'application/pdf',
                rawBase64: pageB64,
                dataUrl: `data:application/pdf;base64,${pageB64}`,
                byteSize: singleBytes.length
              });
            }
          }
        } catch (pdfErr: any) {
          console.warn(`[PDF Analyze] Falha ao abrir PDF ${origName} com pdf-lib, enviando bruto:`, pdfErr?.message);
          const pdfBytes = Buffer.from(cleanBase64, 'base64');
          units.push({
            id: `unit_${fIdx}_1_${Date.now()}`,
            fileName: origName,
            originalName: origName,
            pageNumber: 1,
            totalPages: 1,
            mimeType: 'application/pdf',
            rawBase64: cleanBase64,
            dataUrl: `data:application/pdf;base64,${cleanBase64}`,
            byteSize: pdfBytes.length
          });
        }
      } else {
        try {
          const processed = await normalizeVisualImageWithSharp(cleanBase64);
          const imgBytes = Buffer.from(processed.base64, 'base64');
          units.push({
            id: `unit_${fIdx}_1_${Date.now()}`,
            fileName: origName,
            originalName: origName,
            pageNumber: 1,
            totalPages: 1,
            mimeType: processed.mimeType,
            rawBase64: processed.base64,
            dataUrl: `data:${processed.mimeType};base64,${processed.base64}`,
            byteSize: imgBytes.length
          });
        } catch {
          const imgBytes = Buffer.from(cleanBase64, 'base64');
          const mime = inferImageMimeFromFilename(origName, rawMime);
          units.push({
            id: `unit_${fIdx}_1_${Date.now()}`,
            fileName: origName,
            originalName: origName,
            pageNumber: 1,
            totalPages: 1,
            mimeType: mime,
            rawBase64: cleanBase64,
            dataUrl: `data:${mime};base64,${cleanBase64}`,
            byteSize: imgBytes.length
          });
        }
      }
    }

    if (units.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Nenhum conteúdo válido encontrado nos arquivos enviados.'
      });
    }

    const modalityHint = lotteryType === 'megasena' ? 'Mega-Sena (6 a 20 dezenas de 01 a 60)' : 'Lotofácil (15 a 20 dezenas de 01 a 25)';
    const analysisPrompt = `Analise este documento oficial, comprovante ou print do app Loterias Caixa (${modalityHint}) e extraia os dados estruturados em JSON.

Classifique corretamente o campo "documentKind":
- "prize_receipt": comprovante de conferência/premiação OU tela "Resultado da aposta" do app Loterias Caixa (ex: "Pode comemorar! você foi premiado com total de R$ ...", com concurso, acertos e prêmio — mesmo que NÃO mostre as dezenas apostadas).
- "bet_receipt": comprovante/volante de aposta realizada (contendo as dezenas apostadas e número do concurso).
- "contest_result": folha/extrato oficial de RESULTADO do concurso (mostrando as dezenas sorteadas do concurso, sem uma aposta específica do jogador).
- "unknown": se não for possível identificar.

REGRAS IMPORTANTES:
1. "contest": extraia APENAS um único número de concurso (somente dígitos, ex: "3831"). Se houver um intervalo como "Concursos 3831 - 3834", NUNCA junte os números em "38313834" — use apenas o primeiro ("3831") aqui e liste todos em "contestResults".
2. "contestResults": se o documento ou print listar um ou mais concursos individuais premiados/conferidos (por exemplo, na tela "Resultado da aposta" / Teimosinha: "Concurso: 3831 | 11 acertos | R$ 7,00" e "Concurso: 3834 | 11 acertos | R$ 7,00"), extraia CADA linha em "contestResults" com seu respectivo "contest" (apenas dígitos), "hitsCount" e "prizeAmount". Se não houver detalhamento por concurso, retorne [].
3. "date": data do concurso ou emissão no formato "YYYY-MM-DD" (ou "" se não visível).
4. "lotteryType": "lotofacil", "megasena" ou "unknown".
5. "games": lista de jogos/volantes individuais encontrados neste comprovante (cada item é um array de inteiros ordenados crescentemente). Se o print não mostrar as dezenas apostadas (como na tela de premiação do app Loterias Caixa), retorne [].
6. "drawnNumbers": se o documento exibir os números sorteados (resultado oficial ou conferência mostrando "Números sorteados"), extraia-os aqui como array de inteiros ordenados. Caso contrário, retorne [].
7. "hitsCount": quantidade de acertos se informada (ou 0 se não houver). Se houver múltiplos concursos em "contestResults", informe o maior ou primeiro acerto.
8. "prizeAmount": valor total do prêmio em reais como número decimal se informado (ou 0 se não houver).
9. "summary": resumo curto em português (máximo 90 caracteres), ex: "App Loterias Caixa · Conc. #3831 · 11 acertos (R$ 7,00)".`;

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        documentKind: {
          type: Type.STRING,
          description: 'One of: prize_receipt, bet_receipt, contest_result, unknown'
        },
        contest: { type: Type.STRING },
        contestResults: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              contest: { type: Type.STRING },
              hitsCount: { type: Type.INTEGER },
              prizeAmount: { type: Type.NUMBER }
            },
            required: ['contest', 'hitsCount', 'prizeAmount']
          }
        },
        date: { type: Type.STRING },
        lotteryType: { type: Type.STRING },
        games: {
          type: Type.ARRAY,
          items: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER }
          }
        },
        drawnNumbers: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER }
        },
        hitsCount: { type: Type.INTEGER },
        prizeAmount: { type: Type.NUMBER },
        summary: { type: Type.STRING }
      },
      required: ['documentKind', 'contest', 'contestResults', 'date', 'lotteryType', 'games', 'drawnNumbers', 'hitsCount', 'prizeAmount', 'summary']
    };

    const extractSingleContestDigits = (val: unknown): string => {
      const m = String(val || '').match(/\d{3,6}/);
      return m ? m[0] : '';
    };

    const analyzeSingleUnit = async (unit: PreparedUnit): Promise<any[]> => {
      try {
        const aiRes = await generateWithFallback({
          primaryModel: PRIMARY_GEMINI_MODEL,
          fallbackModels: FALLBACK_GEMINI_MODELS,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: unit.mimeType,
                  data: unit.rawBase64
                }
              },
              { text: analysisPrompt }
            ]
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema
          }
        });

        const rawText = (aiRes.text ?? '{}').trim().replace(/```json|```/gi, '').trim();
        let parsed: any = {};
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const m = rawText.match(/\{[\s\S]*\}/);
          if (m) parsed = JSON.parse(m[0]);
        }

        const cleanContest = extractSingleContestDigits(parsed.contest);
        const cleanGames: number[][] = Array.isArray(parsed.games)
          ? parsed.games
              .map((arr: any) =>
                Array.isArray(arr)
                  ? Array.from(new Set(arr.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 60))).sort((a, b) => a - b)
                  : []
              )
              .filter((arr: number[]) => arr.length >= 6)
          : [];
        const cleanDrawn: number[] = Array.isArray(parsed.drawnNumbers)
          ? Array.from(new Set(parsed.drawnNumbers.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 60))).sort((a, b) => a - b)
          : [];

        const rawContestResults: Array<{ contest: string; hitsCount: number; prizeAmount: number }> = [];
        if (Array.isArray(parsed.contestResults)) {
          const seenContests = new Set<string>();
          for (const cr of parsed.contestResults) {
            const cNum = extractSingleContestDigits(cr?.contest);
            if (!cNum || seenContests.has(cNum)) continue;
            seenContests.add(cNum);
            rawContestResults.push({
              contest: cNum,
              hitsCount: Number(cr?.hitsCount) || 0,
              prizeAmount: Number(cr?.prizeAmount) || 0
            });
          }
        }

        const parsedDate = parsed.date ? parseCaixaDate(parsed.date) : '';
        const resolvedLotteryType = parsed.lotteryType || lotteryType || 'lotofacil';
        const resolvedDocKind = parsed.documentKind || (rawContestResults.length > 0 ? 'prize_receipt' : 'unknown');

        // Se um único print (ex: Teimosinha do app Loterias Caixa) trouxe múltiplos concursos premiados,
        // gera um item reconhecido por concurso para vincular cada volante corretamente.
        if (rawContestResults.length > 1) {
          return rawContestResults.map((cr, idx) => ({
            id: `${unit.id}_cr_${idx}`,
            fileName: `${unit.fileName} · Conc. #${cr.contest}`,
            originalName: unit.originalName,
            pageNumber: unit.pageNumber,
            totalPages: unit.totalPages,
            mimeType: unit.mimeType,
            dataUrl: unit.dataUrl,
            byteSize: unit.byteSize,
            analysis: {
              documentKind: resolvedDocKind === 'unknown' ? 'prize_receipt' : resolvedDocKind,
              contest: cr.contest,
              date: parsedDate,
              lotteryType: resolvedLotteryType,
              games: cleanGames,
              drawnNumbers: cleanDrawn,
              hitsCount: cr.hitsCount || Number(parsed.hitsCount) || 0,
              prizeAmount: cr.prizeAmount,
              summary: `Conc. #${cr.contest}${cr.hitsCount > 0 ? ` · ${cr.hitsCount} acertos` : ''}${cr.prizeAmount > 0 ? ` · R$ ${cr.prizeAmount.toFixed(2).replace('.', ',')}` : ''}`.slice(0, 120)
            }
          }));
        }

        const singleEntry = rawContestResults[0];
        const finalContest = singleEntry?.contest || cleanContest;
        const finalHits = singleEntry?.hitsCount || Number(parsed.hitsCount) || 0;
        const finalPrize = singleEntry?.prizeAmount || Number(parsed.prizeAmount) || 0;

        return [{
          id: unit.id,
          fileName: unit.fileName,
          originalName: unit.originalName,
          pageNumber: unit.pageNumber,
          totalPages: unit.totalPages,
          mimeType: unit.mimeType,
          dataUrl: unit.dataUrl,
          byteSize: unit.byteSize,
          analysis: {
            documentKind: resolvedDocKind,
            contest: finalContest,
            date: parsedDate,
            lotteryType: resolvedLotteryType,
            games: cleanGames,
            drawnNumbers: cleanDrawn,
            hitsCount: finalHits,
            prizeAmount: finalPrize,
            summary: String(parsed.summary || '').slice(0, 120)
          }
        }];
      } catch (unitErr: any) {
        console.warn(`[PDF Analyze] Erro ao analisar ${unit.fileName}:`, unitErr?.message);
        return [{
          id: unit.id,
          fileName: unit.fileName,
          originalName: unit.originalName,
          pageNumber: unit.pageNumber,
          totalPages: unit.totalPages,
          mimeType: unit.mimeType,
          dataUrl: unit.dataUrl,
          byteSize: unit.byteSize,
          error: unitErr?.message || 'Falha ao ler arquivo com IA',
          errorStatus: Number(unitErr?.status) || 500,
          analysis: {
            documentKind: 'unknown',
            contest: '',
            date: '',
            lotteryType: lotteryType || 'lotofacil',
            games: [],
            drawnNumbers: [],
            hitsCount: 0,
            prizeAmount: 0,
            summary: 'Não foi possível extrair os dados automaticamente'
          }
        }];
      }
    };

    // Processa em lotes paralelos de 3 páginas por vez para resposta rápida e estável
    const analyzedItems: any[] = [];
    const CONCURRENCY = 3;
    for (let i = 0; i < units.length; i += CONCURRENCY) {
      const batchUnits = units.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batchUnits.map(analyzeSingleUnit));
      batchResults.forEach((itemsArr) => analyzedItems.push(...itemsArr));
    }

    const allErrored = analyzedItems.length > 0 && analyzedItems.every((it) => Boolean(it.error));
    if (allErrored) {
      const firstErr = analyzedItems[0];
      const errStatus = Number(firstErr?.errorStatus) || 500;
      return res.status(errStatus >= 400 ? errStatus : 500).json({
        success: false,
        message: firstErr?.error || 'Não foi possível analisar os arquivos enviados com a IA.'
      });
    }

    res.json({
      success: true,
      items: analyzedItems
    });
  } catch (error: any) {
    console.error('[PDF Analyze] Erro geral:', error);
    res.status(error?.status || 500).json({
      success: false,
      message: error?.message || 'Erro ao analisar PDFs de resultado com IA.'
    });
  }
});

// API route to trigger latest Lotofácil results
app.post('/api/lotofacil/results', async (req, res) => {
  const contestNumber = req.body?.contest;
  const result = await fetchLotofacilContest(contestNumber);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(500).json({ success: false, message: 'Não foi possível obter o resultado do concurso.' });
  }
});

// API route to trigger latest Mega-Sena results
app.post('/api/megasena/results', async (req, res) => {
  const contestNumber = req.body?.contest;
  const result = await fetchMegaSenaContest(contestNumber);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(500).json({ success: false, message: 'Não foi possível obter o resultado do concurso.' });
  }
});

// API route to fetch specific contest by number
app.get('/api/lotofacil/contest/:contest', async (req, res) => {
  const contestParam = req.params.contest;
  const result = await fetchLotofacilContest(contestParam);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(404).json({ success: false, message: 'Concurso não encontrado.' });
  }
});

// API route to send payment reminders
app.post('/api/send-reminders', async (req, res) => {
  const { members } = req.body;
  try {
    for (const member of members) {
      if (member.email && member.paymentStatus === 'Pendente') {
        await transporter.sendMail({
          from: process.env.SMTP_USER,
          to: member.email,
          subject: 'Aviso de Pagamento Pendente - Bolão Lotofácil',
          text: `Olá ${member.displayName || 'membro'}, seu pagamento da cota do bolão está pendente. Por favor, regularize via PIX no aplicativo.`,
        });
      }
    }
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to send emails' });
  }
});

// API route for AI Chat Assistant to answer group questions based on rules & chat history
app.post('/api/gemini/chat-assistant', async (req, res) => {
  const { question, chatHistory, poolContext, learnedKnowledge } = req.body;

  if (!question || typeof question !== 'string') {
    return res.status(400).json({ success: false, message: 'Pergunta não fornecida.' });
  }

  const formattedHistory = Array.isArray(chatHistory)
    ? chatHistory.map((m: any) => `${m.displayName || 'Participante'}: ${m.text || '[Foto]'}`).join('\n')
    : 'Nenhum histórico recente.';

  const formattedLearnings = Array.isArray(learnedKnowledge) && learnedKnowledge.length > 0
    ? learnedKnowledge.map((lk: any) => `- Pergunta/Tema: "${lk.question || lk.topic || 'Dúvida'}" => Resposta Oficial do Administrador (${lk.author || 'Clodas'}): "${lk.answer || lk.text}"`).join('\n')
    : 'Nenhum aprendizado prévio adicional salvo.';

  const prompt = `Você é a IA Assistente Oficial do Bolão Amigos.
Sua missão é responder automaticamente dúvidas dos participantes sobre o bolão com base nas informações oficiais, comunicados e respostas prévias que você APRENDEU com o Administrador Clodas e Conselheiros.

DADOS OFICIAIS DO BOLÃO:
- Modalidade: ${poolContext?.lotteryType || 'Lotofácil'}
- Dias e Horários de Sorteio: ${poolContext?.drawSchedule || 'Lotofácil corre de segunda a sexta e aos domingos (os sorteios de sábado passaram para domingo conforme nova agenda da Caixa, exceto feriados). Mega-Sena corre às terças, quintas e domingos.'}
- Data do Próximo Sorteio: ${poolContext?.nextDrawDate || 'Consulte o calendário oficial'}
- Concurso Vigente: ${poolContext?.currentContest || 'Em andamento'}
- Valor da Cota: ${poolContext?.quotaValue || 'R$ 5,00 por cota'}
- Chave PIX oficial para pagamento: ${poolContext?.pixKey || '11953292570 (Nome: Clodas / Bolão)'}
- Administrador do Grupo: Clodas

CONHECIMENTOS E RESPOSTAS QUE VOCÊ APRENDEU COM O ADMINISTRADOR CLODAS / CONSELHEIROS:
${formattedLearnings}

HISTÓRICO RECENTE DE MENSAGENS E COMUNICADOS DO CHAT:
${formattedHistory}

PERGUNTA FEITA PELO PARTICIPANTE: "${question}"

REGRAS OBRIGATÓRIAS PARA SUA RESPOSTA:
1. Responda de forma direta, clara e precisa à pergunta do participante. Se for sobre "quando corre" ou "próximo jogo", informe claramente a data, o dia e horário (20:00h).
2. Priorize as respostas APRENDIDAS com o Administrador/Conselheiro e os DADOS OFICIAIS. Se houver uma resposta aprendida sobre o tema, use-a com precisão!
3. Seja objetivo, direto, amigável e educado.
4. Mantenha a resposta em português e curta (máximo 2 a 3 frases).`;

  try {
    const response = await generateWithFallback({
      contents: prompt,
      config: {
        systemInstruction: "Você é a IA Assistente do Bolão Amigos. Responda de forma direta e amigável.",
        temperature: 0.2
      }
    });

    const answer = response.text?.trim();
    if (answer) {
      return res.json({ success: true, answer });
    }
    throw new Error('Resposta vazia da IA');
  } catch (err: any) {
    console.error('Chat Assistant AI error, providing contextual smart fallback:', err);
    const qLower = question.toLowerCase();
    let fallbackAnswer = 'Olá! O Administrador Clodas ou um Conselheiro responderá sua dúvida em breve aqui no grupo.';
    if (
      qLower.includes('quando') || 
      qLower.includes('corre') || 
      qLower.includes('sorteio') || 
      qLower.includes('horario') || 
      qLower.includes('horário') || 
      qLower.includes('dia') ||
      qLower.includes('proximo') ||
      qLower.includes('próximo')
    ) {
      const nextDateStr = poolContext?.nextDrawDate ? ` O próximo sorteio ocorre em ${poolContext.nextDrawDate}.` : '';
      fallbackAnswer = `Os sorteios da Lotofácil acontecem de segunda a sexta e aos domingos (os sorteios de sábado agora são realizados aos domingos pela Caixa, exceto feriados).${nextDateStr} Boa sorte a todos!`;
    } else if (
      qLower.includes('pix') || 
      qLower.includes('chave') || 
      qLower.includes('pagar') || 
      qLower.includes('pagamento') || 
      qLower.includes('cota') || 
      qLower.includes('valor') ||
      qLower.includes('quanto')
    ) {
      fallbackAnswer = `O valor de cada cota é ${poolContext?.quotaValue || 'R$ 5,00'}. A chave PIX oficial é ${poolContext?.pixKey || '11953292570 (Nome: Clodas)'}. Você pode enviar o comprovante diretamente pelo app!`;
    } else if (qLower.includes('regra') || qLower.includes('norma') || qLower.includes('como funciona')) {
      fallbackAnswer = 'Nosso bolão funciona com cotas de R$ 5,00. As apostas são registradas na Caixa e conferidas automaticamente pelo aplicativo a cada concurso!';
    }
    res.json({ success: true, answer: fallbackAnswer });
  }
});

// API route to backtest a game against the entire Lotofacil history
app.post('/api/lotofacil/backtest', async (req, res) => {
  const { numbers } = req.body;
  
  // Validação rígida contra dados simulados ou manuais incorretos
  if (!Array.isArray(numbers) || numbers.length < 15 || numbers.length > 20) {
    return res.status(400).json({ success: false, message: 'Verificação Rígida: Quantidade de dezenas inválida (mínimo 15, máximo 20).' });
  }
  const uniqueBackend = new Set(numbers);
  if (uniqueBackend.size !== numbers.length) {
    return res.status(400).json({ success: false, message: 'Verificação Rígida: Dezenas duplicadas rejeitadas automaticamente.' });
  }
  for (const n of numbers) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 25) {
      return res.status(400).json({ success: false, message: `Verificação Rígida: Entrada simulada ou dezena inválida detectada (${n}). Permitido apenas entre 01 e 25.` });
    }
  }

  const sortedNums = [...numbers].sort((a, b) => a - b).join(', ');

  const currentDate = new Date().toLocaleDateString('pt-BR');
  const prompt = `Hoje é dia ${currentDate}. Analise o desempenho histórico do jogo [${sortedNums}] em todos os concursos da Lotofácil da Caixa Econômica Federal desde o concurso 1 até o concurso MAIS RECENTE de hoje.
  
Sua tarefa é encontrar:
1. Se este jogo específico (as 15 ou mais dezenas) já acertou 15 pontos em algum concurso. Se sim, qual concurso e data?
2. Quantas vezes este jogo acertou 14, 13, 12 e 11 pontos no histórico total? (Dê números exatos e atualizados até o sorteio de hoje).
3. Qual foi o "Recorde de Pontos" e em qual concurso isso ocorreu?
4. Qual seria o saldo aproximado (Gasto vs Prêmios) se esse jogo fosse jogado em todos os concursos? (Considere o preço atual da aposta e prêmios fixos de 11, 12 e 13).

Retorne estritamente um objeto JSON com esta estrutura:
{
  "hasHit15": true/false,
  "hit15Details": "Concurso XXXX (DD/MM/AAAA) ou null",
  "frequency": {
    "14": número,
    "13": número,
    "12": número,
    "11": número
  },
  "bestRecord": {
    "hits": número,
    "contest": "Concurso XXXX",
    "date": "DD/MM/AAAA"
  },
  "financialSummary": {
    "totalSpent": número,
    "totalWon": número,
    "netProfit": número
  }
}`;

  try {
    const response = await generateWithFallback({
      primaryModel: 'gemini-4-hydrogen',
      fallbackModels: ['gemini-3.1-flash-lite'],
      contents: prompt,
      config: {
        tools: [{ googleSearch: {} }],
        toolConfig: { includeServerSideToolInvocations: true },
        responseMimeType: "application/json"
      }
    });

    const text = response.text || '';
    const cleanJson = text.replace(/```json|```/gi, '').trim();
    const data = JSON.parse(cleanJson);
    res.json({ success: true, analysis: data });
  } catch (error: any) {
    const errStatus = Number(error?.status) || 500;
    console.warn(`[Backtest] Falha ao processar histórico (${errStatus}): ${error?.message || 'Erro'}`);
    res.status(errStatus >= 400 ? errStatus : 500).json({
      success: false,
      message: error?.message || 'Não foi possível consultar o histórico da Lotofácil no momento.'
    });
  }
});


// Rota pública para upload de comprovantes sem necessidade de login
app.post('/api/public/upload-receipt', async (req, res) => {
  try {
    const { phone, name, imageBase64, mimeType } = req.body;
    if (!phone || !name || !imageBase64) {
      return res.status(400).json({ success: false, message: 'Dados incompletos.' });
    }

    await addDoc(collection(db, 'pending_receipts'), {
      phone,
      name,
      imageBase64,
      mimeType: mimeType || 'image/jpeg',
      createdAt: serverTimestamp(),
      status: 'pending'
    });

    try {
      // Busca administradores em ambas as coleções
      const [usersSnap, membersSnap] = await Promise.all([
        getDocs(query(collection(db, 'users'), where('role', '==', 'admin'))),
        getDocs(query(collection(db, 'members'), where('role', '==', 'admin')))
      ]);
      
      const adminIds = new Set<string>();
      
      // Adiciona o admin principal pelo e-mail caso ele tenha um documento
      const mainAdminSnap = await getDocs(query(collection(db, 'users'), where('email', '==', 'clodas12345@gmail.com')));
      mainAdminSnap.docs.forEach(d => adminIds.add(d.id));

      usersSnap.docs.forEach(d => adminIds.add(d.id));
      membersSnap.docs.forEach(d => adminIds.add(d.id));

      for (const adminId of adminIds) {
        await addDoc(collection(db, 'notifications'), {
          userId: adminId,
          title: '💸 Novo Comprovante PIX',
          message: `${name || 'Participante'} (${phone || 'Via App'}) enviou um comprovante. Clique para validar!`,
          type: 'payment',
          targetPath: '/contatos?tab=receipts',
          read: false,
          createdAt: serverTimestamp()
        });
      }

      // Se nenhum admin for encontrado, usa broadcast geral 'all'
      if (adminIds.size === 0) {
        await addDoc(collection(db, 'notifications'), {
          userId: 'all',
          title: '💸 Novo Comprovante PIX',
          message: `${name || 'Participante'} enviou um comprovante para validação!`,
          type: 'payment',
          targetPath: '/contatos?tab=receipts',
          read: false,
          createdAt: serverTimestamp()
        });
      }
    } catch (notifErr) {
      console.warn('Erro ao criar notificação de comprovante:', notifErr);
    }

    res.json({ success: true, message: 'Comprovante enviado com sucesso!' });
  } catch (error) {
    console.error('Error public upload:', error);
    res.status(500).json({ success: false, message: 'Erro ao processar envio.' });
  }
});

// Retorno JSON para rotas /api/* inexistentes (evita responder HTML em erros de API)
app.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    code: 'NOT_FOUND',
    message: `Rota de API não encontrada: ${req.method} ${req.originalUrl}`
  });
});

// Error handling middleware to prevent server process crashes on unhandled express/body-parser errors
app.use((err: any, _req: any, res: any, _next: any) => {
  console.error('Unhandled Server Error:', err);
  const status = Number(err?.status || err?.statusCode || 500) || 500;
  res.status(status).json({
    success: false,
    code: err?.code || 'INTERNAL_SERVER_ERROR',
    message: err?.message || 'Erro interno do servidor. Por favor, tente novamente.'
  });
});

// Vite middleware for development
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Endpoint não encontrado.' });
      }
      res.sendFile(path.resolve('dist', 'index.html'));
    });
  }
  
  app.listen(PORT, '0.0.0.0', () => {
    const hasGeminiKey = Boolean((process.env.GEMINI_API_KEY || '').trim());
    console.log(`[Server] Running on 0.0.0.0:${PORT} (NODE_ENV=${process.env.NODE_ENV || 'development'}, geminiConfigured=${hasGeminiKey})`);
    if (!hasGeminiKey) {
      console.warn('[Server] Aviso: GEMINI_API_KEY não configurada nas variáveis de ambiente do servidor.');
    }
  });
}

startServer();
