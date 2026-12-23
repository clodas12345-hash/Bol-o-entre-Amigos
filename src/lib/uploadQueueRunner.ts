export interface UploadErrorInfo {
  message: string;
  status?: number;
  code?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
  retryable: boolean;
}

export class UploadTimeoutError extends Error {
  status = 504;
  code = 'TIMEOUT';
  isTimeout = true;
  retryable = true;

  constructor(label: string, timeoutMs: number) {
    super(`Timeout após ${Math.round(timeoutMs / 1000)}s (${label})`);
    this.name = 'UploadTimeoutError';
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new UploadTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

export function formatUploadErrorMessage(rawMsg: string, status?: number): string {
  const cleaned = String(rawMsg || '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return status ? `HTTP ${status}: Erro ao processar arquivo` : 'Erro desconhecido ao processar arquivo';
  }

  const withStatus =
    status && status >= 400 && !cleaned.toLowerCase().includes(`http ${status}`) && !cleaned.includes(String(status))
      ? `HTTP ${status}: ${cleaned}`
      : cleaned;

  return withStatus.length > 240 ? `${withStatus.slice(0, 237)}...` : withStatus;
}

export function isRetryableUploadError(input: {
  message?: string;
  status?: number;
  code?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
}): boolean {
  const msg = String(input.message || '').toLowerCase();
  const code = String(input.code || '').toUpperCase();
  const status = Number(input.status || 0);

  // Erros permanentes explícitos por código
  if (
    code === 'MISSING_API_KEY' ||
    code === 'AUTH_ERROR' ||
    code === 'MODEL_NOT_FOUND' ||
    code === 'INVALID_FILE' ||
    code === 'NO_NUMBERS'
  ) {
    return false;
  }

  // Erros permanentes por conteúdo da mensagem
  if (
    msg.includes('nenhuma dezena') ||
    msg.includes('sem dezenas') ||
    msg.includes('no valid tens') ||
    msg.includes('não é uma imagem válida') ||
    msg.includes('formato de imagem não suportado') ||
    msg.includes('dimensões inválidas') ||
    msg.includes('limite 1mb') ||
    msg.includes('muito grande') ||
    msg.includes('chave da api gemini não configurada') ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission-denied') ||
    msg.includes('insufficient permissions') ||
    msg.includes('perday') ||
    msg.includes('generaterequestsperday')
  ) {
    return false;
  }

  // HTTP 4xx definitivos (exceto 408 Request Timeout e 429 Rate Limit)
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }

  // Timeout ou falha de rede transitória
  if (
    input.isTimeout ||
    input.isNetworkError ||
    code === 'TIMEOUT' ||
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }

  if (
    msg.includes('timeout') ||
    msg.includes('abort') ||
    msg.includes('failed to fetch') ||
    msg.includes('network') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('rate limit') ||
    msg.includes('temporariamente')
  ) {
    return true;
  }

  return false;
}

export function computeRetryBackoffMs(
  attempt: number,
  baseDelayMs = 1500,
  maxDelayMs = 8000
): number {
  const safeAttempt = Math.max(1, attempt);
  return Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt - 1));
}

export type ItemProcessOutcome =
  | { outcome: 'success' }
  | { outcome: 'duplicate' }
  | { outcome: 'error'; error: UploadErrorInfo };

export interface SequentialRunnerOptions {
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  itemTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isAlreadyCompleted?: (id: string) => boolean;
  onAttemptStart?: (id: string, attempt: number, maxAttempts: number) => void;
  onRetryScheduled?: (id: string, nextAttempt: number, maxAttempts: number, delayMs: number, error: UploadErrorInfo) => void;
  onItemFinalized?: (id: string, result: ItemProcessOutcome, attemptsUsed: number) => void;
  onRunningChange?: (isRunning: boolean) => void;
  processItem: (id: string, attempt: number, maxAttempts: number) => Promise<ItemProcessOutcome>;
}

export interface SequentialRunnerSnapshot {
  isRunning: boolean;
  activeId: string | null;
  pendingIds: string[];
  completedIds: string[];
  failedIds: string[];
  attemptsById: Record<string, number>;
  maxConcurrencyObserved: number;
}

