import { doc, updateDoc, deleteDoc, Firestore } from 'firebase/firestore';
import { normalizeBrazilianPhoneDigits } from './formatters';

export type CanonicalRole = 'admin' | 'counselor' | 'participant';

export const ADMIN_EMAIL = 'clodas12345@gmail.com';
export const ADMIN_PHONE_NORMALIZED = '5511953292570';

export const LIFETIME_LOTOFACIL_MEMBER_ID = 'bolao_da_lotofacil_vitalicio';
export const LIFETIME_LOTOFACIL_MEMBER_NAME = 'Bolão da LotoFacil';

/**
 * Normaliza um nome para comparação sem acentos, minúsculo e sem espaços extras.
 */
export function normalizeNameKey(name?: string | null): string {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Verifica se o nome corresponde ao fundo vitalício "Bolão da LotoFacil".
 */
export function isBolaoLotofacilName(name?: string | null): boolean {
  return normalizeNameKey(name) === 'bolao da lotofacil';
}

/**
 * Indica se o participante é o membro vitalício protegido "Bolão da LotoFacil"
 * que nunca pode ser excluído ou desativado.
 */
export function isLifetimeProtectedMember(member?: any): boolean {
  if (!member) return false;
  if (
    member.id === LIFETIME_LOTOFACIL_MEMBER_ID ||
    member.uid === LIFETIME_LOTOFACIL_MEMBER_ID ||
    member.userDocId === LIFETIME_LOTOFACIL_MEMBER_ID ||
    member.memberDocId === LIFETIME_LOTOFACIL_MEMBER_ID ||
    member.linkedMemberId === LIFETIME_LOTOFACIL_MEMBER_ID
  ) {
    return true;
  }
  if (member.lifetimeMember === true || member.isProtectedFundMember === true) {
    return true;
  }
  return isBolaoLotofacilName(member.displayName || member.name || member.memberName);
}

/**
 * Documento canônico do membro vitalício "Bolão da LotoFacil".
 */
export function createLifetimeLotofacilMemberDoc(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: LIFETIME_LOTOFACIL_MEMBER_ID,
    uid: LIFETIME_LOTOFACIL_MEMBER_ID,
    memberDocId: LIFETIME_LOTOFACIL_MEMBER_ID,
    collectionName: 'members',
    displayName: LIFETIME_LOTOFACIL_MEMBER_NAME,
    name: LIFETIME_LOTOFACIL_MEMBER_NAME,
    phone: '',
    email: '',
    role: 'participant',
    quotas: 1,
    approved: true,
    active: true,
    archived: false,
    rejected: false,
    status: 'ativo',
    lifetimeMember: true,
    isProtectedFundMember: true,
    isSystemFund: true,
    paymentStatus: 'Pago',
    lastPaidMonth: '',
    ...overrides
  };
}

/**
 * Padroniza qualquer variação histórica de papel para o conjunto canônico:
 * 'admin' | 'counselor' | 'participant'.
 */
export function normalizeRole(role?: string | null): CanonicalRole {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'admin' || r === 'administrador') return 'admin';
  if (r === 'counselor' || r === 'conselheiro') return 'counselor';
  return 'participant';
}

/**
 * Verifica igualdade exata de telefone administrativo (sem substring .includes).
 */
export function isAdminPhoneExact(phone?: string | null): boolean {
  const norm = normalizeBrazilianPhoneDigits(phone || '');
  if (!norm) return false;
  return norm === ADMIN_PHONE_NORMALIZED;
}

/**
 * Gera chave canônica de telefone brasileiro (DDD + últimos 8 dígitos) para
 * reconciliar inconsistências do 9º dígito móvel entre cadastros antigos e novos.
 * Ex: 5511988887777 e 551188887777 -> '1188887777'.
 */
export function getPhoneCanonicalKey(phone?: string | null): string {
  const norm = normalizeBrazilianPhoneDigits(phone || '');
  if (!norm) return '';
  let national = norm.startsWith('55') && norm.length >= 12 ? norm.slice(2) : norm;
  // Remove eventual zero inicial residual
  while (national.startsWith('0') && national.length > 10) {
    national = national.slice(1);
  }
  if (national.length === 11) {
    // DDD (2) + 9 + 8 dígitos -> DDD + 8 dígitos
    return `${national.slice(0, 2)}${national.slice(3)}`;
  }
  if (national.length === 10) {
    return national;
  }
  return norm;
}

