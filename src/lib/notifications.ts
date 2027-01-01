import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications } from '@capacitor/push-notifications';
import { getNextDrawDate, isDrawDay, formatDateBR, getDrawHourForDate, getSpecialDrawOverride } from './drawCalendar';

let lastNotificationError: string | null = null;

export function getLastNotificationError(): string | null {
  return lastNotificationError;
}

export function setLastNotificationError(err: string | null) {
  lastNotificationError = err;
}

export interface NotificationStatusDetails {
  granted: boolean;
  display: 'granted' | 'denied' | 'prompt' | 'unknown';
  exactAlarm?: string;
  channelReady: boolean;
  platform: 'android' | 'ios' | 'web';
  error?: string;
}

/**
 * Cria os canais de notificação com importância máxima (id "default", nome "Notificações")
 * Essencial para Android 8+ e Samsung One UI exibirem heads-up banners e som.
 */
let channelCreated = false;

export async function ensureAndroidHighImportanceChannel(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return true;
  try {
    // 1. Canal principal exigido com id "padrao" e nome "Notificações"
    await LocalNotifications.createChannel({
      id: 'padrao',
      name: 'Notificações',
      description: 'Notificações de sorteios, resultados, apostas e mensagens do Bolão Amigos',
      importance: 5, // Importância máxima (Heads-up / Som / Vibração)
      visibility: 1, // Visível na tela de bloqueio
      vibration: true,
      sound: 'default'
    });

    // 2. Canal complementar para compatibilidade reversa
    await LocalNotifications.createChannel({
      id: 'bolao_high_priority',
      name: 'Alertas e Menções do Bolão',
      description: 'Alertas urgentes de sorteios, prêmios e menções',
      importance: 5,
      visibility: 1,
      vibration: true,
      sound: 'default'
    });

    channelCreated = true;
    return true;
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn('Erro ao criar NotificationChannel:', msg);
    lastNotificationError = `Erro no canal de notificações: ${msg}`;
    return false;
  }
}

// Inicializa canal imediatamente se estiver no Android nativo
if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
  ensureAndroidHighImportanceChannel().catch(() => {});
}

/**
 * Solicita a permissão de notificação em tempo de execução (Android 13+ / Web)
 * e retorna detalhes completos para feedback e depuração em tela.
 */
