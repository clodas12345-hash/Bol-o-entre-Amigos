// server.ts
import "dotenv/config";
import express from "express";
import path from "path";
import sharp from "sharp";
import { GoogleGenAI, Type } from "@google/genai";
import { PDFDocument } from "pdf-lib";
import nodemailer from "nodemailer";
import cron from "node-cron";

// src/lib/firebase.ts
import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache, getFirestore, disableNetwork } from "firebase/firestore";
import { getStorage } from "firebase/storage";

// src/lib/firebaseConfig.ts
var firebaseConfig = {
  projectId: "bolao-entre-amigos-78804",
  appId: "1:236236898494:android:99db34cd046957e8f25eef",
  apiKey: "AIzaSyASS1udwCu6mbPJFWZ--5QuZNwcupNzmv8",
  authDomain: "bolao-entre-amigos-78804.firebaseapp.com",
  firestoreDatabaseId: "(default)",
  storageBucket: "bolao-entre-amigos-78804.firebasestorage.app",
  messagingSenderId: "236236898494",
  measurementId: "",
  oAuthClientId: "",
  recaptchaSiteKey: ""
};

// src/lib/firebase.ts
import { Capacitor } from "@capacitor/core";

// src/lib/systemErrorLogger.ts
import { collection, addDoc, getDocs, query, orderBy, limit, deleteDoc, doc, onSnapshot, serverTimestamp } from "firebase/firestore";

// src/lib/firebase.ts
var isServer = typeof window === "undefined";
var isNativeApk = !isServer && Capacitor.isNativePlatform();
var isAIStudioPreview = !isServer && !isNativeApk;
var app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
var databaseId = firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== "(default)" ? firebaseConfig.firestoreDatabaseId : void 0;
var dbInstance;
try {
  let cacheSettings;
  if (isNativeApk) {
    try {
      cacheSettings = persistentLocalCache({ tabManager: persistentMultipleTabManager() });
    } catch (e) {
      cacheSettings = memoryLocalCache();
    }
  } else {
    cacheSettings = memoryLocalCache();
  }
  const firestoreOptions = {
    localCache: cacheSettings,
    experimentalAutoDetectLongPolling: true
  };
  dbInstance = databaseId ? initializeFirestore(app, firestoreOptions, databaseId) : initializeFirestore(app, firestoreOptions);
  if (isAIStudioPreview) {
    disableNetwork(dbInstance).catch(() => {
    });
  }
} catch (err) {
  console.warn("Firestore initialized with fallback:", err);
  dbInstance = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  if (isAIStudioPreview) {
    disableNetwork(dbInstance).catch(() => {
    });
  }
}
var db = dbInstance;
var auth = getAuth(app);
var storage = getStorage(app);

