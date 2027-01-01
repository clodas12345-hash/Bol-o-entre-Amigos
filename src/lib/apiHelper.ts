import { Capacitor } from '@capacitor/core';
import { db } from './firebase';
import { collection, doc, setDoc, getDocs, query, orderBy, limit, where } from 'firebase/firestore';
import { logSystemError } from './systemErrorLogger';

// URL base do backend permanente (ex.: Render), configurada via variável de ambiente VITE_API_URL no build.
// Nunca utiliza URLs temporárias do Google AI Studio em produção.
export const BACKEND_BASE_URL = String(import.meta.env.VITE_API_URL || '')
  .trim()
  .replace(/\/+$/, '');

export function isExternalBackendConfigured(): boolean {
  return BACKEND_BASE_URL.length > 0;
}

/**
 * Retorna a URL completa para chamadas de API, garantindo compatibilidade entre:
 * - APK Android / Capacitor (usa VITE_API_URL apontando para o backend permanente)
 * - Navegador Web / Preview (usa rotas relativas /api na mesma origem)
 */
export function getApiUrl(endpoint: string): string {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  
  if (typeof window === 'undefined') {
    return BACKEND_BASE_URL ? `${BACKEND_BASE_URL}${cleanEndpoint}` : cleanEndpoint;
  }

  const isNative = Capacitor.isNativePlatform();
  const isLocalOrigin = 
    window.location.hostname === 'localhost' || 
    window.location.hostname === '127.0.0.1' || 
    window.location.protocol === 'capacitor:' || 
    window.location.protocol === 'ionic:' ||
    window.location.protocol === 'file:';

  if ((isNative || isLocalOrigin) && BACKEND_BASE_URL) {
    return `${BACKEND_BASE_URL}${cleanEndpoint}`;
  }

  return cleanEndpoint;
}

/**
 * Executa um fetch seguro com timeout e validação rigorosa de JSON,
 * evitando erros do tipo "Unexpected token '<', '<!DOCTYPE '... is not valid JSON"
 */
export async function safeFetchJson<T = any>(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = 15000
): Promise<{
  success: boolean;
  data?: T;
  message?: string;
  status?: number;
  isTimeout?: boolean;
  isNetworkError?: boolean;
}> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        ...(options.headers || {})
      }
    });

    clearTimeout(timeoutId);

    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();

    // Se a resposta começou com HTML (ex: <!DOCTYPE ou <html) ou não é JSON
    if (text.trim().startsWith('<') || (!contentType.includes('application/json') && !contentType.includes('text/json'))) {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 120);
      console.warn(`[SafeFetch] Resposta inesperada (HTTP ${res.status}, ${contentType || 'sem content-type'}) de ${url}:`, snippet);
      const statusLabel = `HTTP ${res.status || 'desconhecido'}`;
      const detail = snippet
        ? `${statusLabel} (${contentType || 'não-JSON'}): ${snippet}`
        : `${statusLabel} (resposta não-JSON do servidor)`;
      return {
        success: false,
        status: res.status,
        message: detail
      };
    }

    try {
      const json = JSON.parse(text);
      if (!res.ok) {
        const apiMsg = json?.message || json?.error?.message || json?.error || `Erro HTTP ${res.status}`;
        return {
          success: false,
          status: res.status,
          data: json,
          message: `HTTP ${res.status}: ${apiMsg}`
        };
      }
      return {
        success: true,
        status: res.status,
        data: json
      };
    } catch (parseErr: any) {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 100);
      console.warn(`[SafeFetch] Erro de parse JSON em ${url}:`, parseErr);
      return {
        success: false,
        status: res.status,
        message: `HTTP ${res.status}: JSON inválido (${parseErr?.message || snippet || 'sem detalhe'})`
      };
    }
  } catch (err: any) {
    clearTimeout(timeoutId);
    void logSystemError('API', err, `Requisição HTTP (${url.substring(0, 60)})`);
    if (err?.name === 'AbortError') {
      return {
        success: false,
        status: 504,
        isTimeout: true,
        message: `Timeout após ${Math.round(timeoutMs / 1000)}s ao chamar ${url}`
      };
    }
    const rawMsg = err?.message || String(err || 'Erro de rede desconhecido');
    return {
      success: false,
      isNetworkError: true,
      message: `Falha de rede (${rawMsg}) ao acessar ${url}`
    };
  }
}