export async function requestNotificationPermissionWithDetails(): Promise<NotificationStatusDetails> {
  await ensureAndroidHighImportanceChannel();

  if (Capacitor.isNativePlatform()) {
    try {
      let check = await LocalNotifications.checkPermissions();
      if (check.display !== 'granted') {
        const req = await LocalNotifications.requestPermissions();
        check = req;
      }

      const isGranted = check.display === 'granted';
      if (!isGranted) {
        lastNotificationError = `Permissão negada pelo usuário ou bloqueada pelo sistema (${check.display})`;
      } else {
        lastNotificationError = null;
        // Tenta registrar push notifications de forma segura sem travar o app
        registerPushNotificationsSafe().catch((err) => {
          console.warn('registerPushNotificationsSafe warning:', err);
        });
      }

      let exactAlarm = 'unknown';
      try {
        const exactSetting = await (LocalNotifications as any).checkExactNotificationSetting?.();
        exactAlarm = exactSetting?.exact_alarm || 'granted';
      } catch {}

      return {
        granted: isGranted,
        display: check.display as any,
        exactAlarm,
        channelReady: channelCreated,
        platform: Capacitor.getPlatform() as any,
        error: lastNotificationError || undefined
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      lastNotificationError = `Falha ao solicitar permissões nativas: ${msg}`;
      return {
        granted: false,
        display: 'denied',
        channelReady: channelCreated,
        platform: Capacitor.getPlatform() as any,
        error: msg
      };
    }
  }

  // Plataforma Web / PWA
  if (typeof window !== 'undefined' && 'Notification' in window) {
    try {
      let currentPerm = Notification.permission;
      if (currentPerm === 'default') {
        currentPerm = await Notification.requestPermission();
      }
      const isGranted = currentPerm === 'granted';
      if (!isGranted) {
        lastNotificationError = `Permissão do navegador: ${currentPerm}`;
      } else {
        lastNotificationError = null;
      }
      return {
        granted: isGranted,
        display: currentPerm as any,
        channelReady: true,
        platform: 'web',
        error: lastNotificationError || undefined
      };
    } catch (webErr: any) {
      const msg = webErr?.message || String(webErr);
      lastNotificationError = `Erro permissão Web: ${msg}`;
      return {
        granted: false,
        display: 'denied',
        channelReady: false,
        platform: 'web',
        error: msg
      };
    }
  }

  return {
    granted: false,
    display: 'denied',
    channelReady: false,
    platform: 'web',
    error: 'Notificações não suportadas neste navegador'
  };
}

export async function requestNotificationPermission(): Promise<boolean> {
  const result = await requestNotificationPermissionWithDetails();
  return result.granted;
}

/**
 * Consulta o status atual de permissões sem abrir diálogo
 */
export async function getNotificationPermissionStatus(): Promise<NotificationStatusDetails> {
  if (Capacitor.isNativePlatform()) {
    try {
      const check = await LocalNotifications.checkPermissions();
      let exactAlarm = 'unknown';
      try {
        const exactSetting = await (LocalNotifications as any).checkExactNotificationSetting?.();
        exactAlarm = exactSetting?.exact_alarm || 'granted';
      } catch {}

      return {
        granted: check.display === 'granted',
        display: check.display as any,
        exactAlarm,
        channelReady: channelCreated,
        platform: Capacitor.getPlatform() as any,
        error: lastNotificationError || undefined
      };
    } catch (err: any) {
      return {
        granted: false,
        display: 'unknown',
        channelReady: channelCreated,
        platform: Capacitor.getPlatform() as any,
        error: err?.message || String(err)
      };
    }
  }

  if (typeof window !== 'undefined' && 'Notification' in window) {
    return {
      granted: Notification.permission === 'granted',
      display: Notification.permission as any,
      channelReady: true,
      platform: 'web',
      error: lastNotificationError || undefined
    };
  }

  return {
    granted: false,
    display: 'unknown',
    channelReady: false,
    platform: 'web',
    error: 'Navegador não suporta Notificações'
  };
}

/**
 * Solicita exceção de otimização de bateria e verificação de alarmes exatos
 */
export async function requestIgnoreBatteryOptimization(): Promise<string> {
  if (!Capacitor.isNativePlatform()) {
    return 'web';
  }

  try {
    const exactStatus = await (LocalNotifications as any).checkExactNotificationSetting?.();
    if (exactStatus && exactStatus.exact_alarm !== 'granted') {
      await (LocalNotifications as any).changeExactNotificationSetting?.();
      return 'requested_exact';
    }
    await LocalNotifications.checkPermissions();
    return 'granted';
  } catch (err: any) {
    console.warn('Erro ao verificar permissão de bateria/alarmes exatos:', err);
    return 'unknown';
  }
}

export interface UserNotificationPreferences {
  pushEnabled: boolean;
  chatDailyNotification: boolean;      // 1 notificação por dia caso tenha msg no chat
  newContestNotification: boolean;     // Novos concursos / novas apostas cadastradas
  drawTimeAlerts: boolean;             // Alertas de horário do sorteio (19h30 e 20h00)
  officialResultsAlerts: boolean;      // Resultados publicados e conferência (20h35 / 21h05)
  winningPrizeAlerts: boolean;         // Apostas premiadas e rateio
  paymentAndSystemAlerts: boolean;     // Avisos de pagamento, cotas e comunicados da administração
  missingGamesReminder: boolean;       // Lembrete a cada 2h de jogos pendentes (Admin/Conselheiro)
  notifyAt1930: boolean;
  notifyAt2000: boolean;
  notifyAt2035: boolean;
  notifyAt2155: boolean;
  daysOfWeek: number[];
}

export const DEFAULT_USER_NOTIFICATION_PREFERENCES: UserNotificationPreferences = {
  pushEnabled: true,
  chatDailyNotification: true,
  newContestNotification: true,
  drawTimeAlerts: true,
  officialResultsAlerts: true,
  winningPrizeAlerts: true,
  paymentAndSystemAlerts: true,
  missingGamesReminder: true,
  notifyAt1930: true,
  notifyAt2000: true,
  notifyAt2035: true,
  notifyAt2155: true,
  daysOfWeek: [0, 1, 2, 3, 4, 5]
};

export function getUserNotificationPreferences(uid?: string | null): UserNotificationPreferences {
  try {
    const key = uid ? `bolao_notif_prefs_${uid}` : 'bolao_notif_prefs_default';
    const savedSpecific = localStorage.getItem(key);
    const savedLegacy = localStorage.getItem('bolao_draw_alerts_config');
    const parsedSpecific = savedSpecific ? JSON.parse(savedSpecific) : {};
    const parsedLegacy = savedLegacy ? JSON.parse(savedLegacy) : {};
    const merged: UserNotificationPreferences = {
      ...DEFAULT_USER_NOTIFICATION_PREFERENCES,
      ...parsedLegacy,
      ...parsedSpecific
    };
    // Evita que o estado inicial antigo (pushEnabled: false antes da permissão Web) bloqueie alertas quando a permissão nativa está ativa
    if (
      parsedSpecific.pushEnabled === undefined &&
      parsedLegacy.pushEnabled === false &&
      localStorage.getItem('bolao_user_explicitly_disabled_push') !== '1'
    ) {
      merged.pushEnabled = true;
    }
    // Garante que a agenda oficial da Caixa (Segunda a Sexta + Domingo: 0..5) esteja devidamente configurada
    if (Array.isArray(merged.daysOfWeek) && !merged.daysOfWeek.includes(0)) {
      merged.daysOfWeek = Array.from(new Set([...merged.daysOfWeek, 0])).filter(d => d !== 6);
    }
    return merged;
  } catch {
    return DEFAULT_USER_NOTIFICATION_PREFERENCES;
  }
}

export function saveUserNotificationPreferencesLocal(
  prefs: Partial<UserNotificationPreferences>,
  uid?: string | null
): UserNotificationPreferences {
  const current = getUserNotificationPreferences(uid);
  const merged: UserNotificationPreferences = { ...current, ...prefs };
  try {
    if (uid) {
      localStorage.setItem(`bolao_notif_prefs_${uid}`, JSON.stringify(merged));
    }
    localStorage.setItem('bolao_notif_prefs_default', JSON.stringify(merged));
    localStorage.setItem('bolao_draw_alerts_config', JSON.stringify(merged));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('bolao_notif_prefs_updated', { detail: merged }));
    }
  } catch (err) {
    console.warn('Erro ao salvar preferências de notificação localmente:', err);
  }
  return merged;
}

export type NotificationCategory =
  | 'chat_daily'
  | 'chat_mention'
  | 'new_contest'
  | 'draw_time'
  | 'official_result'
  | 'winning_prize'
  | 'payment_system'
  | 'missing_games'
  | 'test';

export function isNotificationCategoryAllowed(category?: NotificationCategory, uid?: string | null): boolean {
  if (!category || category === 'test') return true;
  const prefs = getUserNotificationPreferences(uid);
  if (prefs.pushEnabled === false) return false;

  switch (category) {
    case 'chat_mention':
      return true;
    case 'chat_daily':
      return prefs.chatDailyNotification !== false;
    case 'new_contest':
      return prefs.newContestNotification !== false;
    case 'draw_time':
      return prefs.drawTimeAlerts !== false;
    case 'official_result':
      return prefs.officialResultsAlerts !== false;
    case 'winning_prize':
      return prefs.winningPrizeAlerts !== false;
    case 'payment_system':
      return prefs.paymentAndSystemAlerts !== false;
    case 'missing_games':
      return prefs.missingGamesReminder !== false;
    default:
      return true;
  }
}

