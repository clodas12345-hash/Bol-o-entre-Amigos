import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Sparkles,
  Plus,
  Minus,
  Upload,
  Loader2,
  Users,
  Ticket,
  Trophy,
  CheckCircle2,
  Clock,
  Lock,
  Unlock,
  Trash2,
  UserPlus,
  ArrowLeft,
  RefreshCw,
  DollarSign,
  AlertCircle,
  MessageCircle,
  Edit3,
  BookUser,
  Search,
  Lightbulb
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Contacts } from '@capacitor-community/contacts';
import { doc, getDoc } from 'firebase/firestore';
import { db, isPreviewDbDisconnected } from '../lib/firebase';
import { useData } from '../lib/DataContext';
import { usePermissions } from '../lib/PermissionsContext';
import { useToast } from './NotificationManager';
import SafeModal from './SafeModal';
import LiveManualChecker, { LiveCheckerTicket } from './LiveManualChecker';
import { formatPhoneDisplay, normalizeBrazilianPhoneDigits } from '../lib/formatters';
import {
  fetchLotteryResultDirectly,
  getApiUrl,
  isExternalBackendConfigured,
  safeFetchJson
} from '../lib/apiHelper';
import {
  ACCEPT_PDF_AND_ANY_IMAGE,
  compressImage,
  isAnyImageFile,
  isPdfFile,
  readFileAsDataUrl,
  inferImageMimeType
} from '../lib/imageUtils';
import { normalizeGameNumbersKey } from '../lib/UploadContext';
import { MEGASENA_PRICES } from '../lib/prizes';
import {
  LIFETIME_LOTOFACIL_MEMBER_ID,
  LIFETIME_LOTOFACIL_MEMBER_NAME,
  isBolaoLotofacilName,
  isLifetimeProtectedMember
} from '../lib/participantUtils';
import {
  SpecialPool,
  SpecialPoolParticipant,
  SpecialPoolBet,
  SpecialPoolOfficialResult,
  subscribeSpecialPools,
  createSpecialPool,
  updateSpecialPool,
  deleteSpecialPool,
  validateMegaViradaBet,
  computeParticipantFinancials,
  computeSpecialPoolSummary,
  evaluateSpecialPoolResults,
  participantAlreadyInSpecialPool,
  computeLotofacilPrizeFundStats,
  isParticipantFundedByLotofacilPrizes
} from '../lib/specialPoolsService';

interface UploadedBetCandidate {
  tempId: string;
  label: string;
  numbers: number[];
  cost: number;
  sourceFileName: string;
  isDuplicate: boolean;
  duplicateReason?: string;
  selected: boolean;
}

interface AgendaContactItem {
  key: string;
  displayName: string;
  phone: string;
  alreadyInPool: boolean;
}

