import { useState, useEffect, useMemo } from 'react';
import { collection, doc, updateDoc, getDoc, getDocs, query, where, setDoc, addDoc, deleteDoc, serverTimestamp } from 'firebase/firestore';
import { db, isQuotaError, auth } from '../lib/firebase';
import { formatFirstAndLastName, formatPhoneDisplay, getWhatsAppCobrarUrl, calculatePendingMonths, isMemberActiveInMonth, normalizeBrazilianPhoneDigits, resolveMemberDisplayName } from '../lib/formatters';
import { useToast } from './NotificationManager';
import PixPaymentArea from './PixPaymentArea';
import { PixConfig, DEFAULT_PIX_CONFIG } from '../lib/pix';
import { usePool } from '../lib/PoolContext';
import { usePermissions } from '../lib/PermissionsContext';
import { useData } from '../lib/DataContext';
import PaymentDetailsModal from './PaymentDetailsModal';
import PaymentThankYouWhatsAppModal, { PaymentThankYouPayload } from './PaymentThankYouWhatsAppModal';
import {
  Search,
  ChevronLeft,
  ChevronRight,
  QrCode,
  Check,
  Clock,
  Eye,
  Receipt,
  MessageCircle,
  ChevronDown,
  X,
  Calendar,
  Users,
  UserPlus
} from 'lucide-react';