/**
 * Obtém o nome (primeiro nome e segundo nome curto) do participante logado neste aparelho
 * para personalizar as notificações (ex: "🏆 Parabéns, Carlos!").
 */
export function getActiveUserDisplayName(): string {
  if (typeof window === 'undefined') return '';
  try {
    const cachedName = localStorage.getItem('bolao_cached_user_name');
    if (cachedName && cachedName.trim()) {
      return formatShortPersonName(cachedName.trim());
    }
    const phoneSaved = localStorage.getItem('bolao_phone_user');
    if (phoneSaved) {
      const parsed = JSON.parse(phoneSaved);
      const rawName =
        parsed?.memberData?.name ||
        parsed?.memberData?.displayName ||
        parsed?.sessionUser?.displayName ||
        '';
      if (rawName && String(rawName).trim()) {
        return formatShortPersonName(String(rawName).trim());
      }
    }
  } catch {}
  return '';
}

function formatShortPersonName(fullName: string): string {
  if (!fullName) return '';
  // Remove marcações de função/ambiente em parênteses como (Admin), (Preview), (Participante)
  let clean = String(fullName)
    .replace(/\([^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return '';
  const parts = clean.split(' ');
  const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase();
  if (parts.length === 1) return first;
  const connectors = ['de', 'da', 'do', 'dos', 'das', 'e'];
  let secondIdx = 1;
  if (connectors.includes(parts[1].toLowerCase()) && parts.length > 2) {
    secondIdx = 2;
  }
  const second = parts[secondIdx].charAt(0).toUpperCase() + parts[secondIdx].slice(1).toLowerCase();
  return `${first} ${second}`;
}

/**
 * Sincroniza o nome do usuário logado no localStorage e na ponte nativa do Android (SharedPreferences)
 * para que mesmo com o app fechado às 21:55 a notificação saia com o nome da pessoa.
 */
export function syncActiveUserDisplayName(rawName?: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const formatted = rawName ? formatShortPersonName(String(rawName)) : getActiveUserDisplayName();
    if (!formatted) return;
    localStorage.setItem('bolao_cached_user_name', formatted);
    const winAny = window as any;
    if (winAny.BolaoNativeUser && typeof winAny.BolaoNativeUser.setUserName === 'function') {
      winAny.BolaoNativeUser.setUserName(formatted);
    }
  } catch {}
}

/**
 * Substitui marcadores como {name} ou expressões genéricas ("Parabéns Grupo", "Parabéns a todos os membros")
 * pelo nome real da pessoa logada no aparelho sem sufixos do sistema em parênteses.
 */
export function personalizeNotificationText(text?: string | null, customUserName?: string | null): string {
  if (!text) return '';
  const name = formatShortPersonName((customUserName && customUserName.trim()) || getActiveUserDisplayName());
  const display = name || 'Amigo(a)';

  // Remove apenas marcações de papel/ambiente como (Admin), (Preview), (Participante) sem apagar dados úteis como (#3863)
  const cleanText = String(text)
    .replace(/\s*\((?:admin|preview|participante|conselheiro|membro)\)/gi, '')
    .trim();

  return cleanText
    .replace(/\{name\}/gi, display)
    .replace(/Parabéns\s+Grupo!/gi, `Parabéns, ${display}!`)
    .replace(/Parabéns\s+Grupo/gi, `Parabéns, ${display}`)
    .replace(/Parabéns\s+a\s+todos\s+os\s+membros!/gi, `Parabéns, ${display}!`)
    .replace(/Parabéns\s+a\s+todos\s+os\s+membros/gi, `Parabéns, ${display}`);
}

export function resolveNotificationTargetPath(input?: {
  targetPath?: string;
  category?: NotificationCategory | string;
  type?: string;
  title?: string;
  body?: string;
}): string {
  if (input?.targetPath) return input.targetPath;

  const cat = String(input?.category || '').toLowerCase();
  const type = String(input?.type || '').toLowerCase();
  const titleLower = String(input?.title || '').toLowerCase();
  const bodyLower = String(input?.body || '').toLowerCase();

  if (
    cat === 'chat_mention' ||
    cat === 'chat_daily' ||
    type === 'chat' ||
    titleLower.includes('chat') ||
    titleLower.includes('marcou você') ||
    titleLower.includes('marcou @todos') ||
    bodyLower.includes('mensagens no chat')
  ) {
    return '/chat';
  }

  if (
    titleLower.includes('comprovante') ||
    bodyLower.includes('comprovante')
  ) {
    return '/contatos?tab=receipts';
  }

  if (
    type === 'payment' ||
    titleLower.includes('cota') ||
    titleLower.includes('pagamento') ||
    titleLower.includes('participante') ||
    titleLower.includes('aprovação')
  ) {
    return '/contatos';
  }

  if (titleLower.includes('regra') || titleLower.includes('norma')) {
    return '/rules';
  }

  if (titleLower.includes('calendário') || titleLower.includes('agenda')) {
    return '/calendar';
  }

  // Sorteios, prêmios, resultados, novos concursos e jogos pendentes levam para a página principal de Apostas
  return '/';
}

/**
 * Envia notificação IMEDIATA através do NotificationChannel de importância alta "default".
 */
export async function sendAppNotification(
  title: string,
  options?: {
    body?: string;
    id?: number;
    category?: NotificationCategory;
    uid?: string | null;
    targetPath?: string;
  }
): Promise<{ success: boolean; error?: string }> {
  if (options?.category && !isNotificationCategoryAllowed(options.category, options.uid)) {
    return { success: false, error: 'Categoria desabilitada nas preferências do usuário' };
  }

  const personalizedTitle = personalizeNotificationText(title);
  const personalizedBody = personalizeNotificationText(options?.body || '');

  const targetPath = resolveNotificationTargetPath({
    targetPath: options?.targetPath,
    category: options?.category,
    title: personalizedTitle,
    body: personalizedBody
  });

  // Emite banner in-app imediato
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent('bolao_in_app_push_banner', {
          detail: {
            id: options?.id || Date.now(),
            title: personalizedTitle,
            body: personalizedBody,
            category: options?.category,
            targetPath
          }
        })
      );
    } catch {}
  }

  if (Capacitor.isNativePlatform()) {
    try {
      await ensureAndroidHighImportanceChannel();
      const notifId = options?.id || Math.floor(Math.random() * 1000000) + 1;

      // Disparo imediato com canal 'default' e som padrão
      await LocalNotifications.schedule({
        notifications: [
          {
            title: personalizedTitle,
            body: personalizedBody,
            id: notifId,
            channelId: 'padrao', // Exigência do Requisito 4
            smallIcon: 'ic_launcher',
            largeIcon: 'ic_launcher',
            sound: 'default',
            extra: {
              autoCheckPrize: true,
              category: options?.category,
              targetPath
            }
          }
        ]
      });
      lastNotificationError = null;
      return { success: true };
    } catch (capErr: any) {
      const msg = capErr?.message || String(capErr);
      console.warn('LocalNotifications.schedule imediato falhou:', msg);
      lastNotificationError = `Erro ao disparar notificação: ${msg}`;
      return { success: false, error: msg };
    }
  }

  // Fallback Web / PWA
  if (typeof window !== 'undefined' && 'Notification' in window) {
    try {
      if (Notification.permission === 'default') {
        await Notification.requestPermission();
      }
      if (Notification.permission === 'granted') {
        const webNotif = new Notification(personalizedTitle, {
          body: personalizedBody,
          icon: '/bolao_logo_app.png'
        });
        webNotif.onclick = () => {
          try {
            window.focus();
            window.dispatchEvent(
              new CustomEvent('bolao_navigate_to', { detail: { path: targetPath } })
            );
          } catch {}
          webNotif.close();
        };
        lastNotificationError = null;
        return { success: true };
      }
    } catch (webErr: any) {
      const msg = webErr?.message || String(webErr);
      lastNotificationError = `Erro Web Notification: ${msg}`;
      return { success: false, error: msg };
    }
  }

  return { success: true };
}