const formatBRL = (value: number) =>
  `R$ ${(Number(value) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const formatBRLInputValue = (value: number): string => {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '';
  return formatBRL(num);
};

const parseBRLInput = (raw: string): number => {
  const cleaned = String(raw || '').replace(/[^\d.,]/g, '').trim();
  if (!cleaned) return 0;
  if (cleaned.includes(',')) {
    return Math.max(0, Number(cleaned.replace(/\./g, '').replace(',', '.')) || 0);
  }
  const dots = (cleaned.match(/\./g) || []).length;
  if (dots > 1) {
    return Math.max(0, Number(cleaned.replace(/\./g, '')) || 0);
  }
  return Math.max(0, Number(cleaned) || 0);
};

const formatDezena = (n: number) => String(n).padStart(2, '0');

export default function SpecialPoolsManager() {
  const { members: annualMembers, games: allGames, lotofacilResults = [] } = useData();
  const { isAdmin, isCounselor } = usePermissions();
  const canManage = isAdmin || isCounselor;
  const { addToast } = useToast();

  const [pools, setPools] = useState<SpecialPool[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'participants' | 'bets' | 'palpites' | 'results' | 'summary'>('participants');

  // Modal: novo bolão especial
  const [showCreateModal, setShowCreateModal] = useState(false);
  const currentYear = new Date().getFullYear();
  const [newYear, setNewYear] = useState<number>(currentYear);
  const [newTitle, setNewTitle] = useState(`Bolão Especial ${currentYear}`);
  const [newQuotaValue, setNewQuotaValue] = useState<string>('50');
  const [newContestNumber, setNewContestNumber] = useState<string>('');
  const [newDrawDate, setNewDrawDate] = useState<string>(`${currentYear}-12-31`);
  const [newPixKey, setNewPixKey] = useState<string>('11953292570');
  const [newNotes, setNewNotes] = useState<string>('');
  const [isCreating, setIsCreating] = useState(false);

  // Adicionar participante externo ou do bolão anual
  const [showAddParticipant, setShowAddParticipant] = useState(false);
  const [participantMode, setParticipantMode] = useState<'external' | 'annual'>('external');
  const [extName, setExtName] = useState('');
  const [extPhone, setExtPhone] = useState('');
  const [extQuotas, setExtQuotas] = useState<string>('1');
  const [extNotes, setExtNotes] = useState('');
  const [annualSearch, setAnnualSearch] = useState('');
  const [selectedAnnualMap, setSelectedAnnualMap] = useState<Record<string, string>>({});
  const [annualDefaultQuotas, setAnnualDefaultQuotas] = useState<string>('1');

  // Seleção múltipla pela agenda do celular
  const [showAgendaPicker, setShowAgendaPicker] = useState(false);
  const [agendaContacts, setAgendaContacts] = useState<AgendaContactItem[]>([]);
  const [agendaSearch, setAgendaSearch] = useState('');
  const [isLoadingAgenda, setIsLoadingAgenda] = useState(false);
  const [selectedAgendaMap, setSelectedAgendaMap] = useState<Record<string, string>>({});
  const [agendaDefaultQuotas, setAgendaDefaultQuotas] = useState<string>('1');
  const [isSavingAgendaBatch, setIsSavingAgendaBatch] = useState(false);
  const [updatingQuotaParticipantId, setUpdatingQuotaParticipantId] = useState<string | null>(null);

  // Editar pagamento/cotas de participante
  const [editingParticipant, setEditingParticipant] = useState<SpecialPoolParticipant | null>(null);
  const [editPQuotas, setEditPQuotas] = useState<string>('1');
  const [editPPaid, setEditPPaid] = useState<string>('0');
  const [editPReceiptNote, setEditPReceiptNote] = useState<string>('');
  const [editPNotes, setEditPNotes] = useState<string>('');

  // Nova aposta (6 a 20 dezenas, 01 a 60)
  const [showAddBet, setShowAddBet] = useState(false);
  const [betLabel, setBetLabel] = useState('');
  const [betNumbers, setBetNumbers] = useState<number[]>([]);
  const [betPasteText, setBetPasteText] = useState('');
  const [betParticipantIds, setBetParticipantIds] = useState<string[]>([]);

  // Palpites por participante (proporcional às cotas)
  const [selectedPalpiteParticipantId, setSelectedPalpiteParticipantId] = useState<string>('');
  const [palpiteNumbers, setPalpiteNumbers] = useState<number[]>([]);
  const [palpitePasteText, setPalpitePasteText] = useState('');
  const [isSubmittingPalpite, setIsSubmittingPalpite] = useState(false);

  const togglePalpiteNumber = (n: number) => {
    setPalpiteNumbers(prev => {
      if (prev.includes(n)) return prev.filter(x => x !== n);
      if (prev.length >= 20) {
        addToast('Máximo de 20 dezenas por palpite.', 'info');
        return prev;
      }
      return [...prev, n].sort((a, b) => a - b);
    });
  };

  const applyPastePalpiteNumbers = () => {
    const parsed = palpitePasteText
      .split(/[\s,;.\-]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n >= 1 && n <= 60);
    const unique = Array.from(new Set(parsed)).sort((a, b) => a - b).slice(0, 20);
    if (unique.length === 0) {
      addToast('Nenhuma dezena válida (01 a 60) encontrada.', 'error');
      return;
    }
    setPalpiteNumbers(unique);
    addToast(`${unique.length} dezenas aplicadas no palpite.`, 'success');
  };

  const handleSaveParticipantPalpite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePool || isClosed || isSubmittingPalpite) return;
    if (!selectedPalpiteParticipantId) {
      addToast('Selecione quem está enviando o palpite.', 'error');
      return;
    }

    const participant = activePool.participants.find(p => p.id === selectedPalpiteParticipantId);
    if (!participant) {
      addToast('Participante não encontrado.', 'error');
      return;
    }

    const allowedQuotas = Math.max(1, Number(participant.quotas) || 1);
    const existingPalpitesCount = activePool.bets.filter(
      b => b.participantIds.length === 1 && b.participantIds[0] === participant.id
    ).length;

    if (existingPalpitesCount >= allowedQuotas) {
      addToast(
        `${participant.displayName} possui ${allowedQuotas} cota(s) e já enviou ${existingPalpitesCount} palpite(s) (limite atingido).`,
        'error'
      );
      return;
    }

    const validation = validateMegaViradaBet(palpiteNumbers);
    if (!validation.valid) {
      addToast(validation.error || 'Palpite inválido (escolha de 6 a 20 dezenas).', 'error');
      return;
    }

    setIsSubmittingPalpite(true);
    try {
      const newBet: SpecialPoolBet = {
        id: `sp_b_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        label: `Palpite de ${participant.displayName} (${existingPalpitesCount + 1}ª cota)`,
        numbers: validation.normalized,
        cost: validation.cost,
        participantIds: [participant.id],
        createdAt: new Date().toISOString()
      };

      await updateSpecialPool(activePool.id, {
        bets: [...activePool.bets, newBet]
      });

      addToast(`Palpite de ${participant.displayName} registrado com sucesso!`, 'success');
      setPalpiteNumbers([]);
      setPalpitePasteText('');
    } catch (err) {
      console.error(err);
      addToast('Erro ao salvar palpite.', 'error');
    } finally {
      setIsSubmittingPalpite(false);
    }
  };

  // Upload de comprovantes (foto/PDF) via OCR para o bolão especial
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const [showUploadBets, setShowUploadBets] = useState(false);
  const [isProcessingUpload, setIsProcessingUpload] = useState(false);
  const [uploadStatusText, setUploadStatusText] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploadParticipantIds, setUploadParticipantIds] = useState<string[]>([]);
  const [uploadedCandidates, setUploadedCandidates] = useState<UploadedBetCandidate[]>([]);
  const [isSavingUploadedBets, setIsSavingUploadedBets] = useState(false);

  // Conferência de resultado
  const [resContest, setResContest] = useState('');
  const [resDrawnText, setResDrawnText] = useState('');
  const [resPrize4, setResPrize4] = useState('');
  const [resPrize5, setResPrize5] = useState('');
  const [resPrize6, setResPrize6] = useState('');
  const [isFetchingResult, setIsFetchingResult] = useState(false);

  // Resultados oficiais já sorteados em megasena_results (leitura única por concurso)
  const [detectedResults, setDetectedResults] = useState<Record<number, SpecialPoolOfficialResult>>({});
  const checkedContestsRef = useRef<Set<number>>(new Set());

  // Limpa o campo de busca quando o usuário volta a clicar nele após selecionar ou sair do campo
  const clearAgendaOnTapRef = useRef(false);
  const clearAnnualOnTapRef = useRef(false);

  // Confirmação de exclusão / encerramento
  const [confirmDialog, setConfirmDialog] = useState<{ title: string; message: string; onConfirm: () => Promise<void> } | null>(null);

  useEffect(() => {
    const unsub = subscribeSpecialPools(
      (list) => {
        setPools(list);
        setLoading(false);
      },
      () => setLoading(false)
    );
    return () => unsub();
  }, []);

  useEffect(() => {
    if (isPreviewDbDisconnected || pools.length === 0) return;
    const contestsToCheck = Array.from(
      new Set(
        pools
          .filter(p => !p.officialResult && Number(p.contestNumber) > 0)
          .map(p => Number(p.contestNumber))
          .filter(c => !checkedContestsRef.current.has(c))
      )
    );
    if (contestsToCheck.length === 0) return;

    let cancelled = false;
    contestsToCheck.forEach(c => checkedContestsRef.current.add(c));

    void (async () => {
      const found: Record<number, SpecialPoolOfficialResult> = {};
      await Promise.all(
        contestsToCheck.map(async (contest) => {
          try {
            const snap = await getDoc(doc(db, 'megasena_results', String(contest)));
            if (!snap.exists()) return;
            const d = snap.data() as any;
            const nums = Array.isArray(d?.numbers)
              ? d.numbers.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 60).sort((a: number, b: number) => a - b)
              : [];
            if (nums.length !== 6) return;
            found[contest] = {
              contest: Number(d.contest) || contest,
              drawnNumbers: nums,
              prize4Amount: Number(d.prize4Amount) || 0,
              prize5Amount: Number(d.prize5Amount) || 0,
              prize6Amount: Number(d.prize6Amount) || 0,
              checkedAt: new Date().toISOString()
            };
          } catch (err) {
            console.warn(`[SpecialPools] Falha ao consultar resultado #${contest}:`, err);
          }
        })
      );
      if (!cancelled && Object.keys(found).length > 0) {
        setDetectedResults(prev => ({ ...prev, ...found }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pools]);

  const activePool = useMemo(
    () => pools.find(p => p.id === selectedPoolId) || null,
    [pools, selectedPoolId]
  );

  const activeEffectivePool = useMemo(() => {
    if (!activePool) return null;
    if (activePool.officialResult) return activePool;
    const detected = activePool.contestNumber ? detectedResults[Number(activePool.contestNumber)] : undefined;
    return detected ? { ...activePool, officialResult: detected } : activePool;
  }, [activePool, detectedResults]);

  const summary = useMemo(
    () => (activePool ? computeSpecialPoolSummary(activePool) : null),
    [activePool]
  );

  const evaluation = useMemo(
    () => (activeEffectivePool ? evaluateSpecialPoolResults(activeEffectivePool) : null),
    [activeEffectivePool]
  );

  const sortedParticipants = useMemo(
    () =>
      activePool
        ? [...activePool.participants].sort((a, b) =>
            (a.displayName || '').localeCompare(b.displayName || '', 'pt-BR', { sensitivity: 'base' })
          )
        : [],
    [activePool]
  );

  const activeAnnualMembers = useMemo(
    () =>
      annualMembers
        .filter(m =>
          isLifetimeProtectedMember(m) ||
          (m.approved !== false && m.rejected !== true && m.active !== false && m.status !== 'inativo' && m.status !== 'recusado')
        )
        .sort((a, b) => (a.displayName || '').localeCompare(b.displayName || '', 'pt-BR', { sensitivity: 'base' })),
    [annualMembers]
  );

  const prizeFundStats = useMemo(
    () =>
      computeLotofacilPrizeFundStats({
        allGames,
        lotofacilResults,
        specialPools: pools
      }),
    [allGames, lotofacilResults, pools]
  );

  useEffect(() => {
    if (!activePool) return;
    const effective =
      activePool.officialResult ||
      (activePool.contestNumber ? detectedResults[Number(activePool.contestNumber)] : undefined);
    setResContest(effective?.contest ? String(effective.contest) : (activePool.contestNumber ? String(activePool.contestNumber) : ''));
    setResDrawnText(effective?.drawnNumbers?.map(formatDezena).join(' ') || '');
    setResPrize4(effective?.prize4Amount ? formatBRLInputValue(effective.prize4Amount) : '');
    setResPrize5(effective?.prize5Amount ? formatBRLInputValue(effective.prize5Amount) : '');
    setResPrize6(effective?.prize6Amount ? formatBRLInputValue(effective.prize6Amount) : '');
  }, [activePool?.id, detectedResults]);

  const isClosed = activePool?.status === 'closed';

  const handleCreatePool = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) return;
    const yr = Math.floor(Number(newYear) || currentYear);
    const rawQuota = String(newQuotaValue).trim();
    const parsedQuota = rawQuota.includes(',')
      ? Number(rawQuota.replace(/[^\d,]/g, '').replace(',', '.'))
      : Number(rawQuota.replace(/[^\d.]/g, ''));
    const qVal = Math.max(0, Number.isFinite(parsedQuota) ? parsedQuota : 0);
    if (qVal <= 0) {
      addToast('Informe um valor de cota maior que zero.', 'error');
      return;
    }

    setIsCreating(true);
    try {
      const created = await createSpecialPool({
        title: newTitle.trim() || `Mega da Virada ${yr}`,
        year: yr,
        quotaValue: qVal,
        contestNumber: newContestNumber ? Number(newContestNumber) : null,
        drawDate: newDrawDate || `${yr}-12-31`,
        pixKey: newPixKey,
        notes: newNotes
      });
      addToast(`Bolão especial "${created.title}" criado com ID exclusivo!`, 'success');
      setShowCreateModal(false);
      setSelectedPoolId(created.id);
      setActiveTab('participants');
    } catch (err: any) {
      console.error('Erro ao criar bolão especial:', err);
      addToast(`Erro ao criar bolão especial: ${err?.message || 'verifique sua conexão.'}`, 'error');
    } finally {
      setIsCreating(false);
    }
  };

  const handleOpenAgendaPicker = async () => {
    if (!activePool || isClosed) return;
    setIsLoadingAgenda(true);
    setAgendaSearch('');
    setAgendaDefaultQuotas('1');
    try {
      const items: AgendaContactItem[] = [];
      const seenKeys = new Set<string>();
      const preselected: Record<string, string> = {};
      let usedWebPicker = false;

      if (Capacitor.isNativePlatform()) {
        const perm = await Contacts.requestPermissions();
        if (perm.contacts !== 'granted' && perm.contacts !== 'limited') {
          addToast('Permissão de acesso à agenda negada.', 'error');
          return;
        }
        const res = await Contacts.getContacts({
          projection: { name: true, phones: true }
        });
        for (const c of res.contacts || []) {
          const rawName = (c.name?.display || [c.name?.given, c.name?.family].filter(Boolean).join(' ') || '').trim();
          const rawPhone = c.phones?.find(ph => ph.number && ph.number.trim())?.number || '';
          const cleanPhone = rawPhone ? normalizeBrazilianPhoneDigits(rawPhone) : '';
          const displayName = rawName || (cleanPhone ? formatPhoneDisplay(cleanPhone) : '');
          if (!displayName) continue;
          const key = cleanPhone ? `p:${cleanPhone}` : `n:${displayName.toLowerCase()}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          const alreadyInPool = Boolean(
            cleanPhone && participantAlreadyInSpecialPool(activePool, { phone: cleanPhone })
          );
          items.push({ key, displayName, phone: cleanPhone, alreadyInPool });
        }
      } else {
        const nav = navigator as any;
        if (nav?.contacts && typeof nav.contacts.select === 'function') {
          usedWebPicker = true;
          const picked = await nav.contacts.select(['name', 'tel'], { multiple: true });
          if (!Array.isArray(picked) || picked.length === 0) return;
          for (const c of picked) {
            const rawName = (Array.isArray(c?.name) ? c.name[0] : c?.name || '').trim();
            const rawPhone = (Array.isArray(c?.tel) ? c.tel[0] : c?.tel || '').trim();
            const cleanPhone = rawPhone ? normalizeBrazilianPhoneDigits(rawPhone) : '';
            const displayName = rawName || (cleanPhone ? formatPhoneDisplay(cleanPhone) : '');
            if (!displayName) continue;
            const key = cleanPhone ? `p:${cleanPhone}` : `n:${displayName.toLowerCase()}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            const alreadyInPool = Boolean(
              cleanPhone && participantAlreadyInSpecialPool(activePool, { phone: cleanPhone })
            );
            items.push({ key, displayName, phone: cleanPhone, alreadyInPool });
            if (!alreadyInPool) preselected[key] = '1';
          }
        } else {
          addToast('A seleção múltipla pela agenda funciona no aplicativo instalado ou no Chrome Android.', 'info');
          return;
        }
      }

      if (items.length === 0) {
        addToast(usedWebPicker ? 'Nenhum contato válido retornado.' : 'Nenhum contato encontrado na agenda.', 'info');
        return;
      }

      items.sort((a, b) => a.displayName.localeCompare(b.displayName, 'pt-BR'));
      setAgendaContacts(items);
      setSelectedAgendaMap(preselected);
      setShowAgendaPicker(true);
    } catch (err: any) {
      console.error('Erro ao abrir agenda:', err);
      addToast('Não foi possível acessar a agenda do aparelho.', 'error');
    } finally {
      setIsLoadingAgenda(false);
    }
  };

  const handleConfirmAgendaBatch = async () => {
    if (!activePool || isClosed || isSavingAgendaBatch) return;
    const selectedItems = agendaContacts.filter(c => !c.alreadyInPool && c.key in selectedAgendaMap);
    if (selectedItems.length === 0) {
      addToast('Selecione ao menos um contato da agenda.', 'error');
      return;
    }

    setIsSavingAgendaBatch(true);
    try {
      const nowIso = new Date().toISOString();
      const newEntries: SpecialPoolParticipant[] = [];
      let skipped = 0;
      const seenPhones = new Set<string>();

      for (const item of selectedItems) {
        if (item.phone) {
          if (seenPhones.has(item.phone) || participantAlreadyInSpecialPool(activePool, { phone: item.phone })) {
            skipped++;
            continue;
          }
          seenPhones.add(item.phone);
        }
        const quotas = Math.max(1, parseInt(selectedAgendaMap[item.key] || '1', 10) || 1);
        const due = quotas * activePool.quotaValue;
        newEntries.push({
          id: `sp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          linkedMemberId: null,
          source: 'external',
          displayName: item.displayName,
          phone: item.phone,
          quotas,
          amountPaid: due,
          paymentStatus: 'Pago',
          paidAt: nowIso,
          addedAt: nowIso
        });
      }

      if (newEntries.length === 0) {
        addToast('Todos os contatos selecionados já estão neste bolão.', 'info');
        return;
      }

      await updateSpecialPool(activePool.id, {
        participants: [...activePool.participants, ...newEntries]
      });
      addToast(
        skipped > 0
          ? `${newEntries.length} participante(s) adicionado(s)! (${skipped} já estava(m) no bolão)`
          : `${newEntries.length} participante(s) adicionado(s) da agenda!`,
        'success'
      );
      setShowAgendaPicker(false);
      setShowAddParticipant(false);
      setSelectedAgendaMap({});
    } catch (err) {
      console.error(err);
      addToast('Erro ao adicionar participantes da agenda.', 'error');
    } finally {
      setIsSavingAgendaBatch(false);
    }
  };

  const handleAddParticipant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePool || isClosed) return;

    const nowIso = new Date().toISOString();

    if (participantMode === 'annual') {
      const selectedIds = Object.keys(selectedAnnualMap);
      if (selectedIds.length === 0) {
        addToast('Selecione ao menos um participante do bolão anual.', 'error');
        return;
      }

      const newEntries: SpecialPoolParticipant[] = [];
      let skipped = 0;
      let usedPrizeInBatch = 0;
      let lotofacilAddedMsg = '';

      for (const id of selectedIds) {
        const member = activeAnnualMembers.find(m => m.id === id);
        if (!member) continue;
        const isFundMember = isLifetimeProtectedMember(member);
        if (
          participantAlreadyInSpecialPool(activePool, {
            linkedMemberId: member.id,
            phone: member.phone,
            displayName: member.displayName || member.name
          })
        ) {
          skipped++;
          continue;
        }
        const quotas = Math.max(1, parseInt(selectedAnnualMap[id] || '1', 10) || 1);
        const due = quotas * activePool.quotaValue;

        if (isFundMember) {
          const available = Math.max(0, prizeFundStats.availableBalance - usedPrizeInBatch);
          const funded = Math.round(Math.min(due, available) * 100) / 100;
          usedPrizeInBatch += funded;
          const remainingAfter = Math.max(0, Math.round((available - funded) * 100) / 100);
          const pStatus: 'Pago' | 'Parcial' | 'Pendente' =
            funded >= due && due > 0 ? 'Pago' : funded > 0 ? 'Parcial' : 'Pendente';
          lotofacilAddedMsg = funded > 0
            ? ` Abatido ${formatBRL(funded)} dos prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME} (saldo restante: ${formatBRL(remainingAfter)}).`
            : ` Sem saldo de prêmios no ${LIFETIME_LOTOFACIL_MEMBER_NAME} (adicionado como Pendente).`;
          newEntries.push({
            id: `sp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            linkedMemberId: LIFETIME_LOTOFACIL_MEMBER_ID,
            source: 'annual',
            displayName: LIFETIME_LOTOFACIL_MEMBER_NAME,
            phone: '',
            quotas,
            amountPaid: funded,
            paymentStatus: pStatus,
            paidAt: funded > 0 ? nowIso : null,
            fundingSource: 'lotofacil_prizes',
            prizeFundUsed: funded,
            receiptNote: funded > 0 ? `Pago com saldo de prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME}` : null,
            addedAt: nowIso
          });
        } else {
          newEntries.push({
            id: `sp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            linkedMemberId: member.id,
            source: 'annual',
            displayName: (member.displayName || member.name || 'Participante').trim(),
            phone: normalizeBrazilianPhoneDigits(member.phone || ''),
            quotas,
            amountPaid: due,
            paymentStatus: 'Pago',
            paidAt: nowIso,
            addedAt: nowIso
          });
        }
      }

      if (newEntries.length === 0) {
        addToast('Os participantes selecionados já estão inscritos neste bolão especial!', 'info');
        return;
      }

      try {
        await updateSpecialPool(activePool.id, {
          participants: [...activePool.participants, ...newEntries]
        });
        addToast(
          (newEntries.length === 1
            ? `${newEntries[0].displayName} adicionado(a)!`
            : `${newEntries.length} participante(s) adicionado(s)!${skipped > 0 ? ` (${skipped} já estava(m))` : ''}`) + lotofacilAddedMsg,
          'success'
        );
        setShowAddParticipant(false);
        setSelectedAnnualMap({});
        setAnnualSearch('');
        setAnnualDefaultQuotas('1');
      } catch (err) {
        console.error(err);
        addToast('Erro ao adicionar participantes.', 'error');
      }
      return;
    }

    if (!extName.trim()) {
      addToast('Informe o nome do participante externo ou use a agenda.', 'error');
      return;
    }
    const isExtFundMember = isBolaoLotofacilName(extName);
    const cleanPhone = isExtFundMember ? '' : (extPhone.trim() ? normalizeBrazilianPhoneDigits(extPhone) : '');
    if (
      isExtFundMember &&
      participantAlreadyInSpecialPool(activePool, {
        linkedMemberId: LIFETIME_LOTOFACIL_MEMBER_ID,
        displayName: LIFETIME_LOTOFACIL_MEMBER_NAME
      })
    ) {
      addToast(`"${LIFETIME_LOTOFACIL_MEMBER_NAME}" já está inscrito neste bolão especial!`, 'info');
      return;
    }
    if (cleanPhone && participantAlreadyInSpecialPool(activePool, { phone: cleanPhone })) {
      addToast('Este telefone já está inscrito neste bolão especial!', 'error');
      return;
    }
    const quotas = Math.max(1, parseInt(extQuotas, 10) || 1);
    const due = quotas * activePool.quotaValue;

    let entry: SpecialPoolParticipant;
    let successMsg: string;

    if (isExtFundMember) {
      const funded = Math.round(Math.min(due, prizeFundStats.availableBalance) * 100) / 100;
      const remainingAfter = Math.max(0, Math.round((prizeFundStats.availableBalance - funded) * 100) / 100);
      const pStatus: 'Pago' | 'Parcial' | 'Pendente' =
        funded >= due && due > 0 ? 'Pago' : funded > 0 ? 'Parcial' : 'Pendente';
      entry = {
        id: `sp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        linkedMemberId: LIFETIME_LOTOFACIL_MEMBER_ID,
        source: 'annual',
        displayName: LIFETIME_LOTOFACIL_MEMBER_NAME,
        phone: '',
        quotas,
        amountPaid: funded,
        paymentStatus: pStatus,
        paidAt: funded > 0 ? nowIso : null,
        fundingSource: 'lotofacil_prizes',
        prizeFundUsed: funded,
        receiptNote: funded > 0 ? `Pago com saldo de prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME}` : null,
        notes: extNotes.trim() || null,
        addedAt: nowIso
      };
      successMsg = funded > 0
        ? `${LIFETIME_LOTOFACIL_MEMBER_NAME} adicionado! Abatido ${formatBRL(funded)} dos prêmios (saldo restante: ${formatBRL(remainingAfter)}).`
        : `${LIFETIME_LOTOFACIL_MEMBER_NAME} adicionado como Pendente (sem saldo de prêmios disponível).`;
    } else {
      entry = {
        id: `sp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        linkedMemberId: null,
        source: 'external',
        displayName: extName.trim(),
        phone: cleanPhone,
        quotas,
        amountPaid: due,
        paymentStatus: 'Pago',
        paidAt: nowIso,
        notes: extNotes.trim() || null,
        addedAt: nowIso
      };
      successMsg = `${entry.displayName} adicionado(a) com cota(s) paga(s)!`;
    }

    try {
      await updateSpecialPool(activePool.id, {
        participants: [...activePool.participants, entry]
      });
      addToast(successMsg, 'success');
      setShowAddParticipant(false);
      setExtName('');
      setExtPhone('');
      setExtQuotas('1');
      setExtNotes('');
    } catch (err) {
      console.error(err);
      addToast('Erro ao adicionar participante.', 'error');
    }
  };

  const handleSaveParticipantEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePool || !editingParticipant || isClosed) return;
    const quotas = Math.max(1, Number(editPQuotas) || 1);
    const paid = Math.max(0, Number(String(editPPaid).replace(',', '.')) || 0);
    const due = quotas * activePool.quotaValue;
    const status: 'Pago' | 'Parcial' | 'Pendente' = paid >= due ? 'Pago' : paid > 0 ? 'Parcial' : 'Pendente';

    const isFundParticipant = isParticipantFundedByLotofacilPrizes(editingParticipant);
    const updatedList = activePool.participants.map(p =>
      p.id === editingParticipant.id
        ? {
            ...p,
            quotas,
            amountPaid: paid,
            paymentStatus: status,
            paidAt: paid > 0 ? (p.paidAt || new Date().toISOString()) : null,
            ...(isFundParticipant ? { fundingSource: 'lotofacil_prizes' as const, prizeFundUsed: paid } : {}),
            receiptNote: editPReceiptNote.trim() || null,
            notes: editPNotes.trim() || null
          }
        : p
    );

    try {
      await updateSpecialPool(activePool.id, { participants: updatedList });
      addToast(`Dados de ${editingParticipant.displayName} atualizados!`, 'success');
      setEditingParticipant(null);
    } catch (err) {
      console.error(err);
      addToast('Erro ao atualizar participante.', 'error');
    }
  };

  const handleAdjustParticipantQuotas = async (p: SpecialPoolParticipant, delta: number) => {
    if (!activePool || isClosed || updatingQuotaParticipantId) return;
    const currentQuotas = Math.max(1, Number(p.quotas) || 1);
    const nextQuotas = Math.max(1, currentQuotas + delta);
    if (nextQuotas === currentQuotas) return;

    const currentFin = computeParticipantFinancials(p, activePool.quotaValue);
    const nextDue = nextQuotas * activePool.quotaValue;
    const isFundParticipant = isParticipantFundedByLotofacilPrizes(p);

    let nextPaid: number;
    let nextPrizeUsed: number | undefined;
    let toastMsg = `${p.displayName}: ${nextQuotas} cota(s) (${formatBRL(nextDue)})`;

    if (isFundParticipant) {
      const availExclSelf = computeLotofacilPrizeFundStats({
        allGames,
        lotofacilResults,
        specialPools: pools,
        exclude: { poolId: activePool.id, participantId: p.id }
      }).availableBalance;
      nextPrizeUsed = Math.round(Math.min(nextDue, availExclSelf) * 100) / 100;
      nextPaid = nextPrizeUsed;
      const remAfter = Math.max(0, Math.round((availExclSelf - nextPrizeUsed) * 100) / 100);
      toastMsg = `${p.displayName}: ${nextQuotas} cota(s) • Abatido ${formatBRL(nextPrizeUsed)} (saldo restante: ${formatBRL(remAfter)})`;
    } else {
      // Se já estava quitado (padrão do bolão especial), acompanha o valor total pago automaticamente
      nextPaid = currentFin.status === 'Pago' ? nextDue : Math.max(0, Number(p.amountPaid) || 0);
    }

    const nextStatus: 'Pago' | 'Parcial' | 'Pendente' =
      nextPaid >= nextDue && nextDue > 0 ? 'Pago' : nextPaid > 0 ? 'Parcial' : 'Pendente';

    const updatedList = activePool.participants.map(item =>
      item.id === p.id
        ? {
            ...item,
            quotas: nextQuotas,
            amountPaid: nextPaid,
            paymentStatus: nextStatus,
            paidAt: nextPaid > 0 ? (item.paidAt || new Date().toISOString()) : null,
            ...(isFundParticipant ? {
              fundingSource: 'lotofacil_prizes' as const,
              prizeFundUsed: nextPrizeUsed,
              receiptNote: (nextPrizeUsed || 0) > 0 ? `Pago com saldo de prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME}` : null
            } : {})
          }
        : item
    );

    setUpdatingQuotaParticipantId(p.id);
    try {
      await updateSpecialPool(activePool.id, { participants: updatedList });
      addToast(toastMsg, 'success');
    } catch {
      addToast('Erro ao atualizar cotas.', 'error');
    } finally {
      setUpdatingQuotaParticipantId(null);
    }
  };

  const handleMarkParticipantFullPaid = async (p: SpecialPoolParticipant) => {
    if (!activePool || isClosed) return;
    const due = (Number(p.quotas) || 1) * activePool.quotaValue;
    const isFundParticipant = isParticipantFundedByLotofacilPrizes(p);
    let nextPaid = due;
    let nextStatus: 'Pago' | 'Parcial' | 'Pendente' = 'Pago';
    let toastMsg = `Pagamento integral de ${p.displayName} confirmado!`;

    if (isFundParticipant) {
      const availExclSelf = computeLotofacilPrizeFundStats({
        allGames,
        lotofacilResults,
        specialPools: pools,
        exclude: { poolId: activePool.id, participantId: p.id }
      }).availableBalance;
      nextPaid = Math.round(Math.min(due, availExclSelf) * 100) / 100;
      if (nextPaid <= 0) {
        addToast(`Sem saldo de prêmios disponível no ${LIFETIME_LOTOFACIL_MEMBER_NAME} para abater.`, 'info');
        return;
      }
      nextStatus = nextPaid >= due && due > 0 ? 'Pago' : 'Parcial';
      const remAfter = Math.max(0, Math.round((availExclSelf - nextPaid) * 100) / 100);
      toastMsg = `Abatido ${formatBRL(nextPaid)} dos prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME} (saldo restante: ${formatBRL(remAfter)}).`;
    }

    const updatedList = activePool.participants.map(item =>
      item.id === p.id
        ? {
            ...item,
            amountPaid: nextPaid,
            paymentStatus: nextStatus,
            paidAt: nextPaid > 0 ? new Date().toISOString() : null,
            ...(isFundParticipant ? {
              fundingSource: 'lotofacil_prizes' as const,
              prizeFundUsed: nextPaid,
              receiptNote: `Pago com saldo de prêmios do ${LIFETIME_LOTOFACIL_MEMBER_NAME}`
            } : {})
          }
        : item
    );
    try {
      await updateSpecialPool(activePool.id, { participants: updatedList });
      addToast(toastMsg, 'success');
    } catch {
      addToast('Erro ao registrar pagamento.', 'error');
    }
  };

  const handleRemoveParticipant = async (p: SpecialPoolParticipant) => {
    if (!activePool || isClosed) return;
    const isFundParticipant = isParticipantFundedByLotofacilPrizes(p);
    const refundAmount = typeof p.prizeFundUsed === 'number' ? p.prizeFundUsed : (Number(p.amountPaid) || 0);
    setConfirmDialog({
      title: 'Remover participante deste bolão especial',
      message: isFundParticipant
        ? `Remover "${p.displayName}" de ${activePool.title}? O membro vitalício continua salvo no bolão e o valor abatido (${formatBRL(refundAmount)}) voltará automaticamente para o saldo de prêmios.`
        : `Remover "${p.displayName}" de ${activePool.title}? Isso não afeta o cadastro do bolão anual.`,
      onConfirm: async () => {
        const nextParticipants = activePool.participants.filter(item => item.id !== p.id);
        const nextBets = activePool.bets.map(b => ({
          ...b,
          participantIds: b.participantIds.filter(id => id !== p.id)
        }));
        await updateSpecialPool(activePool.id, { participants: nextParticipants, bets: nextBets });
        addToast(
          isFundParticipant
            ? `${p.displayName} removido deste bolão especial. Saldo de ${formatBRL(refundAmount)} devolvido aos prêmios.`
            : `${p.displayName} removido(a) do bolão especial.`,
          'info'
        );
      }
    });
  };

  const toggleBetNumber = (n: number) => {
    setBetNumbers(prev => {
      if (prev.includes(n)) return prev.filter(x => x !== n);
      if (prev.length >= 20) {
        addToast('Máximo de 20 dezenas por aposta.', 'info');
        return prev;
      }
      return [...prev, n].sort((a, b) => a - b);
    });
  };

  const applyPasteNumbers = () => {
    const parsed = betPasteText
      .split(/[\s,;.\-]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n >= 1 && n <= 60);
    const unique = Array.from(new Set(parsed)).sort((a, b) => a - b).slice(0, 20);
    if (unique.length === 0) {
      addToast('Nenhuma dezena válida (01 a 60) encontrada no texto.', 'error');
      return;
    }
    setBetNumbers(unique);
    addToast(`${unique.length} dezenas aplicadas.`, 'success');
  };

  const handleOpenAddBet = () => {
    if (!activePool) return;
    setBetLabel(`Jogo ${String(activePool.bets.length + 1).padStart(2, '0')}`);
    setBetNumbers([]);
    setBetPasteText('');
    setBetParticipantIds(activePool.participants.map(p => p.id));
    setShowAddBet(true);
  };

  const handleSaveBet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePool || isClosed) return;
    const validation = validateMegaViradaBet(betNumbers);
    if (!validation.valid) {
      addToast(validation.error || 'Aposta inválida.', 'error');
      return;
    }
    if (activePool.participants.length > 0 && betParticipantIds.length === 0) {
      addToast('Selecione ao menos um participante para este jogo.', 'error');
      return;
    }

    const newBet: SpecialPoolBet = {
      id: `sp_b_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: betLabel.trim() || `Jogo ${String(activePool.bets.length + 1).padStart(2, '0')}`,
      numbers: validation.normalized,
      cost: validation.cost,
      participantIds: betParticipantIds,
      createdAt: new Date().toISOString()
    };

    try {
      await updateSpecialPool(activePool.id, {
        bets: [...activePool.bets, newBet]
      });
      addToast(`Aposta registrada (${newBet.numbers.length} dezenas — ${formatBRL(newBet.cost)})!`, 'success');
      setShowAddBet(false);
    } catch (err) {
      console.error(err);
      addToast('Erro ao salvar aposta.', 'error');
    }
  };

  const handleRemoveBet = (bet: SpecialPoolBet) => {
    if (!activePool || isClosed) return;
    setConfirmDialog({
      title: 'Excluir aposta',
      message: `Excluir "${bet.label || 'Aposta'}" (${bet.numbers.map(formatDezena).join(' - ')})?`,
      onConfirm: async () => {
        await updateSpecialPool(activePool.id, {
          bets: activePool.bets.filter(b => b.id !== bet.id)
        });
        addToast('Aposta removida.', 'info');
      }
    });
  };

  const handleOpenUploadBets = () => {
    if (!activePool || isClosed) return;
    setUploadError('');
    setUploadStatusText('');
    setUploadedCandidates([]);
    setUploadParticipantIds(activePool.participants.map(p => p.id));
    setShowUploadBets(true);
  };

  const extractOcrNumbersArray = (g: any): any[] => {
    if (Array.isArray(g)) return g;
    if (g && typeof g === 'object') {
      if (Array.isArray(g.numbers)) return g.numbers;
      if (Array.isArray(g.dezenas)) return g.dezenas;
      if (Array.isArray(g.game)) return g.game;
      if (Array.isArray(g.jogo)) return g.jogo;
      for (const key of Object.keys(g)) {
        if (Array.isArray(g[key]) && g[key].length >= 5) return g[key];
      }
    }
    return [];
  };

  const handleProcessReceiptFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !activePool || isClosed) return;

    if (Capacitor.isNativePlatform() && !isExternalBackendConfigured()) {
      setUploadError('Backend externo não configurado (VITE_API_URL ausente). Configure a URL pública do servidor no build do APK.');
      return;
    }

    const files = Array.from(fileList);
    setIsProcessingUpload(true);
    setUploadError('');

    const existingPoolKeys = new Set(
      activePool.bets.map(b => normalizeGameNumbersKey(b.numbers)).filter(Boolean)
    );
    const batchSeenKeys = new Set(
      uploadedCandidates.map(c => normalizeGameNumbersKey(c.numbers)).filter(Boolean)
    );

    const newlyParsed: UploadedBetCandidate[] = [];
    const fileErrors: string[] = [];
    let nextLabelIdx = activePool.bets.length + uploadedCandidates.length + 1;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const fileName = file.name || `arquivo_${i + 1}`;
        setUploadStatusText(`Lendo arquivo ${i + 1} de ${files.length} (${fileName})...`);

        try {
          let base64Data = '';
          let mimeType = file.type || 'image/jpeg';

          if (isAnyImageFile(file)) {
            try {
              base64Data = await compressImage(file, 1024, 0.6, 15000);
              mimeType = 'image/jpeg';
            } catch {
              const rawDataUrl = await readFileAsDataUrl(file, 12000);
              const inferred = inferImageMimeType(file);
              const normRes = await safeFetchJson<{ success: boolean; dataUrl?: string; mimeType?: string }>(
                getApiUrl('/api/lotofacil/normalize-image'),
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    imageBase64: rawDataUrl,
                    fileName,
                    mimeType: inferred
                  })
                },
                15000
              );
              if (normRes.success && normRes.data?.dataUrl) {
                base64Data = normRes.data.dataUrl;
                mimeType = normRes.data.mimeType || 'image/jpeg';
              } else {
                base64Data = rawDataUrl;
                mimeType = inferred;
              }
            }
          } else if (isPdfFile(file)) {
            base64Data = await readFileAsDataUrl(file, 12000);
            mimeType = 'application/pdf';
          } else {
            fileErrors.push(`${fileName}: formato não suportado. Envie foto ou PDF.`);
            continue;
          }

          if (!base64Data) {
            fileErrors.push(`${fileName}: não foi possível ler o conteúdo.`);
            continue;
          }

          setUploadStatusText(`Analisando comprovante ${i + 1} de ${files.length} (${fileName})...`);

          const ocrRes = await safeFetchJson<any>(
            getApiUrl('/api/megasena/ocr-receipt'),
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ images: [{ base64: base64Data, mimeType }] })
            },
            28000
          );

          if (!ocrRes.success || !ocrRes.data?.success || !Array.isArray(ocrRes.data?.games)) {
            const msg = ocrRes.data?.message || ocrRes.message || 'Nenhuma aposta reconhecida no comprovante.';
            fileErrors.push(`${fileName}: ${msg}`);
            continue;
          }

          const rawGames = ocrRes.data.games;
          let validFromFile = 0;

          for (const raw of rawGames) {
            const nums = extractOcrNumbersArray(raw)
              .map((n: any) => Number(n))
              .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 60);
            const validation = validateMegaViradaBet(nums);
            if (!validation.valid) continue;

            const key = normalizeGameNumbersKey(validation.normalized);
            const alreadyInPool = existingPoolKeys.has(key);
            const alreadyInBatch = batchSeenKeys.has(key);
            const isDuplicate = alreadyInPool || alreadyInBatch;

            batchSeenKeys.add(key);
            validFromFile++;

            newlyParsed.push({
              tempId: `sp_up_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
              label: `Jogo ${String(nextLabelIdx++).padStart(2, '0')}`,
              numbers: validation.normalized,
              cost: validation.cost,
              sourceFileName: fileName,
              isDuplicate,
              duplicateReason: alreadyInPool
                ? 'Já registrada neste bolão'
                : alreadyInBatch
                  ? 'Duplicada neste envio'
                  : undefined,
              selected: !isDuplicate
            });
          }

          if (validFromFile === 0) {
            fileErrors.push(`${fileName}: nenhuma aposta válida de 6 a 20 dezenas (01 a 60) encontrada.`);
          }
        } catch (fileErr: any) {
          fileErrors.push(`${fileName}: ${fileErr?.message || 'falha ao processar arquivo.'}`);
        }
      }

      if (newlyParsed.length > 0) {
        setUploadedCandidates(prev => [...prev, ...newlyParsed]);
        const freshCount = newlyParsed.filter(c => !c.isDuplicate).length;
        const dupCount = newlyParsed.length - freshCount;
        addToast(
          dupCount > 0
            ? `${freshCount} aposta(s) nova(s) lida(s) e ${dupCount} duplicada(s) identificada(s).`
            : `${freshCount} aposta(s) lida(s) do comprovante! Revise antes de salvar.`,
          'success'
        );
      }

      if (fileErrors.length > 0) {
        setUploadError(fileErrors.join(' | '));
      }
    } finally {
      setIsProcessingUpload(false);
      setUploadStatusText('');
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  const handleConfirmUploadedBets = async () => {
    if (!activePool || isClosed || isSavingUploadedBets) return;

    const selected = uploadedCandidates.filter(c => c.selected && !c.isDuplicate);
    if (selected.length === 0) {
      addToast('Selecione ao menos uma aposta nova para salvar.', 'error');
      return;
    }

    if (activePool.participants.length > 0 && uploadParticipantIds.length === 0) {
      addToast('Selecione ao menos um participante para vincular às apostas.', 'error');
      return;
    }

    setIsSavingUploadedBets(true);
    try {
      const existingKeys = new Set(
        activePool.bets.map(b => normalizeGameNumbersKey(b.numbers)).filter(Boolean)
      );

      const newBets: SpecialPoolBet[] = [];
      let skippedDuplicates = 0;
      const nowIso = new Date().toISOString();

      for (const candidate of selected) {
        const validation = validateMegaViradaBet(candidate.numbers);
        if (!validation.valid) continue;
        const key = normalizeGameNumbersKey(validation.normalized);
        if (existingKeys.has(key)) {
          skippedDuplicates++;
          continue;
        }
        existingKeys.add(key);
        newBets.push({
          id: `sp_b_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          label: candidate.label.trim() || `Jogo ${String(activePool.bets.length + newBets.length + 1).padStart(2, '0')}`,
          numbers: validation.normalized,
          cost: validation.cost,
          participantIds: uploadParticipantIds,
          createdAt: nowIso
        });
      }

      if (newBets.length === 0) {
        addToast('Todas as apostas selecionadas já estavam cadastradas neste bolão.', 'info');
        return;
      }

      await updateSpecialPool(activePool.id, {
        bets: [...activePool.bets, ...newBets]
      });

      const ignoredTotal = skippedDuplicates + uploadedCandidates.filter(c => c.isDuplicate).length;
      addToast(
        ignoredTotal > 0
          ? `${newBets.length} aposta(s) salva(s)! (${ignoredTotal} duplicada(s) ignorada(s))`
          : `${newBets.length} aposta(s) salva(s) em ${activePool.title}!`,
        'success'
      );
      setShowUploadBets(false);
      setUploadedCandidates([]);
    } catch (err) {
      console.error(err);
      addToast('Erro ao salvar apostas do comprovante.', 'error');
    } finally {
      setIsSavingUploadedBets(false);
    }
  };

  const handleFetchOfficialResult = async () => {
    if (!resContest.trim()) {
      addToast('Informe o número do concurso da Mega da Virada para buscar o resultado oficial.', 'error');
      return;
    }
    setIsFetchingResult(true);
    try {
      const data = await fetchLotteryResultDirectly('megasena', resContest.trim());
      if (!data || !Array.isArray(data.numbers) || data.numbers.length !== 6) {
        addToast('Resultado oficial não encontrado para este concurso.', 'error');
        return;
      }
      setResDrawnText(data.numbers.map((n: number) => formatDezena(n)).join(' '));
      if (Number(data.prize4Amount) > 0) setResPrize4(formatBRLInputValue(Number(data.prize4Amount)));
      if (Number(data.prize5Amount) > 0) setResPrize5(formatBRLInputValue(Number(data.prize5Amount)));
      if (Number(data.prize6Amount) > 0) setResPrize6(formatBRLInputValue(Number(data.prize6Amount)));
      addToast(`Resultado oficial do concurso #${data.contest} carregado!`, 'success');
    } catch {
      addToast('Não foi possível consultar a API da Caixa agora. Preencha manualmente se já houver sorteio.', 'error');
    } finally {
      setIsFetchingResult(false);
    }
  };

  const handleSaveOfficialResult = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePool) return;
    const nums = Array.from(
      new Set(
        resDrawnText
          .split(/[\s,;.\-]+/)
          .map(s => Number(s.trim()))
          .filter(n => Number.isInteger(n) && n >= 1 && n <= 60)
      )
    ).sort((a, b) => a - b);

    if (nums.length !== 6) {
      addToast('Informe exatamente 6 dezenas sorteadas (entre 01 e 60).', 'error');
      return;
    }

    try {
      await updateSpecialPool(activePool.id, {
        contestNumber: resContest ? Number(resContest) : activePool.contestNumber,
        officialResult: {
          contest: resContest ? Number(resContest) : null,
          drawnNumbers: nums,
          prize4Amount: parseBRLInput(resPrize4),
          prize5Amount: parseBRLInput(resPrize5),
          prize6Amount: parseBRLInput(resPrize6),
          checkedAt: new Date().toISOString()
        }
      });
      addToast('Resultado salvo e conferência atualizada!', 'success');
    } catch {
      addToast('Erro ao salvar resultado.', 'error');
    }
  };

  const handleTogglePoolClosed = () => {
    if (!activePool || !isAdmin) return;
    const closing = activePool.status === 'open';
    setConfirmDialog({
      title: closing ? 'Encerrar Bolão Especial' : 'Reabrir Bolão Especial',
      message: closing
        ? `Encerrar "${activePool.title}" após o sorteio? Todo o histórico de participantes, apostas, pagamentos e prêmios ficará preservado para consulta.`
        : `Reabrir "${activePool.title}" para ajustes?`,
      onConfirm: async () => {
        await updateSpecialPool(activePool.id, {
          status: closing ? 'closed' : 'open',
          closedAt: closing ? new Date().toISOString() : null
        });
        addToast(closing ? `${activePool.title} encerrado! Histórico mantido.` : `${activePool.title} reaberto.`, 'success');
      }
    });
  };

  const handleDeletePool = (pool: SpecialPool) => {
    if (!isAdmin) return;
    const hasData = pool.participants.length > 0 || pool.bets.length > 0;
    setConfirmDialog({
      title: 'Excluir Bolão Especial',
      message: hasData
        ? `Atenção: "${pool.title}" possui ${pool.participants.length} participante(s) e ${pool.bets.length} aposta(s). Tem certeza que deseja excluir permanentemente? (O bolão anual não é afetado.)`
        : `Excluir "${pool.title}"?`,
      onConfirm: async () => {
        await deleteSpecialPool(pool.id);
        if (selectedPoolId === pool.id) setSelectedPoolId(null);
        addToast(`"${pool.title}" excluído.`, 'info');
      }
    });
  };

  // =========================================================================
  // VISÃO DETALHADA DE UM BOLÃO ESPECIAL
  // =========================================================================
  if (activePool && summary && evaluation) {
    const currentBetCost = MEGASENA_PRICES[betNumbers.length] || 0;
    return (
      <div className="max-w-5xl mx-auto space-y-4">
        <div className="bg-gradient-to-r from-emerald-900 via-teal-800 to-emerald-900 text-white rounded-2xl p-4 sm:p-5 shadow-md">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setSelectedPoolId(null)}
                className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-100 hover:text-white cursor-pointer mb-1"
              >
                <ArrowLeft size={14} /> Voltar para Bolões Especiais
              </button>
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg sm:text-2xl font-black flex items-center gap-2">
                  <Sparkles size={20} className="text-amber-300" />
                  {activePool.title}
                </h1>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase ${
                  isClosed ? 'bg-slate-900/60 text-slate-200' : 'bg-amber-400 text-emerald-950'
                }`}>
                  {isClosed ? '🔒 Encerrado (Histórico)' : '🟢 Aberto'}
                </span>
              </div>
              <p className="text-xs text-emerald-100">
                ID isolado: <span className="font-mono font-bold">{activePool.poolId}</span> • Cota: <strong>{formatBRL(activePool.quotaValue)}</strong>
                {activePool.contestNumber ? ` • Concurso #${activePool.contestNumber}` : ''}
                {activePool.drawDate ? ` • Sorteio: ${activePool.drawDate}` : ''}
              </p>
            </div>

            {isAdmin && (
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleTogglePoolClosed}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white/15 hover:bg-white/25 transition cursor-pointer"
                >
                  {isClosed ? <Unlock size={14} /> : <Lock size={14} />}
                  {isClosed ? 'Reabrir' : 'Encerrar após sorteio'}
                </button>
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mt-4">
            <div className="bg-white/10 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-wider text-emerald-100">Arrecadado</div>
              <div className="text-base sm:text-lg font-black text-amber-300 tabular-nums">{formatBRL(summary.totalCollected)}</div>
              <div className="text-[10px] text-emerald-100">Previsto: {formatBRL(summary.totalExpected)}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-wider text-emerald-100">Pendente</div>
              <div className="text-base sm:text-lg font-black text-rose-200 tabular-nums">{formatBRL(summary.totalPending)}</div>
              <div className="text-[10px] text-emerald-100">{summary.pendingCount + summary.partialCount} participante(s)</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-wider text-emerald-100">Cotas & Pessoas</div>
              <div className="text-base sm:text-lg font-black tabular-nums">{summary.totalQuotas} cota(s)</div>
              <div className="text-[10px] text-emerald-100">{summary.annualCount} anual • {summary.externalCount} externo</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-wider text-emerald-100">Apostas ({summary.totalBetsCount})</div>
              <div className="text-base sm:text-lg font-black tabular-nums">{formatBRL(summary.totalBetsCost)}</div>
              <div className={`text-[10px] font-bold ${summary.balanceAfterBets >= 0 ? 'text-emerald-200' : 'text-rose-200'}`}>
                Saldo: {formatBRL(summary.balanceAfterBets)}
              </div>
            </div>
          </div>
        </div>

        {/* Aviso de separação */}
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-xs text-emerald-900 flex items-center gap-2">
          <AlertCircle size={16} className="shrink-0 text-emerald-700" />
          <span>
            A <strong>Mega-Sena anual</strong> compartilha os mesmos membros da Lotofácil. Já a <strong>Mega da Virada</strong> possui lista própria de participantes, cotas, pagamentos e apostas totalmente separados — quem entra aqui <strong>não</strong> é adicionado ao grupo anual.
          </span>
        </div>

        {/* Abas internas */}
        <div className="flex gap-1.5 overflow-x-auto pb-1">
          {[
            { id: 'participants', label: `Participantes (${summary.totalParticipants})`, icon: Users },
            { id: 'bets', label: `Apostas (${summary.totalBetsCount})`, icon: Ticket },
            { id: 'palpites', label: 'Palpites por Cota', icon: Lightbulb },
            { id: 'results', label: 'Conferir Resultado', icon: Trophy },
            { id: 'summary', label: 'Resumo & Valores', icon: DollarSign }
          ].map(t => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id as any)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition cursor-pointer border ${
                  activeTab === t.id
                    ? 'bg-emerald-700 text-white border-emerald-700 shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Icon size={14} /> {t.label}
              </button>
            );
          })}
        </div>

        {/* ABA 1: PARTICIPANTES */}
        {activeTab === 'participants' && (
          <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-black text-slate-900 text-sm">Participantes de {activePool.title}</h2>
                <p className="text-[11px] text-slate-500">Lista exclusiva deste evento. Cadastre os participantes da Mega da Virada (ou reutilize um membro do grupo anual sem duplicar).</p>
              </div>
              {canManage && !isClosed && (
                <button
                  type="button"
                  onClick={() => setShowAddParticipant(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-xs cursor-pointer"
                >
                  <UserPlus size={14} /> Adicionar Participante
                </button>
              )}
            </div>

            {activePool.participants.length === 0 ? (
              <div className="text-center py-10 text-slate-500 text-xs">
                Nenhum participante inscrito neste bolão especial ainda.
              </div>
            ) : (
              <div className="space-y-2.5">
                {sortedParticipants.map(p => {
                  const fin = computeParticipantFinancials(p, activePool.quotaValue);
                  const prize = evaluation.participantPrizes.get(p.id) || 0;
                  const waUrl = p.phone
                    ? `https://wa.me/${normalizeBrazilianPhoneDigits(p.phone)}?text=${encodeURIComponent(
                        `Olá ${p.displayName}! Resumo do bolão ${activePool.title}: ${fin.quotas} cota(s) (${formatBRL(fin.amountDue)}). Pago: ${formatBRL(fin.amountPaid)}. Pendente: ${formatBRL(fin.amountPending)}.${activePool.pixKey ? ` PIX: ${activePool.pixKey}` : ''}`
                      )}`
                    : '';
                  return (
                    <div key={p.id} className="border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/70 transition">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900 text-sm">{p.displayName}</span>
                          {isParticipantFundedByLotofacilPrizes(p) ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-50 text-emerald-800 border border-emerald-200">
                              Vitalício • Prêmios Lotofácil
                            </span>
                          ) : (
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              p.source === 'external' ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-blue-50 text-blue-700 border border-blue-200'
                            }`}>
                              {p.source === 'external' ? 'Externo' : 'Do Bolão Anual'}
                            </span>
                          )}
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            fin.status === 'Pago'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : fin.status === 'Parcial'
                                ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                : 'bg-rose-50 text-rose-700 border border-rose-200'
                          }`}>
                            {fin.status}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                          {p.phone && <span className="font-mono">{formatPhoneDisplay(p.phone)}</span>}
                          <span><strong>{fin.quotas}</strong> cota(s) = <strong>{formatBRL(fin.amountDue)}</strong></span>
                          <span>Pago: <strong className="text-emerald-700">{formatBRL(fin.amountPaid)}</strong></span>
                          {isParticipantFundedByLotofacilPrizes(p) && (
                            <span className="text-purple-700 font-semibold">
                              Saldo prêmios restante: {formatBRL(prizeFundStats.availableBalance)}
                            </span>
                          )}
                          {fin.amountPending > 0 && <span>Falta: <strong className="text-rose-600">{formatBRL(fin.amountPending)}</strong></span>}
                          {prize > 0 && <span>Prêmio estimado: <strong className="text-purple-700">{formatBRL(prize)}</strong></span>}
                        </div>
                        {(p.receiptNote || p.notes) && (
                          <div className="text-[10px] text-slate-500">
                            {p.receiptNote ? `Comprovante: ${p.receiptNote}` : ''}
                            {p.receiptNote && p.notes ? ' • ' : ''}
                            {p.notes || ''}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {canManage && !isClosed && (
                          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 overflow-hidden mr-0.5">
                            <button
                              type="button"
                              disabled={fin.quotas <= 1 || updatingQuotaParticipantId === p.id}
                              onClick={() => handleAdjustParticipantQuotas(p, -1)}
                              className="w-8 h-8 flex items-center justify-center text-slate-700 hover:bg-slate-200 disabled:opacity-35 cursor-pointer transition"
                              title="Diminuir 1 cota"
                              aria-label={`Diminuir cota de ${p.displayName}`}
                            >
                              <Minus size={14} />
                            </button>
                            <span className="px-2 min-w-[2.25rem] text-center text-xs font-black text-slate-900 tabular-nums select-none">
                              {updatingQuotaParticipantId === p.id ? '…' : `${fin.quotas}c`}
                            </span>
                            <button
                              type="button"
                              disabled={updatingQuotaParticipantId === p.id}
                              onClick={() => handleAdjustParticipantQuotas(p, 1)}
                              className="w-8 h-8 flex items-center justify-center text-emerald-700 hover:bg-emerald-100 disabled:opacity-35 cursor-pointer transition"
                              title="Aumentar 1 cota"
                              aria-label={`Aumentar cota de ${p.displayName}`}
                            >
                              <Plus size={14} />
                            </button>
                          </div>
                        )}
                        {waUrl && (
                          <a
                            href={waUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold"
                          >
                            <MessageCircle size={13} /> WhatsApp
                          </a>
                        )}
                        {canManage && !isClosed && fin.status !== 'Pago' && (
                          <button
                            type="button"
                            onClick={() => handleMarkParticipantFullPaid(p)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                          >
                            <CheckCircle2 size={13} /> Quitar
                          </button>
                        )}
                        {canManage && !isClosed && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingParticipant(p);
                                setEditPQuotas(String(p.quotas || 1));
                                setEditPPaid(String(p.amountPaid));
                                setEditPReceiptNote(p.receiptNote || '');
                                setEditPNotes(p.notes || '');
                              }}
                              className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                              title="Editar cotas e pagamento"
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveParticipant(p)}
                              className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 cursor-pointer"
                              title="Remover deste bolão especial"
                            >
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ABA 2: APOSTAS (6 A 20 DEZENAS, 01 A 60) */}
        {activeTab === 'bets' && (
          <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-black text-slate-900 text-sm">Apostas da Mega da Virada (6 a 20 dezenas)</h2>
                <p className="text-[11px] text-slate-500">Custo oficial Caixa calculado automaticamente • Vincule quem participa de cada jogo.</p>
              </div>
              {canManage && !isClosed && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleOpenUploadBets}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-emerald-50 text-emerald-800 border border-emerald-300 text-xs font-black shadow-xs cursor-pointer"
                  >
                    <Upload size={14} /> Upload Comprovante
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenAddBet}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-xs cursor-pointer"
                  >
                    <Plus size={14} /> Nova Aposta
                  </button>
                </div>
              )}
            </div>

            {activePool.bets.length === 0 ? (
              <div className="text-center py-10 text-slate-500 text-xs">
                Nenhuma aposta registrada neste bolão especial ainda.
              </div>
            ) : (
              <div className="space-y-3">
                {activePool.bets.map(bet => {
                  const res = evaluation.betResults.find(r => r.bet.id === bet.id);
                  return (
                    <div key={bet.id} className="border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-black text-slate-900 text-sm">{bet.label || 'Aposta'}</span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                            {bet.numbers.length} dezenas
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                            {formatBRL(bet.cost)}
                          </span>
                          {res && (
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-black ${
                              res.isWinner ? 'bg-purple-600 text-white' : 'bg-slate-100 text-slate-600'
                            }`}>
                              {res.hits} acerto(s)
                            </span>
                          )}
                        </div>
                        {canManage && !isClosed && (
                          <button
                            type="button"
                            onClick={() => handleRemoveBet(bet)}
                            className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 cursor-pointer"
                            title="Excluir aposta"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {bet.numbers.map(n => {
                          const hit = res?.matchedNumbers?.includes(n);
                          return (
                            <span
                              key={n}
                              className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-black tabular-nums ${
                                hit
                                  ? 'bg-emerald-600 text-white ring-2 ring-amber-300'
                                  : 'bg-slate-100 text-slate-800 border border-slate-200'
                              }`}
                            >
                              {formatDezena(n)}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ABA 3: PALPITES POR COTA */}
        {activeTab === 'palpites' && (() => {
          const selectedParticipant = activePool.participants.find(p => p.id === selectedPalpiteParticipantId);
          const quotas = selectedParticipant ? Math.max(1, Number(selectedParticipant.quotas) || 1) : 1;
          const sentCount = selectedParticipant
            ? activePool.bets.filter(b => b.participantIds.length === 1 && b.participantIds[0] === selectedParticipant.id).length
            : 0;
          const remaining = Math.max(0, quotas - sentCount);
          const currentBetCost = MEGASENA_PRICES[palpiteNumbers.length] || 0;

          return (
            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 shadow-xs">
              <div>
                <h2 className="font-black text-slate-900 text-sm flex items-center gap-1.5">
                  <Lightbulb size={16} className="text-amber-500" /> Envio de Palpites por Cota
                </h2>
                <p className="text-[11px] text-slate-500">
                  Cada participante pode enviar 1 palpite de dezenas para cada cota que possui (ex: quem tem 2 cotas pode enviar até 2 palpites).
                </p>
              </div>

              {activePool.participants.length === 0 ? (
                <div className="text-center py-10 text-slate-500 text-xs">
                  Cadastre participantes na aba Participantes antes de enviar palpites.
                </div>
              ) : (
                <form onSubmit={handleSaveParticipantPalpite} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">Selecionar Participante *</label>
                      <select
                        required
                        value={selectedPalpiteParticipantId}
                        onChange={e => {
                          setSelectedPalpiteParticipantId(e.target.value);
                          setPalpiteNumbers([]);
                        }}
                        className="w-full border border-slate-300 rounded-xl p-2.5 text-xs bg-white font-bold"
                      >
                        <option value="">Seu nome na lista...</option>
                        {sortedParticipants.map(p => {
                          const q = Math.max(1, Number(p.quotas) || 1);
                          const sent = activePool.bets.filter(b => b.participantIds.length === 1 && b.participantIds[0] === p.id).length;
                          return (
                            <option key={p.id} value={p.id}>
                              {p.displayName} ({q} cota(s) • {sent}/{q} palpite(s) enviados)
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    {selectedParticipant && (
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs flex flex-col justify-center">
                        <div className="font-bold text-amber-900">
                          Cotas: {quotas} • Palpites enviados: {sentCount}/{quotas}
                        </div>
                        <div className={`text-[11px] font-semibold ${remaining > 0 ? 'text-emerald-800' : 'text-rose-700'}`}>
                          {remaining > 0 ? `Você ainda pode enviar ${remaining} palpite(s).` : 'Limite de cotas atingido.'}
                        </div>
                      </div>
                    )}
                  </div>

                  {selectedParticipant && remaining > 0 && !isClosed && (
                    <div className="space-y-3 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            placeholder="Colar dezenas (ex: 05 12 23 34 45 58)"
                            value={palpitePasteText}
                            onChange={e => setPalpitePasteText(e.target.value)}
                            className="flex-1 border border-slate-300 rounded-xl p-2 text-xs font-mono bg-white"
                          />
                          <button
                            type="button"
                            onClick={applyPastePalpiteNumbers}
                            className="px-3 rounded-xl bg-slate-800 text-white text-xs font-bold cursor-pointer"
                          >
                            Aplicar
                          </button>
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center">
                          Escolha de 6 a 20 dezenas (01 a 60) clicando nos números abaixo.
                        </div>
                      </div>

                      <div className="grid grid-cols-10 gap-1.5">
                        {Array.from({ length: 60 }, (_, idx) => idx + 1).map(n => {
                          const selected = palpiteNumbers.includes(n);
                          return (
                            <button
                              key={n}
                              type="button"
                              onClick={() => togglePalpiteNumber(n)}
                              className={`h-8 rounded-lg text-xs font-bold tabular-nums transition cursor-pointer ${
                                selected
                                  ? 'bg-amber-500 text-emerald-950 shadow-xs ring-2 ring-emerald-700'
                                  : 'bg-white hover:bg-slate-200 text-slate-700 border border-slate-200'
                              }`}
                            >
                              {formatDezena(n)}
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl p-3 text-xs">
                        <span><strong>{palpiteNumbers.length}</strong> dezena(s) selecionada(s)</span>
                        <span className="font-black text-slate-900">
                          Custo oficial Caixa: {currentBetCost > 0 ? formatBRL(currentBetCost) : 'Selecione 6 a 20 dezenas'}
                        </span>
                      </div>

                      {canManage && (
                        <div className="flex justify-end pt-1">
                          <button
                            type="submit"
                            disabled={isSubmittingPalpite || palpiteNumbers.length < 6}
                            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                          >
                            {isSubmittingPalpite ? 'Enviando...' : 'Enviar Palpite'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </form>
              )}
            </div>
          );
        })()}

        {/* ABA 3: CONFERÊNCIA DE RESULTADO */}
        {activeTab === 'results' && (
          <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 shadow-xs">
            <h2 className="font-black text-slate-900 text-sm flex items-center gap-2">
              <Trophy size={16} className="text-amber-500" /> Conferência de Resultados e Prêmios
            </h2>

            <form onSubmit={handleSaveOfficialResult} className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">Nº do Concurso</label>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      placeholder="Ex: 3100"
                      value={resContest}
                      onChange={e => setResContest(e.target.value)}
                      className="w-full border border-slate-300 rounded-lg p-2 text-xs bg-white"
                    />
                    <button
                      type="button"
                      onClick={handleFetchOfficialResult}
                      disabled={isFetchingResult}
                      className="px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold inline-flex items-center gap-1 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw size={12} className={isFetchingResult ? 'animate-spin' : ''} /> Buscar
                    </button>
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">6 Dezenas Sorteadas (01 a 60)</label>
                  <input
                    type="text"
                    placeholder="Ex: 01 12 24 35 48 59"
                    value={resDrawnText}
                    onChange={e => setResDrawnText(e.target.value)}
                    className="w-full border border-slate-300 rounded-lg p-2 text-xs font-mono bg-white"
                  />
                </div>
              </div>

              <LiveManualChecker
                numbers={Array.from(
                  new Set(
                    resDrawnText
                      .split(/[\s,;.\-]+/)
                      .map(s => Number(s.trim()))
                      .filter(n => Number.isInteger(n) && n >= 1 && n <= 60)
                  )
                )}
                onChangeNumbers={nums => setResDrawnText(nums.map(n => formatDezena(n)).join(' '))}
                maxSelectable={6}
                maxNumber={60}
                isMegaSena={true}
                tickets={activePool.bets.map((b): LiveCheckerTicket => ({
                  id: b.id,
                  label: b.label || 'Aposta',
                  contestLabel: `${b.numbers.length} dezenas`,
                  numbers: b.numbers
                }))}
                emptyScopeMessage="Nenhuma aposta registrada neste bolão especial ainda."
                shareTitle={activePool.title}
                contestLabel={
                  resContest
                    ? `Concurso #${resContest}`
                    : activePool.contestNumber
                    ? `Concurso #${activePool.contestNumber}`
                    : undefined
                }
              />

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">Rateio Quadra (R$ oficial)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="R$ 0,00"
                    value={resPrize4}
                    onChange={e => setResPrize4(e.target.value)}
                    onBlur={() => setResPrize4(formatBRLInputValue(parseBRLInput(resPrize4)))}
                    className="w-full border border-slate-300 rounded-lg p-2 text-xs font-semibold tabular-nums bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">Rateio Quina (R$ oficial)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="R$ 0,00"
                    value={resPrize5}
                    onChange={e => setResPrize5(e.target.value)}
                    onBlur={() => setResPrize5(formatBRLInputValue(parseBRLInput(resPrize5)))}
                    className="w-full border border-slate-300 rounded-lg p-2 text-xs font-semibold tabular-nums bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">Rateio Sena (R$ oficial)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="R$ 0,00"
                    value={resPrize6}
                    onChange={e => setResPrize6(e.target.value)}
                    onBlur={() => setResPrize6(formatBRLInputValue(parseBRLInput(resPrize6)))}
                    className="w-full border border-slate-300 rounded-lg p-2 text-xs font-semibold tabular-nums bg-white"
                  />
                </div>
              </div>

              {canManage && (
                <div className="flex justify-end">
                  <button type="submit" className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer">
                    Salvar Resultado & Conferir Apostas
                  </button>
                </div>
              )}
            </form>

            {evaluation.hasResult ? (
              <div className="space-y-3">
                <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-purple-900">
                    <strong>Dezenas Sorteadas:</strong>{' '}
                    <span className="font-mono font-black">{activeEffectivePool?.officialResult?.drawnNumbers.map(formatDezena).join(' - ')}</span>
                  </div>
                  <div className="text-sm font-black text-purple-900">
                    Prêmio Total: {formatBRL(evaluation.totalPrize)}
                  </div>
                </div>

                {evaluation.betResults.map(r => (
                  <div key={r.bet.id} className={`border rounded-xl p-3 text-xs space-y-1 ${r.isWinner ? 'border-emerald-400 bg-emerald-50' : 'border-slate-200 bg-white'}`}>
                    <div className="flex flex-wrap justify-between gap-2 font-bold">
                      <span>{r.bet.label} ({r.bet.numbers.length} dezenas)</span>
                      <span className={r.isWinner ? 'text-emerald-800' : 'text-slate-600'}>{r.statusText}</span>
                    </div>
                    {r.explanation && <div className="text-[11px] text-emerald-900">{r.explanation}</div>}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-500 text-center py-6">Informe ou busque o resultado oficial para conferir Quadra, Quina e Sena automaticamente.</p>
            )}
          </div>
        )}

        {/* ABA 4: RESUMO DE VALORES */}
        {activeTab === 'summary' && (
          <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 shadow-xs">
            <h2 className="font-black text-slate-900 text-sm">Lista Consolidada de Participantes e Valores</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[10px] uppercase text-slate-500">
                    <th className="py-2.5 px-3">Participante</th>
                    <th className="py-2.5 px-2 text-center">Origem</th>
                    <th className="py-2.5 px-2 text-center">Cotas</th>
                    <th className="py-2.5 px-2 text-right">Devido</th>
                    <th className="py-2.5 px-2 text-right">Pago</th>
                    <th className="py-2.5 px-2 text-right">Pendente</th>
                    <th className="py-2.5 px-2 text-right">Prêmio</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sortedParticipants.map(p => {
                    const fin = computeParticipantFinancials(p, activePool.quotaValue);
                    const prize = evaluation.participantPrizes.get(p.id) || 0;
                    return (
                      <tr key={p.id}>
                        <td className="py-2.5 px-3 font-semibold text-slate-900">{p.displayName}</td>
                        <td className="py-2.5 px-2 text-center">{p.source === 'external' ? 'Externo' : 'Anual'}</td>
                        <td className="py-2.5 px-2 text-center font-bold">{fin.quotas}</td>
                        <td className="py-2.5 px-2 text-right tabular-nums">{formatBRL(fin.amountDue)}</td>
                        <td className="py-2.5 px-2 text-right text-emerald-700 font-bold tabular-nums">{formatBRL(fin.amountPaid)}</td>
                        <td className="py-2.5 px-2 text-right text-rose-600 font-bold tabular-nums">{formatBRL(fin.amountPending)}</td>
                        <td className="py-2.5 px-2 text-right text-purple-700 font-bold tabular-nums">{formatBRL(prize)}</td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-slate-200 bg-slate-50 font-black">
                    <td className="py-2.5 px-3">TOTAL</td>
                    <td className="py-2.5 px-2 text-center">{summary.totalParticipants}</td>
                    <td className="py-2.5 px-2 text-center">{summary.totalQuotas}</td>
                    <td className="py-2.5 px-2 text-right tabular-nums">{formatBRL(summary.totalExpected)}</td>
                    <td className="py-2.5 px-2 text-right text-emerald-700 tabular-nums">{formatBRL(summary.totalCollected)}</td>
                    <td className="py-2.5 px-2 text-right text-rose-600 tabular-nums">{formatBRL(summary.totalPending)}</td>
                    <td className="py-2.5 px-2 text-right text-purple-700 tabular-nums">{formatBRL(evaluation.totalPrize)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}

        {/* MODAL: ADICIONAR PARTICIPANTE */}
        {showAddParticipant && (() => {
          const selectedAnnualCount = Object.keys(selectedAnnualMap).length;
          const filteredAnnual = activeAnnualMembers.filter(m => {
            const q = annualSearch.trim().toLowerCase();
            if (!q) return true;
            return (
              (m.displayName || '').toLowerCase().includes(q) ||
              (m.phone || '').includes(q.replace(/\D/g, '') || q)
            );
          });
          return (
            <SafeModal maxWidthClass="max-w-md" onBackdropClick={() => setShowAddParticipant(false)}>
              <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
                <h3 className="font-black text-slate-900 text-sm pr-2">Adicionar Participante em {activePool.title}</h3>
                <button type="button" onClick={() => setShowAddParticipant(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0">✕</button>
              </div>

              <form onSubmit={handleAddParticipant} className="flex flex-col flex-1 min-h-0">
                <div className="modal-safe-body px-5 py-4 space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setParticipantMode('external')}
                      className={`py-2 rounded-xl text-xs font-bold border cursor-pointer ${
                        participantMode === 'external' ? 'bg-amber-50 border-amber-400 text-amber-900' : 'bg-slate-50 border-slate-200 text-slate-600'
                      }`}
                    >
                      Participante Externo
                    </button>
                    <button
                      type="button"
                      onClick={() => setParticipantMode('annual')}
                      className={`py-2 rounded-xl text-xs font-bold border cursor-pointer ${
                        participantMode === 'annual' ? 'bg-blue-50 border-blue-400 text-blue-900' : 'bg-slate-50 border-slate-200 text-slate-600'
                      }`}
                    >
                      Do Bolão Anual
                    </button>
                  </div>

                  {participantMode === 'external' ? (
                    <>
                      <button
                        type="button"
                        disabled={isLoadingAgenda}
                        onClick={handleOpenAgendaPicker}
                        className="w-full py-2.5 px-3 rounded-xl border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-xs font-black flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-60"
                      >
                        {isLoadingAgenda ? (
                          <Loader2 size={15} className="animate-spin" />
                        ) : (
                          <BookUser size={15} />
                        )}
                        {isLoadingAgenda ? 'Abrindo agenda...' : 'Selecionar da Agenda (vários)'}
                      </button>

                      <div className="flex items-center gap-2 text-[10px] text-slate-400 uppercase font-bold">
                        <span className="flex-1 h-px bg-slate-200" />
                        ou cadastrar manualmente
                        <span className="flex-1 h-px bg-slate-200" />
                      </div>

                      <input type="text" required placeholder="Nome completo *" value={extName} onChange={e => setExtName(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2.5 text-xs" />
                      {isBolaoLotofacilName(extName) && (() => {
                        const duePreview = Math.max(1, parseInt(extQuotas, 10) || 1) * activePool.quotaValue;
                        const deductPreview = Math.round(Math.min(duePreview, prizeFundStats.availableBalance) * 100) / 100;
                        const remPreview = Math.max(0, Math.round((prizeFundStats.availableBalance - deductPreview) * 100) / 100);
                        return (
                          <div className="text-[11px] text-emerald-950 bg-emerald-50 border border-emerald-300 p-2.5 rounded-xl space-y-0.5 tabular-nums">
                            <p className="font-black">Pagamento automático via Prêmios do {LIFETIME_LOTOFACIL_MEMBER_NAME}</p>
                            <p>Saldo disponível: <strong>{formatBRL(prizeFundStats.availableBalance)}</strong> • Abatimento: <strong>{formatBRL(deductPreview)}</strong> • Restará: <strong>{formatBRL(remPreview)}</strong></p>
                          </div>
                        );
                      })()}
                      <input type="tel" placeholder="WhatsApp / Celular (com DDD)" value={extPhone} onChange={e => setExtPhone(e.target.value)} disabled={isBolaoLotofacilName(extName)} className="w-full border border-slate-300 rounded-xl p-2.5 text-xs disabled:bg-slate-100" />
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] font-bold text-slate-600 mb-1">Cotas</label>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            value={extQuotas}
                            onChange={e => setExtQuotas(e.target.value.replace(/\D/g, ''))}
                            onBlur={() => {
                              const n = parseInt(extQuotas, 10);
                              setExtQuotas(Number.isFinite(n) && n >= 1 ? String(n) : '1');
                            }}
                            className="w-full border border-slate-300 rounded-xl p-2 text-xs font-bold"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-slate-600 mb-1">
                            {isBolaoLotofacilName(extName) ? 'Abatido dos Prêmios' : 'Total Pago (automático)'}
                          </label>
                          <div className="w-full border border-emerald-200 bg-emerald-50 text-emerald-900 rounded-xl p-2 text-xs font-black">
                            {isBolaoLotofacilName(extName)
                              ? formatBRL(Math.min(Math.max(1, parseInt(extQuotas, 10) || 1) * activePool.quotaValue, prizeFundStats.availableBalance))
                              : formatBRL(Math.max(1, parseInt(extQuotas, 10) || 1) * activePool.quotaValue)}
                          </div>
                        </div>
                      </div>
                      <input type="text" placeholder="Observações (opcional)" value={extNotes} onChange={e => setExtNotes(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2.5 text-xs" />
                      <p className="text-[10px] text-amber-800 bg-amber-50 p-2 rounded-lg">
                        {isBolaoLotofacilName(extName)
                          ? <>Membro vitalício vinculado: o valor pago será <strong>abatido automaticamente</strong> do saldo de prêmios do <strong>{LIFETIME_LOTOFACIL_MEMBER_NAME}</strong>.</>
                          : <>Entra automaticamente como <strong>Pago</strong> e fica salvo <strong>somente</strong> neste bolão especial.</>}
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="relative">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                          type="text"
                          placeholder="Buscar membro por nome ou telefone..."
                          value={annualSearch}
                          onChange={e => {
                            clearAnnualOnTapRef.current = false;
                            setAnnualSearch(e.target.value);
                          }}
                          onBlur={() => {
                            if (annualSearch) clearAnnualOnTapRef.current = true;
                          }}
                          onFocus={() => {
                            if (annualSearch && clearAnnualOnTapRef.current) {
                              setAnnualSearch('');
                              clearAnnualOnTapRef.current = false;
                            }
                          }}
                          onClick={() => {
                            if (annualSearch && clearAnnualOnTapRef.current) {
                              setAnnualSearch('');
                              clearAnnualOnTapRef.current = false;
                            }
                          }}
                          className="w-full border border-slate-300 rounded-xl pl-8 pr-3 py-2 text-xs"
                        />
                      </div>

                      {selectedAnnualCount >= 2 && (
                        <div className="flex items-center justify-between gap-2 bg-blue-50 border border-blue-200 rounded-xl px-3 py-2 text-[11px]">
                          <span className="font-bold text-blue-900">Aplicar cotas p/ todos ({selectedAnnualCount}):</span>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              value={annualDefaultQuotas}
                              onChange={e => setAnnualDefaultQuotas(e.target.value.replace(/\D/g, ''))}
                              className="w-12 border border-blue-300 rounded-lg px-2 py-1 text-xs font-bold text-center bg-white"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const qVal = String(Math.max(1, parseInt(annualDefaultQuotas, 10) || 1));
                                setSelectedAnnualMap(prev => {
                                  const next: Record<string, string> = {};
                                  for (const k of Object.keys(prev)) next[k] = qVal;
                                  return next;
                                });
                              }}
                              className="px-2.5 py-1 rounded-lg bg-blue-600 text-white font-bold cursor-pointer"
                            >
                              Aplicar
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
                        {filteredAnnual.length === 0 ? (
                          <div className="text-center text-xs text-slate-400 py-5">Nenhum membro encontrado.</div>
                        ) : (
                          filteredAnnual.map(m => {
                            const already = participantAlreadyInSpecialPool(activePool, {
                              linkedMemberId: m.id,
                              phone: m.phone
                            });
                            const checked = !already && m.id in selectedAnnualMap;
                            return (
                              <div
                                key={m.id}
                                className={`flex items-center justify-between gap-2 px-3 py-2 ${
                                  already ? 'bg-slate-50 opacity-60' : checked ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                                }`}
                              >
                                <label className={`flex items-center gap-2 min-w-0 flex-1 ${already ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                                  <input
                                    type="checkbox"
                                    disabled={already}
                                    checked={checked}
                                    onChange={() =>
                                      setSelectedAnnualMap(prev => {
                                        const next = { ...prev };
                                        if (checked) delete next[m.id];
                                        else next[m.id] = String(Math.max(1, parseInt(annualDefaultQuotas, 10) || 1));
                                        return next;
                                      })
                                    }
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs font-bold text-slate-900 truncate flex items-center gap-1.5">
                                      <span>{m.displayName}</span>
                                      {isLifetimeProtectedMember(m) && (
                                        <span className="text-[9px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full uppercase shrink-0">
                                          Vitalício
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[10px] text-slate-500 truncate">
                                      {isLifetimeProtectedMember(m)
                                        ? `Saldo de prêmios disponível: ${formatBRL(prizeFundStats.availableBalance)}`
                                        : (m.phone ? formatPhoneDisplay(m.phone) : 'Sem telefone')}
                                      {already ? ' • Já no bolão' : ''}
                                    </div>
                                  </div>
                                </label>
                                {checked && (
                                  <div className="flex items-center gap-1 shrink-0">
                                    <span className="text-[10px] font-bold text-slate-600">Cotas:</span>
                                    <input
                                      type="text"
                                      inputMode="numeric"
                                      pattern="[0-9]*"
                                      value={selectedAnnualMap[m.id]}
                                      onChange={e => {
                                        const val = e.target.value.replace(/\D/g, '');
                                        setSelectedAnnualMap(prev => ({ ...prev, [m.id]: val }));
                                      }}
                                      onBlur={() => {
                                        const n = parseInt(selectedAnnualMap[m.id] || '', 10);
                                        setSelectedAnnualMap(prev => ({
                                          ...prev,
                                          [m.id]: Number.isFinite(n) && n >= 1 ? String(n) : '1'
                                        }));
                                      }}
                                      className="w-12 border border-slate-300 rounded-lg px-2 py-1 text-xs font-bold text-center bg-white"
                                    />
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      <p className="text-[10px] text-emerald-900 bg-emerald-50 border border-emerald-200 p-2 rounded-lg">
                        Todos entram automaticamente com as cotas marcadas como <strong>Pago</strong>. Reutiliza os cadastros sem duplicar pessoas e sem misturar com o bolão anual.
                      </p>
                    </>
                  )}
                </div>

                <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
                  <button type="button" onClick={() => setShowAddParticipant(false)} className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
                  <button
                    type="submit"
                    disabled={participantMode === 'annual' && selectedAnnualCount === 0}
                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                  >
                    {participantMode === 'annual'
                      ? selectedAnnualCount > 0
                        ? `Adicionar (${selectedAnnualCount})`
                        : 'Adicionar'
                      : 'Adicionar'}
                  </button>
                </div>
              </form>
            </SafeModal>
          );
        })()}

        {/* MODAL: SELECIONAR MÚLTIPLOS CONTATOS DA AGENDA */}
        {showAgendaPicker && (() => {
          const selectedKeys = Object.keys(selectedAgendaMap);
          const selectedCount = selectedKeys.length;
          const totalQuotas = selectedKeys.reduce(
            (sum, k) => sum + Math.max(1, parseInt(selectedAgendaMap[k] || '1', 10) || 1),
            0
          );
          const q = agendaSearch.trim().toLowerCase();
          const qDigits = q.replace(/\D/g, '');
          const filteredContacts = agendaContacts.filter(c => {
            if (!q) return true;
            return (
              c.displayName.toLowerCase().includes(q) ||
              (qDigits.length > 0 && c.phone.includes(qDigits))
            );
          });
          return (
            <SafeModal
              maxWidthClass="max-w-lg"
              zIndexClass="z-[55]"
              onBackdropClick={() => {
                if (!isSavingAgendaBatch) setShowAgendaPicker(false);
              }}
            >
              <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
                <div className="pr-2">
                  <h3 className="font-black text-slate-900 text-sm flex items-center gap-1.5">
                    <BookUser size={16} className="text-emerald-700" /> Selecionar da Agenda
                  </h3>
                  <p className="text-[11px] text-slate-500">Marque quantos contatos quiser e informe as cotas de cada um.</p>
                </div>
                <button
                  type="button"
                  disabled={isSavingAgendaBatch}
                  onClick={() => setShowAgendaPicker(false)}
                  className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0"
                >
                  ✕
                </button>
              </div>

              <div className="modal-safe-body px-5 py-3 space-y-3">
                <div className="relative">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    placeholder="Buscar nome ou telefone na agenda..."
                    value={agendaSearch}
                    onChange={e => {
                      clearAgendaOnTapRef.current = false;
                      setAgendaSearch(e.target.value);
                    }}
                    onBlur={() => {
                      if (agendaSearch) clearAgendaOnTapRef.current = true;
                    }}
                    onFocus={() => {
                      if (agendaSearch && clearAgendaOnTapRef.current) {
                        setAgendaSearch('');
                        clearAgendaOnTapRef.current = false;
                      }
                    }}
                    onClick={() => {
                      if (agendaSearch && clearAgendaOnTapRef.current) {
                        setAgendaSearch('');
                        clearAgendaOnTapRef.current = false;
                      }
                    }}
                    className="w-full border border-slate-300 rounded-xl pl-8 pr-3 py-2 text-xs"
                  />
                </div>

                {selectedCount >= 2 && (
                  <div className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 text-[11px]">
                    <span className="font-bold text-emerald-900">Cotas p/ todos ({selectedCount}):</span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={agendaDefaultQuotas}
                        onChange={e => setAgendaDefaultQuotas(e.target.value.replace(/\D/g, ''))}
                        className="w-12 border border-emerald-300 rounded-lg px-2 py-1 text-xs font-bold text-center bg-white"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const qVal = String(Math.max(1, parseInt(agendaDefaultQuotas, 10) || 1));
                          setSelectedAgendaMap(prev => {
                            const next: Record<string, string> = {};
                            for (const k of Object.keys(prev)) next[k] = qVal;
                            return next;
                          });
                        }}
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold cursor-pointer"
                      >
                        Aplicar
                      </button>
                    </div>
                  </div>
                )}

                <div className="max-h-72 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
                  {filteredContacts.length === 0 ? (
                    <div className="text-center text-xs text-slate-400 py-6">Nenhum contato encontrado.</div>
                  ) : (
                    filteredContacts.map(c => {
                      const checked = !c.alreadyInPool && c.key in selectedAgendaMap;
                      return (
                        <div
                          key={c.key}
                          className={`flex items-center justify-between gap-2 px-3 py-2.5 ${
                            c.alreadyInPool ? 'bg-slate-50 opacity-60' : checked ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                          }`}
                        >
                          <label className={`flex items-center gap-2 min-w-0 flex-1 ${c.alreadyInPool ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                            <input
                              type="checkbox"
                              disabled={c.alreadyInPool}
                              checked={checked}
                              onChange={() =>
                                setSelectedAgendaMap(prev => {
                                  const next = { ...prev };
                                  if (checked) delete next[c.key];
                                  else next[c.key] = String(Math.max(1, parseInt(agendaDefaultQuotas, 10) || 1));
                                  return next;
                                })
                              }
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 truncate">{c.displayName}</div>
                              <div className="text-[10px] text-slate-500 truncate">
                                {c.phone ? formatPhoneDisplay(c.phone) : 'Sem telefone'}
                                {c.alreadyInPool ? ' • Já no bolão' : ''}
                              </div>
                            </div>
                          </label>
                          {checked && (
                            <div className="flex items-center gap-1 shrink-0">
                              <span className="text-[10px] font-bold text-slate-600">Cotas:</span>
                              <input
                                type="text"
                                inputMode="numeric"
                                pattern="[0-9]*"
                                value={selectedAgendaMap[c.key]}
                                onChange={e => {
                                  const val = e.target.value.replace(/\D/g, '');
                                  setSelectedAgendaMap(prev => ({ ...prev, [c.key]: val }));
                                }}
                                onBlur={() => {
                                  const n = parseInt(selectedAgendaMap[c.key] || '', 10);
                                  setSelectedAgendaMap(prev => ({
                                    ...prev,
                                    [c.key]: Number.isFinite(n) && n >= 1 ? String(n) : '1'
                                  }));
                                }}
                                className="w-12 border border-slate-300 rounded-lg px-2 py-1 text-xs font-bold text-center bg-white"
                              />
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {selectedCount > 0 && (
                  <div className="text-[11px] text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 font-semibold flex justify-between">
                    <span>{selectedCount} pessoa(s) • {totalQuotas} cota(s)</span>
                    <span>Total pago: {formatBRL(totalQuotas * activePool.quotaValue)}</span>
                  </div>
                )}
              </div>

              <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
                <button
                  type="button"
                  disabled={isSavingAgendaBatch}
                  onClick={() => setShowAgendaPicker(false)}
                  className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Voltar
                </button>
                <button
                  type="button"
                  disabled={isSavingAgendaBatch || selectedCount === 0}
                  onClick={handleConfirmAgendaBatch}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {isSavingAgendaBatch ? 'Adicionando...' : `Adicionar (${selectedCount})`}
                </button>
              </div>
            </SafeModal>
          );
        })()}

        {/* MODAL: EDITAR PARTICIPANTE */}
        {editingParticipant && (
          <SafeModal maxWidthClass="max-w-md" onBackdropClick={() => setEditingParticipant(null)}>
            <form onSubmit={handleSaveParticipantEdit} className="flex flex-col flex-1 min-h-0">
              <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
                <h3 className="font-black text-slate-900 text-sm pr-2">Editar — {editingParticipant.displayName}</h3>
                <button type="button" onClick={() => setEditingParticipant(null)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0">✕</button>
              </div>
              <div className="modal-safe-body px-5 py-4 space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">Cotas</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={editPQuotas}
                      onChange={e => setEditPQuotas(e.target.value.replace(/\D/g, ''))}
                      onBlur={() => {
                        const n = parseInt(editPQuotas, 10);
                        setEditPQuotas(Number.isFinite(n) && n >= 1 ? String(n) : '1');
                      }}
                      className="w-full border border-slate-300 rounded-xl p-2 text-xs font-bold"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">Valor Pago (R$)</label>
                    <input type="text" value={editPPaid} onChange={e => setEditPPaid(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs font-bold" />
                  </div>
                </div>
                <div className="text-[11px] text-slate-600">
                  Valor devido: <strong>{formatBRL((Number(editPQuotas) || 1) * activePool.quotaValue)}</strong>
                </div>
                <input type="text" placeholder="Referência/Comprovante PIX (ex: PIX 20/12)" value={editPReceiptNote} onChange={e => setEditPReceiptNote(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs" />
                <input type="text" placeholder="Observações" value={editPNotes} onChange={e => setEditPNotes(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs" />
              </div>
              <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
                <button type="button" onClick={() => setEditingParticipant(null)} className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Voltar</button>
                <button type="submit" className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer">Salvar</button>
              </div>
            </form>
          </SafeModal>
        )}

        {/* MODAL: NOVA APOSTA (6 A 20 DEZENAS) */}
        {showAddBet && (
          <SafeModal maxWidthClass="max-w-2xl" onBackdropClick={() => setShowAddBet(false)}>
            <form onSubmit={handleSaveBet} className="flex flex-col flex-1 min-h-0">
              <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
                <div className="pr-2">
                  <h3 className="font-black text-slate-900 text-sm">Registrar Aposta — {activePool.title}</h3>
                  <p className="text-[11px] text-slate-500">Selecione de 6 a 20 dezenas (01 a 60)</p>
                </div>
                <button type="button" onClick={() => setShowAddBet(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0">✕</button>
              </div>

              <div className="modal-safe-body px-5 py-4 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input type="text" placeholder="Identificação (ex: Jogo 01)" value={betLabel} onChange={e => setBetLabel(e.target.value)} className="border border-slate-300 rounded-xl p-2 text-xs font-semibold" />
                  <div className="flex gap-1.5">
                    <input type="text" placeholder="Colar dezenas (ex: 05 12 23 34 45 58)" value={betPasteText} onChange={e => setBetPasteText(e.target.value)} className="flex-1 border border-slate-300 rounded-xl p-2 text-xs font-mono" />
                    <button type="button" onClick={applyPasteNumbers} className="px-3 rounded-xl bg-slate-800 text-white text-xs font-bold cursor-pointer">Aplicar</button>
                  </div>
                </div>

                <div className="grid grid-cols-10 gap-1.5">
                  {Array.from({ length: 60 }, (_, idx) => idx + 1).map(n => {
                    const selected = betNumbers.includes(n);
                    return (
                      <button
                        key={n}
                        type="button"
                        onClick={() => toggleBetNumber(n)}
                        className={`h-8 rounded-lg text-xs font-bold tabular-nums transition cursor-pointer ${
                          selected
                            ? 'bg-emerald-600 text-white shadow-xs'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                        }`}
                      >
                        {formatDezena(n)}
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-xs">
                  <span><strong>{betNumbers.length}</strong> dezena(s) selecionada(s)</span>
                  <span className="font-black text-emerald-900">
                    Custo oficial Caixa: {currentBetCost > 0 ? formatBRL(currentBetCost) : 'Selecione 6 a 20 dezenas'}
                  </span>
                </div>

                {activePool.participants.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-800">Participantes deste jogo ({betParticipantIds.length}/{activePool.participants.length})</span>
                      <div className="flex gap-2">
                        <button type="button" onClick={() => setBetParticipantIds(activePool.participants.map(p => p.id))} className="text-[11px] font-bold text-emerald-700 hover:underline cursor-pointer">Marcar todos</button>
                        <button type="button" onClick={() => setBetParticipantIds([])} className="text-[11px] font-bold text-slate-500 hover:underline cursor-pointer">Limpar</button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto border border-slate-200 rounded-xl p-2">
                      {sortedParticipants.map(p => {
                        const checked = betParticipantIds.includes(p.id);
                        return (
                          <label key={p.id} className="flex items-center gap-2 text-xs p-1.5 rounded-lg hover:bg-slate-50 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setBetParticipantIds(prev => (checked ? prev.filter(id => id !== p.id) : [...prev, p.id]))
                              }
                            />
                            <span className="font-semibold text-slate-800 truncate">{p.displayName}</span>
                            <span className="text-[10px] text-slate-500 ml-auto">{p.quotas}c</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
                <button type="button" onClick={() => setShowAddBet(false)} className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
                <button type="submit" className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer">Salvar Aposta</button>
              </div>
            </form>
          </SafeModal>
        )}

        {/* MODAL: UPLOAD DE COMPROVANTES (FOTO/PDF) */}
        {showUploadBets && (() => {
          const selectedNewCount = uploadedCandidates.filter(c => c.selected && !c.isDuplicate).length;
          const selectedNewTotal = uploadedCandidates
            .filter(c => c.selected && !c.isDuplicate)
            .reduce((acc, c) => acc + c.cost, 0);
          return (
            <SafeModal
              maxWidthClass="max-w-2xl"
              onBackdropClick={() => {
                if (!isProcessingUpload && !isSavingUploadedBets) setShowUploadBets(false);
              }}
            >
              <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
                <div className="pr-2">
                  <h3 className="font-black text-slate-900 text-sm">Upload de Apostas — {activePool.title}</h3>
                  <p className="text-[11px] text-slate-500">Envie foto ou PDF do comprovante da Caixa. As apostas ficam isoladas neste bolão especial.</p>
                </div>
                <button
                  type="button"
                  disabled={isProcessingUpload || isSavingUploadedBets}
                  onClick={() => setShowUploadBets(false)}
                  className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0 disabled:opacity-40"
                >
                  ✕
                </button>
              </div>

              <div className="modal-safe-body px-5 py-4 space-y-4">
                <input
                  ref={uploadInputRef}
                  type="file"
                  multiple
                  accept={ACCEPT_PDF_AND_ANY_IMAGE}
                  className="hidden"
                  onChange={e => handleProcessReceiptFiles(e.target.files)}
                />

                <button
                  type="button"
                  disabled={isProcessingUpload || isSavingUploadedBets}
                  onClick={() => uploadInputRef.current?.click()}
                  className="w-full border-2 border-dashed border-emerald-300 hover:border-emerald-500 bg-emerald-50/60 hover:bg-emerald-50 rounded-2xl p-5 flex flex-col items-center justify-center gap-2 text-center transition cursor-pointer disabled:opacity-60"
                >
                  {isProcessingUpload ? (
                    <>
                      <Loader2 size={24} className="text-emerald-700 animate-spin" />
                      <span className="text-xs font-bold text-emerald-900">{uploadStatusText || 'Analisando comprovante...'}</span>
                    </>
                  ) : (
                    <>
                      <Upload size={24} className="text-emerald-700" />
                      <span className="text-xs font-black text-emerald-900">
                        {uploadedCandidates.length > 0 ? 'Adicionar mais fotos ou PDFs' : 'Selecionar fotos ou PDFs dos comprovantes'}
                      </span>
                      <span className="text-[11px] text-emerald-800/80">
                        Aceita JPG, PNG, HEIC, WEBP ou PDF (vários arquivos por vez)
                      </span>
                    </>
                  )}
                </button>

                {uploadError && (
                  <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-xs text-rose-800 flex items-start gap-2">
                    <AlertCircle size={15} className="shrink-0 mt-0.5 text-rose-600" />
                    <span>{uploadError}</span>
                  </div>
                )}

                {uploadedCandidates.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-800">
                        Apostas lidas ({uploadedCandidates.length})
                      </span>
                      <span className="text-[11px] font-bold text-emerald-800">
                        Selecionadas: {selectedNewCount} • Total: {formatBRL(selectedNewTotal)}
                      </span>
                    </div>

                    <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                      {uploadedCandidates.map(c => (
                        <div
                          key={c.tempId}
                          className={`border rounded-xl p-3 space-y-2 ${
                            c.isDuplicate
                              ? 'border-amber-200 bg-amber-50/70'
                              : c.selected
                                ? 'border-emerald-300 bg-white'
                                : 'border-slate-200 bg-slate-50 opacity-75'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-slate-900">
                              <input
                                type="checkbox"
                                checked={c.selected && !c.isDuplicate}
                                disabled={c.isDuplicate}
                                onChange={() =>
                                  setUploadedCandidates(prev =>
                                    prev.map(item =>
                                      item.tempId === c.tempId ? { ...item, selected: !item.selected } : item
                                    )
                                  )
                                }
                              />
                              <span>{c.label}</span>
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                                {c.numbers.length} dezenas
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                                {formatBRL(c.cost)}
                              </span>
                              {c.isDuplicate && (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-200 text-amber-950">
                                  {c.duplicateReason || 'Duplicada'}
                                </span>
                              )}
                            </label>
                            <button
                              type="button"
                              onClick={() =>
                                setUploadedCandidates(prev => prev.filter(item => item.tempId !== c.tempId))
                              }
                              className="p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                              title="Remover da prévia"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>

                          <div className="flex flex-wrap gap-1">
                            {c.numbers.map(n => (
                              <span
                                key={n}
                                className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-black tabular-nums bg-slate-100 text-slate-800 border border-slate-200"
                              >
                                {formatDezena(n)}
                              </span>
                            ))}
                          </div>

                          <div className="text-[10px] text-slate-500 truncate">
                            Arquivo: {c.sourceFileName}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {activePool.participants.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-800">
                        Vincular participantes ({uploadParticipantIds.length}/{activePool.participants.length})
                      </span>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setUploadParticipantIds(activePool.participants.map(p => p.id))}
                          className="text-[11px] font-bold text-emerald-700 hover:underline cursor-pointer"
                        >
                          Marcar todos
                        </button>
                        <button
                          type="button"
                          onClick={() => setUploadParticipantIds([])}
                          className="text-[11px] font-bold text-slate-500 hover:underline cursor-pointer"
                        >
                          Limpar
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto border border-slate-200 rounded-xl p-2">
                      {sortedParticipants.map(p => {
                        const checked = uploadParticipantIds.includes(p.id);
                        return (
                          <label key={p.id} className="flex items-center gap-2 text-xs p-1.5 rounded-lg hover:bg-slate-50 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setUploadParticipantIds(prev =>
                                  checked ? prev.filter(id => id !== p.id) : [...prev, p.id]
                                )
                              }
                            />
                            <span className="font-semibold text-slate-800 truncate">{p.displayName}</span>
                            <span className="text-[10px] text-slate-500 ml-auto">{p.quotas}c</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
                <button
                  type="button"
                  disabled={isProcessingUpload || isSavingUploadedBets}
                  onClick={() => setShowUploadBets(false)}
                  className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={isProcessingUpload || isSavingUploadedBets || selectedNewCount === 0}
                  onClick={handleConfirmUploadedBets}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {isSavingUploadedBets
                    ? 'Salvando...'
                    : `Salvar ${selectedNewCount} aposta(s)`}
                </button>
              </div>
            </SafeModal>
          );
        })()}

        {/* MODAL DE CONFIRMAÇÃO */}
        {confirmDialog && (
          <SafeModal maxWidthClass="max-w-sm" zIndexClass="z-[60]" onBackdropClick={() => setConfirmDialog(null)}>
            <div className="modal-safe-body p-5 space-y-2">
              <h3 className="font-black text-slate-900 text-sm">{confirmDialog.title}</h3>
              <p className="text-xs text-slate-600">{confirmDialog.message}</p>
            </div>
            <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2 justify-end">
              <button type="button" onClick={() => setConfirmDialog(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
              <button
                type="button"
                onClick={async () => {
                  await confirmDialog.onConfirm();
                  setConfirmDialog(null);
                }}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black cursor-pointer"
              >
                Confirmar
              </button>
            </div>
          </SafeModal>
        )}
      </div>
    );
  }

  // =========================================================================
  // LISTA DE BOLÕES ESPECIAIS (ANO A ANO)
  // =========================================================================
  return (
    <div className="max-w-5xl mx-auto space-y-4">
      <div className="bg-gradient-to-r from-emerald-900 via-teal-800 to-emerald-900 text-white rounded-2xl p-5 shadow-md flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2">
            <Sparkles size={22} className="text-amber-300" /> BOLÕES ESPECIAIS
          </h1>
          <p className="text-xs text-emerald-100 mt-1">
            Organize a <strong>Mega da Virada</strong> ano a ano com participantes externos, cotas, apostas e prêmios separados do bolão anual.
          </p>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => {
              setNewYear(currentYear);
              setNewTitle(`Bolão Especial ${currentYear}`);
              setNewDrawDate(`${currentYear}-12-31`);
              setShowCreateModal(true);
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-emerald-950 text-xs font-black shadow-md transition cursor-pointer"
          >
            <Plus size={16} /> Novo Bolão
          </button>
        )}
      </div>

      {loading ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-500">
          Carregando bolões especiais...
        </div>
      ) : pools.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-3">
          <div className="text-4xl">🎆</div>
          <h2 className="font-black text-slate-800 text-base">Nenhum Bolão Especial criado ainda</h2>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Abra o bolão da <strong>Mega da Virada {currentYear}</strong> para cadastrar participantes externos ou reutilizar membros do grupo anual sem misturar com a Lotofácil nem com a Mega-Sena normal.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {pools.map(pool => {
            const s = computeSpecialPoolSummary(pool);
            const detected = !pool.officialResult && pool.contestNumber
              ? detectedResults[Number(pool.contestNumber)]
              : undefined;
            const effectivePool = detected ? { ...pool, officialResult: detected } : pool;
            const ev = evaluateSpecialPoolResults(effectivePool);
            const hasDeficit = s.balanceAfterBets < -0.009;
            return (
              <div
                key={pool.id}
                onClick={() => {
                  setSelectedPoolId(pool.id);
                  setActiveTab('participants');
                }}
                className="bg-white rounded-2xl border border-slate-200 hover:border-emerald-400 hover:shadow-md transition p-4 space-y-3 cursor-pointer"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-black text-slate-900 text-base">{pool.title}</h3>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        pool.status === 'closed' ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'
                      }`}>
                        {pool.status === 'closed' ? '🔒 Encerrado' : '🟢 Aberto'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      Ano {pool.year}
                      {pool.contestNumber ? ` • Concurso #${pool.contestNumber}` : ''}
                      {` • Cota ${formatBRL(pool.quotaValue)} • `}
                      <span className="font-mono">{pool.poolId}</span>
                    </div>
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeletePool(pool);
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                      title="Excluir evento"
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center bg-slate-50 rounded-xl p-2.5 text-xs">
                  <div>
                    <div className="text-[10px] text-slate-500">Arrecadado</div>
                    <div className="font-black text-emerald-700 tabular-nums">{formatBRL(s.totalCollected)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Pendente</div>
                    <div className="font-black text-rose-600 tabular-nums">{formatBRL(s.totalPending)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Apostas ({s.totalBetsCount}j)</div>
                    <div className="font-black text-slate-800 tabular-nums">{formatBRL(s.totalBetsCost)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Saldo</div>
                    <div className={`font-black tabular-nums ${hasDeficit ? 'text-rose-600' : 'text-emerald-700'}`}>
                      {formatBRL(s.balanceAfterBets)}
                    </div>
                  </div>
                </div>

                {hasDeficit && (
                  <div className="bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 text-[11px] text-rose-800 flex items-center gap-2">
                    <AlertCircle size={14} className="shrink-0 text-rose-600" />
                    <span>
                      Apostas acima do arrecadado: diferença de <strong>{formatBRL(Math.abs(s.balanceAfterBets))}</strong> ({s.totalQuotas}c = {formatBRL(s.totalCollected)} vs {s.totalBetsCount}j = {formatBRL(s.totalBetsCost)}).
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-between text-[11px] text-slate-600 flex-wrap gap-1">
                  <span>{s.totalParticipants} participante(s) ({s.externalCount} ext.) • {s.totalQuotas}c</span>
                  {ev.hasResult ? (
                    <span className="font-bold text-purple-700">
                      {detected ? `Resultado #${detected.contest} pronto` : `Conferido${effectivePool.officialResult?.contest ? ` #${effectivePool.officialResult.contest}` : ''}`} • {formatBRL(ev.totalPrize)}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-slate-500"><Clock size={12} /> Aguardando sorteio</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* MODAL: CRIAR BOLÃO ESPECIAL */}
      {showCreateModal && (
        <SafeModal maxWidthClass="max-w-md" onBackdropClick={() => setShowCreateModal(false)}>
          <form onSubmit={handleCreatePool} className="flex flex-col flex-1 min-h-0">
            <div className="px-5 pt-4 pb-3 border-b shrink-0 flex justify-between items-center">
              <h3 className="font-black text-slate-900 text-sm flex items-center gap-1.5 pr-2">
                <Sparkles size={16} className="text-amber-500 shrink-0" /> Abrir Novo Bolão
              </h3>
              <button type="button" onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer shrink-0">✕</button>
            </div>
            <div className="modal-safe-body px-5 py-4 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">Ano do Evento *</label>
                  <input
                    type="number"
                    min={2020}
                    max={2100}
                    required
                    value={newYear}
                    onChange={e => {
                      const y = Number(e.target.value) || currentYear;
                      setNewYear(y);
                      setNewTitle(`Bolão Especial ${y}`);
                      setNewDrawDate(`${y}-12-31`);
                    }}
                    className="w-full border border-slate-300 rounded-xl p-2 text-xs font-bold"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">Valor da Cota (R$) *</label>
                  <input type="text" required value={newQuotaValue} onChange={e => setNewQuotaValue(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs font-bold" />
                </div>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-700 mb-1">Nome do Bolão *</label>
                <input type="text" required value={newTitle} onChange={e => setNewTitle(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs font-semibold" />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">Concurso (opcional)</label>
                  <input type="number" placeholder="Ex: 2955" value={newContestNumber} onChange={e => setNewContestNumber(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs" />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">Data do Sorteio</label>
                  <input type="date" value={newDrawDate} onChange={e => setNewDrawDate(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs" />
                </div>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-700 mb-1">Chave PIX do Evento</label>
                <input type="text" value={newPixKey} onChange={e => setNewPixKey(e.target.value)} className="w-full border border-slate-300 rounded-xl p-2 text-xs" />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-700 mb-1">Observações</label>
                <textarea rows={2} value={newNotes} onChange={e => setNewNotes(e.target.value)} placeholder="Regras específicas deste evento..." className="w-full border border-slate-300 rounded-xl p-2 text-xs resize-none" />
              </div>
            </div>
            <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2">
              <button type="button" onClick={() => setShowCreateModal(false)} className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
              <button type="submit" disabled={isCreating} className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black cursor-pointer disabled:opacity-50">
                {isCreating ? 'Criando...' : 'Criar Bolão Especial'}
              </button>
            </div>
          </form>
        </SafeModal>
      )}

      {confirmDialog && (
        <SafeModal maxWidthClass="max-w-sm" zIndexClass="z-[60]" onBackdropClick={() => setConfirmDialog(null)}>
          <div className="modal-safe-body p-5 space-y-2">
            <h3 className="font-black text-slate-900 text-sm">{confirmDialog.title}</h3>
            <p className="text-xs text-slate-600">{confirmDialog.message}</p>
          </div>
          <div className="modal-safe-footer px-5 py-3 border-t bg-white flex gap-2 justify-end">
            <button type="button" onClick={() => setConfirmDialog(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer">Cancelar</button>
            <button
              type="button"
              onClick={async () => {
                await confirmDialog.onConfirm();
                setConfirmDialog(null);
              }}
              className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black cursor-pointer"
            >
              Confirmar
            </button>
          </div>
        </SafeModal>
      )}
    </div>
  );
}