/**
 * Compara dois telefones considerando normalização DDI 55, zero à esquerda e
 * variação do 9º dígito móvel brasileiro (exige mesmo DDD).
 */
export function phonesMatch(a?: string | null, b?: string | null): boolean {
  const normA = normalizeBrazilianPhoneDigits(a || '');
  const normB = normalizeBrazilianPhoneDigits(b || '');
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const keyA = getPhoneCanonicalKey(normA);
  const keyB = getPhoneCanonicalKey(normB);
  return Boolean(keyA && keyB && keyA.length >= 10 && keyA === keyB);
}

/**
 * Indica se um registro da coleção `payments` representa um pagamento confirmado
 * (exclui aguardando_validacao, pending, pendente, rejeitado, cancelado).
 */
export function isConfirmedPaidPayment(payment: any): boolean {
  if (!payment) return false;
  const st = String(payment.status || payment.paymentStatus || '').trim().toLowerCase();
  if (
    st === 'aguardando_validacao' ||
    st === 'pending' ||
    st === 'pendente' ||
    st === 'rejeitado' ||
    st === 'rejected' ||
    st === 'recusado' ||
    st === 'cancelado' ||
    st === 'cancelled'
  ) {
    return false;
  }
  return true;
}

/**
 * Verifica com segurança se um pagamento pertence a um participante específico.
 * Bloqueia falsos positivos causados por IDs cruzados entre `users` e `members`
 * quando ambos têm telefones preenchidos e diferentes.
 */
export function paymentBelongsToMember(payment: any, member: any): boolean {
  if (!payment || !member) return false;
  const payPhone = normalizeBrazilianPhoneDigits(payment.phone || '');
  const memPhone = normalizeBrazilianPhoneDigits(member.phone || '');

  // Se ambos possuem telefone válido e pertencem a números diferentes, nunca associar
  if (payPhone && memPhone && !phonesMatch(payPhone, memPhone)) {
    return false;
  }

  const memberIds = new Set<string>();
  const addId = (val: any) => {
    if (val && typeof val === 'string') memberIds.add(val);
  };
  addId(member.id);
  addId(member.uid);
  addId(member.userDocId);
  addId(member.memberDocId);
  if (Array.isArray(member.linkedDocs)) {
    member.linkedDocs.forEach((ld: any) => addId(ld?.id));
  }

  if (payment.userId && memberIds.has(String(payment.userId))) return true;
  if (payment.memberId && memberIds.has(String(payment.memberId))) return true;
  if (payPhone && memPhone && phonesMatch(payPhone, memPhone)) return true;

  return false;
}

export const MAIN_POOL_IDS = new Set<string>([
  'default_lotofacil_pool',
  'default_megasena_pool',
  '0DRBnlkx90Mmksh4fBiW',
  'rogpErtXy1dZNMrgN97X'
]);

/**
 * Indica se o bolão pertence à lista única principal (Lotofácil Principal e Mega-Sena Principal
 * compartilham exatamente os mesmos participantes, cotas e status mensais).
 * Bolões extras/especiais com nome diferente permanecem isolados.
 */
export function isPrincipalLotofacilPoolCheck(
  poolId?: string | null,
  lotteryType?: string | null,
  poolName?: string | null
): boolean {
  if (poolId && MAIN_POOL_IDS.has(poolId)) return true;
  if (poolName && poolName.toLowerCase().includes('principal')) return true;
  if (!poolId && (lotteryType === 'lotofacil' || lotteryType === 'megasena' || !lotteryType)) return true;
  return false;
}

/**
 * Verifica se um pagamento/comprovante pertence ao bolão ativo.
 * Nos bolões principais unificados (Lotofácil e Mega-Sena), os pagamentos formam uma lista única.
 */
export function isPaymentInActivePool(
  item: any,
  activePoolId?: string | null,
  isUnifiedMainPool: boolean = false
): boolean {
  if (!item) return false;
  if (isUnifiedMainPool) {
    if (!item.poolId) return true;
    return MAIN_POOL_IDS.has(String(item.poolId)) || item.poolId === activePoolId;
  }
  return Boolean(item.poolId && item.poolId === activePoolId);
}