/**
 * Função utilitária para teste imediato de notificação com retorno e diagnóstico
 */
export async function testImmediateNotification(uid?: string | null): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    const permResult = await requestNotificationPermissionWithDetails();
    if (!permResult.granted) {
      return {
        success: false,
        message: 'Permissão de notificação negada ou não concedida pelo sistema.',
        error: permResult.error || 'Permissão com status: ' + permResult.display
      };
    }

    const res = await sendAppNotification('🔔 Teste de Notificação - Bolão Amigos', {
      body: `Notificação enviada com sucesso às ${new Date().toLocaleTimeString('pt-BR')}! O canal de importância alta está funcionando.`,
      category: 'test',
      uid
    });

    if (res.success) {
      return {
        success: true,
        message: 'Notificação imediata disparada com sucesso no canal "padrao"!'
      };
    } else {
      return {
        success: false,
        message: 'Falha ao agendar notificação imediata.',
        error: res.error
      };
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    return {
      success: false,
      message: 'Erro ao disparar teste de notificação.',
      error: msg
    };
  }
}

/**
 * Função para disparar notificação com 5 segundos de atraso
 */
export async function testDelayedNotification(uid?: string | null): Promise<{ success: boolean; message: string; error?: string }> {
  try {
    const permResult = await requestNotificationPermissionWithDetails();
    if (!permResult.granted) {
      return {
        success: false,
        message: 'Permissão de notificação negada ou não concedida pelo sistema.',
        error: permResult.error || 'Permissão com status: ' + permResult.display
      };
    }

    const targetDate = new Date(Date.now() + 5000); // 5 segundos
    
    await scheduleNativeNotificationAt(
        '🔔 Teste de Notificação Agendada',
        'Esta notificação foi agendada para 5 segundos após o clique.',
        targetDate,
        Math.floor(Math.random() * 900000) + 100000,
        { category: 'test' }
    );

    return {
      success: true,
      message: 'Notificação agendada para disparar em 5 segundos no canal "padrao"!'
    };
  } catch (err: any) {
    const msg = err?.message || String(err);
    return {
      success: false,
      message: 'Erro ao agendar teste de notificação.',
      error: msg
    };
  }
}

/**
 * Verifica se já foi disparada a notificação diária de novas mensagens no chat hoje (DD/MM/AAAA).
 */
export function canTriggerDailyChatNotification(uid: string): boolean {
  if (!uid) return false;
  if (!isNotificationCategoryAllowed('chat_daily', uid)) return false;

  const todayBR = formatDateBR(new Date());
  const storageKey = `bolao_daily_chat_notif_${uid}`;
  const lastNotifiedDay = localStorage.getItem(storageKey);

  if (lastNotifiedDay === todayBR) {
    return false;
  }

  return true;
}

export function markDailyChatNotificationSent(uid: string): void {
  if (!uid) return;
  const todayBR = formatDateBR(new Date());
  localStorage.setItem(`bolao_daily_chat_notif_${uid}`, todayBR);
}

/**
 * Agenda notificação NATIVA para um horário exato no futuro com canal "default"
 */