// Helpers de persistência local para contornar problemas de limite de cota do Firestore
const getLocalMembers = (): any[] => {
  try {
    const saved = localStorage.getItem('bolao_local_members');
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
};

export default function DetailedFinancialReport() {
  const { activePool, selectedModality, setIsQuotaExceeded } = usePool();
  const { can } = usePermissions();
  const { payments, members: syncMembers } = useData();

  const activeLotteryType: 'lotofacil' | 'megasena' =
    activePool?.lotteryType || (selectedModality === 'megasena' ? 'megasena' : 'lotofacil');
  const activePoolId =
    activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool =
    activeLotteryType === 'lotofacil' &&
    (activePoolId === 'default_lotofacil_pool' || Boolean(activePool?.name?.toLowerCase().includes('principal')));
  const modalityLabel = activeLotteryType === 'megasena' ? 'Mega-Sena' : 'Lotofácil';
  const activePoolLabel = activePool?.name || `Bolão ${modalityLabel}`;

  const isDocInActivePool = (item: any) => {
    if (!item) return false;
    if (item.poolId) return item.poolId === activePoolId;
    return isPrincipalLotofacilPool && (!item.lotteryType || item.lotteryType === 'lotofacil');
  };

  const getMemberPoolQuotas = (member: any): number => {
    const pq = member?.poolQuotas;
    if (pq && Object.prototype.hasOwnProperty.call(pq, activePoolId)) {
      const val = Number(pq[activePoolId]);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }
    if (isPrincipalLotofacilPool) {
      const legacy = Number(member?.quotas);
      return Number.isFinite(legacy) && legacy > 0 ? legacy : 1;
    }
    return 0;
  };

  const getMemberPoolPaymentStatus = (member: any): string => {
    const poolPayState = member?.poolPaymentStatus?.[activePoolId];
    if (poolPayState && typeof poolPayState.paymentStatus === 'string') {
      return poolPayState.paymentStatus;
    }
    if (isPrincipalLotofacilPool) {
      return member?.paymentStatus || 'Pendente';
    }
    return 'Pendente';
  };

  const getMemberPoolLastPaidMonth = (member: any): string | undefined => {
    const poolPayState = member?.poolPaymentStatus?.[activePoolId];
    if (poolPayState && poolPayState.lastPaidMonth) {
      return poolPayState.lastPaidMonth;
    }
    if (isPrincipalLotofacilPool) {
      return member?.lastPaidMonth;
    }
    return undefined;
  };

  const poolPayments = useMemo(() => {
    return payments.filter((p: any) => {
      if (p.poolId) return p.poolId === activePoolId;
      return isPrincipalLotofacilPool && (!p.lotteryType || p.lotteryType === 'lotofacil');
    });
  }, [payments, activePoolId, isPrincipalLotofacilPool]);

  const members = useMemo(() => {
    const local = getLocalMembers();
    const combined = [...syncMembers];
    local.forEach(loc => {
      const exists = combined.some(c => c.id === loc.id || (loc.phone && c.phone === loc.phone));
      if (!exists) {
        combined.push(loc);
      }
    });
    return combined;
  }, [syncMembers]);
  const [selectedReceipt, setSelectedReceipt] = useState<string | null>(null);
  const [selectedPaymentForModal, setSelectedPaymentForModal] = useState<any | null>(null);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState<string | null>(null);
  const [showPixModal, setShowPixModal] = useState(false);
  const [pixConfig, setPixConfig] = useState<PixConfig>(DEFAULT_PIX_CONFIG);
  const [thankYouModalData, setThankYouModalData] = useState<PaymentThankYouPayload | null>(null);

  const [filterMonth, setFilterMonth] = useState(new Date().getMonth() + 1);
  const [filterYear, setFilterYear] = useState(new Date().getFullYear());
  const [showAllTime, setShowAllTime] = useState(false);
  const [showPendingOnly, setShowPendingOnly] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  const { addToast } = useToast();

  useEffect(() => {
    const loadPix = async () => {
      try {
        const pixSnap = await getDoc(doc(db, 'settings', 'pix'));
        if (pixSnap.exists()) {
          setPixConfig(pixSnap.data() as PixConfig);
        }
      } catch {}
    };
    loadPix();
  }, []);

  const togglePaymentStatus = async (member: any, targetMonthKey?: string) => {
    if (!member) return;
    const memberId = member.id || member.uid;
    if (!memberId) return;

    if (isUpdatingStatus === memberId) return;
    setIsUpdatingStatus(memberId);

    try {
      const monthKey = targetMonthKey || `${String(filterMonth).padStart(2, '0')}/${filterYear}`;
      const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';
      const isMatchingMemberPayment = (p: any) =>
        p.userId === member.id ||
        p.userId === member.uid ||
        (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean);
      const isPaidInMonth = poolPayments.some(p => isMatchingMemberPayment(p) && p.month === monthKey);
      const newStatus = isPaidInMonth ? 'Pendente' : 'Pago';
      const currentUserEmail = auth.currentUser?.email || auth.currentUser?.displayName || 'Administrador';
      const rawPoolQuotas = getMemberPoolQuotas(member);
      const effectiveQuotas = rawPoolQuotas > 0 ? rawPoolQuotas : 1;

      if (newStatus === 'Pago') {
        const amount = effectiveQuotas * (pixConfig.defaultAmount || 20.00);

        let attachedReceiptURL: string | null = null;
        try {
          const qReceipts = query(collection(db, 'pending_receipts'), where('status', '==', 'pending'));
          const receiptsSnap = await getDocs(qReceipts);

          const matchingPending = receiptsSnap.docs.find(d => {
            const data = d.data();
            if (!isDocInActivePool(data)) return false;
            const sameUser = (data.userId && (data.userId === member.id || data.userId === member.uid));
            const pendingPhone = data.phone ? normalizeBrazilianPhoneDigits(data.phone) : '';
            const samePhone = (memberPhoneClean && pendingPhone && memberPhoneClean === pendingPhone);
            return sameUser || samePhone;
          });

          if (matchingPending) {
            const pData = matchingPending.data();
            attachedReceiptURL = pData.imageBase64 || pData.receiptUrl || null;
            await updateDoc(doc(db, 'pending_receipts', matchingPending.id), {
              status: 'homologated',
              referenceMonth: monthKey,
              poolId: activePoolId,
              lotteryType: activeLotteryType,
              homologatedAt: serverTimestamp(),
              homologatedBy: currentUserEmail
            }).catch(() => {});
          }
        } catch {}

        if (!attachedReceiptURL && Array.isArray(member.receipts)) {
          const inProfile = member.receipts.find((r: any) => r.referenceMonth === monthKey && isDocInActivePool(r));
          if (inProfile?.imageUrl) {
            attachedReceiptURL = inProfile.imageUrl;
          }
        }

        await addDoc(collection(db, 'payments'), {
          userId: member.uid || member.id,
          memberName: member.displayName || member.name || 'Participante',
          phone: member.phone || '',
          amount: amount,
          quotas: effectiveQuotas,
          poolId: activePoolId,
          lotteryType: activeLotteryType,
          month: monthKey,
          status: 'Pago',
          receiptURL: attachedReceiptURL,
          createdAt: serverTimestamp(),
          homologatedBy: currentUserEmail,
          history: [{
            timestamp: new Date().toISOString(),
            updatedBy: currentUserEmail,
            userRole: auth.currentUser?.email ? 'admin' : 'membro',
            previousStatus: 'Pendente',
            newStatus: 'Pago',
            note: `Status alterado no Extrato Financeiro (${modalityLabel} • ${activePoolLabel}) por ${currentUserEmail} para o mês ${monthKey}`
          }]
        }).catch((e) => {
          console.warn('Erro ao salvar pagamento em payments:', e);
        });

        addToast(`Pagamento de ${monthKey} (${modalityLabel}) registrado para ${formatFirstAndLastName(member.displayName || member.email)}!`, 'success');
      } else {
        const matchingPaymentsToDelete = poolPayments.filter(p => isMatchingMemberPayment(p) && p.month === monthKey);
        if (matchingPaymentsToDelete.length > 0) {
          await Promise.all(
            matchingPaymentsToDelete.map(p => deleteDoc(doc(db, 'payments', p.id)).catch(() => {}))
          );
          addToast(`Pagamento de ${monthKey} (${modalityLabel}) removido.`, 'info');
        }
      }

      const prevPoolLastPaid = getMemberPoolLastPaidMonth(member);
      const updatePayload: any = {
        [`poolPaymentStatus.${activePoolId}`]: {
          paymentStatus: newStatus,
          lastPaidMonth: newStatus === 'Pago' ? monthKey : (prevPoolLastPaid || null),
          updatedAt: new Date().toISOString(),
          lotteryType: activeLotteryType
        }
      };

      if (isPrincipalLotofacilPool) {
        updatePayload.paymentStatus = newStatus;
        if (newStatus === 'Pago') {
          updatePayload.lastPaidMonth = monthKey;
        } else if (member.lastPaidMonth) {
          updatePayload.lastPaidMonth = member.lastPaidMonth;
        }
      }

      const primaryCol = member.collectionName || (member.uid ? 'users' : 'members');
      const secondaryCol = primaryCol === 'users' ? 'members' : 'users';

      await updateDoc(doc(db, primaryCol, memberId), updatePayload).catch(() =>
        setDoc(doc(db, primaryCol, memberId), {
          poolPaymentStatus: {
            [activePoolId]: updatePayload[`poolPaymentStatus.${activePoolId}`]
          },
          ...(isPrincipalLotofacilPool ? { paymentStatus: newStatus, ...(newStatus === 'Pago' ? { lastPaidMonth: monthKey } : {}) } : {})
        }, { merge: true }).catch(() => {})
      );
      if (member.uid && member.uid !== memberId) {
        await updateDoc(doc(db, primaryCol, member.uid), updatePayload).catch(() => {});
      }
      await updateDoc(doc(db, secondaryCol, memberId), updatePayload).catch(() => {});

      if (newStatus === 'Pago') {
        const amount = effectiveQuotas * (pixConfig.defaultAmount || 20.00);
        setThankYouModalData({
          member,
          confirmedMonth: monthKey,
          quotas: effectiveQuotas,
          amount
        });
      }
    } catch (err) {
      console.error('Erro ao atualizar status do pagamento:', err);
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        addToast('Limite de cota atingido no banco.', 'error');
      } else {
        addToast('Erro ao atualizar status.', 'error');
      }
    } finally {
      setIsUpdatingStatus(null);
    }
  };

  const handlePrevMonth = () => {
    if (filterMonth === 1) {
      setFilterMonth(12);
      setFilterYear(prev => prev - 1);
    } else {
      setFilterMonth(prev => prev - 1);
    }
  };

  const handleNextMonth = () => {
    if (filterMonth === 12) {
      setFilterMonth(1);
      setFilterYear(prev => prev + 1);
    } else {
      setFilterMonth(prev => prev + 1);
    }
  };

  const monthKey = `${String(filterMonth).padStart(2, '0')}/${filterYear}`;
  const monthNames = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
  const days = ['02', '07', '12'];

  const [openChargeMenu, setOpenChargeMenu] = useState<string | null>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest('[data-charge-menu-trigger]') && !target.closest('[data-charge-menu-content]')) {
        setOpenChargeMenu(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [openChargeMenu]);

  const baseReport = useMemo(() => {
    return members
      .filter(member => {
        if (member.rejected === true || member.status === 'recusado') return false;

        if (!showAllTime && !isMemberActiveInMonth(member, monthKey)) {
          return false;
        }

        const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';
        const allMemberPayments = poolPayments.filter(p =>
          (p.userId && (p.userId === member.id || p.userId === member.uid)) ||
          (p.memberId && (p.memberId === member.id || p.memberId === member.uid)) ||
          (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean)
        );
        const filteredPayments = showAllTime
          ? allMemberPayments
          : allMemberPayments.filter(p => p.month === monthKey);

        if (!isPrincipalLotofacilPool) {
          const hasPoolQuotas =
            member.poolQuotas &&
            Object.prototype.hasOwnProperty.call(member.poolQuotas, activePoolId) &&
            Number(member.poolQuotas[activePoolId]) > 0;
          const hasPoolStatus = Boolean(member.poolPaymentStatus?.[activePoolId]);
          if (!hasPoolQuotas && !hasPoolStatus && allMemberPayments.length === 0) {
            return false;
          }
        }

        if (showPendingOnly && filteredPayments.length > 0) return false;
        if (filteredPayments.length > 0) return true;

        if (showAllTime) {
          return isMemberActiveInMonth(member, monthKey) || allMemberPayments.length > 0;
        }

        return isMemberActiveInMonth(member, monthKey);
      })
      .map(member => {
        const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';
        const allMemberPayments = poolPayments.filter(p =>
          (p.userId && (p.userId === member.id || p.userId === member.uid)) ||
          (p.memberId && (p.memberId === member.id || p.memberId === member.uid)) ||
          (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean)
        );

        const filteredPayments = showAllTime
          ? allMemberPayments
          : allMemberPayments.filter(p => p.month === monthKey);

        const totalInvested = filteredPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        const monthPayment = filteredPayments.find(p => p.month === monthKey) || (showAllTime ? null : filteredPayments[0]);

        const sortedAll = [...allMemberPayments].sort((a, b) => {
          const timeA = a.createdAt?.seconds || (a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0);
          const timeB = b.createdAt?.seconds || (b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0);
          return timeB - timeA;
        });
        const lastPayment = sortedAll[0];

        const quotas = getMemberPoolQuotas(member);
        const poolPaymentStatusValue = getMemberPoolPaymentStatus(member);
        const poolLastPaidMonth = getMemberPoolLastPaidMonth(member);
        const isPaid = showAllTime
          ? poolPaymentStatusValue === 'Pago'
          : filteredPayments.length > 0;

        const profileReceipt = Array.isArray(member.receipts)
          ? member.receipts.find((r: any) => r.referenceMonth === monthKey && isDocInActivePool(r))
          : null;

        const receiptForMonth = monthPayment?.receiptURL || monthPayment?.receiptUrl || profileReceipt?.imageUrl || (showAllTime ? lastPayment?.receiptURL : null);

        // Resolve o nome completo buscando em cascata no membro, em monthPayment/lastPayment e em todos os pagamentos vinculados
        const resolvedDisplayName = resolveMemberDisplayName({
          ...member,
          monthPayment,
          lastPayment
        }, allMemberPayments);
        const formattedName = formatFirstAndLastName(resolvedDisplayName);

        return {
          ...member,
          displayName: resolvedDisplayName,
          resolvedName: formattedName,
          quotas,
          poolPaymentStatusValue,
          poolLastPaidMonth,
          totalInvested,
          lastPayment,
          monthPayment,
          receiptForMonth,
          paymentsCount: filteredPayments.length,
          isPaidInSelectedMonth: isPaid
        };
      })
      .sort((a, b) => {
        const nameA = (a.resolvedName || a.displayName || a.name || a.email || '').trim();
        const nameB = (b.resolvedName || b.displayName || b.name || b.email || '').trim();
        return nameA.localeCompare(nameB, 'pt-BR', { sensitivity: 'base' });
      });
  }, [members, poolPayments, showAllTime, showPendingOnly, monthKey, activePoolId, isPrincipalLotofacilPool]);

  // Sincroniza em background caso o documento não tivesse displayName preenchido mas foi encontrado em pagamentos
  useEffect(() => {
    baseReport.forEach(item => {
      const isGeneric = !item.displayName || 
        item.displayName.trim().toLowerCase() === 'participante' || 
        item.displayName.trim().toLowerCase() === 'sem nome' || 
        item.displayName.trim().toLowerCase() === 'membro';
      const hasRealName = item.resolvedName && 
        item.resolvedName.trim().toLowerCase() !== 'participante' && 
        item.resolvedName.trim().toLowerCase() !== 'sem nome' &&
        !item.resolvedName.includes('(');
      if (item.id && isGeneric && hasRealName) {
        const colName = item.collectionName || 'members';
        updateDoc(doc(db, colName, item.id), { displayName: item.resolvedName }).catch(() => {});
        updateDoc(doc(db, 'users', item.id), { displayName: item.resolvedName }).catch(() => {});
        try {
          const local = getLocalMembers();
          const updated = local.map(l => (l.id === item.id ? { ...l, displayName: item.resolvedName } : l));
          localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        } catch {}
      }
    });
  }, [baseReport]);

  const report = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return baseReport;
    const qDigits = q.replace(/\D/g, '');
    return baseReport.filter(m => {
      const name = (m.resolvedName || m.displayName || m.name || m.email || '').toLowerCase();
      const phone = (m.phone || '').replace(/\D/g, '');
      return name.includes(q) || (qDigits.length > 0 && phone.includes(qDigits));
    });
  }, [baseReport, searchTerm]);

  const summary = useMemo(() => {
    const totalCount = baseReport.length;
    const paidCount = baseReport.filter(m => m.isPaidInSelectedMonth).length;
    const totalAmount = baseReport.reduce((sum, m) => sum + (m.totalInvested || 0), 0);
    return {
      totalCount,
      paidCount,
      pendingCount: totalCount - paidCount,
      totalAmount
    };
  }, [baseReport]);

  const getInitials = (rawName: string) => {
    const clean = (rawName || '').replace(/[^\p{L}\p{N}\s]/gu, '').trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '👥';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  };

  const openMemberDetails = (m: any, isPaid: boolean) => {
    const paymentObj = m.monthPayment || m.lastPayment || {
      id: `payment_${activePoolId}_${m.id}_${monthKey}`,
      memberName: m.displayName || m.resolvedName || m.name || m.email,
      userId: m.id || m.uid,
      phone: m.phone,
      poolId: activePoolId,
      lotteryType: activeLotteryType,
      quotas: m.quotas,
      amount: (m.quotas > 0 ? m.quotas : 1) * (pixConfig.defaultAmount || 20.00),
      month: monthKey,
      status: isPaid ? 'Pago' : 'Pendente',
      createdAt: m.createdAt,
      history: m.payment_history || m.history || []
    };
    setSelectedPaymentForModal(paymentObj);
  };

  const registerChargeDay = async (m: any, day: string, whatsappUrl: string) => {
    setOpenChargeMenu(null);
    window.open(whatsappUrl, '_blank');
    try {
      const colName = m.collectionName || 'users';
      const chargeFieldPath = isPrincipalLotofacilPool
        ? `charge_history.${monthKey}.d${day}`
        : `poolChargeHistory.${activePoolId}.${monthKey}.d${day}`;
      await updateDoc(doc(db, colName, m.id), {
        [chargeFieldPath]: true
      });
      addToast(`Cobrança do dia ${day} (${modalityLabel}) registrada para ${formatFirstAndLastName(m.displayName || m.email)}!`, 'success');
    } catch (err) {
      console.error('Erro ao registrar cobrança:', err);
    }
  };

  const handleDeleteMemberPermanently = async (m: any) => {
    const memberName = m.displayName || m.resolvedName || m.name || 'Participante';
    if (!window.confirm(`Deseja remover o participante "${memberName}" a partir do mês atual (${monthKey})? Ele continuará visível no histórico dos meses anteriores.`)) {
      return;
    }

    try {
      const memberId = m.id || m.uid;
      const colName = m.collectionName || 'members';
      const altCol = colName === 'users' ? 'members' : 'users';

      if (memberId) {
        await updateDoc(doc(db, colName, memberId), {
          active: false,
          status: 'inativo',
          removedMonth: monthKey
        }).catch(() => {});
        await updateDoc(doc(db, altCol, memberId), {
          active: false,
          status: 'inativo',
          removedMonth: monthKey
        }).catch(() => {});
        if (m.userDocId && m.userDocId !== memberId) {
          await updateDoc(doc(db, 'users', m.userDocId), {
            active: false,
            status: 'inativo',
            removedMonth: monthKey
          }).catch(() => {});
        }
        if (m.memberDocId && m.memberDocId !== memberId) {
          await updateDoc(doc(db, 'members', m.memberDocId), {
            active: false,
            status: 'inativo',
            removedMonth: monthKey
          }).catch(() => {});
        }
      }

      addToast(`Participante "${memberName}" removido do mês atual (mantido no histórico)!`, 'success');
      window.dispatchEvent(new Event('bolao-members-updated'));
    } catch (err) {
      console.error('Erro ao remover membro do mês:', err);
      addToast('Erro ao remover participante.', 'error');
    }
  };

  return (
    <div className="w-full space-y-4">
      <PaymentThankYouWhatsAppModal
        data={thankYouModalData}
        payments={poolPayments}
        onClose={() => setThankYouModalData(null)}
      />

      {/* Modal Chave PIX & QR Code */}
      {showPixModal && (
        <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <div className="max-w-md w-full my-4">
            <PixPaymentArea
              onClose={() => setShowPixModal(false)}
              title="Chave PIX e QR Code do Bolão"
            />
          </div>
        </div>
      )}

      {/* Modal de Detalhes & Rastreabilidade do Pagamento */}
      {selectedPaymentForModal && (
        <PaymentDetailsModal
          payment={selectedPaymentForModal}
          onClose={() => setSelectedPaymentForModal(null)}
        />
      )}

      {/* Modal de Comprovante PIX/Transferência */}
      {selectedReceipt && (
        <div className="fixed inset-0 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white p-4 rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl border border-slate-200">
            <div className="flex justify-between items-center mb-3 pb-3 border-b border-slate-100">
              <h3 className="font-semibold text-slate-900 text-sm">Comprovante de Pagamento</h3>
              <button
                type="button"
                onClick={() => setSelectedReceipt(null)}
                className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer"
                aria-label="Fechar comprovante"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-auto flex-1 flex items-center justify-center bg-slate-50 rounded-xl p-2">
              <img
                src={selectedReceipt}
                alt="Comprovante de pagamento"
                referrerPolicy="no-referrer"
                className="max-h-[70vh] object-contain rounded-lg"
              />
            </div>
          </div>
        </div>
      )}

      {/* Cabeçalho e Barra de Controles */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h3 className="font-bold text-slate-900 text-base sm:text-lg tracking-tight">
                Extrato Financeiro
              </h3>
              <span
                className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border ${
                  activeLotteryType === 'megasena'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-purple-50 text-purple-800 border-purple-200'
                }`}
              >
                {modalityLabel} • {activePoolLabel}
              </span>
            </div>
            <div className="flex items-center flex-wrap gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
              <span className="font-medium text-slate-700">{summary.totalCount} participantes</span>
              <span aria-hidden="true">·</span>
              <span className="font-medium text-emerald-700">{summary.paidCount} pagos</span>
              <span aria-hidden="true">·</span>
              <span className="font-medium text-rose-600">{summary.pendingCount} pendentes</span>
              <span aria-hidden="true">·</span>
              <span className="font-semibold text-slate-900">
                R$ {summary.totalAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            {!showAllTime && (
              <div className="flex items-center bg-slate-100 rounded-xl p-1 border border-slate-200/70">
                <button
                  type="button"
                  onClick={handlePrevMonth}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 hover:text-slate-900 hover:bg-white transition cursor-pointer"
                  aria-label="Mês anterior"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="px-2.5 text-xs font-semibold text-slate-800 whitespace-nowrap tabular-nums min-w-[112px] text-center">
                  {monthNames[filterMonth - 1]} {filterYear}
                </span>
                <button
                  type="button"
                  onClick={handleNextMonth}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 hover:text-slate-900 hover:bg-white transition cursor-pointer"
                  aria-label="Próximo mês"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  try {
                    const tabBtn = document.querySelector('[data-tab="members"]') || document.querySelector('button:has-text("Participantes")') || Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes('Participantes'));
                    if (tabBtn) {
                      (tabBtn as HTMLElement).click();
                    } else {
                      window.location.href = '/?tab=members';
                    }
                  } catch {
                    window.location.href = '/';
                  }
                }}
                className="h-10 px-3.5 rounded-xl bg-slate-900 hover:bg-black text-white font-semibold text-xs transition flex items-center justify-center gap-1.5 cursor-pointer shadow-xs active:scale-[0.98] whitespace-nowrap shrink-0"
                title="Cadastrar ou gerenciar membros"
              >
                <UserPlus className="w-4 h-4" />
                <span>+ Membro</span>
              </button>

              <button
                type="button"
                onClick={() => setShowPixModal(true)}
                className="h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs transition flex items-center justify-center gap-2 cursor-pointer shadow-xs active:scale-[0.98] whitespace-nowrap shrink-0"
              >
                <QrCode className="w-4 h-4" />
                <span>Chave PIX</span>
              </button>
            </div>
          </div>
        </div>

        {/* Barra de Filtros + Busca */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
          <div className="relative flex-1 sm:max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar participante ou telefone..."
              className="w-full h-10 pl-9 pr-8 rounded-xl bg-slate-50 border border-slate-200 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 transition"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 p-1 cursor-pointer"
                aria-label="Limpar busca"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Controle Segmentado: Período */}
            <div className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200/70">
              <button
                type="button"
                onClick={() => setShowAllTime(false)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  !showAllTime
                    ? 'bg-white text-slate-900 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>Mensal</span>
              </button>
              <button
                type="button"
                onClick={() => setShowAllTime(true)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer whitespace-nowrap ${
                  showAllTime
                    ? 'bg-white text-slate-900 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>Histórico</span>
              </button>
            </div>

            {/* Controle Segmentado: Status */}
            <div className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200/70">
              <button
                type="button"
                onClick={() => setShowPendingOnly(false)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  !showPendingOnly
                    ? 'bg-white text-slate-900 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Todos</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPendingOnly(true)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                  showPendingOnly
                    ? 'bg-amber-600 text-white shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Clock className="w-3.5 h-3.5" />
                <span>Pendentes</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Estado Vazio */}
      {report.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-slate-50/70 py-10 px-4 text-center space-y-2">
          <p className="text-sm font-semibold text-slate-700">Nenhum participante encontrado</p>
          <p className="text-xs text-slate-500">
            {searchTerm
              ? 'Tente ajustar o termo pesquisado ou limpar o filtro.'
              : showPendingOnly
                ? 'Todos os participantes ativos deste período já estão pagos.'
                : 'Não há registros ativos para o período selecionado.'}
          </p>
          {(searchTerm || showPendingOnly) && (
            <button
              type="button"
              onClick={() => {
                setSearchTerm('');
                setShowPendingOnly(false);
              }}
              className="mt-2 inline-flex items-center px-3.5 py-2 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100 transition cursor-pointer"
            >
              Limpar filtros
            </button>
          )}
        </div>
      ) : (
        <>
          {/* MOBILE & TABLET VIEW: Lista moderna sem grade quadrada nem rolagem horizontal */}
          <div className="md:hidden rounded-2xl border border-slate-200/90 bg-white divide-y divide-slate-100 overflow-visible">
            {report.map((m) => {
              const isPaid = m.isPaidInSelectedMonth;
              const pendingMonths = calculatePendingMonths({
                ...m,
                paymentStatus: m.poolPaymentStatusValue,
                lastPaidMonth: m.poolLastPaidMonth
              });
              const memberName = formatFirstAndLastName(m.displayName || m.name || m.email);
              const rawDisplayName = m.displayName || m.name || m.email || 'Participante';
              const whatsappUrl = getWhatsAppCobrarUrl(
                m.phone,
                rawDisplayName,
                m.quotas > 0 ? m.quotas : 1,
                pixConfig.defaultAmount || 20.00,
                pixConfig.pixKey || '11953292570',
                pendingMonths
              );
              const lastMonthDisplay = showAllTime
                ? (m.lastPayment?.month || '—')
                : (isPaid ? monthKey : (m.lastPayment?.month || '—'));
              const isUpdating = isUpdatingStatus === m.id;
              const isMenuOpen = openChargeMenu === m.id;

              return (
                <div
                  key={m.id}
                  className="p-3.5 sm:p-4 transition-colors hover:bg-slate-50/70 space-y-3"
                >
                  {/* Linha 1: Avatar + Nome/Metadados + Valor/Status */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-10 h-10 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                          isPaid
                            ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80'
                            : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80'
                        }`}
                      >
                        {getInitials(memberName)}
                      </div>
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 text-sm truncate">
                          {memberName}
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center flex-wrap gap-x-1.5 gap-y-0.5 tabular-nums mt-0.5">
                          <span className="font-medium text-slate-700">
                            {m.quotas} {m.quotas > 1 ? 'cotas' : 'cota'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{m.paymentsCount}x</span>
                          {lastMonthDisplay !== '—' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Ref. {lastMonthDisplay}</span>
                            </>
                          )}
                        </div>
                        {m.phone && (
                          <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5 truncate">
                            {formatPhoneDisplay(m.phone)}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                      <span
                        className={`text-sm font-bold tabular-nums tracking-tight ${
                          isPaid ? 'text-emerald-700' : 'text-slate-900'
                        }`}
                      >
                        R$ {(m.totalInvested || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </span>

                      {can('members_toggle_payment') ? (
                        <button
                          type="button"
                          onClick={() => togglePaymentStatus(m, monthKey)}
                          disabled={isUpdating}
                          title={`Clique para marcar ${monthKey} como ${isPaid ? 'Pendente' : 'Pago'}`}
                          className={`min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 transition cursor-pointer active:scale-95 disabled:opacity-50 ${
                            isPaid
                              ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                              : 'bg-rose-600 text-white hover:bg-rose-700 shadow-2xs'
                          }`}
                        >
                          {isPaid ? <Check className="w-3.5 h-3.5" /> : <Clock className="w-3.5 h-3.5" />}
                          <span>{isUpdating ? 'Salvando...' : isPaid ? 'Pago' : 'Pendente'}</span>
                        </button>
                      ) : (
                        <span
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 border ${
                            isPaid
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-rose-50 text-rose-700 border-rose-200'
                          }`}
                        >
                          {isPaid ? <Check className="w-3.5 h-3.5" /> : <Clock className="w-3.5 h-3.5" />}
                          <span>{isPaid ? 'Pago' : 'Pendente'}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Linha 2: Dias de cobrança (02 / 07 / 12) + Ações (Detalhes, Ver PIX, Cobrar) */}
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {can('members_toggle_payment') && (
                        <div className="flex items-center gap-1 mr-1" title="Histórico de lembretes nos dias 02, 07 e 12">
                          {days.map(d => {
                            const chargeHistory = isPrincipalLotofacilPool
                              ? (m.charge_history?.[monthKey] || {})
                              : (m.poolChargeHistory?.[activePoolId]?.[monthKey] || {});
                            const isSent = chargeHistory[`d${d}`] === true;
                            const activeDay = isPaid || isSent;
                            return (
                              <span
                                key={d}
                                title={isPaid ? 'Pago' : isSent ? `Cobrança enviada dia ${d}` : `Pendente dia ${d}`}
                                className={`w-6 h-6 rounded-md flex items-center justify-center text-[10px] font-mono font-semibold tabular-nums border transition-colors ${
                                  activeDay
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-slate-50 text-slate-500 border-slate-200'
                                }`}
                              >
                                {d}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => openMemberDetails(m, isPaid)}
                        className="h-9 px-2.5 rounded-lg text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200/80 transition cursor-pointer inline-flex items-center gap-1.5"
                        title="Ver histórico e rastreabilidade"
                      >
                        <Eye className="w-3.5 h-3.5 text-slate-500" />
                        <span>Detalhes</span>
                      </button>

                      {m.receiptForMonth && (
                        <button
                          type="button"
                          onClick={() => setSelectedReceipt(m.receiptForMonth)}
                          className="h-9 px-2.5 rounded-lg text-xs font-medium text-indigo-700 bg-indigo-50/70 hover:bg-indigo-100 border border-indigo-200/70 transition cursor-pointer inline-flex items-center gap-1.5"
                          title={`Visualizar comprovante de ${lastMonthDisplay}`}
                        >
                          <Receipt className="w-3.5 h-3.5" />
                          <span>Ver PIX</span>
                        </button>
                      )}
                    </div>

                    {!isPaid && can('members_send_reminder') && (
                      <div className="relative shrink-0">
                        <button
                          type="button"
                          data-charge-menu-trigger
                          onClick={() => setOpenChargeMenu(isMenuOpen ? null : m.id)}
                          className="h-9 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition shadow-2xs inline-flex items-center gap-1.5 cursor-pointer active:scale-95"
                          title="Enviar cobrança via WhatsApp"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>Cobrar</span>
                          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isMenuOpen ? 'rotate-180' : ''}`} />
                        </button>

                        {isMenuOpen && (
                          <div
                            data-charge-menu-content
                            className="absolute right-0 bottom-full mb-2 w-40 bg-white rounded-xl shadow-xl border border-slate-200 z-50 overflow-hidden"
                          >
                            <div className="px-3 py-2 bg-slate-50 text-[11px] font-semibold text-slate-500 border-b border-slate-100">
                              Registrar cobrança:
                            </div>
                            <div className="py-1">
                              {days.map(day => (
                                <button
                                  key={day}
                                  type="button"
                                  onClick={() => registerChargeDay(m, day, whatsappUrl)}
                                  className="w-full text-left px-3 py-2.5 text-xs font-medium text-slate-700 hover:bg-emerald-50 hover:text-emerald-800 transition flex items-center justify-between cursor-pointer"
                                >
                                  <span>Enviar Dia {day}</span>
                                  <MessageCircle className="w-3.5 h-3.5 text-emerald-600" />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* DESKTOP VIEW: Tabela SaaS limpa, sem bordas quadradas pesadas */}
          <div className="hidden md:block rounded-2xl border border-slate-200/90 bg-white overflow-visible">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold text-slate-500">
                    <th className="py-3 px-4">Participante</th>
                    <th className="py-3 px-3 text-center">Cotas</th>
                    <th className="py-3 px-3 text-center">Aportes</th>
                    <th className="py-3 px-3 text-right">Total Investido</th>
                    <th className="py-3 px-3 text-center">Último Mês</th>
                    <th className="py-3 px-3 text-center">Comprovante</th>
                    <th className="py-3 px-4 text-right">Status &amp; Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {report.map((m) => {
                    const isPaid = m.isPaidInSelectedMonth;
                    const pendingMonths = calculatePendingMonths({
                      ...m,
                      paymentStatus: m.poolPaymentStatusValue,
                      lastPaidMonth: m.poolLastPaidMonth
                    });
                    const memberName = formatFirstAndLastName(m.displayName || m.name || m.email);
                    const rawDisplayName = m.displayName || m.name || m.email || 'Participante';
                    const whatsappUrl = getWhatsAppCobrarUrl(
                      m.phone,
                      rawDisplayName,
                      m.quotas > 0 ? m.quotas : 1,
                      pixConfig.defaultAmount || 20.00,
                      pixConfig.pixKey || '11953292570',
                      pendingMonths
                    );
                    const lastMonthDisplay = showAllTime
                      ? (m.lastPayment?.month || '—')
                      : (isPaid ? monthKey : (m.lastPayment?.month || '—'));
                    const isUpdating = isUpdatingStatus === m.id;
                    const isMenuOpen = openChargeMenu === m.id;

                    return (
                      <tr key={m.id} className="hover:bg-slate-50/80 transition-colors">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-3">
                            <div
                              className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                                isPaid
                                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80'
                                  : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80'
                              }`}
                            >
                              {getInitials(memberName)}
                            </div>
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 truncate">{memberName}</div>
                              {m.phone && (
                                <div className="text-xs text-slate-400 font-mono tabular-nums">
                                  {formatPhoneDisplay(m.phone)}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>

                        <td className="py-3 px-3 text-center text-xs font-medium text-slate-700 tabular-nums whitespace-nowrap">
                          {m.quotas} {m.quotas > 1 ? 'cotas' : 'cota'}
                        </td>

                        <td className="py-3 px-3 text-center text-xs font-medium text-slate-600 tabular-nums whitespace-nowrap">
                          {m.paymentsCount}x
                        </td>

                        <td className="py-3 px-3 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          <span className={isPaid ? 'text-emerald-700' : 'text-slate-900'}>
                            R$ {(m.totalInvested || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                          </span>
                        </td>

                        <td className="py-3 px-3 text-center text-xs text-slate-600 font-mono tabular-nums whitespace-nowrap">
                          {lastMonthDisplay}
                        </td>

                        <td className="py-3 px-3 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {m.receiptForMonth && (
                              <button
                                type="button"
                                onClick={() => setSelectedReceipt(m.receiptForMonth)}
                                className="h-8 px-2.5 rounded-lg text-xs font-medium text-indigo-700 bg-indigo-50/70 hover:bg-indigo-100 border border-indigo-200/70 transition cursor-pointer inline-flex items-center gap-1"
                                title={`Visualizar comprovante referente a ${lastMonthDisplay}`}
                              >
                                <Receipt className="w-3.5 h-3.5" />
                                <span>PIX</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openMemberDetails(m, isPaid)}
                              className="h-8 px-2.5 rounded-lg text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 transition cursor-pointer inline-flex items-center gap-1"
                              title="Ver histórico de alterações e rastreabilidade"
                            >
                              <Eye className="w-3.5 h-3.5 text-slate-500" />
                              <span>Detalhes</span>
                            </button>
                          </div>
                        </td>

                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-2">
                            {can('members_toggle_payment') && (
                              <div className="flex items-center gap-1">
                                {days.map(d => {
                                  const chargeHistory = isPrincipalLotofacilPool
                                    ? (m.charge_history?.[monthKey] || {})
                                    : (m.poolChargeHistory?.[activePoolId]?.[monthKey] || {});
                                  const isSent = chargeHistory[`d${d}`] === true;
                                  const activeDay = isPaid || isSent;
                                  return (
                                    <span
                                      key={d}
                                      title={isPaid ? 'Pago' : isSent ? `Cobrança enviada dia ${d}` : `Pendente dia ${d}`}
                                      className={`w-6 h-6 rounded-md flex items-center justify-center text-[10px] font-mono font-semibold tabular-nums border ${
                                        activeDay
                                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                          : 'bg-slate-50 text-slate-500 border-slate-200'
                                      }`}
                                    >
                                      {d}
                                    </span>
                                  );
                                })}
                              </div>
                            )}

                            {can('members_toggle_payment') ? (
                              <button
                                type="button"
                                onClick={() => togglePaymentStatus(m, monthKey)}
                                disabled={isUpdating}
                                title={`Clique para marcar ${monthKey} como ${isPaid ? 'Pendente' : 'Pago'}`}
                                className={`h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50 ${
                                  isPaid
                                    ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                    : 'bg-rose-600 text-white hover:bg-rose-700 shadow-2xs'
                                }`}
                              >
                                {isPaid ? <Check className="w-3.5 h-3.5" /> : <Clock className="w-3.5 h-3.5" />}
                                <span>{isUpdating ? 'Salvando...' : isPaid ? 'Pago' : 'Pendente'}</span>
                              </button>
                            ) : (
                              <span
                                className={`h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 border ${
                                  isPaid
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                                }`}
                              >
                                {isPaid ? <Check className="w-3.5 h-3.5" /> : <Clock className="w-3.5 h-3.5" />}
                                <span>{isPaid ? 'Pago' : 'Pendente'}</span>
                              </span>
                            )}

                            {!isPaid && can('members_send_reminder') && (
                              <div className="relative">
                                <button
                                  type="button"
                                  data-charge-menu-trigger
                                  onClick={() => setOpenChargeMenu(isMenuOpen ? null : m.id)}
                                  className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition shadow-2xs inline-flex items-center gap-1.5 cursor-pointer"
                                  title="Opções de cobrança"
                                >
                                  <MessageCircle className="w-3.5 h-3.5" />
                                  <span>Cobrar</span>
                                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isMenuOpen ? 'rotate-180' : ''}`} />
                                </button>
                                {isMenuOpen && (
                                  <div
                                    data-charge-menu-content
                                    className="absolute right-0 bottom-full mb-2 w-40 bg-white rounded-xl shadow-xl border border-slate-200 z-50 overflow-hidden text-left"
                                  >
                                    <div className="px-3 py-2 bg-slate-50 text-[11px] font-semibold text-slate-500 border-b border-slate-100">
                                      Registrar cobrança:
                                    </div>
                                    <div className="py-1">
                                      {days.map(day => (
                                        <button
                                          key={day}
                                          type="button"
                                          onClick={() => registerChargeDay(m, day, whatsappUrl)}
                                          className="w-full text-left px-3 py-2 text-xs font-medium text-slate-700 hover:bg-emerald-50 hover:text-emerald-800 transition flex items-center justify-between cursor-pointer"
                                        >
                                          <span>Enviar Dia {day}</span>
                                          <MessageCircle className="w-3.5 h-3.5 text-emerald-600" />
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