export function getSnapshotDocIdForPool(
  baseMonthKey: string,
  poolId?: string | null,
  isPrincipalLotofacil: boolean = false
): string {
  if (isPrincipalLotofacil || !poolId) return baseMonthKey;
  return `${baseMonthKey}_${poolId}`;
}

export function getPoolQuotas(
  member: any,
  poolId: string,
  isPrincipalLotofacil: boolean
): number {
  if (isPrincipalLotofacil) {
    const legacy = Number(member?.quotas);
    if (Number.isFinite(legacy) && legacy > 0) return legacy;
    const pq = member?.poolQuotas;
    if (pq && typeof pq === 'object' && Object.prototype.hasOwnProperty.call(pq, poolId)) {
      const val = Number(pq[poolId]);
      if (Number.isFinite(val) && val > 0) return val;
    }
    return 1;
  }
  const pq = member?.poolQuotas;
  if (pq && typeof pq === 'object' && Object.prototype.hasOwnProperty.call(pq, poolId)) {
    return Math.max(0, Number(pq[poolId]) || 0);
  }
  return 0;
}

export function getPoolPaymentState(
  member: any,
  poolId: string,
  isPrincipalLotofacil: boolean
): { paymentStatus: string; lastPaidMonth: string } {
  if (isPrincipalLotofacil) {
    const scoped = member?.poolPaymentStatus?.[poolId];
    if (member?.paymentStatus && typeof member.paymentStatus === 'string') {
      return {
        paymentStatus: member.paymentStatus,
        lastPaidMonth: member.lastPaidMonth || scoped?.lastPaidMonth || ''
      };
    }
    if (scoped && typeof scoped === 'object') {
      return {
        paymentStatus: scoped.paymentStatus || 'Pendente',
        lastPaidMonth: scoped.lastPaidMonth || ''
      };
    }
    return {
      paymentStatus: member?.paymentStatus || 'Pendente',
      lastPaidMonth: member?.lastPaidMonth || ''
    };
  }
  const scoped = member?.poolPaymentStatus?.[poolId];
  if (scoped && typeof scoped === 'object') {
    return {
      paymentStatus: scoped.paymentStatus || 'Pendente',
      lastPaidMonth: scoped.lastPaidMonth || ''
    };
  }
  return { paymentStatus: 'Pendente', lastPaidMonth: '' };
}

export function getPoolQuotaRequest(
  member: any,
  poolId: string,
  isPrincipalLotofacil: boolean
): any | null {
  const scoped = member?.poolQuotaRequests?.[poolId];
  if (scoped && typeof scoped === 'object' && scoped.status === 'Pendente') {
    return scoped;
  }
  if (isPrincipalLotofacil) {
    const legacy = member?.quotaRequest;
    if (legacy && typeof legacy === 'object' && legacy.status === 'Pendente') {
      return legacy;
    }
  }
  return null;
}

export interface LinkedDocRef {
  col: 'users' | 'members';
  id: string;
}

/**
 * Retorna exclusivamente os documentos realmente existentes vinculados ao participante.
 * Nunca inventa um documento na coleção oposta.
 */