export async function scheduleNativeNotificationAt(
  title: string,
  body: string,
  targetDate: Date,
  id?: number,
  extraData?: Record<string, any>
): Promise<number | null> {
  const notifId = id || Math.floor(Math.random() * 900000) + 100000;

  if (Capacitor.isNativePlatform()) {
    try {
      if (targetDate.getTime() <= Date.now()) {
        return null;
      }

      await ensureAndroidHighImportanceChannel();

      await LocalNotifications.schedule({
        notifications: [
          {
            id: notifId,
            title,
            body,
            channelId: 'padrao', // Canal de importância alta (Requisito 4)
            schedule: {
              at: targetDate,
              allowWhileIdle: true // Essencial para Android / Samsung One UI disparar com o app fechado
            },
            smallIcon: 'ic_launcher',
            largeIcon: 'ic_launcher',
            sound: 'default',
            extra: extraData || { autoCheckPrize: true }
          }
        ]
      });

      console.log(`[Native Notification] Agendada para ${targetDate.toLocaleString('pt-BR')} (ID: ${notifId})`);
      lastNotificationError = null;
      return notifId;
    } catch (capErr: any) {
      const msg = capErr?.message || String(capErr);
      console.warn('LocalNotifications.schedule nativo falhou:', msg);
      lastNotificationError = `Erro ao agendar notificação futura: ${msg}`;
    }
  }

  return null;
}

/**
 * Agenda um alarme nativo de teste para daqui a N segundos (padrão: 10s).
 */
export async function scheduleTestClosedAppAlarm(seconds: number = 10): Promise<Date> {
  const targetDate = new Date(Date.now() + seconds * 1000);
  const title = '🔔 Teste de Alarme Nativo + Conferência!';
  const body = 'O alarme disparou com sucesso! Toque aqui ou aguarde: conferindo automaticamente o jogo do dia na Caixa...';

  if (Capacitor.isNativePlatform()) {
    await scheduleNativeNotificationAt(title, body, targetDate, 888888, {
      autoCheckPrize: true,
      isTestAlarm: true
    });
  } else if (typeof window !== 'undefined') {
    setTimeout(() => {
      sendAppNotification(title, { body, id: 888888 });
    }, seconds * 1000);
  }

  return targetDate;
}

/**
 * Retorna a lista de alarmes nativos pendentes registrados no Android OS
 */
export async function getPendingNativeAlarms(): Promise<Array<{ id: number; title: string; body: string; at?: string }>> {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    const pending = await LocalNotifications.getPending();
    if (!pending || !Array.isArray(pending.notifications)) return [];
    return pending.notifications.map((n: any) => ({
      id: n.id,
      title: n.title || 'Alarme do Bolão',
      body: n.body || '',
      at: n.schedule?.at ? new Date(n.schedule.at).toLocaleString('pt-BR') : undefined
    }));
  } catch (err: any) {
    console.warn('Erro ao listar alarmes nativos pendentes:', err);
    return [];
  }
}

/**
 * Agenda automaticamente no SO Android todos os alertas dos próximos sorteios
 * usando faixas de ID separadas para Lotofácil (10000..399999) e Mega-Sena (400000..799999)
 * e respeitando horários especiais (ex.: 11h00 nos domingos e Mega da Virada).
 */