// server.ts
import { collection as collection2, addDoc as addDoc2, setDoc, doc as doc2, getDocs as getDocs2, query as query2, where, serverTimestamp as serverTimestamp2 } from "firebase/firestore";
async function processBetImageWithSharp(rawBase64) {
  const cleanBase64 = String(rawBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!cleanBase64) {
    throw new Error("Imagem vazia para processamento.");
  }
  const inputBuffer = Buffer.from(cleanBase64, "base64");
  const contrastMultiplier = 1.2;
  const contrastOffset = -(128 * contrastMultiplier) + 128;
  const processedBuffer = await sharp(inputBuffer).rotate().resize(1800, 1800, {
    fit: "inside",
    withoutEnlargement: true
  }).linear(contrastMultiplier, contrastOffset).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
  return {
    base64: processedBuffer.toString("base64"),
    mimeType: "image/jpeg"
  };
}
function inferImageMimeFromFilename(fileName, rawMime) {
  const cleanMime = String(rawMime || "").toLowerCase().trim();
  if (cleanMime.startsWith("image/")) return cleanMime;
  const ext = String(fileName || "").toLowerCase().split(".").pop() || "";
  switch (ext) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "avif":
      return "image/avif";
    case "bmp":
      return "image/bmp";
    case "gif":
      return "image/gif";
    case "tif":
    case "tiff":
      return "image/tiff";
    case "svg":
      return "image/svg+xml";
    default:
      return "image/jpeg";
  }
}
async function normalizeVisualImageWithSharp(rawBase64) {
  const cleanBase64 = String(rawBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!cleanBase64) {
    throw new Error("Imagem vazia para processamento.");
  }
  const inputBuffer = Buffer.from(cleanBase64, "base64");
  let maxDim = 1600;
  let quality = 84;
  let outputBuffer = await sharp(inputBuffer).rotate().flatten({ background: { r: 255, g: 255, b: 255 } }).resize(maxDim, maxDim, {
    fit: "inside",
    withoutEnlargement: true
  }).jpeg({ quality, mozjpeg: true }).toBuffer();
  if (outputBuffer.length > 52e4) {
    maxDim = 1280;
    quality = 72;
    outputBuffer = await sharp(inputBuffer).rotate().flatten({ background: { r: 255, g: 255, b: 255 } }).resize(maxDim, maxDim, {
      fit: "inside",
      withoutEnlargement: true
    }).jpeg({ quality, mozjpeg: true }).toBuffer();
  }
  return {
    base64: outputBuffer.toString("base64"),
    mimeType: "image/jpeg"
  };
}
function parseCaixaDate(rawDate) {
  const now = /* @__PURE__ */ new Date();
  const fallback = `${String(now.getDate()).padStart(2, "0")}/${String(now.getMonth() + 1).padStart(2, "0")}/${now.getFullYear()}`;
  if (!rawDate) return fallback;
  const dateStr = String(rawDate).trim().split("T")[0];
  if (dateStr.includes("/")) {
    const parts = dateStr.split("/");
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[2].padStart(2, "0")}/${parts[1].padStart(2, "0")}/${parts[0]}`;
      }
      return `${parts[0].padStart(2, "0")}/${parts[1].padStart(2, "0")}/${parts[2]}`;
    }
  }
  if (dateStr.includes("-")) {
    const parts = dateStr.split("-");
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[2].padStart(2, "0")}/${parts[1].padStart(2, "0")}/${parts[0]}`;
      }
      return `${parts[0].padStart(2, "0")}/${parts[1].padStart(2, "0")}/${parts[2]}`;
    }
  }
  return dateStr;
}
var app2 = express();
var PORT = Number(process.env.PORT || 3e3);
var PRIMARY_GEMINI_MODEL = "gemini-3.5-flash-lite";
var FALLBACK_GEMINI_MODELS = ["gemini-helium"];
var configuredOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
app2.use((req, res, next) => {
  const origin = req.headers.origin;
  if (configuredOrigins.length === 0 || configuredOrigins.includes("*")) {
    res.header("Access-Control-Allow-Origin", "*");
  } else if (origin && configuredOrigins.includes(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Vary", "Origin");
  }
  res.header("Access-Control-Allow-Methods", "GET,PUT,POST,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Content-Length, X-Requested-With");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});
app2.use(express.json({ limit: "200mb" }));
app2.use(express.urlencoded({ limit: "200mb", extended: true }));
app2.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    status: "up",
    environment: process.env.NODE_ENV || "development",
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY || "").trim()),
    primaryModel: PRIMARY_GEMINI_MODEL,
    fallbackModels: FALLBACK_GEMINI_MODELS,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
});
var cachedAiClient = null;
var cachedAiKey = "";
function getAiClient() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    const err = new Error("GEMINI_API_KEY n\xE3o configurada nas vari\xE1veis de ambiente do servidor.");
    err.status = 503;
    err.code = "MISSING_API_KEY";
    throw err;
  }
  if (!cachedAiClient || cachedAiKey !== apiKey) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "bolao-amigos-backend"
        }
      }
    });
    cachedAiKey = apiKey;
  }
  return cachedAiClient;
}
function withServerTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Timeout ap\xF3s ${Math.round(timeoutMs / 1e3)}s (${label})`);
      err.status = 504;
      err.code = "TIMEOUT";
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function generateWithFallback(params) {
  const {
    contents,
    config,
    primaryModel = PRIMARY_GEMINI_MODEL,
    fallbackModels = FALLBACK_GEMINI_MODELS,
    timeoutMs = 25e3
  } = params;
  const ai = getAiClient();
  const modelsToTry = Array.from(/* @__PURE__ */ new Set([primaryModel, ...fallbackModels]));
  let lastError = null;
  let lastStatus = 500;
  let lastModel = primaryModel;
  let sawQuotaError = false;
  let sawUnavailableError = false;
  let sawAuthError = false;
  const attemptSummaries = [];
  for (const model of modelsToTry) {
    lastModel = model;
    const maxRetries = 2;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[AI] Attempting content generation with model: ${model} (attempt ${attempt}/${maxRetries})`);
        const targetConfig = config ? { ...config } : {};
        if (model.includes("lite") && targetConfig.tools) {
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
      } catch (err) {
        lastError = err;
        const rawErrMsg = String(err?.message || err || "Erro desconhecido");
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
          if (errJson.includes("UNAVAILABLE") || lowerMsg.includes("high demand")) status = 503;
          else if (errJson.includes("RESOURCE_EXHAUSTED") || lowerMsg.includes("quota")) status = 429;
          else status = 500;
        }
        lastStatus = status;
        const isUnavailable = status === 503 || errJson.includes("UNAVAILABLE") || lowerMsg.includes("high demand") || lowerMsg.includes("overloaded");
        const isDailyQuota = errJson.includes("PerDay") || errMsg.includes("PerDay") || errJson.includes("GenerateRequestsPerDay");
        const isQuota = !isUnavailable && (status === 429 || errJson.includes("RESOURCE_EXHAUSTED") || lowerMsg.includes("quota") || lowerMsg.includes("rate limit"));
        const isAuthOrInvalidKey = !isUnavailable && (status === 401 || status === 403 || errJson.includes("PERMISSION_DENIED") || errJson.includes("API_KEY_INVALID") || lowerMsg.includes("api key not valid"));
        const isBadRequest = !isUnavailable && status === 400;
        const isNotFound = !isUnavailable && (status === 404 || errJson.includes("NOT_FOUND"));
        const isTimeout = err?.code === "TIMEOUT" || status === 504;
        if (isQuota) sawQuotaError = true;
        if (isUnavailable) sawUnavailableError = true;
        if (isAuthOrInvalidKey) sawAuthError = true;
        attemptSummaries.push(
          isUnavailable ? `${model}: HTTP 503 (indisponibilidade tempor\xE1ria do modelo) - ${errMsg}` : `${model}: HTTP ${status} - ${errMsg}`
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
  let finalCode = "AI_UPSTREAM_ERROR";
  if (sawAuthError) {
    finalCode = "AUTH_ERROR";
  } else if (finalStatus === 504) {
    finalCode = "TIMEOUT";
  } else if (sawQuotaError || finalStatus === 429) {
    finalStatus = finalStatus === 500 ? 429 : finalStatus;
    finalCode = "QUOTA_EXCEEDED";
  } else if (sawUnavailableError || finalStatus === 503) {
    finalStatus = 503;
    finalCode = "MODEL_UNAVAILABLE";
  } else if (finalStatus === 404) {
    finalCode = "MODEL_NOT_FOUND";
  }
  const rawMessage = String(lastError?.message || "Nenhum modelo Gemini respondeu.");
  const detailedMessage = attemptSummaries.length > 0 ? `Falha na API Gemini (${attemptSummaries.join(" | ")})` : rawMessage;
  const propagatedError = new Error(detailedMessage);
  propagatedError.status = finalStatus;
  propagatedError.model = lastModel;
  propagatedError.isQuotaExceeded = finalCode === "QUOTA_EXCEEDED";
  propagatedError.isTemporaryUnavailable = finalCode === "MODEL_UNAVAILABLE";
  propagatedError.code = finalCode;
  console.error(`[AI] Propagating real error (${finalStatus}/${propagatedError.code}): ${detailedMessage}`);
  throw propagatedError;
}
async function fetchLotofacilFromCaixaApi(contestNumber) {
  const isLatest = !contestNumber || contestNumber === "latest";
  const param = isLatest ? "" : String(contestNumber);
  const endpoints = [
    `https://servicebus2.caixa.gov.br/portaldeloterias/api/lotofacil/${param}`,
    `https://loteriascaixa-api.herokuapp.com/api/lotofacil/${isLatest ? "latest" : param}`
  ];
  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8e3);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        }
      });
      clearTimeout(timeoutId);
      if (!res.ok) continue;
      const data = await res.json();
      if (!data) continue;
      const rawDezenas = data.listaDezenas || data.dezenas || data.resultado || data.numeros;
      if (!Array.isArray(rawDezenas) || rawDezenas.length !== 15) continue;
      const numbers = rawDezenas.map((n) => Number(n)).sort((a, b) => a - b);
      const contestNum = Number(data.numero || data.concurso || contestNumber);
      const drawDate = parseCaixaDate(data.dataApuracao || data.data || data.data_concurso || data.date);
      let prize15Winners = 0, prize15Amount = 0;
      let prize14Winners = 0, prize14Amount = 0;
      const rateioList = data.listaRateioPremio || data.premiacoes || data.rateio;
      if (Array.isArray(rateioList)) {
        for (const p of rateioList) {
          const faixa = (p.descricaoFaixa || p.descricao || p.faixa || "").toString().toLowerCase();
          if (faixa.includes("15") || faixa.includes("1\xBA")) {
            prize15Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize15Amount = Number(p.valorPremio || p.valor) || 0;
          } else if (faixa.includes("14") || faixa.includes("2\xBA")) {
            prize14Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize14Amount = Number(p.valorPremio || p.valor) || 0;
          }
        }
      }
      console.log(`[Caixa API] Lotof\xE1cil #${contestNum} obtida com sucesso de: ${url}`);
      return {
        contest: contestNum,
        date: drawDate,
        numbers,
        accumulated: !!(data.acumulado || data.acumulou),
        nextEstimatedPrize: Number(data.valorEstimadoProximoConcurso || data.valorEstimado) || 0,
        prize15Winners,
        prize15Amount,
        prize14Winners,
        prize14Amount,
        createdAt: /* @__PURE__ */ new Date()
      };
    } catch (e) {
      console.warn(`[Caixa API Fallback] Falha no endpoint ${url}:`, e);
    }
  }
  return null;
}
async function fetchMegaSenaFromCaixaApi(contestNumber) {
  const isLatest = !contestNumber || contestNumber === "latest";
  const param = isLatest ? "" : String(contestNumber);
  const endpoints = [
    `https://servicebus2.caixa.gov.br/portaldeloterias/api/megasena/${param}`,
    `https://loteriascaixa-api.herokuapp.com/api/megasena/${isLatest ? "latest" : param}`
  ];
  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8e3);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        }
      });
      clearTimeout(timeoutId);
      if (!res.ok) continue;
      const data = await res.json();
      if (!data) continue;
      const rawDezenas = data.listaDezenas || data.dezenas || data.resultado || data.numeros;
      if (!Array.isArray(rawDezenas) || rawDezenas.length !== 6) continue;
      const numbers = rawDezenas.map((n) => Number(n)).sort((a, b) => a - b);
      const contestNum = Number(data.numero || data.concurso || contestNumber);
      const drawDate = parseCaixaDate(data.dataApuracao || data.data || data.data_concurso || data.date);
      let prize6Winners = 0, prize6Amount = 0;
      let prize5Winners = 0, prize5Amount = 0;
      const rateioList = data.listaRateioPremio || data.premiacoes || data.rateio;
      if (Array.isArray(rateioList)) {
        for (const p of rateioList) {
          const faixa = (p.descricaoFaixa || p.descricao || p.faixa || "").toString().toLowerCase();
          if (faixa.includes("6") || faixa.includes("sena") || faixa.includes("1\xBA")) {
            prize6Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize6Amount = Number(p.valorPremio || p.valor) || 0;
          } else if (faixa.includes("5") || faixa.includes("quina") || faixa.includes("2\xBA")) {
            prize5Winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
            prize5Amount = Number(p.valorPremio || p.valor) || 0;
          }
        }
      }
      console.log(`[Caixa API] Mega-Sena #${contestNum} obtida com sucesso de: ${url}`);
      return {
        contest: contestNum,
        date: drawDate,
        numbers,
        accumulated: !!(data.acumulado || data.acumulou),
        nextEstimatedPrize: Number(data.valorEstimadoProximoConcurso || data.valorEstimado) || 0,
        prize6Winners,
        prize6Amount,
        prize5Winners,
        prize5Amount,
        createdAt: /* @__PURE__ */ new Date()
      };
    } catch (e) {
      console.warn(`[Caixa API Fallback] Falha no endpoint ${url}:`, e);
    }
  }
  return null;
}
async function fetchLotofacilContest(contestNumber) {
  const officialCaixaData = await fetchLotofacilFromCaixaApi(contestNumber);
  if (officialCaixaData) {
    try {
      await setDoc(doc2(db, "lotofacil_results", String(officialCaixaData.contest)), officialCaixaData, { merge: true });
      console.log("Lotof\xE1cil contest saved from official Caixa API:", officialCaixaData.contest);
    } catch (saveErr) {
      console.warn("Could not save to firestore:", saveErr);
    }
    return officialCaixaData;
  }
  const resolvedContest = contestNumber && contestNumber !== "latest" ? Number(contestNumber) : 3788;
  return {
    contest: resolvedContest,
    date: (/* @__PURE__ */ new Date()).toLocaleDateString("pt-BR"),
    numbers: [],
    // Vazio! Sem simulação
    accumulated: false,
    createdAt: /* @__PURE__ */ new Date()
  };
}
async function fetchMegaSenaContest(contestNumber) {
  const officialCaixaData = await fetchMegaSenaFromCaixaApi(contestNumber);
  if (officialCaixaData) {
    try {
      await setDoc(doc2(db, "megasena_results", String(officialCaixaData.contest)), officialCaixaData, { merge: true });
      console.log("Mega-Sena contest saved from official Caixa API:", officialCaixaData.contest);
    } catch (saveErr) {
      console.warn("Could not save to firestore:", saveErr);
    }
    return officialCaixaData;
  }
  const resolvedContest = contestNumber && contestNumber !== "latest" ? Number(contestNumber) : 2780;
  return {
    contest: resolvedContest,
    date: (/* @__PURE__ */ new Date()).toLocaleDateString("pt-BR"),
    numbers: [],
    // Vazio! Sem simulação
    accumulated: false,
    createdAt: /* @__PURE__ */ new Date()
  };
}
async function checkAndBroadcastWinningGamesServer(lotteryType, result) {
  if (!result || !result.contest || !Array.isArray(result.numbers) || result.numbers.length === 0) {
    return;
  }
  const contestNum = Number(result.contest);
  if (!contestNum || contestNum <= 0) return;
  try {
    const qGames = query2(collection2(db, "games"), where("contestNumber", "==", contestNum));
    const snap = await getDocs2(qGames);
    if (snap.empty) return;
    const drawnSet = new Set(result.numbers);
    const isMega = lotteryType === "megasena";
    let winningCount = 0;
    let totalPrize = 0;
    let highestHits = 0;
    const rAny = result;
    const prize11 = 7;
    const prize12 = 14;
    const prize13 = 35;
    const prize14 = Number(rAny.prize14Amount) || 1500;
    const prize15 = Number(rAny.prize15Amount) || 15e5;
    const prize4 = Number(rAny.prize4Amount) || 1e3;
    const prize5 = Number(rAny.prize5Amount) || 45e3;
    const prize6 = Number(rAny.prize6Amount) || 5e7;
    snap.docs.forEach((docSnap) => {
      const game = docSnap.data();
      const nums = Array.isArray(game.numbers) ? game.numbers : [];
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
        if (hits === 4) totalPrize += prize4;
        else if (hits === 5) totalPrize += prize5;
        else if (hits >= 6) totalPrize += prize6;
      }
    });
    if (winningCount > 0 && totalPrize > 0) {
      const lotLabel = isMega ? "Mega-Sena" : "Lotof\xE1cil";
      const formattedPrize = `R$ ${totalPrize.toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
      const title = `\u{1F3C6} Parab\xE9ns, {name}! Aposta Premiada (#${contestNum})!`;
      const message = winningCount > 1 ? `\u{1F389} Parab\xE9ns, {name}! Tivemos ${winningCount} apostas premiadas no Concurso #${contestNum} (${lotLabel}) somando ${formattedPrize} (Maior acerto: ${highestHits} pontos)!` : `\u{1F389} Parab\xE9ns, {name}! Tivemos 1 aposta premiada no Concurso #${contestNum} (${lotLabel}) no valor de ${formattedPrize} (${highestHits} pontos)!`;
      await setDoc(
        doc2(db, "notifications", `prize_contest_${contestNum}`),
        {
          userId: "all",
          title,
          message,
          type: "prize",
          read: false,
          createdAt: serverTimestamp2()
        },
        { merge: true }
      );
      console.log(`[Auto-Check 21:55] Pr\xEAmio detectado e notificado para todos os membros no Concurso #${contestNum}!`);
    }
  } catch (err) {
    console.warn("[Auto-Check 21:55] Erro ao conferir jogos no servidor:", err);
  }
}
async function runDaily2155ServerCheck() {
  console.log("[Cron 21:55] Iniciando confer\xEAncia autom\xE1tica di\xE1ria dos jogos do dia...");
  const loto = await fetchLotofacilContest();
  await checkAndBroadcastWinningGamesServer("lotofacil", loto);
  const mega = await fetchMegaSenaContest();
  await checkAndBroadcastWinningGamesServer("megasena", mega);
}
async function checkAndNotifyPendingMemberPayments3Days() {
  try {
    const [membersSnap, usersSnap, pendingReceiptsSnap] = await Promise.all([
      getDocs2(collection2(db, "members")).catch(() => ({ docs: [] })),
      getDocs2(collection2(db, "users")).catch(() => ({ docs: [] })),
      getDocs2(collection2(db, "pending_receipts")).catch(() => ({ docs: [] }))
    ]);
    const pendingReceipts = pendingReceiptsSnap.docs.map((d) => d.data());
    const combinedMembers = [];
    usersSnap.docs.forEach((d) => {
      combinedMembers.push({ id: d.id, ...d.data() });
    });
    membersSnap.docs.forEach((d) => {
      const mData = d.data();
      if (!combinedMembers.some((u) => u.id === d.id)) {
        combinedMembers.push({ id: d.id, ...mData });
      }
    });
    const threeDaysMs = 3 * 24 * 60 * 60 * 1e3;
    const bucket3Day = Math.floor(Date.now() / threeDaysMs);
    const nowDate = /* @__PURE__ */ new Date();
    const monthStr = `${String(nowDate.getMonth() + 1).padStart(2, "0")}/${nowDate.getFullYear()}`;
    for (const member of combinedMembers) {
      if (member.approved === false) continue;
      if (member.paymentStatus === "Pago") continue;
      const memberId = member.uid || member.id;
      if (!memberId) continue;
      const memberName = (member.displayName || member.name || "Participante").trim();
      const hasSubmittedReceipt = pendingReceipts.some(
        (r) => r.userId && r.userId === memberId || r.name && String(r.name).trim().toLowerCase() === memberName.toLowerCase()
      );
      if (hasSubmittedReceipt) continue;
      const quotas = Number(member.quotas) > 0 ? Number(member.quotas) : 1;
      const amount = quotas * 20;
      const formattedAmount = `R$ ${amount.toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
      const docId = `pending_pix_${memberId}_${bucket3Day}`;
      await setDoc(
        doc2(db, "notifications", docId),
        {
          userId: memberId,
          title: `\u{1F4B3} Lembrete de PIX Pendente, ${memberName}!`,
          message: `Ol\xE1, ${memberName}! Identificamos que o seu comprovante PIX (${monthStr} \u2022 ${formattedAmount}) ainda est\xE1 pendente. Envie seu comprovante na p\xE1gina inicial para atualizar seu status!`,
          type: "payment",
          targetPath: "/",
          read: false,
          createdAt: serverTimestamp2()
        },
        { merge: true }
      );
    }
  } catch (err) {
    console.warn("[Cron 3-Day Payment] Erro ao verificar pagamentos pendentes:", err);
  }
}
cron.schedule("0 9 * * *", () => {
  fetchLotofacilContest();
  fetchMegaSenaContest();
  checkAndNotifyPendingMemberPayments3Days();
}, { timezone: "America/Sao_Paulo" });
cron.schedule("55 21 * * *", () => {
  runDaily2155ServerCheck();
}, { timezone: "America/Sao_Paulo" });
var transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || "587"),
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});
app2.post("/api/lotofacil/preprocess-image", async (req, res) => {
  try {
    const { imageBase64 } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: "Nenhuma imagem fornecida." });
    }
    const processed = await processBetImageWithSharp(imageBase64);
    res.json({
      success: true,
      base64: `data:${processed.mimeType};base64,${processed.base64}`,
      rawBase64: processed.base64,
      mimeType: processed.mimeType
    });
  } catch (err) {
    console.error("[Sharp Preprocess] Erro ao processar imagem:", err);
    res.status(500).json({ success: false, message: err.message || "Falha ao processar imagem com sharp." });
  }
});
app2.post("/api/lotofacil/normalize-image", async (req, res) => {
  try {
    const { imageBase64, fileName, mimeType } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: "Nenhuma imagem fornecida." });
    }
    try {
      const normalized = await normalizeVisualImageWithSharp(imageBase64);
      res.json({
        success: true,
        dataUrl: `data:${normalized.mimeType};base64,${normalized.base64}`,
        mimeType: normalized.mimeType
      });
    } catch {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, "").trim();
      const inferred = inferImageMimeFromFilename(fileName, mimeType);
      res.json({
        success: true,
        dataUrl: `data:${inferred};base64,${cleanBase64}`,
        mimeType: inferred
      });
    }
  } catch (err) {
    console.error("[Sharp Normalize] Erro ao normalizar imagem:", err);
    res.status(500).json({ success: false, message: err.message || "Falha ao converter imagem." });
  }
});
app2.post("/api/lotofacil/ocr-receipt", async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        success: false,
        code: "MISSING_API_KEY",
        status: 503,
        games: [],
        message: "Chave da API Gemini n\xE3o configurada no servidor (GEMINI_API_KEY)."
      });
    }
    const { images, imageBase64, mimeType } = req.body || {};
    const imageParts = [];
    if (Array.isArray(images) && images.length > 0) {
      console.log(`[OCR] Recebidas ${images.length} imagens. Enviando direto para IA...`);
      images.forEach((img) => {
        if (img && img.base64) {
          const cleanBase64 = String(img.base64).replace(/^data:[^;]+;base64,/, "").trim();
          if (cleanBase64) {
            imageParts.push({
              inlineData: {
                mimeType: img.mimeType || "image/jpeg",
                data: cleanBase64
              }
            });
          }
        }
      });
    } else if (imageBase64) {
      const cleanBase64 = String(imageBase64).replace(/^data:[^;]+;base64,/, "").trim();
      if (cleanBase64) {
        imageParts.push({
          inlineData: {
            mimeType: mimeType || "image/jpeg",
            data: cleanBase64
          }
        });
      }
    }
    if (imageParts.length === 0) {
      return res.status(400).json({ success: false, message: "Nenhuma imagem fornecida para an\xE1lise." });
    }
    const prompt = `Extraia com 100% de exatid\xE3o todas as dezenas e informa\xE7\xF5es deste comprovante da Caixa (Lotof\xE1cil ou Mega-Sena) em JSON estrito:
{
  "success": true,
  "date": "YYYY-MM-DD",
  "contest": "n\xFAmero do concurso",
  "isTeimosinha": boolean,
  "teimosinhaCount": number,
  "games": [
    [dezenas_jogo_1],
    [dezenas_jogo_2]
  ]
}
REGRAS CR\xCDTICAS:
1. PRINTS DO APLICATIVO "LOTERIAS CAIXA":
   - A imagem pode ser um print do aplicativo oficial da Caixa (fundo roxo/violeta, tela 'Apostas da Compra').
   - Cada bloco de dezenas dentro de c\xEDrculos sob o cabe\xE7alho 'Seus n\xFAmeros' ou 'Lotof\xE1cil' representa UM jogo independente.
   - Extraia TODOS os jogos vis\xEDveis na imagem como arrays separados dentro de "games" (se houver 2 jogos, retorne os 2; se houver 3, retorne os 3; etc.).
   - Concurso: capture o n\xFAmero ap\xF3s "Conc." (ex: "Conc. 3800" -> "3800").
   - Data: capture a data informada (ex: "08/10/2026" -> "2026-10-08").
   - Teimosinha: se contiver "12 Teimosinhas" ou similar, retorne isTeimosinha: true e teimosinhaCount: 12.
2. BILHETES F\xCDSICOS DA LOT\xC9RICA:
   - Extraia todas as dezenas assinaladas ou impressas de cada jogo (Jogo A, Jogo B, etc.).
3. Na Lotof\xE1cil, cada aposta tem 15 dezenas (entre 01 e 25), ordenadas crescentemente.
4. Na Mega-Sena, cada aposta tem no m\xEDnimo 6 dezenas (entre 01 e 60).
5. Retorne estritamente o JSON v\xE1lido sem texto adicional.`;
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
    const text = response.text || "";
    const extractFirstJsonObject = (raw) => {
      const start = raw.indexOf("{");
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
        if (ch === "\\" && inString) {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) return raw.slice(start, i + 1);
          }
        }
      }
      return null;
    };
    const stripped = text.replace(/```json|```/gi, "").trim();
    const balanced = extractFirstJsonObject(stripped);
    let cleanJson = (balanced || (stripped.match(/\{[\s\S]*\}/)?.[0] ?? stripped)).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
    try {
      const parsed = JSON.parse(cleanJson);
      res.json(parsed);
    } catch (parseErr) {
      console.warn("Failed to parse cleanJson, trying fallback:", parseErr);
      const numberGroupMatches = stripped.match(/\[\s*(?:\d+\s*,\s*)*\d+\s*\]/g);
      if (numberGroupMatches && numberGroupMatches.length > 0) {
        const games = [];
        for (const match of numberGroupMatches) {
          try {
            const arr = JSON.parse(match);
            if (Array.isArray(arr) && arr.length >= 6) {
              games.push(arr);
            }
          } catch (e) {
          }
        }
        if (games.length > 0) {
          const contestMatch = stripped.match(/"contest"\s*:\s*"?(\d{3,5})"?/);
          const dateMatch = stripped.match(/"date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
          const teimMatch = stripped.match(/"isTeimosinha"\s*:\s*(true|false)/i);
          const teimCountMatch = stripped.match(/"teimosinhaCount"\s*:\s*(\d+)/i);
          return res.json({
            success: true,
            date: dateMatch ? dateMatch[1] : null,
            contest: contestMatch ? contestMatch[1] : "",
            isTeimosinha: teimMatch ? teimMatch[1].toLowerCase() === "true" : false,
            teimosinhaCount: teimCountMatch ? Number(teimCountMatch[1]) : 1,
            games
          });
        }
      }
      throw parseErr;
    }
  } catch (error) {
    const errStatus = Number(error?.status) || 500;
    const isQuota = Boolean(error?.isQuotaExceeded) || errStatus === 429;
    const errCode = error?.code || (isQuota ? "QUOTA_EXCEEDED" : "OCR_FAILED");
    console.warn(`[OCR] Falha ao processar imagem (${errStatus}/${errCode}): ${error?.message || "Erro desconhecido"}`);
    res.status(errStatus >= 400 ? errStatus : 500).json({
      success: false,
      code: errCode,
      status: errStatus >= 400 ? errStatus : 500,
      model: error?.model,
      games: [],
      message: error?.message || "N\xE3o foi poss\xEDvel ler as dezenas automaticamente desta imagem."
    });
  }
});
app2.post("/api/lotofacil/analyze-result-pdfs", async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        success: false,
        message: "Chave da API Gemini n\xE3o configurada no servidor (Settings > Secrets)."
      });
    }
    const { files, lotteryType } = req.body || {};
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Nenhum arquivo PDF ou imagem enviado para an\xE1lise."
      });
    }
    const units = [];
    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const f = files[fIdx];
      if (!f || !f.base64) continue;
      const origName = String(f.name || `arquivo_${fIdx + 1}`).trim();
      const rawMime = String(f.mimeType || "").toLowerCase();
      const cleanBase64 = String(f.base64).replace(/^data:[^;]+;base64,/, "").trim();
      if (!cleanBase64) continue;
      const isPdf = rawMime === "application/pdf" || origName.toLowerCase().endsWith(".pdf");
      if (isPdf) {
        try {
          const pdfBytes = Buffer.from(cleanBase64, "base64");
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
              mimeType: "application/pdf",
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
              const pageB64 = Buffer.from(singleBytes).toString("base64");
              const baseLabel = origName.replace(/\.pdf$/i, "");
              units.push({
                id: `unit_${fIdx}_${p + 1}_${Date.now()}`,
                fileName: `${baseLabel}_pag${p + 1}.pdf`,
                originalName: origName,
                pageNumber: p + 1,
                totalPages,
                mimeType: "application/pdf",
                rawBase64: pageB64,
                dataUrl: `data:application/pdf;base64,${pageB64}`,
                byteSize: singleBytes.length
              });
            }
          }
        } catch (pdfErr) {
          console.warn(`[PDF Analyze] Falha ao abrir PDF ${origName} com pdf-lib, enviando bruto:`, pdfErr?.message);
          const pdfBytes = Buffer.from(cleanBase64, "base64");
          units.push({
            id: `unit_${fIdx}_1_${Date.now()}`,
            fileName: origName,
            originalName: origName,
            pageNumber: 1,
            totalPages: 1,
            mimeType: "application/pdf",
            rawBase64: cleanBase64,
            dataUrl: `data:application/pdf;base64,${cleanBase64}`,
            byteSize: pdfBytes.length
          });
        }
      } else {
        try {
          const processed = await normalizeVisualImageWithSharp(cleanBase64);
          const imgBytes = Buffer.from(processed.base64, "base64");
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
          const imgBytes = Buffer.from(cleanBase64, "base64");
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
        message: "Nenhum conte\xFAdo v\xE1lido encontrado nos arquivos enviados."
      });
    }
    const modalityHint = lotteryType === "megasena" ? "Mega-Sena (6 a 20 dezenas de 01 a 60)" : "Lotof\xE1cil (15 a 20 dezenas de 01 a 25)";
    const analysisPrompt = `Analise este documento oficial, comprovante ou print do app Loterias Caixa (${modalityHint}) e extraia os dados estruturados em JSON.

Classifique corretamente o campo "documentKind":
- "prize_receipt": comprovante de confer\xEAncia/premia\xE7\xE3o OU tela "Resultado da aposta" do app Loterias Caixa (ex: "Pode comemorar! voc\xEA foi premiado com total de R$ ...", com concurso, acertos e pr\xEAmio \u2014 mesmo que N\xC3O mostre as dezenas apostadas).
- "bet_receipt": comprovante/volante de aposta realizada (contendo as dezenas apostadas e n\xFAmero do concurso).
- "contest_result": folha/extrato oficial de RESULTADO do concurso (mostrando as dezenas sorteadas do concurso, sem uma aposta espec\xEDfica do jogador).
- "unknown": se n\xE3o for poss\xEDvel identificar.

REGRAS IMPORTANTES:
1. "contest": extraia APENAS um \xFAnico n\xFAmero de concurso (somente d\xEDgitos, ex: "3831"). Se houver um intervalo como "Concursos 3831 - 3834", NUNCA junte os n\xFAmeros em "38313834" \u2014 use apenas o primeiro ("3831") aqui e liste todos em "contestResults".
2. "contestResults": se o documento ou print listar um ou mais concursos individuais premiados/conferidos (por exemplo, na tela "Resultado da aposta" / Teimosinha: "Concurso: 3831 | 11 acertos | R$ 7,00" e "Concurso: 3834 | 11 acertos | R$ 7,00"), extraia CADA linha em "contestResults" com seu respectivo "contest" (apenas d\xEDgitos), "hitsCount" e "prizeAmount". Se n\xE3o houver detalhamento por concurso, retorne [].
3. "date": data do concurso ou emiss\xE3o no formato "YYYY-MM-DD" (ou "" se n\xE3o vis\xEDvel).
4. "lotteryType": "lotofacil", "megasena" ou "unknown".
5. "games": lista de jogos/volantes individuais encontrados neste comprovante (cada item \xE9 um array de inteiros ordenados crescentemente). Se o print n\xE3o mostrar as dezenas apostadas (como na tela de premia\xE7\xE3o do app Loterias Caixa), retorne [].
6. "drawnNumbers": se o documento exibir os n\xFAmeros sorteados (resultado oficial ou confer\xEAncia mostrando "N\xFAmeros sorteados"), extraia-os aqui como array de inteiros ordenados. Caso contr\xE1rio, retorne [].
7. "hitsCount": quantidade de acertos se informada (ou 0 se n\xE3o houver). Se houver m\xFAltiplos concursos em "contestResults", informe o maior ou primeiro acerto.
8. "prizeAmount": valor total do pr\xEAmio em reais como n\xFAmero decimal se informado (ou 0 se n\xE3o houver).
9. "summary": resumo curto em portugu\xEAs (m\xE1ximo 90 caracteres), ex: "App Loterias Caixa \xB7 Conc. #3831 \xB7 11 acertos (R$ 7,00)".`;
    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        documentKind: {
          type: Type.STRING,
          description: "One of: prize_receipt, bet_receipt, contest_result, unknown"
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
            required: ["contest", "hitsCount", "prizeAmount"]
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
      required: ["documentKind", "contest", "contestResults", "date", "lotteryType", "games", "drawnNumbers", "hitsCount", "prizeAmount", "summary"]
    };
    const extractSingleContestDigits = (val) => {
      const m = String(val || "").match(/\d{3,6}/);
      return m ? m[0] : "";
    };
    const analyzeSingleUnit = async (unit) => {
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
            responseMimeType: "application/json",
            responseSchema
          }
        });
        const rawText = (aiRes.text ?? "{}").trim().replace(/```json|```/gi, "").trim();
        let parsed = {};
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const m = rawText.match(/\{[\s\S]*\}/);
          if (m) parsed = JSON.parse(m[0]);
        }
        const cleanContest = extractSingleContestDigits(parsed.contest);
        const cleanGames = Array.isArray(parsed.games) ? parsed.games.map(
          (arr) => Array.isArray(arr) ? Array.from(new Set(arr.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 60))).sort((a, b) => a - b) : []
        ).filter((arr) => arr.length >= 6) : [];
        const cleanDrawn = Array.isArray(parsed.drawnNumbers) ? Array.from(new Set(parsed.drawnNumbers.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 60))).sort((a, b) => a - b) : [];
        const rawContestResults = [];
        if (Array.isArray(parsed.contestResults)) {
          const seenContests = /* @__PURE__ */ new Set();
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
        const parsedDate = parsed.date ? parseCaixaDate(parsed.date) : "";
        const resolvedLotteryType = parsed.lotteryType || lotteryType || "lotofacil";
        const resolvedDocKind = parsed.documentKind || (rawContestResults.length > 0 ? "prize_receipt" : "unknown");
        if (rawContestResults.length > 1) {
          return rawContestResults.map((cr, idx) => ({
            id: `${unit.id}_cr_${idx}`,
            fileName: `${unit.fileName} \xB7 Conc. #${cr.contest}`,
            originalName: unit.originalName,
            pageNumber: unit.pageNumber,
            totalPages: unit.totalPages,
            mimeType: unit.mimeType,
            dataUrl: unit.dataUrl,
            byteSize: unit.byteSize,
            analysis: {
              documentKind: resolvedDocKind === "unknown" ? "prize_receipt" : resolvedDocKind,
              contest: cr.contest,
              date: parsedDate,
              lotteryType: resolvedLotteryType,
              games: cleanGames,
              drawnNumbers: cleanDrawn,
              hitsCount: cr.hitsCount || Number(parsed.hitsCount) || 0,
              prizeAmount: cr.prizeAmount,
              summary: `Conc. #${cr.contest}${cr.hitsCount > 0 ? ` \xB7 ${cr.hitsCount} acertos` : ""}${cr.prizeAmount > 0 ? ` \xB7 R$ ${cr.prizeAmount.toFixed(2).replace(".", ",")}` : ""}`.slice(0, 120)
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
            summary: String(parsed.summary || "").slice(0, 120)
          }
        }];
      } catch (unitErr) {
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
          error: unitErr?.message || "Falha ao ler arquivo com IA",
          errorStatus: Number(unitErr?.status) || 500,
          analysis: {
            documentKind: "unknown",
            contest: "",
            date: "",
            lotteryType: lotteryType || "lotofacil",
            games: [],
            drawnNumbers: [],
            hitsCount: 0,
            prizeAmount: 0,
            summary: "N\xE3o foi poss\xEDvel extrair os dados automaticamente"
          }
        }];
      }
    };
    const analyzedItems = [];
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
        message: firstErr?.error || "N\xE3o foi poss\xEDvel analisar os arquivos enviados com a IA."
      });
    }
    res.json({
      success: true,
      items: analyzedItems
    });
  } catch (error) {
    console.error("[PDF Analyze] Erro geral:", error);
    res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Erro ao analisar PDFs de resultado com IA."
    });
  }
});
app2.post("/api/lotofacil/results", async (req, res) => {
  const contestNumber = req.body?.contest;
  const result = await fetchLotofacilContest(contestNumber);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(500).json({ success: false, message: "N\xE3o foi poss\xEDvel obter o resultado do concurso." });
  }
});
app2.post("/api/megasena/results", async (req, res) => {
  const contestNumber = req.body?.contest;
  const result = await fetchMegaSenaContest(contestNumber);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(500).json({ success: false, message: "N\xE3o foi poss\xEDvel obter o resultado do concurso." });
  }
});
app2.get("/api/lotofacil/contest/:contest", async (req, res) => {
  const contestParam = req.params.contest;
  const result = await fetchLotofacilContest(contestParam);
  if (result) {
    res.json({ success: true, result });
  } else {
    res.status(404).json({ success: false, message: "Concurso n\xE3o encontrado." });
  }
});
app2.post("/api/send-reminders", async (req, res) => {
  const { members } = req.body;
  try {
    for (const member of members) {
      if (member.email && member.paymentStatus === "Pendente") {
        await transporter.sendMail({
          from: process.env.SMTP_USER,
          to: member.email,
          subject: "Aviso de Pagamento Pendente - Bol\xE3o Lotof\xE1cil",
          text: `Ol\xE1 ${member.displayName || "membro"}, seu pagamento da cota do bol\xE3o est\xE1 pendente. Por favor, regularize via PIX no aplicativo.`
        });
      }
    }
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to send emails" });
  }
});
app2.post("/api/gemini/chat-assistant", async (req, res) => {
  const { question, chatHistory, poolContext, learnedKnowledge } = req.body;
  if (!question || typeof question !== "string") {
    return res.status(400).json({ success: false, message: "Pergunta n\xE3o fornecida." });
  }
  const formattedHistory = Array.isArray(chatHistory) ? chatHistory.map((m) => `${m.displayName || "Participante"}: ${m.text || "[Foto]"}`).join("\n") : "Nenhum hist\xF3rico recente.";
  const formattedLearnings = Array.isArray(learnedKnowledge) && learnedKnowledge.length > 0 ? learnedKnowledge.map((lk) => `- Pergunta/Tema: "${lk.question || lk.topic || "D\xFAvida"}" => Resposta Oficial do Administrador (${lk.author || "Clodas"}): "${lk.answer || lk.text}"`).join("\n") : "Nenhum aprendizado pr\xE9vio adicional salvo.";
  const prompt = `Voc\xEA \xE9 a IA Assistente Oficial do Bol\xE3o Amigos.
Sua miss\xE3o \xE9 responder automaticamente d\xFAvidas dos participantes sobre o bol\xE3o com base nas informa\xE7\xF5es oficiais, comunicados e respostas pr\xE9vias que voc\xEA APRENDEU com o Administrador Clodas e Conselheiros.

DADOS OFICIAIS DO BOL\xC3O:
- Modalidade: ${poolContext?.lotteryType || "Lotof\xE1cil"}
- Dias e Hor\xE1rios de Sorteio: ${poolContext?.drawSchedule || "Lotof\xE1cil corre de segunda a sexta e aos domingos (os sorteios de s\xE1bado passaram para domingo conforme nova agenda da Caixa, exceto feriados). Mega-Sena corre \xE0s ter\xE7as, quintas e domingos."}
- Data do Pr\xF3ximo Sorteio: ${poolContext?.nextDrawDate || "Consulte o calend\xE1rio oficial"}
- Concurso Vigente: ${poolContext?.currentContest || "Em andamento"}
- Valor da Cota: ${poolContext?.quotaValue || "R$ 5,00 por cota"}
- Chave PIX oficial para pagamento: ${poolContext?.pixKey || "11953292570 (Nome: Clodas / Bol\xE3o)"}
- Administrador do Grupo: Clodas

CONHECIMENTOS E RESPOSTAS QUE VOC\xCA APRENDEU COM O ADMINISTRADOR CLODAS / CONSELHEIROS:
${formattedLearnings}

HIST\xD3RICO RECENTE DE MENSAGENS E COMUNICADOS DO CHAT:
${formattedHistory}

PERGUNTA FEITA PELO PARTICIPANTE: "${question}"

REGRAS OBRIGAT\xD3RIAS PARA SUA RESPOSTA:
1. Responda de forma direta, clara e precisa \xE0 pergunta do participante. Se for sobre "quando corre" ou "pr\xF3ximo jogo", informe claramente a data, o dia e hor\xE1rio (20:00h).
2. Priorize as respostas APRENDIDAS com o Administrador/Conselheiro e os DADOS OFICIAIS. Se houver uma resposta aprendida sobre o tema, use-a com precis\xE3o!
3. Seja objetivo, direto, amig\xE1vel e educado.
4. Mantenha a resposta em portugu\xEAs e curta (m\xE1ximo 2 a 3 frases).`;
  try {
    const response = await generateWithFallback({
      contents: prompt,
      config: {
        systemInstruction: "Voc\xEA \xE9 a IA Assistente do Bol\xE3o Amigos. Responda de forma direta e amig\xE1vel.",
        temperature: 0.2
      }
    });
    const answer = response.text?.trim();
    if (answer) {
      return res.json({ success: true, answer });
    }
    throw new Error("Resposta vazia da IA");
  } catch (err) {
    console.error("Chat Assistant AI error, providing contextual smart fallback:", err);
    const qLower = question.toLowerCase();
    let fallbackAnswer = "Ol\xE1! O Administrador Clodas ou um Conselheiro responder\xE1 sua d\xFAvida em breve aqui no grupo.";
    if (qLower.includes("quando") || qLower.includes("corre") || qLower.includes("sorteio") || qLower.includes("horario") || qLower.includes("hor\xE1rio") || qLower.includes("dia") || qLower.includes("proximo") || qLower.includes("pr\xF3ximo")) {
      const nextDateStr = poolContext?.nextDrawDate ? ` O pr\xF3ximo sorteio ocorre em ${poolContext.nextDrawDate}.` : "";
      fallbackAnswer = `Os sorteios da Lotof\xE1cil acontecem de segunda a sexta e aos domingos (os sorteios de s\xE1bado agora s\xE3o realizados aos domingos pela Caixa, exceto feriados).${nextDateStr} Boa sorte a todos!`;
    } else if (qLower.includes("pix") || qLower.includes("chave") || qLower.includes("pagar") || qLower.includes("pagamento") || qLower.includes("cota") || qLower.includes("valor") || qLower.includes("quanto")) {
      fallbackAnswer = `O valor de cada cota \xE9 ${poolContext?.quotaValue || "R$ 5,00"}. A chave PIX oficial \xE9 ${poolContext?.pixKey || "11953292570 (Nome: Clodas)"}. Voc\xEA pode enviar o comprovante diretamente pelo app!`;
    } else if (qLower.includes("regra") || qLower.includes("norma") || qLower.includes("como funciona")) {
      fallbackAnswer = "Nosso bol\xE3o funciona com cotas de R$ 5,00. As apostas s\xE3o registradas na Caixa e conferidas automaticamente pelo aplicativo a cada concurso!";
    }
    res.json({ success: true, answer: fallbackAnswer });
  }
});
app2.post("/api/lotofacil/backtest", async (req, res) => {
  const { numbers } = req.body;
  if (!Array.isArray(numbers) || numbers.length < 15 || numbers.length > 20) {
    return res.status(400).json({ success: false, message: "Verifica\xE7\xE3o R\xEDgida: Quantidade de dezenas inv\xE1lida (m\xEDnimo 15, m\xE1ximo 20)." });
  }
  const uniqueBackend = new Set(numbers);
  if (uniqueBackend.size !== numbers.length) {
    return res.status(400).json({ success: false, message: "Verifica\xE7\xE3o R\xEDgida: Dezenas duplicadas rejeitadas automaticamente." });
  }
  for (const n of numbers) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 25) {
      return res.status(400).json({ success: false, message: `Verifica\xE7\xE3o R\xEDgida: Entrada simulada ou dezena inv\xE1lida detectada (${n}). Permitido apenas entre 01 e 25.` });
    }
  }
  const sortedNums = [...numbers].sort((a, b) => a - b).join(", ");
  const currentDate = (/* @__PURE__ */ new Date()).toLocaleDateString("pt-BR");
  const prompt = `Hoje \xE9 dia ${currentDate}. Analise o desempenho hist\xF3rico do jogo [${sortedNums}] em todos os concursos da Lotof\xE1cil da Caixa Econ\xF4mica Federal desde o concurso 1 at\xE9 o concurso MAIS RECENTE de hoje.
  
Sua tarefa \xE9 encontrar:
1. Se este jogo espec\xEDfico (as 15 ou mais dezenas) j\xE1 acertou 15 pontos em algum concurso. Se sim, qual concurso e data?
2. Quantas vezes este jogo acertou 14, 13, 12 e 11 pontos no hist\xF3rico total? (D\xEA n\xFAmeros exatos e atualizados at\xE9 o sorteio de hoje).
3. Qual foi o "Recorde de Pontos" e em qual concurso isso ocorreu?
4. Qual seria o saldo aproximado (Gasto vs Pr\xEAmios) se esse jogo fosse jogado em todos os concursos? (Considere o pre\xE7o atual da aposta e pr\xEAmios fixos de 11, 12 e 13).

Retorne estritamente um objeto JSON com esta estrutura:
{
  "hasHit15": true/false,
  "hit15Details": "Concurso XXXX (DD/MM/AAAA) ou null",
  "frequency": {
    "14": n\xFAmero,
    "13": n\xFAmero,
    "12": n\xFAmero,
    "11": n\xFAmero
  },
  "bestRecord": {
    "hits": n\xFAmero,
    "contest": "Concurso XXXX",
    "date": "DD/MM/AAAA"
  },
  "financialSummary": {
    "totalSpent": n\xFAmero,
    "totalWon": n\xFAmero,
    "netProfit": n\xFAmero
  }
}`;
  try {
    const response = await generateWithFallback({
      primaryModel: "gemini-4-hydrogen",
      fallbackModels: ["gemini-3.1-flash-lite"],
      contents: prompt,
      config: {
        tools: [{ googleSearch: {} }],
        toolConfig: { includeServerSideToolInvocations: true },
        responseMimeType: "application/json"
      }
    });
    const text = response.text || "";
    const cleanJson = text.replace(/```json|```/gi, "").trim();
    const data = JSON.parse(cleanJson);
    res.json({ success: true, analysis: data });
  } catch (error) {
    const errStatus = Number(error?.status) || 500;
    console.warn(`[Backtest] Falha ao processar hist\xF3rico (${errStatus}): ${error?.message || "Erro"}`);
    res.status(errStatus >= 400 ? errStatus : 500).json({
      success: false,
      message: error?.message || "N\xE3o foi poss\xEDvel consultar o hist\xF3rico da Lotof\xE1cil no momento."
    });
  }
});
app2.post("/api/public/upload-receipt", async (req, res) => {
  try {
    const { phone, name, imageBase64, mimeType } = req.body;
    if (!phone || !name || !imageBase64) {
      return res.status(400).json({ success: false, message: "Dados incompletos." });
    }
    await addDoc2(collection2(db, "pending_receipts"), {
      phone,
      name,
      imageBase64,
      mimeType: mimeType || "image/jpeg",
      createdAt: serverTimestamp2(),
      status: "pending"
    });
    try {
      const [usersSnap, membersSnap] = await Promise.all([
        getDocs2(query2(collection2(db, "users"), where("role", "==", "admin"))),
        getDocs2(query2(collection2(db, "members"), where("role", "==", "admin")))
      ]);
      const adminIds = /* @__PURE__ */ new Set();
      const mainAdminSnap = await getDocs2(query2(collection2(db, "users"), where("email", "==", "clodas12345@gmail.com")));
      mainAdminSnap.docs.forEach((d) => adminIds.add(d.id));
      usersSnap.docs.forEach((d) => adminIds.add(d.id));
      membersSnap.docs.forEach((d) => adminIds.add(d.id));
      for (const adminId of adminIds) {
        await addDoc2(collection2(db, "notifications"), {
          userId: adminId,
          title: "\u{1F4B8} Novo Comprovante PIX",
          message: `${name || "Participante"} (${phone || "Via App"}) enviou um comprovante. Clique para validar!`,
          type: "payment",
          targetPath: "/contatos?tab=receipts",
          read: false,
          createdAt: serverTimestamp2()
        });
      }
      if (adminIds.size === 0) {
        await addDoc2(collection2(db, "notifications"), {
          userId: "all",
          title: "\u{1F4B8} Novo Comprovante PIX",
          message: `${name || "Participante"} enviou um comprovante para valida\xE7\xE3o!`,
          type: "payment",
          targetPath: "/contatos?tab=receipts",
          read: false,
          createdAt: serverTimestamp2()
        });
      }
    } catch (notifErr) {
      console.warn("Erro ao criar notifica\xE7\xE3o de comprovante:", notifErr);
    }
    res.json({ success: true, message: "Comprovante enviado com sucesso!" });
  } catch (error) {
    console.error("Error public upload:", error);
    res.status(500).json({ success: false, message: "Erro ao processar envio." });
  }
});
app2.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    code: "NOT_FOUND",
    message: `Rota de API n\xE3o encontrada: ${req.method} ${req.originalUrl}`
  });
});
app2.use((err, _req, res, _next) => {
  console.error("Unhandled Server Error:", err);
  const status = Number(err?.status || err?.statusCode || 500) || 500;
  res.status(status).json({
    success: false,
    code: err?.code || "INTERNAL_SERVER_ERROR",
    message: err?.message || "Erro interno do servidor. Por favor, tente novamente."
  });
});
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app2.use(vite.middlewares);
  } else {
    app2.use(express.static("dist"));
    app2.get("*", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ success: false, code: "NOT_FOUND", message: "Endpoint n\xE3o encontrado." });
      }
      res.sendFile(path.resolve("dist", "index.html"));
    });
  }
  app2.listen(PORT, "0.0.0.0", () => {
    const hasGeminiKey = Boolean((process.env.GEMINI_API_KEY || "").trim());
    console.log(`[Server] Running on 0.0.0.0:${PORT} (NODE_ENV=${process.env.NODE_ENV || "development"}, geminiConfigured=${hasGeminiKey})`);
    if (!hasGeminiKey) {
      console.warn("[Server] Aviso: GEMINI_API_KEY n\xE3o configurada nas vari\xE1veis de ambiente do servidor.");
    }
  });
}
startServer();