export function getLinkedDocTargets(member: any): LinkedDocRef[] {
  const targets: LinkedDocRef[] = [];
  const seen = new Set<string>();
  const add = (col: 'users' | 'members', id?: string | null) => {
    if (!id || typeof id !== 'string' || id.startsWith('local_') || id.startsWith('preview_')) return;
    const key = `${col}:${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ col, id });
    }
  };

  if (Array.isArray(member?.linkedDocs)) {
    member.linkedDocs.forEach((ld: any) => {
      if ((ld?.col === 'users' || ld?.col === 'members') && ld?.id) {
        add(ld.col, String(ld.id));
      }
    });
  }
  if (member?.userDocId) add('users', String(member.userDocId));
  if (member?.memberDocId) add('members', String(member.memberDocId));
  if ((member?.collectionName === 'users' || member?.collectionName === 'members') && member?.id) {
    add(member.collectionName, String(member.id));
  }
  return targets;
}

/**
 * Atualiza todos os documentos reais vinculados ao participante usando updateDoc
 * (evitando criação de documentos fantasma via setDoc cego).
 */
export async function updateLinkedMemberDocs(
  db: Firestore,
  member: any,
  patch: Record<string, any>
): Promise<{ updatedCount: number; errors: any[] }> {
  const safePatch = { ...patch };
  if (isLifetimeProtectedMember(member)) {
    const blocksDeactivation =
      safePatch.active === false ||
      safePatch.archived === true ||
      safePatch.rejected === true ||
      safePatch.approved === false ||
      safePatch.status === 'inativo' ||
      safePatch.status === 'recusado';
    delete safePatch.active;
    delete safePatch.archived;
    delete safePatch.rejected;
    delete safePatch.approved;
    delete safePatch.removedMonth;
    delete safePatch.removedAt;
    if (safePatch.status === 'inativo' || safePatch.status === 'recusado') {
      delete safePatch.status;
    }
    if (blocksDeactivation && Object.keys(safePatch).length === 0) {
      return {
        updatedCount: 0,
        errors: [{ target: { col: 'members', id: LIFETIME_LOTOFACIL_MEMBER_ID }, err: new Error(`O membro vitalício "${LIFETIME_LOTOFACIL_MEMBER_NAME}" não pode ser excluído ou desativado.`) }]
      };
    }
  }

  const targets = getLinkedDocTargets(member);
  const errors: any[] = [];
  let updatedCount = 0;

  for (const t of targets) {
    try {
      await updateDoc(doc(db, t.col, t.id), safePatch);
      updatedCount++;
    } catch (err: any) {
      // Ignora not-found em espelho antigo, registra outros erros
      if (err?.code !== 'not-found') {
        errors.push({ target: t, err });
      }
    }
  }

  return { updatedCount, errors };
}

/**
 * Remove todos os documentos reais vinculados ao participante.
 */
export async function deleteLinkedMemberDocs(
  db: Firestore,
  member: any
): Promise<{ deletedCount: number; errors: any[] }> {
  if (isLifetimeProtectedMember(member)) {
    return {
      deletedCount: 0,
      errors: [{ target: { col: 'members', id: LIFETIME_LOTOFACIL_MEMBER_ID }, err: new Error(`O membro vitalício "${LIFETIME_LOTOFACIL_MEMBER_NAME}" não pode ser excluído.`) }]
    };
  }

  const targets = getLinkedDocTargets(member);
  const errors: any[] = [];
  let deletedCount = 0;

  for (const t of targets) {
    try {
      await deleteDoc(doc(db, t.col, t.id));
      deletedCount++;
    } catch (err: any) {
      if (err?.code !== 'not-found') {
        errors.push({ target: t, err });
      }
    }
  }

  return { deletedCount, errors };
}

function getTimestampMillis(val: any): number {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const t = Date.parse(val);
    return Number.isNaN(t) ? 0 : t;
  }
  if (typeof val?.toMillis === 'function') {
    try { return val.toMillis(); } catch { return 0; }
  }
  if (typeof val?.seconds === 'number') return val.seconds * 1000;
  return 0;
}

function mergeTwoMemberDocs(base: any, incoming: any): any {
  const baseTs = getTimestampMillis(base.updatedAt || base.createdAt);
  const incTs = getTimestampMillis(incoming.updatedAt || incoming.createdAt);

  // Prioriza nome/telefone preenchidos, registro aprovado, registro com senha e mais recente
  const baseHasName = Boolean((base.displayName || base.name || '').trim());
  const incHasName = Boolean((incoming.displayName || incoming.name || '').trim());
  const baseValidApp = base.approved === true && base.rejected !== true && base.status !== 'recusado';
  const incValidApp = incoming.approved === true && incoming.rejected !== true && incoming.status !== 'recusado';
  const baseHasPwd = Boolean(base.passwordHash);
  const incHasPwd = Boolean(incoming.passwordHash);
  const baseRank = (baseHasName ? 100 : 0) + (baseValidApp ? 10 : 0) + (baseHasPwd ? 5 : 0);
  const incRank = (incHasName ? 100 : 0) + (incValidApp ? 10 : 0) + (incHasPwd ? 5 : 0);
  const preferIncomingCore = incRank > baseRank || (incRank === baseRank && incTs > baseTs);

  const primary = preferIncomingCore ? incoming : base;
  const secondary = preferIncomingCore ? base : incoming;

  const userDocId =
    base.userDocId ||
    incoming.userDocId ||
    (base.collectionName === 'users' && !base.isLocalOnly ? base.id : undefined) ||
    (incoming.collectionName === 'users' && !incoming.isLocalOnly ? incoming.id : undefined);

  const memberDocId =
    base.memberDocId ||
    incoming.memberDocId ||
    (base.collectionName === 'members' && !base.isLocalOnly ? base.id : undefined) ||
    (incoming.collectionName === 'members' && !incoming.isLocalOnly ? incoming.id : undefined);

  const linkedMap = new Map<string, LinkedDocRef>();
  const addLink = (col?: string, id?: string, isLocal?: boolean) => {
    if ((col === 'users' || col === 'members') && id && !isLocal && !id.startsWith('local_') && !id.startsWith('preview_')) {
      linkedMap.set(`${col}:${id}`, { col, id });
    }
  };
  [base, incoming].forEach(d => {
    addLink(d.collectionName, d.id, d.isLocalOnly);
    addLink('users', d.userDocId, false);
    addLink('members', d.memberDocId, false);
    if (Array.isArray(d.linkedDocs)) {
      d.linkedDocs.forEach((ld: any) => addLink(ld.col, ld.id, false));
    }
  });

  const mergedPoolQuotas = {
    ...(secondary.poolQuotas || {}),
    ...(primary.poolQuotas || {})
  };
  const mergedPoolPaymentStatus = {
    ...(secondary.poolPaymentStatus || {}),
    ...(primary.poolPaymentStatus || {})
  };
  const mergedPoolQuotaRequests = {
    ...(secondary.poolQuotaRequests || {}),
    ...(primary.poolQuotaRequests || {})
  };
  const mergedChargeHistory = {
    ...(secondary.charge_history || {}),
    ...(primary.charge_history || {})
  };

  // Se qualquer um dos docs reais vinculados está aprovado e não recusado, preserva aprovado
  const isBaseValidApproved = base.approved === true && base.rejected !== true && base.status !== 'recusado';
  const isIncValidApproved = incoming.approved === true && incoming.rejected !== true && incoming.status !== 'recusado';
  const mergedApproved = isBaseValidApproved || isIncValidApproved;

  // Se qualquer doc já definiu senha, preserva passwordHash/passwordSet
  const hasPassword = Boolean(primary.passwordHash || secondary.passwordHash);
  const passwordHash = primary.passwordHash || secondary.passwordHash;
  const passwordSet = Boolean(primary.passwordSet || secondary.passwordSet || hasPassword);

  // Papel mais privilegiado entre os docs mesclados
  const roleRank: Record<CanonicalRole, number> = { admin: 3, counselor: 2, participant: 1 };
  const roleA = normalizeRole(primary.role);
  const roleB = normalizeRole(secondary.role);
  const mergedRole: CanonicalRole = roleRank[roleA] >= roleRank[roleB] ? roleA : roleB;

  const isLocalOnly = Boolean(base.isLocalOnly && incoming.isLocalOnly);

  // Para ID/collectionName principal, prefere o doc real 'members' quando ambos existem e não for só local
  const preferCollection = memberDocId
    ? { id: memberDocId, collectionName: 'members' as const }
    : userDocId
      ? { id: userDocId, collectionName: 'users' as const }
      : { id: primary.id, collectionName: primary.collectionName || 'members' };

  const displayName = (primary.displayName || primary.name || secondary.displayName || secondary.name || '').trim();
  const phone = normalizeBrazilianPhoneDigits(primary.phone || secondary.phone || '') || '';

  return {
    ...secondary,
    ...primary,
    ...preferCollection,
    uid: primary.uid || secondary.uid || userDocId || preferCollection.id,
    displayName,
    name: displayName,
    phone,
    email: primary.email || secondary.email || '',
    role: mergedRole,
    approved: mergedApproved,
    passwordHash,
    passwordSet,
    poolQuotas: mergedPoolQuotas,
    poolPaymentStatus: mergedPoolPaymentStatus,
    poolQuotaRequests: mergedPoolQuotaRequests,
    charge_history: mergedChargeHistory,
    quotaRequest: primary.quotaRequest || secondary.quotaRequest || null,
    userDocId,
    memberDocId,
    linkedDocs: Array.from(linkedMap.values()),
    isLocalOnly,
    // Mantém flags de rejeição somente se o registro não estiver aprovado e ativo
    rejected: mergedApproved ? false : (primary.rejected === true || secondary.rejected === true),
    // Se um doc real foi marcado inativo mais recentemente (e não for doc fantasma vazio), respeita o mais recente
    active: (() => {
      const primEmpty = !((primary.displayName || primary.name || '').trim()) && !normalizeBrazilianPhoneDigits(primary.phone || '');
      const secEmpty = !((secondary.displayName || secondary.name || '').trim()) && !normalizeBrazilianPhoneDigits(secondary.phone || '');
      if (primEmpty && !secEmpty && secondary.active !== undefined) return secondary.active;
      if (secEmpty && !primEmpty && primary.active !== undefined) return primary.active;
      if (primEmpty && !secEmpty) return undefined;
      return primary.active !== undefined ? primary.active : secondary.active;
    })(),
    status: (() => {
      const primEmpty = !((primary.displayName || primary.name || '').trim()) && !normalizeBrazilianPhoneDigits(primary.phone || '');
      const secEmpty = !((secondary.displayName || secondary.name || '').trim()) && !normalizeBrazilianPhoneDigits(secondary.phone || '');
      if (primEmpty && !secEmpty) return secondary.status;
      return primary.status || secondary.status;
    })(),
    archived: (() => {
      const primEmpty = !((primary.displayName || primary.name || '').trim()) && !normalizeBrazilianPhoneDigits(primary.phone || '');
      const secEmpty = !((secondary.displayName || secondary.name || '').trim()) && !normalizeBrazilianPhoneDigits(secondary.phone || '');
      if (primEmpty && !secEmpty) return secondary.archived;
      return primary.archived !== undefined ? primary.archived : secondary.archived;
    })(),
    removedMonth: (() => {
      const primEmpty = !((primary.displayName || primary.name || '').trim()) && !normalizeBrazilianPhoneDigits(primary.phone || '');
      const secEmpty = !((secondary.displayName || secondary.name || '').trim()) && !normalizeBrazilianPhoneDigits(secondary.phone || '');
      if (primEmpty && !secEmpty) return secondary.removedMonth;
      return primary.removedMonth !== undefined ? primary.removedMonth : secondary.removedMonth;
    })()
  };
}

/**
 * Unifica listas de participantes (users, members, local) sem duplicar pessoas
 * e descartando documentos fantasma sem nome/telefone/email.
 */
export function mergeParticipantsLists(
  usersList: any[],
  membersList: any[],
  localList: any[] = []
): any[] {
  const result: any[] = [];

  const isPhantomDoc = (m: any): boolean => {
    const hasName = Boolean((m?.displayName || m?.name || '').trim());
    const hasPhone = Boolean(normalizeBrazilianPhoneDigits(m?.phone || ''));
    const hasEmail = Boolean((m?.email || '').trim());
    return !hasName && !hasPhone && !hasEmail;
  };

  const findMatchIndex = (candidate: any): number => {
    const candId = candidate?.id ? String(candidate.id) : '';
    const candUid = candidate?.uid ? String(candidate.uid) : '';
    const candEmail = (candidate?.email || '').trim().toLowerCase();
    const candPhone = candidate?.phone || '';
    const candNormPhone = normalizeBrazilianPhoneDigits(candPhone);

    return result.findIndex(existing => {
      const existNormPhone = normalizeBrazilianPhoneDigits(existing.phone || '');
      // Se ambos possuem telefones válidos e DIFERENTES, nunca fundir (evita corrupção por ID cruzado entre users e members)
      const hasConflictingPhones = Boolean(candNormPhone && existNormPhone && !phonesMatch(candNormPhone, existNormPhone));
      if (hasConflictingPhones) {
        return false;
      }

      if (candId && (String(existing.id) === candId || String(existing.userDocId || '') === candId || String(existing.memberDocId || '') === candId)) {
        return true;
      }
      if (candUid && (String(existing.id) === candUid || String(existing.uid || '') === candUid)) {
        return true;
      }
      if (candEmail && existing.email && String(existing.email).trim().toLowerCase() === candEmail) {
        return true;
      }
      if (candPhone && existing.phone && phonesMatch(candPhone, existing.phone)) {
        return true;
      }
      return false;
    });
  };

  const ingest = (rawItem: any, defaultCol?: 'users' | 'members') => {
    if (!rawItem || !rawItem.id) return;
    const item = rawItem.collectionName || !defaultCol ? rawItem : { ...rawItem, collectionName: defaultCol };
    // Ignora documentos fantasma vazios e documentos recusados/duplicados já higienizados (nunca ignora o membro vitalício)
    if (isPhantomDoc(item)) return;
    const isLifetime = isLifetimeProtectedMember(item);
    if (!isLifetime && (item.rejected === true || item.status === 'recusado')) return;
    const idx = findMatchIndex(item);
    if (idx === -1) {
      const role = normalizeRole(item.role);
      const linkedDocs: LinkedDocRef[] = [];
      if ((item.collectionName === 'users' || item.collectionName === 'members') && !item.isLocalOnly && !String(item.id).startsWith('local_') && !String(item.id).startsWith('preview_')) {
        linkedDocs.push({ col: item.collectionName, id: String(item.id) });
      }
      result.push({
        ...item,
        role,
        phone: normalizeBrazilianPhoneDigits(item.phone || '') || '',
        displayName: (isLifetime ? LIFETIME_LOTOFACIL_MEMBER_NAME : (item.displayName || item.name || '')).trim(),
        ...(isLifetime ? {
          name: LIFETIME_LOTOFACIL_MEMBER_NAME,
          approved: true,
          active: true,
          archived: false,
          rejected: false,
          status: 'ativo',
          lifetimeMember: true,
          isProtectedFundMember: true,
          isSystemFund: true,
          paymentStatus: 'Pago'
        } : {}),
        userDocId: item.collectionName === 'users' && !item.isLocalOnly ? item.id : item.userDocId,
        memberDocId: item.collectionName === 'members' && !item.isLocalOnly ? item.id : item.memberDocId,
        linkedDocs
      });
    } else {
      const merged = mergeTwoMemberDocs(result[idx], item);
      if (isLifetimeProtectedMember(merged)) {
        result[idx] = {
          ...merged,
          displayName: LIFETIME_LOTOFACIL_MEMBER_NAME,
          name: LIFETIME_LOTOFACIL_MEMBER_NAME,
          approved: true,
          active: true,
          archived: false,
          rejected: false,
          status: 'ativo',
          lifetimeMember: true,
          isProtectedFundMember: true,
          isSystemFund: true,
          paymentStatus: 'Pago'
        };
      } else {
        result[idx] = merged;
      }
    }
  };

  // Ingestão priorizando docs reais (members e users) antes de locais
  membersList.forEach(item => ingest(item, 'members'));
  usersList.forEach(item => ingest(item, 'users'));
  localList.forEach(item => ingest(item));

  // Garante que o membro vitalício "Bolão da LotoFacil" sempre exista na lista
  if (!result.some(m => isLifetimeProtectedMember(m))) {
    result.push(
      createLifetimeLotofacilMemberDoc({
        linkedDocs: [{ col: 'members', id: LIFETIME_LOTOFACIL_MEMBER_ID }]
      })
    );
  }

  return result;
}

/**
 * Seleciona o melhor registro no login por telefone entre múltiplos docs encontrados.
 */
export function pickBestLoginMember(candidates: any[]): any | null {
  if (!candidates.length) return null;
  const nonRejected = candidates.filter(c => c.rejected !== true && c.status !== 'recusado');
  if (!nonRejected.length) return null;
  // Reaproveita mergeParticipantsLists para consolidar approved, passwordHash e IDs vinculados
  const users = nonRejected.filter(c => c.collectionName === 'users');
  const members = nonRejected.filter(c => c.collectionName === 'members');
  const locals = nonRejected.filter(c => c.collectionName !== 'users' && c.collectionName !== 'members');
  const merged = mergeParticipantsLists(users, members, locals);
  if (merged.length > 0) return merged[0];
  return nonRejected[0];
}