export async function scheduleUpcomingDrawAlerts(
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil',
  uid?: string | null
): Promise<number> {
  if (!Capacitor.isNativePlatform()) return 0;

  let scheduledCount = 0;
  const isMega = lotteryType === 'megasena';
  const rangeMin = isMega ? 400000 : 10000;
  const rangeMax = isMega ? 799999 : 399999;

  try {
    await ensureAndroidHighImportanceChannel();

    // 1. Limpa apenas agendamentos anteriores desta modalidade para não apagar a outra loteria
    try {
      const pending = await LocalNotifications.getPending();
      if (pending && pending.notifications.length > 0) {
        const idsToCancel = pending.notifications
          .filter(n => n.id >= rangeMin && n.id <= rangeMax)
          .map(n => ({ id: n.id }));
        if (idsToCancel.length > 0) {
          await LocalNotifications.cancel({ notifications: idsToCancel });
        }
      }
    } catch (cancelErr) {
      console.warn('Não foi possível cancelar agendamentos anteriores:', cancelErr);
    }

    const prefs = getUserNotificationPreferences(uid);
    if (!prefs.pushEnabled) {
      return 0;
    }

    // 2. Calcula as datas dos próximos 7 dias de sorteio válidos
    const now = new Date();
    let currentCheckDate = new Date(now);

    for (let i = 0; i < 7; i++) {
      const nextDraw = getNextDrawDate(currentCheckDate, lotteryType);
      const drawDate = new Date(nextDraw.date);
      const specialOverride = getSpecialDrawOverride(drawDate, lotteryType);

      // Sorteios especiais oficiais da Caixa (ex: Mega da Virada 01/01) nunca são ignorados pelo filtro de dias da semana
      if (!specialOverride && Array.isArray(prefs.daysOfWeek) && !prefs.daysOfWeek.includes(drawDate.getDay())) {
        currentCheckDate = new Date(drawDate);
        currentCheckDate.setDate(currentCheckDate.getDate() + 1);
        continue;
      }

      const effectiveDrawHour = getDrawHourForDate(drawDate, lotteryType);
      const isMorningDraw = effectiveDrawHour === 11;

      // Horários oficiais da Caixa: Domingo / Sorteios especiais às 11h00 | Seg–Sex regulares às 21h00
      const preHour = isMorningDraw ? 10 : 20;
      const preLabel = isMorningDraw ? '10h30' : '20h30';

      const drawHour = isMorningDraw ? 11 : 21;
      const drawLabel = isMorningDraw ? '11h00' : '21h00';

      const check1Hour = isMorningDraw ? 11 : 21;
      const check1Label = isMorningDraw ? '11h35' : '21h35';

      const check2Hour = isMorningDraw ? 12 : 21;
      const check2Minute = isMorningDraw ? 5 : 55;
      const check2Label = isMorningDraw ? '12h05' : '21h55';

      // Alerta 1: 30 minutos antes do sorteio
      const datePre = new Date(drawDate);
      datePre.setHours(preHour, 30, 0, 0);

      // Alerta 2: Horário oficial do sorteio
      const dateDraw = new Date(drawDate);
      dateDraw.setHours(drawHour, 0, 0, 0);

      // Alerta 3: 1ª Conferência automática das dezenas sorteadas
      const dateCheck1 = new Date(drawDate);
      dateCheck1.setHours(check1Hour, 35, 0, 0);

      // Alerta 4: Rateio oficial / 2ª conferência
      const dateCheck2 = new Date(drawDate);
      dateCheck2.setHours(check2Hour, check2Minute, 0, 0);

      // Alerta 5: Conferência definitiva de fechamento do concurso do dia
      const dateFinal = new Date(drawDate);
      if (isMorningDraw) {
        dateFinal.setHours(12, 35, 0, 0);
      } else {
        dateFinal.setHours(22, 15, 0, 0);
      }
      const finalLabel = isMorningDraw ? '12h35' : '22h15';

      const modalityOffset = isMega ? 400000 : 0;
      const baseId = modalityOffset + (i + 1) * 10000;
      const lotName = specialOverride
        ? 'Mega da Virada'
        : isMega
        ? 'Mega-Sena'
        : 'Lotofácil';

      if (prefs.drawTimeAlerts !== false && prefs.notifyAt1930 !== false && datePre.getTime() > now.getTime()) {
        const res = await scheduleNativeNotificationAt(
          `⏰ Faltam 30 minutos! (${lotName})`,
          `O sorteio oficial da ${lotName} começa às ${drawLabel}. Verifique suas apostas no app!`,
          datePre,
          baseId + 1930,
          { autoCheckPrize: false, drawStage: preLabel, lotteryType }
        );
        if (res) scheduledCount++;
      }

      if (prefs.drawTimeAlerts !== false && prefs.notifyAt2000 !== false && dateDraw.getTime() > now.getTime()) {
        const res = await scheduleNativeNotificationAt(
          `🍀 Sorteio Oficial da ${lotName}!`,
          `O sorteio das ${drawLabel} está começando agora!`,
          dateDraw,
          baseId + 2000,
          { autoCheckPrize: true, drawStage: drawLabel, lotteryType }
        );
        if (res) scheduledCount++;
      }

      if (prefs.officialResultsAlerts !== false && prefs.notifyAt2035 !== false && dateCheck1.getTime() > now.getTime()) {
        const res = await scheduleNativeNotificationAt(
          `🎉 Conferência do Jogo do Dia (${lotName})`,
          `Resultado das ${check1Label} liberado! Toque para conferir automaticamente se o jogo de hoje foi premiado!`,
          dateCheck1,
          baseId + 2035,
          { autoCheckPrize: true, drawStage: check1Label, lotteryType }
        );
        if (res) scheduledCount++;
      }

      if (prefs.officialResultsAlerts !== false && prefs.notifyAt2035 !== false && dateCheck2.getTime() > now.getTime()) {
        const res = await scheduleNativeNotificationAt(
          `🏆 Rateio Oficial Caixa (${lotName})`,
          `Conferência oficial das ${check2Label} em andamento! Toque para ver o resultado das apostas.`,
          dateCheck2,
          baseId + 2105,
          { autoCheckPrize: true, drawStage: check2Label, lotteryType }
        );
        if (res) scheduledCount++;
      }

      if (prefs.officialResultsAlerts !== false && prefs.notifyAt2155 !== false && dateFinal.getTime() > now.getTime()) {
        const res = await scheduleNativeNotificationAt(
          `🔍 Conferência Automática das ${finalLabel} (${lotName})`,
          `Conferindo todas as apostas do dia na Caixa! Caso haja aposta premiada, todos os membros receberão a parabenização do prêmio.`,
          dateFinal,
          baseId + 2155,
          { autoCheckPrize: true, drawStage: finalLabel, lotteryType }
        );
        if (res) scheduledCount++;
      }

      currentCheckDate = new Date(drawDate);
      currentCheckDate.setDate(currentCheckDate.getDate() + 1);
    }
  } catch (err: any) {
    console.warn('Erro ao agendar alertas de sorteio nativos:', err);
  }

  return scheduledCount;
}

/**
 * Agenda simultaneamente os alertas nativos para Lotofácil E Mega-Sena,
 * evitando que uma modalidade cancele os alertas da outra.
 */
export async function scheduleAllUpcomingDrawAlerts(uid?: string | null): Promise<number> {
  const lotoCount = await scheduleUpcomingDrawAlerts('lotofacil', uid);
  const megaCount = await scheduleUpcomingDrawAlerts('megasena', uid);
  return lotoCount + megaCount;
}

let activeForegroundDrawTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * Garante que os alertas do sorteio de HOJE também disparem com o app aberto (Web Preview / PWA / APK em primeiro plano)
 * e faz catch-up seguro se o usuário abrir o app hoje após o horário de início sem ter recebido o alerta do dia.
 */