export interface LotteryResultData {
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
  prize6Winners?: number;
  prize6Amount?: number;
  prize5Winners?: number;
  prize5Amount?: number;
  prize4Winners?: number;
  prize4Amount?: number;
  createdAt?: any;
  isManual?: boolean;
}

/**
 * Busca o resultado oficial da Loteria (Lotofácil ou Mega-Sena) diretamente de múltiplas fontes:
 * 1. Backend no Cloud Run (/api/lotofacil/results ou /api/megasena/results)
 * 2. API Pública BrasilAPI (https://brasilapi.com.br/api/loterias/v1/...)
 * 3. API Pública Heroku LoteriasCaixa
 * 4. API Pública Guidi Loterias
 * 5. API Oficial da Caixa Econômica Federal
 * 
 * Ao encontrar um sorteio oficial válido, salva automaticamente no Firestore para sincronizar todos os aparelhos.
 */
export async function fetchLotteryResultDirectly(
  type: 'lotofacil' | 'megasena',
  contestNumber?: number | string
): Promise<LotteryResultData | null> {
  const isMega = type === 'megasena';
  const expectedNumbersCount = isMega ? 6 : 15;
  const isLatest = !contestNumber || contestNumber === 'latest' || contestNumber === 0 || contestNumber === '0';
  const contestParam = isLatest ? '' : String(contestNumber);

  // 1. Tenta pelo Backend Cloud Run primeiro
  try {
    const backendUrl = getApiUrl(isMega ? '/api/megasena/results' : '/api/lotofacil/results');
    const backendRes = await safeFetchJson<{ success: boolean; result?: LotteryResultData }>(
      backendUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contest: isLatest ? 'latest' : String(contestNumber) })
      },
      8000
    );

    if (backendRes.success && backendRes.data?.result) {
      const res = backendRes.data.result;
      if (Array.isArray(res.numbers) && res.numbers.length === expectedNumbersCount && Number(res.contest) > 0) {
        console.log(`[Lottery] Resultado ${type} #${res.contest} obtido via Backend`);
        await saveResultToFirestore(type, res);
        return res;
      }
    }
  } catch (err) {
    console.warn(`[Lottery] Backend falhou para ${type}, tentando fontes diretas:`, err);
  }

  // 2. Fontes Públicas Diretas de Contingência
  const publicEndpoints = isMega
    ? [
        `https://brasilapi.com.br/api/loterias/v1/megasena/${contestParam}`,
        `https://loteriascaixa-api.herokuapp.com/api/megasena/${isLatest ? 'latest' : contestParam}`,
        `https://api.guidi.dev.br/loteria/megasena/${isLatest ? 'ultimo' : contestParam}`,
        `https://servicebus2.caixa.gov.br/portaldeloterias/api/megasena/${contestParam}`
      ]
    : [
        `https://brasilapi.com.br/api/loterias/v1/lotofacil/${contestParam}`,
        `https://loteriascaixa-api.herokuapp.com/api/lotofacil/${isLatest ? 'latest' : contestParam}`,
        `https://api.guidi.dev.br/loteria/lotofacil/${isLatest ? 'ultimo' : contestParam}`,
        `https://servicebus2.caixa.gov.br/portaldeloterias/api/lotofacil/${contestParam}`
      ];

  for (const url of publicEndpoints) {
    try {
      const apiRes = await safeFetchJson<any>(url, { method: 'GET' }, 7000);
      if (!apiRes.success || !apiRes.data) continue;

      const data = apiRes.data;
      const rawNumbers = data.dezenas || data.listaDezenas || data.resultado || data.numeros || data.numbers;

      if (Array.isArray(rawNumbers) && rawNumbers.length === expectedNumbersCount) {
        const numbers = rawNumbers.map((n: any) => Number(n)).sort((a: number, b: number) => a - b);
        const contestNum = Number(data.concurso || data.numero || data.contest || contestNumber);
        const rawDate = data.data || data.dataApuracao || data.data_concurso || data.date;
        const now = new Date();
        let drawDate = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
        if (rawDate) {
          const clean = String(rawDate).trim().split('T')[0];
          if (clean.includes('-')) {
            const p = clean.split('-');
            if (p.length === 3) {
              drawDate = p[0].length === 4 ? `${p[2].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[0]}` : `${p[0].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[2]}`;
            }
          } else if (clean.includes('/')) {
            const p = clean.split('/');
            if (p.length === 3) {
              drawDate = p[0].length === 4 ? `${p[2].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[0]}` : `${p[0].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[2]}`;
            }
          }
        }

        if (contestNum > 0) {
          const prizeFields: Record<string, number> = {};
          const rateioList = data.listaRateioPremio || data.premiacoes || data.rateio;
          if (Array.isArray(rateioList)) {
            for (const p of rateioList) {
              const faixa = String(p.descricaoFaixa || p.descricao || p.faixa || '').toLowerCase();
              const winners = Number(p.numeroDeGanhadores || p.ganhadores) || 0;
              const amount = Number(p.valorPremio || p.valor) || 0;
              if (isMega) {
                if (faixa.includes('6') || faixa.includes('sena') || faixa.includes('1º')) {
                  prizeFields.prize6Winners = winners;
                  prizeFields.prize6Amount = amount;
                } else if (faixa.includes('5') || faixa.includes('quina') || faixa.includes('2º')) {
                  prizeFields.prize5Winners = winners;
                  prizeFields.prize5Amount = amount;
                } else if (faixa.includes('4') || faixa.includes('quadra') || faixa.includes('3º')) {
                  prizeFields.prize4Winners = winners;
                  prizeFields.prize4Amount = amount;
                }
              } else {
                if (faixa.includes('15')) { prizeFields.prize15Winners = winners; prizeFields.prize15Amount = amount; }
                else if (faixa.includes('14')) { prizeFields.prize14Winners = winners; prizeFields.prize14Amount = amount; }
                else if (faixa.includes('13')) { prizeFields.prize13Winners = winners; prizeFields.prize13Amount = amount; }
                else if (faixa.includes('12')) { prizeFields.prize12Winners = winners; prizeFields.prize12Amount = amount; }
                else if (faixa.includes('11')) { prizeFields.prize11Winners = winners; prizeFields.prize11Amount = amount; }
              }
            }
          }

          const rawNextDate = data.dataProximoConcurso || data.data_proximo_concurso || data.nextDrawDate;
          let nextDrawDate = '';
          if (rawNextDate) {
            const cleanNext = String(rawNextDate).trim().split('T')[0];
            if (cleanNext.includes('-')) {
              const p = cleanNext.split('-');
              if (p.length === 3) {
                nextDrawDate = p[0].length === 4 ? `${p[2].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[0]}` : `${p[0].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[2]}`;
              }
            } else if (cleanNext.includes('/')) {
              const p = cleanNext.split('/');
              if (p.length === 3) {
                nextDrawDate = p[0].length === 4 ? `${p[2].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[0]}` : `${p[0].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[2]}`;
              }
            }
          }

          const formatted: LotteryResultData = {
            contest: contestNum,
            date: drawDate,
            numbers,
            accumulated: !!(data.acumulado || data.acumulou),
            nextEstimatedPrize: Number(data.valorEstimadoProximoConcurso || data.valorEstimado || data.valorAcumuladoProximoConcurso) || 0,
            ...(nextDrawDate ? { nextDrawDate } : {}),
            ...prizeFields,
            createdAt: new Date(),
            isManual: false
          };

          console.log(`[Lottery] Resultado oficial ${type} #${contestNum} obtido de: ${url}`);
          await saveResultToFirestore(type, formatted);
          return formatted;
        }
      }
    } catch (endpointErr) {
      console.warn(`[Lottery] Falha no endpoint ${url}:`, endpointErr);
    }
  }

  return null;
}

/**
 * Salva o resultado no Firestore se for oficial e válido
 */
async function saveResultToFirestore(type: 'lotofacil' | 'megasena', data: LotteryResultData): Promise<void> {
  try {
    const colName = type === 'megasena' ? 'megasena_results' : 'lotofacil_results';
    const contestDocId = String(data.contest);
    await setDoc(doc(db, colName, contestDocId), {
      ...data,
      updatedAt: new Date()
    }, { merge: true });
    
    // Atualiza cache local
    localStorage.setItem(`bolao_cache_${type}_latest_result`, JSON.stringify(data));
  } catch (err) {
    console.warn(`[Lottery] Não foi possível salvar resultado de ${type} no Firestore:`, err);
  }
}
