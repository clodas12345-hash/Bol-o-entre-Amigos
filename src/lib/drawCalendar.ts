import holidaysData from '../data/holidays.json';

export interface HolidayInfo {
  isHoliday: boolean;
  name?: string;
}

export interface DrawDayInfo {
  isDraw: boolean;
  reason?: string;
  isHoliday?: boolean;
  isCustomBlocked?: boolean;
  isWeekendNoDraw?: boolean;
}

export interface NextDrawResult {
  date: Date;
  dateFormatted: string;
  wasShifted: boolean;
  reason?: string;
  skippedDaysCount: number;
}

export interface DrawSequenceItem {
  contestIndex: number;
  date: Date;
  dateFormatted: string;
  dayName: string;
  isHoliday: boolean;
  holidayName?: string;
}

export type CustomBlockedDatesMap = Record<string, string>;

export const CUSTOM_BLOCKED_DATES_STORAGE_KEY = 'bolao_custom_blocked_draw_dates';

export function getStoredCustomBlockedDates(): CustomBlockedDatesMap {
  try {
    const raw = localStorage.getItem(CUSTOM_BLOCKED_DATES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveStoredCustomBlockedDates(map: CustomBlockedDatesMap): void {
  try {
    localStorage.setItem(CUSTOM_BLOCKED_DATES_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

/**
 * Normaliza um objeto Date para YYYY-MM-DD em fuso horário local
 */
export function formatDateToYYYYMMDD(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Formata data no padrão brasileiro (DD/MM/YYYY)
 */
export function formatDateBR(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
}

/**
 * Converte data em formato brasileiro (DD/MM/YYYY) ou ISO (YYYY-MM-DD) para YYYY-MM-DD
 */
export function parseToYYYYMMDD(dateStr?: string | null): string | null {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const clean = dateStr.trim().split('T')[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  if (clean.includes('/')) {
    const parts = clean.split('/');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
      }
      return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    }
  }
  return null;
}

/**
 * Nome do dia da semana em Português
 */
export function getDayNameBR(date: Date): string {
  const days = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
  return days[date.getDay()];
}

/**
 * Calcula a data da Páscoa para determinado ano (Algoritmo de Meeus/Jones/Butcher)
 */
function getEasterDate(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1; // 0-indexed
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month, day);
}

/**
 * Verifica se uma data é Feriado Nacional Brasileiro (estático do JSON ou dinâmico)
 */
export function isNationalHoliday(date: Date): HolidayInfo {
  const dateStr = formatDateToYYYYMMDD(date);

  // 1. Checa no arquivo JSON configurado
  const foundInJson = holidaysData.nationalHolidays.find(h => h.date === dateStr);
  if (foundInJson) {
    return { isHoliday: true, name: foundInJson.name };
  }

  // 2. Feriados móveis calculados dinamicamente baseados na Páscoa
  const year = date.getFullYear();
  const easter = getEasterDate(year);

  // Sexta-feira Santa (-2 dias da Páscoa)
  const goodFriday = new Date(easter);
  goodFriday.setDate(easter.getDate() - 2);
  if (formatDateToYYYYMMDD(goodFriday) === dateStr) {
    return { isHoliday: true, name: 'Sexta-feira Santa' };
  }

  // Segunda de Carnaval (-48 dias da Páscoa)
  const carnivalMon = new Date(easter);
  carnivalMon.setDate(easter.getDate() - 48);
  if (formatDateToYYYYMMDD(carnivalMon) === dateStr) {
    return { isHoliday: true, name: 'Carnaval' };
  }

  // Terça de Carnaval (-47 dias da Páscoa)
  const carnivalTue = new Date(easter);
  carnivalTue.setDate(easter.getDate() - 47);
  if (formatDateToYYYYMMDD(carnivalTue) === dateStr) {
    return { isHoliday: true, name: 'Carnaval' };
  }

  // Corpus Christi (+60 dias da Páscoa)
  const corpusChristi = new Date(easter);
  corpusChristi.setDate(easter.getDate() + 60);
  if (formatDateToYYYYMMDD(corpusChristi) === dateStr) {
    return { isHoliday: true, name: 'Corpus Christi' };
  }

  // 3. Feriados fixos recorrentes
  const month = date.getMonth() + 1;
  const day = date.getDate();

  if (month === 1 && day === 1) return { isHoliday: true, name: 'Confraternização Universal' };
  if (month === 4 && day === 21) return { isHoliday: true, name: 'Tiradentes' };
  if (month === 5 && day === 1) return { isHoliday: true, name: 'Dia do Trabalho' };
  if (month === 9 && day === 7) return { isHoliday: true, name: 'Independência do Brasil' };
  if (month === 10 && day === 12) return { isHoliday: true, name: 'Nossa Senhora Aparecida' };
  if (month === 11 && day === 2) return { isHoliday: true, name: 'Finados' };
  if (month === 11 && day === 15) return { isHoliday: true, name: 'Proclamação da República' };
  if (month === 11 && day === 20) return { isHoliday: true, name: 'Dia da Consciência Negra' };
  if (month === 12 && day === 25) return { isHoliday: true, name: 'Natal' };
  if (month === 12 && day === 31) return { isHoliday: true, name: 'Véspera de Ano Novo (Sem Sorteio Caixa)' };

  return { isHoliday: false };
}

export interface SpecialDrawOverride {
  lotteryType: 'lotofacil' | 'megasena';
  contestNumber?: number;
  drawHour: number;
  label: string;
}

/**
 * Exceções oficiais confirmadas no Calendário da Caixa Econômica Federal
 * (ex.: Mega da Virada 2026 #3100 transferida para 01/01/2027 às 11h00)
 */
export const SPECIAL_CAIXA_DRAW_DATES: Record<string, SpecialDrawOverride> = {
  '2027-01-01': {
    lotteryType: 'megasena',
    contestNumber: 3100,
    drawHour: 11,
    label: 'Sorteio Especial Mega da Virada #3100 (11h00)'
  }
};

export function getSpecialDrawOverride(
  date: Date,
  lotteryType?: 'lotofacil' | 'megasena'
): SpecialDrawOverride | null {
  const dateKey = formatDateToYYYYMMDD(date);
  const special = SPECIAL_CAIXA_DRAW_DATES[dateKey];
  if (!special) return null;
  if (lotteryType && special.lotteryType !== lotteryType) return null;
  return special;
}

/**
 * Checa se determinado dia é um dia válido para realização de sorteio da loteria especificada
 * Regras Oficiais da Caixa Econômica Federal (conforme site das Loterias Caixa):
 * - Lotofácil: Segunda a Sexta (a partir das 21h) e Domingos (a partir das 11h) [Dias 0, 1, 2, 3, 4, 5] — Sem sorteio aos Sábados (6)
 * - Mega-Sena: Terça e Quinta (a partir das 21h) e Domingos (a partir das 11h) [Dias 0, 2, 4] — Sem sorteio aos Sábados (6)
 */
export function isDrawDay(
  date: Date,
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil',
  customBlockedDates?: CustomBlockedDatesMap
): DrawDayInfo {
  const dayOfWeek = date.getDay(); // 0 = Domingo, 6 = Sábado
  const dateKey = formatDateToYYYYMMDD(date);
  const blockedMap = customBlockedDates ?? getStoredCustomBlockedDates();

  // 0. Bloqueio manual explícito tem prioridade máxima
  if (blockedMap && blockedMap[dateKey]) {
    return {
      isDraw: false,
      reason: blockedMap[dateKey] || 'Dia sem sorteio (bloqueio manual)',
      isCustomBlocked: true
    };
  }

  // 0.1. Exceções especiais oficiais da Caixa (ex.: Mega da Virada #3100 em 01/01/2027 às 11h)
  const specialDraw = getSpecialDrawOverride(date, lotteryType);
  if (specialDraw) {
    return { isDraw: true, reason: specialDraw.label };
  }

  // 1. Sábado não possui sorteio regular nesta agenda
  if (dayOfWeek === 6) {
    return { isDraw: false, reason: 'Sábado (Sem sorteio regular da Caixa)', isWeekendNoDraw: true };
  }

  // 2. Dias da semana válidos por modalidade
  const isMegaSena = lotteryType === 'megasena';
  const allowedDays = isMegaSena ? [0, 2, 4] : [0, 1, 2, 3, 4, 5]; // Lotofácil: Dom, Seg, Ter, Qua, Qui, Sex (0..5)

  if (!allowedDays.includes(dayOfWeek)) {
    return {
      isDraw: false,
      reason: isMegaSena ? 'Sem sorteio de Mega-Sena (ocorre Ter, Qui e Dom)' : 'Sorteio indisponível no dia',
      isWeekendNoDraw: true
    };
  }

  // 3. Checagem de Feriado Nacional
  const holiday = isNationalHoliday(date);
  if (holiday.isHoliday) {
    return {
      isDraw: false,
      reason: `Feriado Nacional: ${holiday.name}`,
      isHoliday: true
    };
  }

  return { isDraw: true };
}

/**
 * Retorna a próxima data válida de sorteio a partir de uma data inicial, pulando fins de semana sem sorteio, feriados e bloqueios manuais
 */
export function getNextDrawDate(
  fromDate: Date,
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil',
  customBlockedDates?: CustomBlockedDatesMap
): NextDrawResult {
  const target = new Date(fromDate);
  target.setHours(0, 0, 0, 0);

  let skippedCount = 0;
  let wasShifted = false;
  let firstReason = '';
  let safetyLimit = 0;

  while (safetyLimit < 365) {
    safetyLimit++;
    const check = isDrawDay(target, lotteryType, customBlockedDates);
    if (check.isDraw) {
      break;
    }
    if (!wasShifted) {
      wasShifted = true;
      firstReason = check.reason || 'Dia sem sorteio';
    }
    target.setDate(target.getDate() + 1);
    skippedCount++;
  }

  return {
    date: target,
    dateFormatted: formatDateBR(target),
    wasShifted,
    reason: firstReason,
    skippedDaysCount: skippedCount
  };
}

/**
 * Gera uma sequência válida de N datas de sorteio consecutivas (ex: para Teimosinha),
 * saltando automaticamente dias sem sorteio, feriados nacionais e bloqueios manuais.
 */
export function getValidDrawSequence(
  startDate: Date,
  count: number = 1,
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil',
  customBlockedDates?: CustomBlockedDatesMap
): DrawSequenceItem[] {
  const sequence: DrawSequenceItem[] = [];
  const curr = new Date(startDate);
  curr.setHours(0, 0, 0, 0);

  let index = 0;
  let safetyLimit = 0;

  while (index < count && safetyLimit < 365) {
    safetyLimit++;
    const drawCheck = isDrawDay(curr, lotteryType, customBlockedDates);
    const holidayCheck = isNationalHoliday(curr);

    if (drawCheck.isDraw) {
      sequence.push({
        contestIndex: index + 1,
        date: new Date(curr),
        dateFormatted: formatDateBR(curr),
        dayName: getDayNameBR(curr),
        isHoliday: holidayCheck.isHoliday,
        holidayName: holidayCheck.name
      });
      index++;
    }

    curr.setDate(curr.getDate() + 1);
  }

  return sequence;
}

export interface PlannedDrawDay {
  type: 'draw';
  drawIndex: number;
  contestNumber: number;
  date: Date;
  dateKey: string;
  dateFormatted: string;
  monthRef: string;
  dayName: string;
  shortDayName: string;
  drawTime: string;
  existingGamesCount: number;
  existingGamesCost: number;
}

export interface EliminatedCalendarDay {
  type: 'skipped';
  date: Date;
  dateKey: string;
  dateFormatted: string;
  dayName: string;
  shortDayName: string;
  reason: string;
  isHoliday: boolean;
  isCustomBlocked: boolean;
  isWeekendNoDraw: boolean;
}

export type DrawTimelineEntry = PlannedDrawDay | EliminatedCalendarDay;

export interface TenDayDrawPlan {
  validDays: PlannedDrawDay[];
  skippedDays: EliminatedCalendarDay[];
  timeline: DrawTimelineEntry[];
  summary: {
    totalDrawDays: number;
    totalSkippedDays: number;
    totalCalendarSpanDays: number;
    coveredDrawDays: number;
    startContest: number;
    endContest: number;
    startDateFormatted: string;
    endDateFormatted: string;
  };
}

/**
 * Gera o plano completo dos próximos N dias letivos de jogos (padrão 10 dias letivos),
 * eliminando automaticamente dias sem sorteio da Caixa, feriados nacionais e bloqueios customizados,
 * associando os números de concurso e verificando jogos já registrados no sistema.
 */
export function generateTenDayDrawPlan(params: {
  startDate: Date;
  endDate?: Date;
  startContestNumber: number;
  targetDrawDaysCount?: number;
  lotteryType?: 'lotofacil' | 'megasena';
  customBlockedDates?: CustomBlockedDatesMap;
  existingGames?: any[];
}): TenDayDrawPlan {
  const {
    startDate,
    endDate,
    startContestNumber,
    targetDrawDaysCount = 10,
    lotteryType = 'lotofacil',
    customBlockedDates,
    existingGames = []
  } = params;

  const hasEndDate = Boolean(endDate && !isNaN(endDate.getTime()));
  const targetCount = Math.max(1, Math.min(180, Math.floor(targetDrawDaysCount)));
  const baseContest = Math.max(1, Math.floor(startContestNumber || 1));

  const curr = new Date(startDate);
  curr.setHours(0, 0, 0, 0);

  const endLimit = hasEndDate ? new Date(endDate!) : null;
  if (endLimit) {
    endLimit.setHours(0, 0, 0, 0);
    if (endLimit < curr) {
      endLimit.setTime(curr.getTime());
    }
  }

  const validDays: PlannedDrawDay[] = [];
  const skippedDays: EliminatedCalendarDay[] = [];
  const timeline: DrawTimelineEntry[] = [];

  const toDateKey = (gDateRaw: any): string => {
    if (!gDateRaw) return '';
    try {
      let d: Date;
      if (typeof gDateRaw.toDate === 'function') d = gDateRaw.toDate();
      else if (gDateRaw.seconds) d = new Date(gDateRaw.seconds * 1000);
      else d = new Date(gDateRaw);
      if (isNaN(d.getTime())) return '';
      return formatDateToYYYYMMDD(d);
    } catch {
      return '';
    }
  };

  const extractGameContestNum = (g: any): number | null => {
    if (typeof g.contestNumber === 'number' && g.contestNumber > 0) return g.contestNumber;
    const raw = String(g.contestNumber || g.contest || '');
    const m = raw.match(/\d{3,6}/);
    return m ? Number(m[0]) : null;
  };

  let drawIdx = 0;
  let safetyLimit = 0;

  while (
    (endLimit ? curr.getTime() <= endLimit.getTime() : drawIdx < targetCount) &&
    safetyLimit < 365
  ) {
    safetyLimit++;
    const check = isDrawDay(curr, lotteryType, customBlockedDates);
    const dateKey = formatDateToYYYYMMDD(curr);
    const dateFormatted = formatDateBR(curr);
    const dayName = getDayNameBR(curr);
    const shortDayName = dayName.split('-')[0];

    if (check.isDraw) {
      const contestNumber = baseContest + drawIdx;
      const monthRef = `${String(curr.getMonth() + 1).padStart(2, '0')}/${curr.getFullYear()}`;
      const drawTime = getDrawTimeTextForDate(curr, lotteryType);

      const matchedGames = existingGames.filter((g: any) => {
        const gContest = extractGameContestNum(g);
        if (gContest && gContest === contestNumber) return true;
        const gDateKey = toDateKey(g.date);
        return Boolean(gDateKey && gDateKey === dateKey && !gContest);
      });

      const existingGamesCost = matchedGames.reduce((sum: number, g: any) => sum + (Number(g.cost) || 0), 0);

      const entry: PlannedDrawDay = {
        type: 'draw',
        drawIndex: drawIdx + 1,
        contestNumber,
        date: new Date(curr),
        dateKey,
        dateFormatted,
        monthRef,
        dayName,
        shortDayName,
        drawTime,
        existingGamesCount: matchedGames.length,
        existingGamesCost
      };

      validDays.push(entry);
      timeline.push(entry);
      drawIdx++;
    } else {
      const skippedEntry: EliminatedCalendarDay = {
        type: 'skipped',
        date: new Date(curr),
        dateKey,
        dateFormatted,
        dayName,
        shortDayName,
        reason: check.reason || 'Sem sorteio',
        isHoliday: Boolean(check.isHoliday),
        isCustomBlocked: Boolean(check.isCustomBlocked),
        isWeekendNoDraw: Boolean(check.isWeekendNoDraw)
      };
      skippedDays.push(skippedEntry);
      timeline.push(skippedEntry);
    }

    curr.setDate(curr.getDate() + 1);
  }

  const coveredDrawDays = validDays.filter(d => d.existingGamesCount > 0).length;

  return {
    validDays,
    skippedDays,
    timeline,
    summary: {
      totalDrawDays: validDays.length,
      totalSkippedDays: skippedDays.length,
      totalCalendarSpanDays: timeline.length,
      coveredDrawDays,
      startContest: validDays[0]?.contestNumber ?? baseContest,
      endContest: validDays.length > 0 ? validDays[validDays.length - 1].contestNumber : baseContest,
      startDateFormatted: validDays[0]?.dateFormatted ?? formatDateBR(startDate),
      endDateFormatted:
        validDays[validDays.length - 1]?.dateFormatted ??
        (endLimit ? formatDateBR(endLimit) : formatDateBR(startDate))
    }
  };
}

export interface NextTenDaysForecast {
  windowStartDate: Date;
  windowStartKey: string;
  windowStartFormatted: string;
  windowEndFormatted: string;
  calendarDaysChecked: number;
  validDrawDays: PlannedDrawDay[];
  skippedDays: EliminatedCalendarDay[];
  recommendedGamesCount: number;
  firstValidDrawDateKey: string;
  firstValidDrawFormatted: string;
  firstValidContestNumber: number;
  firstValidMonthRef: string;
  tenDrawDaysCycle: {
    startContest: number;
    endContest: number;
    endDateFormatted: string;
    calendarSpanDays: number;
    skippedDaysCount: number;
  };
}

/**
 * Calcula quantos jogos (concursos válidos da Caixa) devem ser feitos nos próximos 10 dias corridos
 * a partir de `windowStartDate`, eliminando sábados, feriados nacionais, dias sem sorteio da modalidade
 * e bloqueios extras cadastrados pelo administrador. Também retorna os dados do ciclo de 10 dias letivos.
 */
export function calculateNextTenDaysForecast(params: {
  windowStartDate: Date;
  startContestNumber: number;
  calendarDaysCount?: number;
  lotteryType?: 'lotofacil' | 'megasena';
  customBlockedDates?: CustomBlockedDatesMap;
  existingGames?: any[];
}): NextTenDaysForecast {
  const {
    windowStartDate,
    startContestNumber,
    calendarDaysCount = 10,
    lotteryType = 'lotofacil',
    customBlockedDates,
    existingGames = []
  } = params;

  const baseContest = Math.max(1, Math.floor(startContestNumber || 1));
  const totalCalDays = Math.max(1, Math.min(31, Math.floor(calendarDaysCount)));

  const startMid = new Date(windowStartDate);
  startMid.setHours(0, 0, 0, 0);

  const validDrawDays: PlannedDrawDay[] = [];
  const skippedDays: EliminatedCalendarDay[] = [];

  const toDateKey = (gDateRaw: any): string => {
    if (!gDateRaw) return '';
    try {
      let d: Date;
      if (typeof gDateRaw.toDate === 'function') d = gDateRaw.toDate();
      else if (gDateRaw.seconds) d = new Date(gDateRaw.seconds * 1000);
      else d = new Date(gDateRaw);
      if (isNaN(d.getTime())) return '';
      return formatDateToYYYYMMDD(d);
    } catch {
      return '';
    }
  };

  const extractGameContestNum = (g: any): number | null => {
    if (typeof g.contestNumber === 'number' && g.contestNumber > 0) return g.contestNumber;
    const raw = String(g.contestNumber || g.contest || '');
    const m = raw.match(/\d{3,6}/);
    return m ? Number(m[0]) : null;
  };

  const curr = new Date(startMid);
  let lastCheckedDate = new Date(startMid);
  let drawIdx = 0;

  for (let i = 0; i < totalCalDays; i++) {
    lastCheckedDate = new Date(curr);
    const check = isDrawDay(curr, lotteryType, customBlockedDates);
    const dateKey = formatDateToYYYYMMDD(curr);
    const dateFormatted = formatDateBR(curr);
    const dayName = getDayNameBR(curr);
    const shortDayName = dayName.split('-')[0];

    if (check.isDraw) {
      const contestNumber = baseContest + drawIdx;
      const monthRef = `${String(curr.getMonth() + 1).padStart(2, '0')}/${curr.getFullYear()}`;
      const drawTime = getDrawTimeTextForDate(curr, lotteryType);

      const matchedGames = existingGames.filter((g: any) => {
        const gContest = extractGameContestNum(g);
        if (gContest && gContest === contestNumber) return true;
        const gDateKey = toDateKey(g.date);
        return Boolean(gDateKey && gDateKey === dateKey && !gContest);
      });

      const existingGamesCost = matchedGames.reduce((sum: number, g: any) => sum + (Number(g.cost) || 0), 0);

      validDrawDays.push({
        type: 'draw',
        drawIndex: drawIdx + 1,
        contestNumber,
        date: new Date(curr),
        dateKey,
        dateFormatted,
        monthRef,
        dayName,
        shortDayName,
        drawTime,
        existingGamesCount: matchedGames.length,
        existingGamesCost
      });
      drawIdx++;
    } else {
      skippedDays.push({
        type: 'skipped',
        date: new Date(curr),
        dateKey,
        dateFormatted,
        dayName,
        shortDayName,
        reason: check.reason || 'Sem sorteio',
        isHoliday: Boolean(check.isHoliday),
        isCustomBlocked: Boolean(check.isCustomBlocked),
        isWeekendNoDraw: Boolean(check.isWeekendNoDraw)
      });
    }

    curr.setDate(curr.getDate() + 1);
  }

  const nextValidDraw = getNextDrawDate(startMid, lotteryType, customBlockedDates);
  const firstValidDate = validDrawDays[0]?.date ?? nextValidDraw.date;
  const firstValidDrawDateKey = validDrawDays[0]?.dateKey ?? formatDateToYYYYMMDD(firstValidDate);
  const firstValidDrawFormatted = validDrawDays[0]?.dateFormatted ?? formatDateBR(firstValidDate);
  const firstValidContestNumber = validDrawDays[0]?.contestNumber ?? baseContest;
  const firstValidMonthRef = validDrawDays[0]?.monthRef ?? `${String(firstValidDate.getMonth() + 1).padStart(2, '0')}/${firstValidDate.getFullYear()}`;

  const tenDayPlan = generateTenDayDrawPlan({
    startDate: firstValidDate,
    startContestNumber: baseContest,
    targetDrawDaysCount: 10,
    lotteryType,
    customBlockedDates,
    existingGames
  });

  return {
    windowStartDate: startMid,
    windowStartKey: formatDateToYYYYMMDD(startMid),
    windowStartFormatted: formatDateBR(startMid),
    windowEndFormatted: formatDateBR(lastCheckedDate),
    calendarDaysChecked: totalCalDays,
    validDrawDays,
    skippedDays,
    recommendedGamesCount: validDrawDays.length,
    firstValidDrawDateKey,
    firstValidDrawFormatted,
    firstValidContestNumber,
    firstValidMonthRef,
    tenDrawDaysCycle: {
      startContest: tenDayPlan.summary.startContest,
      endContest: tenDayPlan.summary.endContest,
      endDateFormatted: tenDayPlan.summary.endDateFormatted,
      calendarSpanDays: tenDayPlan.summary.totalCalendarSpanDays,
      skippedDaysCount: tenDayPlan.summary.totalSkippedDays
    }
  };
}

/**
 * Retorna a hora oficial de início do sorteio da Caixa para a data informada:
 * - Sorteios especiais (ex.: Mega da Virada em 01/01/2027): 11h
 * - Domingo: a partir das 11h
 * - Segunda a Sexta: a partir das 21h
 */
export function getDrawHourForDate(date: Date, lotteryType?: 'lotofacil' | 'megasena'): number {
  const special = getSpecialDrawOverride(date, lotteryType);
  if (special) return special.drawHour;
  return date.getDay() === 0 ? 11 : 21;
}

/**
 * Formata o horário oficial de sorteio da Caixa para exibição ('11h00' aos domingos/especiais, '21h00' nos demais dias)
 */
export function getDrawTimeTextForDate(date: Date, lotteryType?: 'lotofacil' | 'megasena'): string {
  return getDrawHourForDate(date, lotteryType) === 11 ? '11h00' : '21h00';
}

/**
 * Retorna os dias BYDAY (RFC 5545) da recorrência semanal conforme modalidade oficial Caixa (sem sábado)
 */
export function getGoogleCalendarByDay(lotteryType: 'lotofacil' | 'megasena' = 'lotofacil'): string {
  return lotteryType === 'megasena' ? 'SU,TU,TH' : 'SU,MO,TU,WE,TH,FR';
}

/**
 * Calcula e ajusta o 'Concurso Vigente' de forma inteligente considerando horário (21h seg-sex / 11h dom/especiais),
 * sábados sem sorteio e feriados nacionais.
 */
export function getAdjustedActiveContestInfo(
  latestContestNum: number | null,
  activePoolCurrentContest?: number | null,
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil'
) {
  const now = new Date();
  const baseDate = new Date(now);

  const todayDrawCheck = isDrawDay(baseDate, lotteryType);
  const nextValidDraw = getNextDrawDate(baseDate, lotteryType);

  const baseContestNum = Math.max(latestContestNum || 0, activePoolCurrentContest || 0);
  const displayContest = baseContestNum > 0 ? baseContestNum : null;

  return {
    isTodayDrawDay: todayDrawCheck.isDraw,
    todayReason: todayDrawCheck.reason,
    nextDrawDate: nextValidDraw.date,
    nextDrawFormatted: nextValidDraw.dateFormatted,
    nextDrawDayName: getDayNameBR(nextValidDraw.date),
    wasAdjusted: nextValidDraw.wasShifted,
    adjustmentReason: nextValidDraw.reason,
    displayContestNum: displayContest
  };
}