export function syncTodayDrawForegroundAlerts(uid?: string | null): void {
  if (typeof window === 'undefined') return;

  activeForegroundDrawTimers.forEach(t => clearTimeout(t));
  activeForegroundDrawTimers = [];

  const prefs = getUserNotificationPreferences(uid);
  if (!prefs.pushEnabled) return;

  const now = new Date();
  const todayKey = formatDateBR(now);
  const modalities: Array<'lotofacil' | 'megasena'> = ['lotofacil', 'megasena'];

  for (const lotteryType of modalities) {
    const todayCheck = isDrawDay(now, lotteryType);
    if (!todayCheck.isDraw) continue;

    const specialOverride = getSpecialDrawOverride(now, lotteryType);
    if (!specialOverride && Array.isArray(prefs.daysOfWeek) && !prefs.daysOfWeek.includes(now.getDay())) {
      continue;
    }

    const effectiveDrawHour = getDrawHourForDate(now, lotteryType);
    const isMorningDraw = effectiveDrawHour === 11;
    const lotName = specialOverride
      ? 'Mega da Virada'
      : lotteryType === 'megasena'
      ? 'Mega-Sena'
      : 'Lotofácil';

    const drawLabel = isMorningDraw ? '11h00' : '21h00';
    const check1Label = isMorningDraw ? '11h35' : '21h35';
    const preLabel = isMorningDraw ? '10h30' : '20h30';

    const stages: Array<{
      key: string;
      hour: number;
      minute: number;
      enabled: boolean;
      category: NotificationCategory;
      title: string;
      body: string;
      id: number;
    }> = [
      {
        key: 'pre',
        hour: isMorningDraw ? 10 : 20,
        minute: 30,
        enabled: prefs.drawTimeAlerts !== false && prefs.notifyAt1930 !== false,
        category: 'draw_time',
        title: `⏰ Faltam 30 minutos! (${lotName})`,
        body: `O sorteio oficial da ${lotName} começa às ${drawLabel}. Confira seus jogos no app!`,
        id: (lotteryType === 'megasena' ? 401930 : 101930)
      },
      {
        key: 'draw',
        hour: isMorningDraw ? 11 : 21,
        minute: 0,
        enabled: prefs.drawTimeAlerts !== false && prefs.notifyAt2000 !== false,
        category: 'draw_time',
        title: `🍀 Sorteio Hoje: ${lotName} (${drawLabel})!`,
        body: specialOverride
          ? `${specialOverride.label} — acompanhe a apuração e confira seus volantes no app!`
          : `O sorteio oficial da ${lotName} das ${drawLabel} ocorre hoje. Toque para conferir!`,
        id: (lotteryType === 'megasena' ? 402000 : 102000)
      },
      {
        key: 'check1',
        hour: isMorningDraw ? 11 : 21,
        minute: 35,
        enabled: prefs.officialResultsAlerts !== false && prefs.notifyAt2035 !== false,
        category: 'official_result',
        title: `🎉 Conferência do Dia (${lotName})`,
        body: `Apuração das ${check1Label} da ${lotName}! Toque para conferir os números sorteados e seus volantes.`,
        id: (lotteryType === 'megasena' ? 402035 : 102035)
      }
    ];

    const sentPrefix = `bolao_fg_draw_notif_${todayKey}_${lotteryType}_`;
    let catchUpStage: (typeof stages)[number] | null = null;

    for (const stage of stages) {
      if (!stage.enabled) continue;
      if (localStorage.getItem(sentPrefix + stage.key)) continue;

      const stageDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), stage.hour, stage.minute, 0, 0);
      const diffMs = stageDate.getTime() - now.getTime();

      if (diffMs > 0) {
        const timer = setTimeout(() => {
          if (localStorage.getItem(sentPrefix + stage.key)) return;
          localStorage.setItem(sentPrefix + stage.key, '1');
          sendAppNotification(stage.title, {
            body: stage.body,
            id: stage.id,
            category: stage.category,
            uid,
            targetPath: '/'
          }).catch(() => {});
        }, diffMs);
        activeForegroundDrawTimers.push(timer);
      } else {
        // Já passou do horário hoje e ainda não foi disparado nesta data: guarda o estágio mais recente para catch-up único
        catchUpStage = stage;
      }
    }

    if (catchUpStage && !localStorage.getItem(sentPrefix + 'catchup')) {
      const target = catchUpStage;
      localStorage.setItem(sentPrefix + 'catchup', '1');
      localStorage.setItem(sentPrefix + target.key, '1');
      const timer = setTimeout(() => {
        sendAppNotification(target.title, {
          body: target.body,
          id: target.id,
          category: target.category,
          uid,
          targetPath: '/'
        }).catch(() => {});
      }, 1500);
      activeForegroundDrawTimers.push(timer);
    }
  }
}

/**
 * Notifica automaticamente quando houver aposta premiada com valor do prêmio parabenizando todos os membros
 */