export function createSequentialQueueRunner(options: SequentialRunnerOptions) {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 1500);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 8000);
  const itemTimeoutMs = Math.max(50, options.itemTimeoutMs ?? 90000);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));

  let isRunning = false;
  let activeId: string | null = null;
  let activeWorkers = 0;
  let maxConcurrencyObserved = 0;
  const pendingQueue: string[] = [];
  const pendingSet = new Set<string>();
  const completedSet = new Set<string>();
  const failedSet = new Set<string>();
  const attemptsMap = new Map<string, number>();
  let drainPromise: Promise<void> | null = null;

  const normalizeThrownError = (err: any): UploadErrorInfo => {
    const isTimeout = Boolean(err?.isTimeout || err?.name === 'UploadTimeoutError' || err?.name === 'AbortError');
    const status = Number(err?.status || (isTimeout ? 504 : 0)) || undefined;
    const code = err?.code || (isTimeout ? 'TIMEOUT' : undefined);
    const rawMsg = err?.message || String(err || 'Erro inesperado durante processamento');
    const message = formatUploadErrorMessage(rawMsg, status);
    const isNetworkError = Boolean(
      err?.isNetworkError ||
      rawMsg.toLowerCase().includes('failed to fetch') ||
      rawMsg.toLowerCase().includes('network')
    );
    return {
      message,
      status,
      code,
      isTimeout,
      isNetworkError,
      retryable: isRetryableUploadError({ message, status, code, isTimeout, isNetworkError })
    };
  };

  const runLoop = async (): Promise<void> => {
    isRunning = true;
    options.onRunningChange?.(true);

    try {
      while (pendingQueue.length > 0) {
        const id = pendingQueue.shift()!;
        pendingSet.delete(id);

        if (completedSet.has(id) || options.isAlreadyCompleted?.(id)) {
          completedSet.add(id);
          failedSet.delete(id);
          continue;
        }

        activeId = id;
        failedSet.delete(id);
        let attemptsUsed = 0;
        let finalResult: ItemProcessOutcome = {
          outcome: 'error',
          error: { message: 'Processamento não concluído', retryable: false }
        };

        try {
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            attemptsUsed = attempt;
            attemptsMap.set(id, attempt);
            options.onAttemptStart?.(id, attempt, maxAttempts);

            activeWorkers++;
            if (activeWorkers > maxConcurrencyObserved) {
              maxConcurrencyObserved = activeWorkers;
            }

            let stepResult: ItemProcessOutcome;
            try {
              stepResult = await withTimeout(
                options.processItem(id, attempt, maxAttempts),
                itemTimeoutMs,
                `item ${id} - tentativa ${attempt}/${maxAttempts}`
              );
            } catch (err: any) {
              stepResult = {
                outcome: 'error',
                error: normalizeThrownError(err)
              };
            } finally {
              activeWorkers = Math.max(0, activeWorkers - 1);
            }

            finalResult = stepResult;

            if (stepResult.outcome === 'success' || stepResult.outcome === 'duplicate') {
              completedSet.add(id);
              failedSet.delete(id);
              break;
            }

            const canRetry = stepResult.error.retryable && attempt < maxAttempts;
            if (!canRetry) {
              failedSet.add(id);
              break;
            }

            const delayMs = computeRetryBackoffMs(attempt, baseBackoffMs, maxBackoffMs);
            options.onRetryScheduled?.(id, attempt + 1, maxAttempts, delayMs, stepResult.error);
            if (delayMs > 0) {
              await sleep(delayMs);
            }
          }
        } finally {
          if (finalResult.outcome === 'error') {
            failedSet.add(id);
          }
          activeId = null;
          options.onItemFinalized?.(id, finalResult, attemptsUsed);
        }
      }
    } finally {
      activeId = null;
      isRunning = false;
      drainPromise = null;
      options.onRunningChange?.(false);
    }
  };

  const enqueue = (ids: string[], allowRetryFailed = false): Promise<void> => {
    for (const id of ids) {
      if (!id) continue;
      if (completedSet.has(id) || options.isAlreadyCompleted?.(id)) continue;
      if (activeId === id || pendingSet.has(id)) continue;
      if (!allowRetryFailed && failedSet.has(id)) continue;
      if (allowRetryFailed) {
        failedSet.delete(id);
      }
      pendingQueue.push(id);
      pendingSet.add(id);
    }

    if (!isRunning && pendingQueue.length > 0) {
      drainPromise = runLoop();
    }

    return drainPromise ?? Promise.resolve();
  };

  const forget = (id: string) => {
    pendingSet.delete(id);
    const idx = pendingQueue.indexOf(id);
    if (idx >= 0) pendingQueue.splice(idx, 1);
    completedSet.delete(id);
    failedSet.delete(id);
    attemptsMap.delete(id);
  };

  const clearState = () => {
    pendingQueue.length = 0;
    pendingSet.clear();
    completedSet.clear();
    failedSet.clear();
    attemptsMap.clear();
  };

  const getSnapshot = (): SequentialRunnerSnapshot => ({
    isRunning,
    activeId,
    pendingIds: [...pendingQueue],
    completedIds: Array.from(completedSet),
    failedIds: Array.from(failedSet),
    attemptsById: Object.fromEntries(attemptsMap.entries()),
    maxConcurrencyObserved
  });

  return {
    enqueue,
    forget,
    clearState,
    getSnapshot,
    isRunning: () => isRunning
  };
}

export type QueueItemStatus = 'pending' | 'compressing' | 'ocr' | 'saving' | 'success' | 'duplicate' | 'error';

export interface DerivedQueueCounters {
  total: number;
  success: number;
  duplicate: number;
  error: number;
  pending: number;
  active: number;
  completed: number;
  remaining: number;
  progressPercent: number;
}

export function computeQueueCounters(
  items: Array<{ status: QueueItemStatus }>,
  archivedSuccess = 0,
  archivedDuplicate = 0
): DerivedQueueCounters {
  let activeSuccess = 0;
  let activeDuplicate = 0;
  let error = 0;
  let pending = 0;
  let active = 0;

  for (const item of items) {
    if (item.status === 'success') activeSuccess++;
    else if (item.status === 'duplicate') activeDuplicate++;
    else if (item.status === 'error') error++;
    else if (item.status === 'pending') pending++;
    else active++;
  }

  const success = archivedSuccess + activeSuccess;
  const duplicate = archivedDuplicate + activeDuplicate;
  const completed = success + duplicate + error;
  const remaining = pending + active;
  const total = completed + remaining;
  const progressPercent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;

  return {
    total,
    success,
    duplicate,
    error,
    pending,
    active,
    completed,
    remaining,
    progressPercent
  };
}