export async function notifyWinningPrize(
  contestNum: number | string,
  winningCount: number,
  totalPrize: number,
  highestHits?: number
) {
  const formattedPrize = totalPrize > 0
    ? `R$ ${totalPrize.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
    : 'Prêmio a conferir';

  const personName = getActiveUserDisplayName() || 'Amigo(a)';
  const hitsInfo = highestHits ? ` (Maior acerto: ${highestHits} pontos)` : '';
  const title = `🏆 Parabéns, ${personName}! Aposta Premiada (#${contestNum})!`;
  const body = winningCount > 1
    ? `🎉 Parabéns, ${personName}! Tivemos ${winningCount} apostas premiadas somando ${formattedPrize}${hitsInfo}! Abra o app e confira!`
    : `🎉 Parabéns, ${personName}! Tivemos 1 aposta premiada no valor de ${formattedPrize}${hitsInfo}! Abra o app e confira!`;

  await sendAppNotification(title, {
    body,
    id: Number(contestNum) || Math.floor(Math.random() * 1000000) + 1,
    category: 'winning_prize'
  });
}

/**
 * Agenda (ou cancela) notificações nativas a cada 2 horas nos dias em que não houver
 * jogo feito/cadastrado. Exclusivo para Administradores e Conselheiros.
 */
export async function syncMissingGamesTwoHourReminders(
  coveredDateStrings: string[],
  isAdminOrCounselor: boolean,
  lotteryType: 'lotofacil' | 'megasena' = 'lotofacil',
  uid?: string | null
): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;

  const isMega = lotteryType === 'megasena';
  const rangeMin = isMega ? 850000 : 800000;
  const rangeMax = isMega ? 899999 : 849999;

  try {
    await ensureAndroidHighImportanceChannel();

    // 1. Limpa apenas os agendamentos desta modalidade para não apagar a outra loteria
    try {
      const pending = await LocalNotifications.getPending();
      if (pending && pending.notifications.length > 0) {
        const idsToCancel = pending.notifications
          .filter(n => n.id >= rangeMin && n.id <= rangeMax)
          .map(n => ({ id: n.id }));
        if (idsToCancel.length > 0) {
          await LocalNotifications.cancel({ notifications: idsToCancel });
        }
      }
    } catch (cancelErr) {
      console.warn('Erro ao limpar lembretes de 2h anteriores:', cancelErr);
    }

    if (!isAdminOrCounselor) return;
    if (!isNotificationCategoryAllowed('missing_games', uid)) return;

    const coveredSet = new Set(coveredDateStrings);
    const now = new Date();
    const hoursSlots = [8, 10, 12, 14, 16, 18, 20];
    const lotLabel = isMega ? 'Mega-Sena' : 'Lotofácil';

    for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
      const targetDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
      const drawCheck = isDrawDay(targetDay, lotteryType);
      if (!drawCheck.isDraw) continue;

      const dayBR = formatDateBR(targetDay);
      if (coveredSet.has(dayBR)) continue;

      for (const hour of hoursSlots) {
        const alarmDate = new Date(targetDay.getFullYear(), targetDay.getMonth(), targetDay.getDate(), hour, 0, 0, 0);
        if (alarmDate.getTime() > now.getTime() + 30000) {
          const notifId = rangeMin + dayOffset * 100 + hour;
          await scheduleNativeNotificationAt(
            `⚠️ Lembrete (${lotLabel}): Jogos Pendentes!`,
            `Ainda não há apostas cadastradas (${lotLabel}) para o sorteio de ${dayOffset === 0 ? 'hoje' : dayBR} (${dayBR}).`,
            alarmDate,
            notifId,
            { missingGamesReminder: true, lotteryType }
          );
        }
      }

      if (dayOffset === 0) {
        for (let step = 1; step <= 4; step++) {
          const relativeAlarm = new Date(now.getTime() + step * 2 * 60 * 60 * 1000);
          if (
            relativeAlarm.getDate() === now.getDate() &&
            relativeAlarm.getHours() >= 7 &&
            relativeAlarm.getHours() <= 21
          ) {
            const relId = rangeMin + 40000 + step;
            await scheduleNativeNotificationAt(
              `⚠️ Sem Jogos (${lotLabel}) Hoje (${dayBR})!`,
              `Lembrete a cada 2h: Precisa realizar e subir as apostas (${lotLabel}) para o sorteio de hoje!`,
              relativeAlarm,
              relId,
              { missingGamesReminder: true, lotteryType }
            );
          }
        }
      }
    }
  } catch (err) {
    console.warn('Erro ao sincronizar lembretes de 2h de jogos pendentes:', err);
  }
}

/**
 * Agenda (ou cancela) notificações nativas a cada 3 dias (+3, +6, +9 e +12 dias às 10:00h)
 * para lembrar o membro caso o pagamento/comprovante PIX continue pendente.
 */
export async function syncPendingPaymentThreeDayReminders(
  isPending: boolean,
  userName: string,
  contestNum?: number | string | null,
  amount?: number,
  uid?: string | null
): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;

  try {
    await ensureAndroidHighImportanceChannel();

    // 1. Limpa agendamentos anteriores da faixa 770000..779999
    try {
      const pending = await LocalNotifications.getPending();
      if (pending && pending.notifications.length > 0) {
        const idsToCancel = pending.notifications
          .filter((n) => n.id >= 770000 && n.id <= 779999)
          .map((n) => ({ id: n.id }));
        if (idsToCancel.length > 0) {
          await LocalNotifications.cancel({ notifications: idsToCancel });
        }
      }
    } catch (cancelErr) {
      console.warn('Erro ao limpar lembretes de 3 dias de PIX pendente:', cancelErr);
    }

    if (!isPending) return;
    if (!isNotificationCategoryAllowed('payment_system', uid)) return;

    const displayName = (userName && userName.trim()) || getActiveUserDisplayName() || 'Amigo(a)';
    const contestText = contestNum ? `Concurso #${contestNum}` : 'concurso vigente';
    const amountText =
      amount && amount > 0
        ? ` (R$ ${amount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})`
        : '';

    const now = new Date();
    for (let step = 1; step <= 4; step++) {
      const dayOffset = step * 3; // 3, 6, 9, 12 dias
      const alarmDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + dayOffset,
        10,
        0,
        0,
        0
      );

      if (alarmDate.getTime() > now.getTime() + 60000) {
        const notifId = 770000 + step;
        await scheduleNativeNotificationAt(
          `💳 Lembrete de PIX Pendente, ${displayName}!`,
          `Olá, ${displayName}! O comprovante PIX referente ao ${contestText}${amountText} ainda está pendente. Abra o app para enviar seu comprovante!`,
          alarmDate,
          notifId,
          { category: 'payment_system', targetPath: '/' }
        );
      }
    }
  } catch (err) {
    console.warn('Erro ao sincronizar lembretes de 3 dias de pagamento pendente:', err);
  }
}

export async function registerPushNotificationsSafe(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    if (typeof PushNotifications === 'undefined' || !PushNotifications) {
      console.warn('PushNotifications plugin não disponível no ambiente nativo atual');
      return false;
    }

    // Registra listener de erro para garantir que nenhuma exceção assíncrona seja disparada
    try {
      PushNotifications.addListener('registrationError', (error) => {
        console.warn('Push registrationError capturado com segurança:', error);
      }).catch?.(() => {});
    } catch {}

    const perm = await PushNotifications.checkPermissions().catch((e) => {
      console.warn('Erro ao verificar permissão de push:', e);
      return null;
    });

    let status = perm?.receive;
    if (status !== 'granted') {
      const req = await PushNotifications.requestPermissions().catch((e) => {
        console.warn('Erro ao solicitar permissão de push:', e);
        return null;
      });
      status = req?.receive;
    }

    if (status === 'granted') {
      try {
        await PushNotifications.register();
      } catch (regErr) {
        console.warn('PushNotifications.register disparou erro devidamente contido em try/catch:', regErr);
        return false;
      }
      return true;
    }
  } catch (err) {
    console.warn('registerPushNotificationsSafe erro global capturado com segurança:', err);
  }
  return false;
}

