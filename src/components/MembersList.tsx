import { useState, useEffect, useMemo } from 'react';
import { collection, getDocs, getDoc, setDoc, doc, updateDoc, deleteDoc, addDoc, serverTimestamp, onSnapshot, query, where } from 'firebase/firestore';
import { auth, db, isQuotaError } from '../lib/firebase';
import { useToast } from './NotificationManager';
import { formatFirstAndLastName, getWhatsAppCobrarUrl, formatPhoneDisplay, normalizeBrazilianPhoneDigits, calculatePendingMonths, isMemberActiveInMonth } from '../lib/formatters';
import { useNavigate, useLocation, Navigate } from 'react-router-dom';
import { usePool } from '../lib/PoolContext';
import { useResponsiveLayout } from '../lib/formatters';
import { usePermissions } from '../lib/PermissionsContext';
import { Contacts } from '@capacitor-community/contacts';
import { useData } from '../lib/DataContext';
import { UserSearch } from 'lucide-react';
import ReceiptsList from './ReceiptsList';
import PaymentThankYouWhatsAppModal, { PaymentThankYouPayload } from './PaymentThankYouWhatsAppModal';

// Helpers de persistência local para contornar problemas de limite de cota do Firestore
const getLocalMembers = (): any[] => {
  try {
    const saved = localStorage.getItem('bolao_local_members');
    return saved ? JSON.parse(saved) : [];
  } catch {
    return [];
  }
};

const saveLocalMember = (newMember: any) => {
  try {
    const current = getLocalMembers();
    if (!current.some(m => m.id === newMember.id || (newMember.phone && m.phone === newMember.phone))) {
      current.push(newMember);
      localStorage.setItem('bolao_local_members', JSON.stringify(current));
    }
  } catch (err) {
    console.error('Failed to save local member:', err);
  }
};

const getRejectedJoinIds = (): string[] => {
  try {
    const saved = localStorage.getItem('bolao_rejected_join_ids');
    const parsed = saved ? JSON.parse(saved) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const persistRejectedJoinIds = (ids: string[]) => {
  try {
    localStorage.setItem('bolao_rejected_join_ids', JSON.stringify(Array.from(new Set(ids))));
  } catch {}
};

export default function MembersList() {
  const { setIsQuotaExceeded, activePool, selectedModality } = usePool();
  const activeLotteryType: 'lotofacil' | 'megasena' = activePool?.lotteryType || selectedModality || 'lotofacil';
  const activePoolId: string = activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool = activeLotteryType === 'lotofacil' && (
    activePoolId === 'default_lotofacil_pool' ||
    Boolean(activePool?.name?.toLowerCase().includes('principal'))
  );
  const { isMobile, compactTableClass } = useResponsiveLayout();
  const { can, isAdmin, isCounselor } = usePermissions();
  const isAdminOrCounselor = isAdmin || isCounselor;
  if (!can('members_view')) {
    return <Navigate to="/" replace />;
  }
  const canCreateMember = can('members_create');
  const canEditMember = can('members_edit');
  const canDeleteMember = can('members_delete');
  const canTogglePayment = can('members_toggle_payment');
  const canSendReminder = isAdminOrCounselor && can('members_send_reminder');

  const navigate = useNavigate();
  const location = useLocation();
  const { members: syncMembers, payments } = useData();
  const [localMembers, setLocalMembersState] = useState<any[]>(getLocalMembers());
  const [rejectedIds, setRejectedIds] = useState<string[]>(getRejectedJoinIds);
  
  const members = useMemo(() => {
    const combined = [...syncMembers];
    localMembers.forEach(loc => {
      const alreadyExists = combined.some(c => c.id === loc.id || (loc.phone && c.phone === loc.phone));
      if (!alreadyExists) {
        combined.push(loc);
      }
    });
    return combined.filter(m => !rejectedIds.includes(m.id) && m.rejected !== true && m.status !== 'recusado');
  }, [syncMembers, localMembers, rejectedIds]);

  const fetchMembers = () => {
    setLocalMembersState(getLocalMembers());
    setRejectedIds(getRejectedJoinIds());
    window.dispatchEvent(new Event('bolao-members-updated'));
  };

  const [confirmation, setConfirmation] = useState<{ action: () => void, message: string } | null>(null);
  const [latePaymentModal, setLatePaymentModal] = useState<{
    member: any;
    currentMonthStr: string;
    prevMonthStr: string;
    prevMonthKey: string;
  } | null>(null);
  const [thankYouModalData, setThankYouModalData] = useState<PaymentThankYouPayload | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [memberFilterTab, setMemberFilterTab] = useState<'all' | 'pending' | 'approved' | 'unpaid' | 'receipts' | 'inactive'>('all');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [filterMonth, setFilterMonth] = useState<number>(new Date().getMonth() + 1);
  const [filterYear, setFilterYear] = useState<number>(new Date().getFullYear());
  const monthKey = `${String(filterMonth).padStart(2, '0')}/${filterYear}`;
  const [modalCustomMonth, setModalCustomMonth] = useState<number>(new Date().getMonth() + 1);
  const [modalCustomYear, setModalCustomYear] = useState<number>(new Date().getFullYear());
  const [modalSelectedCustomMonths, setModalSelectedCustomMonths] = useState<string[]>([]);
  const [modalMultiSelect, setModalMultiSelect] = useState<boolean>(false);

  const getMemberPoolQuotas = (member: any): number => {
    const pq = member?.poolQuotas;
    if (pq && typeof pq === 'object' && pq[activePoolId] !== undefined) {
      return Math.max(0, Number(pq[activePoolId]) || 0);
    }
    // Preserva cotas legadas exclusivamente no bolão principal da Lotofácil
    if (isPrincipalLotofacilPool) {
      return Number(member?.quotas) > 0 ? Number(member.quotas) : 1;
    }
    return 0;
  };

  const poolPayments = useMemo(() => {
    return payments.filter(p => {
      if (p.poolId) {
        return p.poolId === activePoolId;
      }
      // Pagamentos legados sem poolId pertencem exclusivamente ao bolão principal da Lotofácil
      return isPrincipalLotofacilPool && (!p.lotteryType || p.lotteryType === 'lotofacil');
    });
  }, [payments, activePoolId, isPrincipalLotofacilPool]);

  const isMemberPaidInMonth = (member: any, targetMonthKey: string) => {
    const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';
    const paidInPoolRecords = poolPayments.some(p =>
      (p.userId === member.id || p.userId === member.uid || (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean)) &&
      p.month === targetMonthKey
    );
    if (paidInPoolRecords) return true;

    const poolPayState = member?.poolPaymentStatus?.[activePoolId];
    if (poolPayState && poolPayState.paymentStatus === 'Pago' && poolPayState.lastPaidMonth === targetMonthKey) {
      return true;
    }

    // Fallback legado apenas para o bolão principal da Lotofácil
    if (isPrincipalLotofacilPool) {
      return member.paymentStatus === 'Pago' && (!member.lastPaidMonth || member.lastPaidMonth === targetMonthKey);
    }
    return false;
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

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tab = params.get('tab');
    if (tab === 'receipts' && isAdminOrCounselor) {
      setMemberFilterTab('receipts');
    }
  }, [location.search, isAdminOrCounselor]);

  // Campos do formulário de novo membro
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newQuotas, setNewQuotas] = useState<number>(1);
  const [newRole, setNewRole] = useState<'participant' | 'counselor'>('participant');
  const [newNotes, setNewNotes] = useState('');
  const [newPaymentStatus, setNewPaymentStatus] = useState<'Pago' | 'Pendente'>('Pendente');

  // Estado para modal completo de edição
  const [editingMember, setEditingMember] = useState<any | null>(null);
  const [editName, setEditName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editQuotas, setEditQuotas] = useState<number>(1);
  const [editRole, setEditRole] = useState<'participant' | 'counselor'>('participant');
  const [editNotes, setEditNotes] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const { addToast } = useToast();

  const handlePickContact = async () => {
    try {
      const result: any = await Contacts.pickContact({ projection: { name: true, phones: true } });
      const contact = result.contact;
      if (contact) {
        if (contact.name?.display) setNewDisplayName(contact.name.display);
        if (contact.phones && contact.phones.length > 0) {
          setNewPhone(contact.phones[0].number || '');
        }
      }
    } catch (error) {
      console.error('Error picking contact:', error);
      addToast('Não foi possível acessar a agenda.', 'error');
    }
  };

  const handleOpenEdit = (member: any) => {
    setEditingMember(member);
    setEditName(member.displayName || '');
    setEditPhone(member.phone || '');
    setEditQuotas(getMemberPoolQuotas(member));
    setEditRole(member.role === 'counselor' ? 'counselor' : 'participant');
    setEditNotes(member.notes || '');
  };

  const handleCloseEdit = () => {
    setEditingMember(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editName.trim()) {
      addToast('O nome do participante é obrigatório.', 'error');
      return;
    }

    setIsSavingEdit(true);
    const normalizedPhone = editPhone.trim() ? normalizeBrazilianPhoneDigits(editPhone) : '';
    const quotasVal = Math.max(0, Number(editQuotas) || 0);
    const nextPoolQuotas = { ...(editingMember.poolQuotas || {}), [activePoolId]: quotasVal };

    if (normalizedPhone) {
      const isDuplicate = members.some(m => m.id !== editingMember.id && normalizeBrazilianPhoneDigits(m.phone || '') === normalizedPhone);
      if (isDuplicate) {
        addToast('Este número de celular já está cadastrado para outro participante!', 'error');
        setIsSavingEdit(false);
        return;
      }
    }

    if (editingMember.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === editingMember.id) {
            return {
              ...m,
              displayName: editName.trim(),
              phone: normalizedPhone,
              ...(isPrincipalLotofacilPool ? { quotas: Math.max(1, quotasVal) } : {}),
              poolQuotas: nextPoolQuotas,
              role: editRole,
              notes: editNotes.trim() || null
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Cadastro local de "${editName.trim()}" atualizado!`, 'success');
        setEditingMember(null);
        fetchMembers();
      } catch (err) {
        addToast('Erro ao atualizar cadastro local.', 'error');
      } finally {
        setIsSavingEdit(false);
      }
      return;
    }

    try {
      const colName = editingMember.collectionName || 'members';
      await updateDoc(doc(db, colName, editingMember.id), {
        displayName: editName.trim(),
        phone: normalizedPhone,
        ...(isPrincipalLotofacilPool ? { quotas: Math.max(1, quotasVal) } : {}),
        [`poolQuotas.${activePoolId}`]: quotasVal,
        role: editRole,
        notes: editNotes.trim() || null,
      });

      addToast(`Cadastro de "${editName.trim()}" atualizado neste bolão!`, 'success');
      setEditingMember(null);
      fetchMembers();
    } catch (error) {
      console.error('Error updating member:', error);
      if (isQuotaError(error)) {
        setIsQuotaExceeded(true);
        const local = getLocalMembers();
        const existing = local.find(m => m.id === editingMember.id);
        if (!existing) {
          saveLocalMember({
            ...editingMember,
            displayName: editName.trim(),
            phone: normalizedPhone,
            ...(isPrincipalLotofacilPool ? { quotas: Math.max(1, quotasVal) } : {}),
            poolQuotas: nextPoolQuotas,
            role: editRole,
            notes: editNotes.trim() || null
          });
        } else {
          const updated = local.map(m => {
            if (m.id === editingMember.id) {
              return {
                ...m,
                displayName: editName.trim(),
                phone: normalizedPhone,
                ...(isPrincipalLotofacilPool ? { quotas: Math.max(1, quotasVal) } : {}),
                poolQuotas: nextPoolQuotas,
                role: editRole,
                notes: editNotes.trim() || null
              };
            }
            return m;
          });
          localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        }
        addToast('Cadastro atualizado localmente devido ao limite de cota do servidor.', 'success');
        setEditingMember(null);
        fetchMembers();
      } else {
        addToast('Erro ao atualizar dados do membro.', 'error');
      }
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleQuickChangeQuotas = async (member: any, delta: number) => {
    const current = getMemberPoolQuotas(member);
    const minVal = isPrincipalLotofacilPool ? 1 : 0;
    const nextVal = Math.max(minVal, current + delta);
    if (nextVal === current) return;
    const nextPoolQuotas = { ...(member.poolQuotas || {}), [activePoolId]: nextVal };

    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return {
              ...m,
              ...(isPrincipalLotofacilPool ? { quotas: nextVal } : {}),
              poolQuotas: nextPoolQuotas
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`${formatFirstAndLastName(member.displayName || 'Participante')} agora possui ${nextVal} cota(s) neste bolão.`, 'info');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao atualizar cotas locais.', 'error');
      }
      return;
    }

    try {
      const colName = member.collectionName || 'members';
      await updateDoc(doc(db, colName, member.id), {
        ...(isPrincipalLotofacilPool ? { quotas: nextVal } : {}),
        [`poolQuotas.${activePoolId}`]: nextVal
      });
      addToast(`${formatFirstAndLastName(member.displayName || 'Participante')} agora possui ${nextVal} cota(s) neste bolão.`, 'info');
      fetchMembers();
    } catch (err) {
      console.error(err);
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return {
              ...m,
              ...(isPrincipalLotofacilPool ? { quotas: nextVal } : {}),
              poolQuotas: nextPoolQuotas
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`${formatFirstAndLastName(member.displayName || 'Participante')} atualizado localmente para ${nextVal} cota(s).`, 'info');
        fetchMembers();
      } else {
        addToast('Erro ao atualizar cotas.', 'error');
      }
    }
  };

  const executePaymentStatusChange = async (member: any, newStatus: 'Pago' | 'Pendente', targetMonth?: 'current' | 'previous', monthRefStr?: string, prevMonthKey?: string) => {
    const isLatePreviousMonth = targetMonth === 'previous';
    const rawQuotas = getMemberPoolQuotas(member);
    const quotas = rawQuotas > 0 ? rawQuotas : 1;
    const targetMonthKey = monthRefStr || monthKey;
    const memberId = member.id || member.uid;
    const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';

    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id || (m.phone && member.phone && m.phone === member.phone)) {
            return {
              ...m,
              paymentStatus: newStatus,
              lastPaidMonth: newStatus === 'Pago' ? targetMonthKey : ''
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(newStatus === 'Pago' ? 'Pagamento registrado!' : 'Pagamento desfeito (marcado como Pendente).', 'info');
        fetchMembers();
        if (newStatus === 'Pago') {
          setThankYouModalData({
            member,
            confirmedMonth: targetMonthKey,
            quotas,
            amount: quotas * 20.0
          });
        }
      } catch (err) {
        addToast('Erro ao atualizar pagamento local.', 'error');
      }
      return;
    }

    try {
      const [curM, curY] = (member.lastPaidMonth || '').split('/').map(Number);
      const [newM, newY] = targetMonthKey.split('/').map(Number);
      const curVal = (curY || 0) * 12 + (curM || 0);
      const newVal = (newY || 0) * 12 + (newM || 0);
      const nextLastPaid = (!member.lastPaidMonth || newVal >= curVal) ? targetMonthKey : member.lastPaidMonth;

      const updatePayload: any = {
        [`poolPaymentStatus.${activePoolId}`]: {
          paymentStatus: newStatus,
          lastPaidMonth: newStatus === 'Pago' ? nextLastPaid : '',
          updatedAt: new Date().toISOString()
        }
      };
      // Preserva campos raiz legados apenas no bolão principal da Lotofácil
      if (isPrincipalLotofacilPool) {
        updatePayload.paymentStatus = newStatus;
        if (newStatus === 'Pago') {
          updatePayload.lastPaidMonth = nextLastPaid;
          updatePayload.lastHomologatedAt = serverTimestamp();
        } else {
          updatePayload.lastPaidMonth = '';
        }
      }

      const primaryCol = member.collectionName || (member.uid ? 'users' : 'members');
      const secondaryCol = primaryCol === 'users' ? 'members' : 'users';

      if (memberId) {
        await setDoc(doc(db, primaryCol, memberId), updatePayload, { merge: true }).catch(() => {});
        await setDoc(doc(db, secondaryCol, memberId), updatePayload, { merge: true }).catch(() => {});
      }
      if (member.uid && member.uid !== memberId) {
        await setDoc(doc(db, primaryCol, member.uid), updatePayload, { merge: true }).catch(() => {});
        await setDoc(doc(db, secondaryCol, member.uid), updatePayload, { merge: true }).catch(() => {});
      }

      if (newStatus === 'Pago') {
        await addDoc(collection(db, 'payments'), {
          userId: member.uid || member.id,
          memberName: member.displayName || member.name || 'Participante',
          phone: member.phone || '',
          poolId: activePoolId,
          lotteryType: activeLotteryType,
          quotas,
          amount: quotas * 20.0,
          month: targetMonthKey,
          isLatePayment: isLatePreviousMonth,
          createdAt: serverTimestamp(),
          homologatedBy: auth.currentUser?.email || 'Administrador'
        }).catch(() => {});

        if (isLatePreviousMonth && prevMonthKey) {
          try {
            const snapRef = doc(db, 'monthly_snapshots', prevMonthKey);
            const snapDoc = await getDoc(snapRef);
            const memberEntry = {
              id: member.id,
              displayName: member.displayName || member.name || 'Participante',
              phone: member.phone || '',
              quotas,
              paymentStatus: 'Pago',
              paidInArrearsAt: new Date().toISOString(),
              monthRef: targetMonthKey
            };
            if (snapDoc.exists()) {
              const existingMembers: any[] = snapDoc.data().members || [];
              const idx = existingMembers.findIndex((em: any) => em.id === member.id);
              const updatedSnapshot = [...existingMembers];
              if (idx !== -1) {
                updatedSnapshot[idx] = { ...updatedSnapshot[idx], paymentStatus: 'Pago', paidInArrearsAt: new Date().toISOString() };
              } else {
                updatedSnapshot.push(memberEntry);
              }
              updatedSnapshot.sort((a, b) => (a.displayName || '').localeCompare(b.displayName || '', 'pt-BR', { sensitivity: 'base' }));
              await setDoc(snapRef, { members: updatedSnapshot, updatedAt: serverTimestamp() }, { merge: true });
            } else {
              await setDoc(snapRef, { members: [memberEntry], updatedAt: serverTimestamp() });
            }
          } catch {}
        }
      } else {
        // DESFAZER PAGAMENTO: Deletar somente registros deste bolão/mês
        const isMatchingPayment = (p: any) =>
          (p.userId === member.id || p.userId === member.uid || (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean)) &&
          p.month === targetMonthKey;

        const matchingPayments = poolPayments.filter(isMatchingPayment);
        if (matchingPayments.length > 0) {
          await Promise.all(
            matchingPayments.map(p => deleteDoc(doc(db, 'payments', p.id)).catch(() => {}))
          );
        }

        try {
          const qPay = query(collection(db, 'payments'), where('month', '==', targetMonthKey));
          const pSnap = await getDocs(qPay);
          const toDelete = pSnap.docs.filter(d => {
            const data = d.data() as any;
            const samePool = data.poolId
              ? data.poolId === activePoolId
              : (isPrincipalLotofacilPool && (!data.lotteryType || data.lotteryType === 'lotofacil'));
            if (!samePool) return false;
            const sameUser = (data.userId && (data.userId === member.id || data.userId === member.uid));
            const pPhone = data.phone ? normalizeBrazilianPhoneDigits(data.phone) : '';
            const samePhone = (memberPhoneClean && pPhone && memberPhoneClean === pPhone);
            return sameUser || samePhone;
          });
          if (toDelete.length > 0) {
            await Promise.all(toDelete.map(d => deleteDoc(doc(db, 'payments', d.id)).catch(() => {})));
          }
        } catch {}
      }

      // Sincronizar cache local
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id || (member.uid && m.id === member.uid) || (m.phone && member.phone && m.phone === member.phone)) {
            return {
              ...m,
              paymentStatus: newStatus,
              lastPaidMonth: newStatus === 'Pago' ? targetMonthKey : ''
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
      } catch {}

      addToast(
        newStatus === 'Pago'
          ? (isLatePreviousMonth ? `Pagamento atrasado salvo no mês anterior (${targetMonthKey})!` : `Pagamento de ${targetMonthKey} registrado!`)
          : `Pagamento de ${targetMonthKey} desfeito (marcado como Pendente).`,
        newStatus === 'Pago' ? 'success' : 'info'
      );
      fetchMembers();

      if (newStatus === 'Pago') {
        setThankYouModalData({
          member,
          confirmedMonth: targetMonthKey,
          quotas,
          amount: quotas * 20.0
        });
      }
    } catch (err) {
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id || (member.uid && m.id === member.uid) || (m.phone && member.phone && m.phone === member.phone)) {
            return { ...m, paymentStatus: newStatus, lastPaidMonth: newStatus === 'Pago' ? targetMonthKey : '' };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Status alterado localmente para "${newStatus}".`, 'info');
        fetchMembers();
      } else {
        console.error('Erro ao atualizar status de pagamento:', err);
        addToast('Erro ao atualizar status de pagamento.', 'error');
      }
    }
  };

  const togglePaymentStatus = async (member: any) => {
    const isPaidInSelectedMonth = isMemberPaidInMonth(member, monthKey);
    const newStatus = isPaidInSelectedMonth ? 'Pendente' : 'Pago';
    if (newStatus === 'Pago') {
      const currentMonthStr = monthKey;
      const [mNum, yNum] = monthKey.split('/').map(Number);
      const prevDate = new Date(yNum, mNum - 2, 1);
      const prevMonthStr = `${String(prevDate.getMonth() + 1).padStart(2, '0')}/${prevDate.getFullYear()}`;
      const prevMonthKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
      setModalCustomMonth(mNum);
      setModalCustomYear(yNum);
      setModalSelectedCustomMonths([currentMonthStr]);
      setModalMultiSelect(false);
      setLatePaymentModal({
        member,
        currentMonthStr,
        prevMonthStr,
        prevMonthKey
      });
      return;
    }
    await executePaymentStatusChange(member, 'Pendente', 'current', monthKey);
  };

  const executePaymentForMultipleMonths = async (member: any, monthsToPay: string[]) => {
    const rawQuotas = getMemberPoolQuotas(member);
    const quotas = rawQuotas > 0 ? rawQuotas : 1;
    const memberId = member.id || member.uid;
    const primaryCol = member.collectionName || (member.uid ? 'users' : 'members');
    const secondaryCol = primaryCol === 'users' ? 'members' : 'users';
    const memberPhoneClean = member.phone ? normalizeBrazilianPhoneDigits(member.phone) : '';

    try {
      const sortedMonths = Array.from(new Set(monthsToPay)).sort((a, b) => {
        const [ma, ya] = a.split('/').map(Number);
        const [mb, yb] = b.split('/').map(Number);
        return (ya * 12 + ma) - (yb * 12 + mb);
      });
      if (sortedMonths.length === 0) return;

      const lastMonth = sortedMonths[sortedMonths.length - 1];
      const [curM, curY] = (member.lastPaidMonth || '').split('/').map(Number);
      const [newM, newY] = lastMonth.split('/').map(Number);
      const curVal = (curY || 0) * 12 + (curM || 0);
      const newVal = (newY || 0) * 12 + (newM || 0);
      const nextLastPaid = (!member.lastPaidMonth || newVal >= curVal) ? lastMonth : member.lastPaidMonth;

      const updatePayload: any = {
        [`poolPaymentStatus.${activePoolId}`]: {
          paymentStatus: 'Pago',
          lastPaidMonth: nextLastPaid,
          updatedAt: new Date().toISOString()
        }
      };
      if (isPrincipalLotofacilPool) {
        updatePayload.paymentStatus = 'Pago';
        updatePayload.lastPaidMonth = nextLastPaid;
        updatePayload.lastHomologatedAt = serverTimestamp();
      }

      if (memberId) {
        await setDoc(doc(db, primaryCol, memberId), updatePayload, { merge: true }).catch(() => {});
        await setDoc(doc(db, secondaryCol, memberId), updatePayload, { merge: true }).catch(() => {});
      }
      if (member.uid && member.uid !== memberId) {
        await setDoc(doc(db, primaryCol, member.uid), updatePayload, { merge: true }).catch(() => {});
        await setDoc(doc(db, secondaryCol, member.uid), updatePayload, { merge: true }).catch(() => {});
      }

      for (const m of sortedMonths) {
        const alreadyExists = poolPayments.some(p =>
          (p.userId === member.id || p.userId === member.uid || (memberPhoneClean && p.phone && normalizeBrazilianPhoneDigits(p.phone) === memberPhoneClean)) &&
          p.month === m
        );
        if (!alreadyExists) {
          await addDoc(collection(db, 'payments'), {
            userId: member.uid || member.id,
            memberName: member.displayName || member.name || 'Participante',
            phone: member.phone || '',
            poolId: activePoolId,
            lotteryType: activeLotteryType,
            quotas,
            amount: quotas * 20.0,
            month: m,
            createdAt: serverTimestamp(),
            homologatedBy: auth.currentUser?.email || 'Administrador'
          }).catch(() => {});
        }
      }

      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id || (member.uid && m.id === member.uid) || (m.phone && member.phone && m.phone === member.phone)) {
            return {
              ...m,
              paymentStatus: 'Pago',
              lastPaidMonth: nextLastPaid
            };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
      } catch {}

      addToast(`Quitação de ${sortedMonths.length} mês(es) (${sortedMonths.join(', ')}) registrada com sucesso!`, 'success');
      fetchMembers();

      setThankYouModalData({
        member,
        confirmedMonth: sortedMonths.join(', '),
        quotas,
        amount: quotas * 20.0 * sortedMonths.length
      });
    } catch (err) {
      console.error('Erro ao quitar múltiplos meses:', err);
      addToast('Erro ao registrar pagamentos.', 'error');
    }
  };

  const sendWhatsApp = (member: any) => {
    const name = formatFirstAndLastName(member.displayName || 'Participante');
    const quotas = Number(member.quotas) || 1;
    const pendingMonths = calculatePendingMonths(member);
    const url = getWhatsAppCobrarUrl(member.phone, name, quotas, 20.00, '11953292570', pendingMonths);
    try {
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (!win) {
        window.location.href = url;
      }
    } catch {
      window.location.href = url;
    }
  };

  const toggleApproval = async (member: any) => {
    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return { ...m, approved: !m.approved };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(member.approved ? 'Aprovação removida do membro local.' : 'Membro local aprovado com sucesso!', 'info');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao aprovar membro local.', 'error');
      }
      return;
    }

    try {
      if (!can('members_edit')) {
        addToast('Apenas administradores ou conselheiros autorizados podem aprovar acessos.', 'error');
        return;
      }
      const colName = member.collectionName || 'members';
      const nextApproved = !member.approved;
      await updateDoc(doc(db, colName, member.id), { approved: nextApproved });
      addToast(nextApproved ? 'Membro aprovado com sucesso!' : 'Aprovação removida.', 'info');
      fetchMembers();
    } catch (err) {
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return { ...m, approved: !m.approved };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast('Status de aprovação alterado localmente devido ao limite de cota do servidor.', 'info');
        fetchMembers();
      }
    }
  };

  const handleApproveQuotaRequest = async (member: any) => {
    const newQuotasAmount = member.quotaRequest.requestedQuotas;

    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return { ...m, quotas: newQuotasAmount, quotaRequest: null };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Alteração de cotas de "${member.displayName}" aprovada localmente!`, 'success');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao aprovar alteração de cotas local.', 'error');
      }
      return;
    }

    try {
      if (!isAdmin) {
        addToast('Apenas administradores podem aprovar solicitações de cota.', 'error');
        return;
      }
      const colName = member.collectionName || 'members';
      await updateDoc(doc(db, colName, member.id), {
        quotas: newQuotasAmount,
        quotaRequest: null
      });
      addToast(`Alteração de cotas de "${member.displayName}" para ${newQuotasAmount} cotas aprovada!`, 'success');
      fetchMembers();
    } catch (err) {
      addToast('Erro ao aprovar solicitação de cotas.', 'error');
    }
  };

  const handleRejectQuotaRequest = async (member: any) => {
    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m => {
          if (m.id === member.id) {
            return { ...m, quotaRequest: null };
          }
          return m;
        });
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Solicitação de alteração de cotas recusada localmente.`, 'info');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao recusar alteração local.', 'error');
      }
      return;
    }

    try {
      const colName = member.collectionName || 'members';
      await updateDoc(doc(db, colName, member.id), {
        quotaRequest: null
      });
      addToast(`Solicitação de alteração de cotas de "${member.displayName}" recusada.`, 'info');
      fetchMembers();
    } catch (err) {
      addToast('Erro ao recusar solicitação de cotas.', 'error');
    }
  };

  const rejectJoinRequest = async (member: any) => {
    if (!isAdmin) {
      addToast('Apenas administradores podem recusar solicitações.', 'error');
      return;
    }

    const reqPhone = normalizeBrazilianPhoneDigits(member.phone || '');
    const idsToReject = [member.id, member.userDocId, member.memberDocId].filter(Boolean).map(String);

    // Remove imediatamente da lista local e persiste o bloqueio para sobreviver a recarregamentos
    const nextRejectedIds = Array.from(new Set([...getRejectedJoinIds(), ...idsToReject]));
    setRejectedIds(nextRejectedIds);
    persistRejectedJoinIds(nextRejectedIds);

    try {
      const local = getLocalMembers();
      const filteredLocal = local.filter(
        m => !idsToReject.includes(String(m.id)) && !(reqPhone && normalizeBrazilianPhoneDigits(m.phone || '') === reqPhone)
      );
      localStorage.setItem('bolao_local_members', JSON.stringify(filteredLocal));

      const cachedMembers = localStorage.getItem('bolao_cache_members');
      if (cachedMembers) {
        const parsedCache = JSON.parse(cachedMembers);
        if (Array.isArray(parsedCache)) {
          const filteredCache = parsedCache.filter((m: any) => !idsToReject.includes(String(m.id)));
          localStorage.setItem('bolao_cache_members', JSON.stringify(filteredCache));
        }
      }
    } catch {}

    window.dispatchEvent(new Event('bolao-members-updated'));

    if (member.isLocalOnly) {
      addToast(`Solicitação de "${member.displayName || 'Participante'}" recusada e excluída!`, 'success');
      fetchMembers();
      return;
    }

    const primaryCol = member.collectionName || 'users';
    const altCol = primaryCol === 'users' ? 'members' : 'users';

    try {
      await deleteDoc(doc(db, primaryCol, member.id));
      if (member.userDocId && member.userDocId !== member.id) {
        await deleteDoc(doc(db, 'users', member.userDocId)).catch(() => {});
      }
      if (member.memberDocId && member.memberDocId !== member.id) {
        await deleteDoc(doc(db, 'members', member.memberDocId)).catch(() => {});
      }
      await deleteDoc(doc(db, altCol, member.id)).catch(() => {});
      addToast(`Solicitação de "${member.displayName || 'Participante'}" recusada e removida com sucesso!`, 'success');
      fetchMembers();
    } catch (err) {
      // Fallback caso deleteDoc falhe: marca explicitamente como recusado no Firestore
      try {
        await updateDoc(doc(db, primaryCol, member.id), {
          approved: false,
          rejected: true,
          active: false,
          status: 'recusado',
          archived: true,
          rejectedAt: serverTimestamp()
        });
        addToast(`Solicitação de "${member.displayName || 'Participante'}" recusada com sucesso!`, 'success');
        fetchMembers();
      } catch (fallbackErr) {
        console.error('Erro ao recusar solicitação:', err, fallbackErr);
        const revertedIds = getRejectedJoinIds().filter(id => !idsToReject.includes(id));
        persistRejectedJoinIds(revertedIds);
        setRejectedIds(revertedIds);
        window.dispatchEvent(new Event('bolao-members-updated'));
        addToast('Erro ao salvar recusa da solicitação.', 'error');
      }
    }
  };

  const deleteMember = async (member: any) => {
    if (!isAdmin) {
      addToast('Apenas administradores podem desativar membros.', 'error');
      return;
    }

    const now = new Date();
    const currentMonthStr = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m =>
          m.id === member.id
            ? { ...m, active: false, status: 'inativo', archived: true, removedMonth: currentMonthStr }
            : m
        );
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Membro "${member.displayName || member.name}" desativado do mês atual e futuros. O histórico antigo permanece preservado!`, 'info');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao desativar membro local.', 'error');
      }
      return;
    }

    try {
      const colName = member.collectionName || 'members';
      await updateDoc(doc(db, colName, member.id), {
        active: false,
        status: 'inativo',
        archived: true,
        removedMonth: currentMonthStr,
        removedAt: serverTimestamp()
      });
      addToast(`Membro "${member.displayName || member.name}" desativado do mês atual e futuros. O histórico dos meses passados foi mantido!`, 'success');
      fetchMembers();
    } catch (err) {
      if (isQuotaError(err)) {
        setIsQuotaExceeded(true);
        const local = getLocalMembers();
        const updated = local.map(m =>
          m.id === member.id
            ? { ...m, active: false, status: 'inativo', archived: true, removedMonth: currentMonthStr }
            : m
        );
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Membro "${member.displayName || member.name}" desativado localmente. Histórico mantido!`, 'info');
        fetchMembers();
      } else {
        addToast('Erro ao desativar membro.', 'error');
      }
    }
  };

  const reactivateMember = async (member: any) => {
    if (!isAdmin) {
      addToast('Apenas administradores podem reativar membros.', 'error');
      return;
    }

    if (member.isLocalOnly) {
      try {
        const local = getLocalMembers();
        const updated = local.map(m =>
          m.id === member.id
            ? { ...m, active: true, status: 'ativo', archived: false, removedMonth: null }
            : m
        );
        localStorage.setItem('bolao_local_members', JSON.stringify(updated));
        addToast(`Membro "${member.displayName || member.name}" reativado para o grupo!`, 'success');
        fetchMembers();
      } catch (err) {
        addToast('Erro ao reativar membro local.', 'error');
      }
      return;
    }

    try {
      const colName = member.collectionName || 'members';
      await updateDoc(doc(db, colName, member.id), {
        active: true,
        status: 'ativo',
        archived: false,
        removedMonth: null,
        removedAt: null
      });
      addToast(`Membro "${member.displayName || member.name}" reativado para as listas do grupo!`, 'success');
      fetchMembers();
    } catch (err) {
      addToast('Erro ao reativar membro.', 'error');
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDisplayName.trim()) {
      addToast('O nome do participante é obrigatório.', 'error');
      return;
    }

    setIsSubmitting(true);
    const normalizedPhone = newPhone.trim() ? normalizeBrazilianPhoneDigits(newPhone) : '';
    const quotasVal = Math.max(1, Number(newQuotas) || 1);

    const localMemberData = {
      id: 'local_' + Date.now(),
      displayName: newDisplayName.trim(),
      phone: normalizedPhone,
      quotas: quotasVal,
      role: newRole,
      notes: newNotes.trim() || null,
      paymentStatus: newPaymentStatus,
      createdAt: new Date().toISOString(),
      approved: true,
      collectionName: 'members',
      isLocalOnly: true
    };

    if (normalizedPhone) {
      const isDuplicate = members.some(m => normalizeBrazilianPhoneDigits(m.phone || '') === normalizedPhone);
      if (isDuplicate) {
        addToast('Este número de celular já está cadastrado para outro participante!', 'error');
        setIsSubmitting(false);
        return;
      }
    }

    try {
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 3000));
      await Promise.race([
        addDoc(collection(db, 'members'), {
          displayName: newDisplayName.trim(),
          phone: normalizedPhone,
          quotas: quotasVal,
          role: newRole,
          notes: newNotes.trim() || null,
          paymentStatus: newPaymentStatus,
          createdAt: serverTimestamp(),
          approved: true
        }),
        timeoutPromise
      ]);

      addToast(`Participante cadastrado como ${newRole === 'counselor' ? 'Conselheiro' : 'Membro'} com ${quotasVal} cota(s)!`, 'success');
    } catch (error: any) {
      const isTimeout = error?.message === 'Timeout';
      if (!isTimeout) {
        console.error('Failed to add member to Firebase:', error);
      } else {
        console.warn('Network timeout adding member to Firebase, saving locally.');
      }
      if (isQuotaError(error)) {
        setIsQuotaExceeded(true);
      }
      saveLocalMember(localMemberData);
      addToast(isTimeout ? 'Participante cadastrado localmente (Modo Offline).' : `Salvo localmente: ${error}`, isTimeout ? 'success' : 'error');
    } finally {
      setNewDisplayName('');
      setNewPhone('');
      setNewQuotas(1);
      setNewRole('participant');
      setNewNotes('');
      setNewPaymentStatus('Pendente');
      setShowAddForm(false);
      setIsSubmitting(false);
      fetchMembers();
    }
  };

  const [openChargeMenu, setOpenChargeMenu] = useState<string | null>(null);

  // Efeito para fechar menu ao clicar fora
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

  // Ordenação alfabética crescente (A-Z) para a lista telefônica / membros
  const sortedMembers = useMemo(() => {
    return [...members].sort((a, b) => {
      const nameA = (a.displayName || a.name || '').trim();
      const nameB = (b.displayName || b.name || '').trim();
      return nameA.localeCompare(nameB, 'pt-BR', { sensitivity: 'base' });
    });
  }, [members]);

  // Membros aprovados e ativos no mês vigente
  const now = new Date();
  const currentMonthStr = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

  const approvedMembers = useMemo(() => {
    return sortedMembers.filter(
      m =>
        m.approved !== false &&
        m.rejected !== true &&
        m.status !== 'recusado' &&
        isMemberActiveInMonth(m, currentMonthStr)
    );
  }, [sortedMembers, currentMonthStr]);

  const inactiveMembers = useMemo(() => {
    return sortedMembers.filter(
      m =>
        m.approved !== false &&
        m.rejected !== true &&
        m.status !== 'recusado' &&
        !isMemberActiveInMonth(m, currentMonthStr)
    );
  }, [sortedMembers, currentMonthStr]);

  const pendingJoinRequests = useMemo(() => {
    return sortedMembers.filter(
      m =>
        m.approved === false &&
        m.rejected !== true &&
        m.active !== false &&
        m.archived !== true &&
        m.status !== 'inativo' &&
        m.status !== 'recusado'
    );
  }, [sortedMembers]);

  const pendingQuotaRequests = useMemo(() => {
    return sortedMembers.filter(
      m =>
        m.approved !== false &&
        m.rejected !== true &&
        m.status !== 'recusado' &&
        isMemberActiveInMonth(m, currentMonthStr) &&
        m.quotaRequest &&
        m.quotaRequest.status === 'Pendente'
    );
  }, [sortedMembers, currentMonthStr]);

  const displayedMembers = useMemo(() => {
    if (memberFilterTab === 'pending') {
      return [];
    }
    if (memberFilterTab === 'approved') {
      return approvedMembers;
    }
    if (memberFilterTab === 'unpaid') {
      return approvedMembers.filter(m => !isMemberPaidInMonth(m, monthKey));
    }
    if (memberFilterTab === 'inactive') {
      return inactiveMembers;
    }
    return approvedMembers;
  }, [memberFilterTab, approvedMembers, inactiveMembers, payments, monthKey]);

  const totalMembers = approvedMembers.length;
  const totalQuotas = approvedMembers.reduce((sum, m) => sum + (Number(m.quotas) || 1), 0);
  const paidMembers = approvedMembers.filter(m => isMemberPaidInMonth(m, monthKey));
  const paidQuotas = paidMembers.reduce((sum, m) => sum + (Number(m.quotas) || 1), 0);

  return (
    <div className="bg-white p-3 sm:p-4 space-y-4 sm:space-y-6 rounded-2xl border border-gray-150 shadow-xs">
      <PaymentThankYouWhatsAppModal
        data={thankYouModalData}
        payments={payments}
        onClose={() => setThankYouModalData(null)}
      />

      {confirmation && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white p-5 rounded-lg shadow-xl max-w-sm w-full">
            <h3 className="font-semibold text-gray-800 text-base mb-2">Confirmação</h3>
            <p className="text-gray-600 text-sm mb-4">{confirmation.message}</p>
            <div className="flex gap-2 justify-end">
              <button 
                onClick={() => setConfirmation(null)} 
                className="px-3 py-1.5 rounded text-sm text-gray-700 bg-gray-100 hover:bg-gray-200 transition"
              >
                Cancelar
              </button>
              <button 
                onClick={() => {
                  confirmation.action();
                  setConfirmation(null);
                }} 
                className="px-4 py-1.5 rounded text-sm text-white bg-red-600 hover:bg-red-700 transition"
              >
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}

      {latePaymentModal && (() => {
        const m = latePaymentModal;
        const currentMonthStr = m.currentMonthStr;
        const prevMonthStr = m.prevMonthStr;
        const rawQuotas = getMemberPoolQuotas(m.member);
        const quotas = rawQuotas > 0 ? rawQuotas : 1;
        const unitAmount = 20.0;
        const monthlyAmount = quotas * unitAmount;

        // Meses anteriores no histórico (até 12 meses atrás)
        const getPreviousMonths = (selectedMonthKey: string, lookback = 12): string[] => {
          const [mNum, yNum] = selectedMonthKey.split('/').map(Number);
          const result: string[] = [];
          let curM = mNum;
          let curY = yNum;
          for (let i = 0; i < lookback; i++) {
            curM--;
            if (curM < 1) {
              curM = 12;
              curY--;
            }
            result.push(`${String(curM).padStart(2, '0')}/${curY}`);
          }
          return result;
        };

        const recentPastMonths = getPreviousMonths(currentMonthStr, 12);
        // Filtra quais desses meses anteriores estão pendentes (não quitados)
        const unpaidPastMonths = recentPastMonths.filter(pm => !isMemberPaidInMonth(m.member, pm));
        const allPreviousPending = unpaidPastMonths.length > 0 ? unpaidPastMonths : [prevMonthStr];
        const allPreviousPendingSorted = [...allPreviousPending].sort((a, b) => {
          const [ma, ya] = a.split('/').map(Number);
          const [mb, yb] = b.split('/').map(Number);
          return (ya * 12 + ma) - (yb * 12 + mb);
        });

        const allMonthsToPay = Array.from(new Set([...allPreviousPendingSorted, currentMonthStr])).sort((a, b) => {
          const [ma, ya] = a.split('/').map(Number);
          const [mb, yb] = b.split('/').map(Number);
          return (ya * 12 + ma) - (yb * 12 + mb);
        });

        const customSelectedMonthKey = `${String(modalCustomMonth).padStart(2, '0')}/${modalCustomYear}`;
        const isCustomMonthPaid = isMemberPaidInMonth(m.member, customSelectedMonthKey);

        const MONTH_ITEMS = [
          { num: 1, short: 'Jan', full: 'Janeiro' },
          { num: 2, short: 'Fev', full: 'Fevereiro' },
          { num: 3, short: 'Mar', full: 'Março' },
          { num: 4, short: 'Abr', full: 'Abril' },
          { num: 5, short: 'Mai', full: 'Maio' },
          { num: 6, short: 'Jun', full: 'Junho' },
          { num: 7, short: 'Jul', full: 'Julho' },
          { num: 8, short: 'Ago', full: 'Agosto' },
          { num: 9, short: 'Set', full: 'Setembro' },
          { num: 10, short: 'Out', full: 'Outubro' },
          { num: 11, short: 'Nov', full: 'Novembro' },
          { num: 12, short: 'Dez', full: 'Dezembro' }
        ];

        const toggleMultiMonth = (mKey: string) => {
          if (modalSelectedCustomMonths.includes(mKey)) {
            setModalSelectedCustomMonths(modalSelectedCustomMonths.filter(item => item !== mKey));
          } else {
            setModalSelectedCustomMonths([...modalSelectedCustomMonths, mKey]);
          }
        };

        const totalMultiAmount = modalSelectedCustomMonths.length * monthlyAmount;

        return (
          <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-in fade-in duration-150">
            <div className="bg-white rounded-3xl max-w-lg w-full p-4 sm:p-6 shadow-2xl border border-amber-200 space-y-4 max-h-[92vh] overflow-y-auto">
              {/* Cabeçalho */}
              <div className="flex items-start justify-between gap-3 border-b border-gray-100 pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-10 h-10 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-xl shrink-0">
                    ⏰
                  </div>
                  <div>
                    <h4 className="font-black text-gray-900 text-sm sm:text-base">
                      Confirmar Pagamento
                    </h4>
                    <p className="text-[11px] text-amber-800 font-bold">
                      {m.member.displayName || 'Sem Nome'} • {quotas} {quotas === 1 ? 'cota' : 'cotas'} (R$ {monthlyAmount.toFixed(2).replace('.', ',')}/mês)
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setLatePaymentModal(null)}
                  className="text-gray-400 hover:text-gray-700 font-bold text-lg p-1 cursor-pointer"
                  title="Fechar"
                >
                  ✕
                </button>
              </div>

              {/* Status do Participante */}
              <div className="bg-amber-50/90 border border-amber-200/90 rounded-2xl p-3 text-xs text-amber-950 space-y-1">
                <p className="font-bold flex items-center gap-1.5">
                  <span className="text-red-600">●</span>
                  <span>Status em {currentMonthStr}: <span className="underline text-red-700 font-black">Pendente</span></span>
                </p>
                {allPreviousPendingSorted.length > 0 && (
                  <p className="text-[11px] text-amber-800">
                    Detectados <strong>{allPreviousPendingSorted.length} mês(es) anterior(es)</strong> pendente(s): <strong>{allPreviousPendingSorted.join(', ')}</strong>.
                  </p>
                )}
                <p className="text-[11px] text-amber-700">
                  Escolha como deseja registrar a quitação:
                </p>
              </div>

              {/* Ações Rápidas */}
              <div className="space-y-2">
                <div className="text-[11px] font-black text-gray-500 uppercase tracking-wider px-1">
                  ⚡ Ações Rápidas:
                </div>

                {/* 1. Mês Atual Selecionado */}
                <button
                  type="button"
                  onClick={async () => {
                    setLatePaymentModal(null);
                    await executePaymentStatusChange(m.member, 'Pago', 'current', m.currentMonthStr, m.prevMonthKey);
                  }}
                  className="w-full py-3 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs transition cursor-pointer shadow-xs flex items-center justify-between group"
                >
                  <span className="flex items-center gap-2.5 text-left">
                    <span className="text-sm bg-white/20 px-1.5 py-0.5 rounded">✓</span>
                    <div>
                      <div>Quitar Mês Atual ({currentMonthStr})</div>
                      <div className="text-[10px] text-emerald-100 font-normal">
                        Pagamento regular • R$ {monthlyAmount.toFixed(2).replace('.', ',')}
                      </div>
                    </div>
                  </span>
                  <span className="text-emerald-100 group-hover:translate-x-0.5 transition">➔</span>
                </button>

                {/* 2. Mês Anterior */}
                <button
                  type="button"
                  onClick={async () => {
                    setLatePaymentModal(null);
                    await executePaymentStatusChange(m.member, 'Pago', 'previous', m.prevMonthStr, m.prevMonthKey);
                  }}
                  className="w-full py-3 px-3.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-black text-xs transition cursor-pointer shadow-xs flex items-center justify-between group"
                >
                  <span className="flex items-center gap-2.5 text-left">
                    <span className="text-sm bg-white/20 px-1.5 py-0.5 rounded">📅</span>
                    <div>
                      <div>Quitar Mês Anterior ({prevMonthStr})</div>
                      <div className="text-[10px] text-amber-100 font-normal">
                        Pagamento atrasado • R$ {monthlyAmount.toFixed(2).replace('.', ',')}
                      </div>
                    </div>
                  </span>
                  <span className="text-amber-100 group-hover:translate-x-0.5 transition">➔</span>
                </button>

                {/* 3. Quitar Todos os Meses Anteriores */}
                <button
                  type="button"
                  onClick={async () => {
                    setLatePaymentModal(null);
                    await executePaymentForMultipleMonths(m.member, allPreviousPendingSorted);
                  }}
                  className="w-full py-3 px-3.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-black text-xs transition cursor-pointer shadow-xs flex items-center justify-between group"
                >
                  <span className="flex items-center gap-2.5 text-left">
                    <span className="text-sm bg-white/20 px-1.5 py-0.5 rounded">⚡</span>
                    <div>
                      <div>Quitar Todos os Meses Anteriores ({allPreviousPendingSorted.length} {allPreviousPendingSorted.length === 1 ? 'mês' : 'meses'})</div>
                      <div className="text-[10px] text-purple-200 font-normal">
                        Meses: {allPreviousPendingSorted.join(', ')} • Total: R$ {(allPreviousPendingSorted.length * monthlyAmount).toFixed(2).replace('.', ',')}
                      </div>
                    </div>
                  </span>
                  <span className="text-purple-200 group-hover:translate-x-0.5 transition">➔</span>
                </button>

                {/* 4. Quitar Todos os Meses Anteriores + Mês Atual */}
                <button
                  type="button"
                  onClick={async () => {
                    setLatePaymentModal(null);
                    await executePaymentForMultipleMonths(m.member, allMonthsToPay);
                  }}
                  className="w-full py-3 px-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black text-xs transition cursor-pointer shadow-xs flex items-center justify-between group"
                >
                  <span className="flex items-center gap-2.5 text-left">
                    <span className="text-sm bg-white/20 px-1.5 py-0.5 rounded">✨</span>
                    <div>
                      <div>Quitar Todos Anteriores + Mês Atual ({allMonthsToPay.length} meses)</div>
                      <div className="text-[10px] text-indigo-200 font-normal">
                        Meses: {allMonthsToPay.join(', ')} • Total: R$ {(allMonthsToPay.length * monthlyAmount).toFixed(2).replace('.', ',')}
                      </div>
                    </div>
                  </span>
                  <span className="text-indigo-200 group-hover:translate-x-0.5 transition">➔</span>
                </button>
              </div>

              {/* Seção 2: Escolher Qual Mês Quitar */}
              <div className="pt-3 border-t border-slate-200/80 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-black text-slate-800 flex items-center gap-1.5">
                    <span>🎯</span>
                    <span>Ou Escolher Qual Mês Quitar:</span>
                  </div>

                  {/* Alternar Seleção de Múltiplos Meses */}
                  <button
                    type="button"
                    onClick={() => {
                      const next = !modalMultiSelect;
                      setModalMultiSelect(next);
                      if (next && modalSelectedCustomMonths.length === 0) {
                        setModalSelectedCustomMonths([customSelectedMonthKey]);
                      }
                    }}
                    className={`text-[10px] font-bold px-2 py-1 rounded-lg border transition cursor-pointer ${
                      modalMultiSelect
                        ? 'bg-indigo-50 border-indigo-300 text-indigo-700'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {modalMultiSelect ? '☑️ Vários Meses Ativo' : '☐ Selecionar Vários'}
                  </button>
                </div>

                {/* Seletor de Ano */}
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-bold text-slate-500">Ano:</span>
                  <div className="flex items-center gap-1">
                    {[2024, 2025, 2026, 2027].map(y => (
                      <button
                        key={y}
                        type="button"
                        onClick={() => setModalCustomYear(y)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                          modalCustomYear === y
                            ? 'bg-slate-900 text-white shadow-2xs'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                      >
                        {y}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Grade de 12 Meses */}
                <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
                  {MONTH_ITEMS.map(item => {
                    const monthKeyToCheck = `${String(item.num).padStart(2, '0')}/${modalCustomYear}`;
                    const isPaidThis = isMemberPaidInMonth(m.member, monthKeyToCheck);
                    const isSelected = modalMultiSelect
                      ? modalSelectedCustomMonths.includes(monthKeyToCheck)
                      : modalCustomMonth === item.num;

                    return (
                      <button
                        key={item.num}
                        type="button"
                        onClick={() => {
                          if (modalMultiSelect) {
                            toggleMultiMonth(monthKeyToCheck);
                          } else {
                            setModalCustomMonth(item.num);
                          }
                        }}
                        className={`p-2 rounded-xl text-center text-xs font-bold transition cursor-pointer border relative flex flex-col items-center justify-center gap-0.5 ${
                          isSelected
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : isPaidThis
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                              : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        <span className="text-xs">{item.short}</span>
                        <span className={`text-[9px] font-medium leading-none ${
                          isSelected
                            ? 'text-emerald-100'
                            : isPaidThis
                              ? 'text-emerald-600 font-bold'
                              : 'text-slate-400'
                        }`}>
                          {isPaidThis ? '✓ Pago' : 'Pendente'}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Confirmação do Mês Personalizado */}
                {modalMultiSelect ? (
                  <div className="space-y-2 pt-1">
                    <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-200 text-xs flex items-center justify-between">
                      <div>
                        <span className="font-bold text-slate-700">Selecionados: </span>
                        <span className="text-slate-900 font-black">
                          {modalSelectedCustomMonths.length > 0 ? modalSelectedCustomMonths.join(', ') : 'Nenhum'}
                        </span>
                      </div>
                      <span className="font-bold text-emerald-700">
                        R$ {totalMultiAmount.toFixed(2).replace('.', ',')}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={modalSelectedCustomMonths.length === 0}
                      onClick={async () => {
                        setLatePaymentModal(null);
                        await executePaymentForMultipleMonths(m.member, modalSelectedCustomMonths);
                      }}
                      className="w-full py-2.5 px-4 bg-slate-900 hover:bg-black text-white rounded-xl text-xs font-black transition shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      Salvar Quitação de {modalSelectedCustomMonths.length} Mês(es) (R$ {totalMultiAmount.toFixed(2).replace('.', ',')})
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2 pt-1">
                    <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-200 text-xs flex items-center justify-between">
                      <div>
                        <span className="font-bold text-slate-700">Mês escolhido: </span>
                        <span className="text-slate-900 font-black">
                          {MONTH_ITEMS[modalCustomMonth - 1]?.full} / {modalCustomYear} ({customSelectedMonthKey})
                        </span>
                        <span className={`ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded ${
                          isCustomMonthPaid
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}>
                          {isCustomMonthPaid ? 'Já está pago' : 'Pendente'}
                        </span>
                      </div>
                      <span className="font-bold text-emerald-700">
                        R$ {monthlyAmount.toFixed(2).replace('.', ',')}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={async () => {
                        setLatePaymentModal(null);
                        await executePaymentStatusChange(m.member, 'Pago', 'current', customSelectedMonthKey);
                      }}
                      className="w-full py-2.5 px-4 bg-slate-900 hover:bg-black text-white rounded-xl text-xs font-black transition shadow-xs cursor-pointer flex items-center justify-center gap-2"
                    >
                      <span>✓</span>
                      <span>Salvar Pagamento em {customSelectedMonthKey}</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Botão Cancelar */}
              <button
                type="button"
                onClick={() => setLatePaymentModal(null)}
                className="w-full py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs transition cursor-pointer mt-1"
              >
                Cancelar
              </button>
            </div>
          </div>
        );
      })()}

      {/* Indicador do Bolão/Modalidade ativo para cotas e pagamentos */}
      <div className={`px-3 py-2 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 mb-2 ${
        activeLotteryType === 'megasena'
          ? 'bg-blue-50 border-blue-200 text-blue-900'
          : 'bg-emerald-50 border-emerald-200 text-emerald-900'
      }`}>
        <div className="flex items-center gap-2 font-bold">
          <span>{activeLotteryType === 'megasena' ? '🌟' : '☘️'}</span>
          <span>Cotas e pagamentos de: <strong>{activePool?.name || (activeLotteryType === 'megasena' ? 'Mega-Sena Principal' : 'Lotofácil Principal')}</strong></span>
        </div>
        <span className="text-[11px] font-medium opacity-80">
          Cadastro pessoal compartilhado • cotas e pagamentos independentes por bolão
        </span>
      </div>

      {/* Abas Rápidas de Filtragem */}
      <div className="flex flex-wrap border-b border-gray-200 bg-gray-100/90 p-1.5 gap-1.5 text-xs rounded-xl w-full">
        <button
          type="button"
          onClick={() => setMemberFilterTab('all')}
          className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold whitespace-nowrap ${
            memberFilterTab === 'all'
              ? 'bg-blue-700 text-white shadow-xs font-black'
              : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
          }`}
        >
          <span>👥</span>
          <span>Todos ({members.length})</span>
        </button>

        {isAdmin && (
          <button
            type="button"
            onClick={() => setMemberFilterTab('pending')}
            className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold relative whitespace-nowrap ${
              memberFilterTab === 'pending'
                ? 'bg-red-600 text-white shadow-xs font-black'
                : (pendingJoinRequests.length + pendingQuotaRequests.length > 0)
                  ? 'bg-red-100 text-red-800 hover:bg-red-200 border border-red-300 animate-pulse font-black'
                  : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span>📢</span>
            <span>Pedidos Pendentes ({pendingJoinRequests.length + pendingQuotaRequests.length})</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setMemberFilterTab('approved')}
          className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold whitespace-nowrap ${
            memberFilterTab === 'approved'
              ? 'bg-emerald-700 text-white shadow-xs font-black'
              : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
          }`}
        >
          <span>✅</span>
          <span>Ativos ({approvedMembers.length})</span>
        </button>

        {isAdmin && (
          <button
            type="button"
            onClick={() => setMemberFilterTab('unpaid')}
            className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold whitespace-nowrap ${
              memberFilterTab === 'unpaid'
                ? 'bg-amber-600 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span>💳</span>
            <span>Pagamento Pendente ({approvedMembers.filter(m => !isMemberPaidInMonth(m, monthKey)).length})</span>
          </button>
        )}
        {isAdmin && (
          <button
            type="button"
            onClick={() => setMemberFilterTab('receipts')}
            className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold whitespace-nowrap ${
              memberFilterTab === 'receipts'
                ? 'bg-purple-700 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span>📄</span>
            <span>Comprovantes</span>
          </button>
        )}
        {isAdmin && (
          <button
            type="button"
            onClick={() => setMemberFilterTab('inactive')}
            className={`flex-1 sm:flex-initial py-2 px-2.5 sm:px-3 rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer font-bold whitespace-nowrap ${
              memberFilterTab === 'inactive'
                ? 'bg-slate-700 text-white shadow-xs font-black'
                : 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/70'
            }`}
          >
            <span>🏚️</span>
            <span>Desativados / Histórico ({inactiveMembers.length})</span>
          </button>
        )}
      </div>

      {/* Estado Vazio quando na Aba de Pedidos Pendentes e tudo estiver aprovado */}
      {memberFilterTab === 'pending' && pendingJoinRequests.length === 0 && pendingQuotaRequests.length === 0 && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-6 text-center space-y-2 animate-in fade-in">
          <span className="text-3xl block">🎉</span>
          <h3 className="font-black text-emerald-950 text-sm sm:text-base">Tudo em dia! Nenhum pedido pendente</h3>
          <p className="text-xs text-emerald-700">Todas as solicitações de entrada e alterações de cotas foram aprovadas ou não há pedidos novos no momento.</p>
        </div>
      )}

      {/* SEÇÃO 1: Solicitações de Entrada Pendentes (Apenas Admin) */}
      {isAdmin && pendingJoinRequests.length > 0 && (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-4 space-y-3 animate-in fade-in">
          <div className="flex items-center gap-2 border-b border-red-100 pb-2">
            <span className="text-xl">📢</span>
            <div>
              <h3 className="font-black text-red-950 text-sm">Novas Solicitações de Entrada ({pendingJoinRequests.length})</h3>
              <p className="text-[10px] text-red-700">Novos participantes que tentaram logar pelo celular e aguardam aprovação</p>
            </div>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {pendingJoinRequests.map((req) => (
              <div key={req.id} className="bg-white p-3 rounded-xl border border-red-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shadow-2xs">
                <div>
                  <h4 className="font-black text-gray-900 text-xs">{req.displayName || 'Sem Nome'}</h4>
                  <p className="text-[10px] text-gray-500 font-medium">{formatPhoneDisplay(req.phone || '')}</p>
                </div>
                <div className="flex gap-1.5 flex-wrap">
                  {req.phone && (
                    <a
                      href={`https://wa.me/55${normalizeBrazilianPhoneDigits(req.phone)}?text=${encodeURIComponent(`Olá ${req.displayName || ''}, vi sua solicitação de entrada no Bolão Amigos!`)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2 py-1.5 text-[10px] font-bold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition"
                    >
                      📲 WhatsApp
                    </a>
                  )}
                  <button
                    onClick={() => toggleApproval(req)}
                    className="px-2.5 py-1.5 text-[10px] font-black text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-2xs transition cursor-pointer"
                  >
                    ✓ Aprovar
                  </button>
                  <button
                    onClick={() => {
                      setConfirmation({
                        action: () => rejectJoinRequest(req),
                        message: `Tem certeza que deseja recusar e excluir a solicitação de ${req.displayName}?`
                      });
                    }}
                    className="px-2.5 py-1.5 text-[10px] font-black text-gray-700 bg-gray-100 hover:bg-red-100 hover:text-red-700 rounded-lg transition cursor-pointer"
                  >
                    Recusar
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SEÇÃO 2: Solicitações de Alteração de Cotas (Apenas Admin) */}
      {isAdmin && pendingQuotaRequests.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-3 animate-in fade-in">
          <div className="flex items-center gap-2 border-b border-amber-200/50 pb-2">
            <span className="text-xl">🎟️</span>
            <div>
              <h3 className="font-black text-amber-950 text-sm">Solicitações de Alteração de Cotas ({pendingQuotaRequests.length})</h3>
              <p className="text-[10px] text-amber-800">Participantes solicitando aumento ou diminuição de suas cotas</p>
            </div>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {pendingQuotaRequests.map((m) => (
              <div key={m.id} className="bg-white p-3 rounded-xl border border-amber-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shadow-2xs">
                <div>
                  <h4 className="font-black text-gray-900 text-xs">{m.displayName}</h4>
                  <div className="flex items-center gap-1.5 mt-1">
                    <span className="text-[10px] text-gray-500 line-through">{m.quotas} cota(s)</span>
                    <span className="text-xs">➔</span>
                    <span className="text-[11px] font-black text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                      {m.quotaRequest.requestedQuotas} cota(s) solicitado
                    </span>
                  </div>
                </div>
                <div className="flex gap-1.5 flex-wrap">
                  {m.phone && (
                    <a
                      href={`https://wa.me/55${normalizeBrazilianPhoneDigits(m.phone)}?text=${encodeURIComponent(`Olá ${m.displayName || ''}, vi seu pedido de alteração para ${m.quotaRequest.requestedQuotas} cota(s) no Bolão!`)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2 py-1.5 text-[10px] font-bold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition"
                    >
                      📲 WhatsApp
                    </a>
                  )}
                  <button
                    onClick={() => handleApproveQuotaRequest(m)}
                    className="px-2.5 py-1.5 text-[10px] font-black text-white bg-amber-600 hover:bg-amber-700 rounded-lg shadow-2xs transition cursor-pointer"
                  >
                    ✓ Aprovar
                  </button>
                  <button
                    onClick={() => handleRejectQuotaRequest(m)}
                    className="px-2.5 py-1.5 text-[10px] font-black text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg transition cursor-pointer"
                  >
                    Recusar
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Seletor de Mês e Ano com Setas de Navegação */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-2xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
            📅 Período de Referência:
          </span>
          <span className="text-xs font-bold bg-emerald-50 text-emerald-800 px-2.5 py-1 rounded-lg border border-emerald-200">
            {monthKey}
          </span>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={handlePrevMonth}
            className="h-8 w-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-black flex items-center justify-center transition border border-slate-200/80 cursor-pointer active:scale-95 text-xs shadow-2xs"
            title="Mês anterior (retroceder)"
          >
            ◀
          </button>

          <select
            value={filterMonth}
            onChange={(e) => setFilterMonth(Number(e.target.value))}
            className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-emerald-600 cursor-pointer"
          >
            {[
              { value: 1, label: 'Janeiro' },
              { value: 2, label: 'Fevereiro' },
              { value: 3, label: 'Março' },
              { value: 4, label: 'Abril' },
              { value: 5, label: 'Maio' },
              { value: 6, label: 'Junho' },
              { value: 7, label: 'Julho' },
              { value: 8, label: 'Agosto' },
              { value: 9, label: 'Setembro' },
              { value: 10, label: 'Outubro' },
              { value: 11, label: 'Novembro' },
              { value: 12, label: 'Dezembro' }
            ].map(m => (
              <option key={m.value} value={m.value}>{m.label}</option>
            ))}
          </select>

          <select
            value={filterYear}
            onChange={(e) => setFilterYear(Number(e.target.value))}
            className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-emerald-600 cursor-pointer"
          >
            {[2024, 2025, 2026, 2027].map(y => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleNextMonth}
            className="h-8 w-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-black flex items-center justify-center transition border border-slate-200/80 cursor-pointer active:scale-95 text-xs shadow-2xs"
            title="Próximo mês (avançar)"
          >
            ▶
          </button>
        </div>
      </div>

      {/* Header com Resumo e Ações */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
        <div>
          <h2 className="font-bold text-lg text-gray-800">👥 Lista de Contatos do Bolão</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600 mt-1">
            <span className="bg-emerald-50 text-emerald-800 font-bold px-2 py-0.5 rounded-full border border-emerald-200">
              {totalMembers} participantes ativos
            </span>
            <span className="bg-amber-50 text-amber-900 font-bold px-2 py-0.5 rounded-full border border-amber-200">
              {totalQuotas} cotas ativas
            </span>
            {isAdmin && (
              <span className="bg-blue-50 text-blue-800 font-bold px-2 py-0.5 rounded-full border border-blue-200">
                {paidQuotas} pagas (R$ {(paidQuotas * 20).toFixed(2).replace('.', ',')})
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          {canCreateMember && (
            <button
              onClick={() => setShowAddForm(!showAddForm)}
              className="w-full sm:w-auto justify-center px-3.5 py-2 text-xs font-black rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white transition flex items-center gap-1 shadow-sm cursor-pointer"
            >
              {showAddForm ? '✕ Cancelar' : '+ Cadastrar Novo Contato'}
            </button>
          )}
        </div>
      </div>

      {/* Formulário Completo de Cadastro de Membro */}
      {showAddForm && (
        <form onSubmit={handleAddMember} className="bg-gradient-to-br from-gray-50 to-emerald-50/20 p-4 rounded-xl border border-emerald-200 mb-4 transition-all space-y-3 animate-in slide-in-from-top-2 duration-200">
          <div className="flex flex-wrap justify-between items-center gap-2 border-b pb-2 border-emerald-100">
            <h3 className="font-bold text-sm text-emerald-950">📋 Cadastro de Novo Contato no Bolão</h3>
            <div className="flex items-center gap-2 flex-wrap">
              <button 
                type="button"
                onClick={handlePickContact}
                className="flex items-center gap-1 text-[10px] text-blue-600 hover:text-blue-800 font-bold cursor-pointer bg-blue-50 px-2 py-1 rounded-md border border-blue-200"
              >
                <UserSearch size={12} /> Buscar na Agenda
              </button>
              <span className="text-[10px] text-emerald-700 font-medium">Chave PIX: <strong>11953292570</strong></span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Nome Completo *</label>
              <input
                type="text"
                placeholder="Ex: João Silva Santos"
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
                className="border border-gray-300 bg-white p-2 rounded-lg text-xs w-full focus:outline-emerald-600 font-semibold"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">WhatsApp / Telefone *</label>
              <div className="flex">
                <span className="inline-flex items-center px-2 bg-gray-100 border border-r-0 border-gray-300 rounded-l-lg text-xs font-semibold text-gray-700">
                  🇧🇷 +55
                </span>
                <input
                  type="tel"
                  placeholder="ex: 11 99999-8888"
                  value={newPhone}
                  onChange={(e) => setNewPhone(e.target.value)}
                  className="border border-gray-300 bg-white p-2 rounded-r-lg text-xs w-full focus:outline-emerald-600"
                  required
                />
              </div>
            </div>

            <div className="bg-amber-50 p-2.5 rounded-lg border border-amber-300">
              <div className="flex justify-between items-center mb-1">
                <label className="text-xs font-bold text-amber-950">Quantidade de Cotas *</label>
                <span className="text-[10px] font-black text-amber-800">
                  R$ {(newQuotas * 20).toFixed(2).replace('.', ',')} / mês
                </span>
              </div>
              <input
                type="number"
                min="1"
                max="50"
                value={newQuotas}
                onChange={(e) => setNewQuotas(Math.max(1, Number(e.target.value)))}
                className="border border-amber-300 bg-white p-1.5 rounded-lg text-xs font-black text-amber-950 w-full focus:outline-amber-600"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Função no Grupo *</label>
              <select
                value={newRole}
                onChange={(e: any) => setNewRole(e.target.value)}
                className="border border-gray-300 bg-white p-2 rounded-lg text-xs w-full focus:outline-emerald-600 font-semibold"
              >
                <option value="participant">👥 Membro</option>
                <option value="counselor">🛡️ Conselheiro</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Status de Pagamento Inicial</label>
              <select
                value={newPaymentStatus}
                onChange={(e: any) => setNewPaymentStatus(e.target.value)}
                className="border border-gray-300 bg-white p-2 rounded-lg text-xs w-full focus:outline-emerald-600 font-semibold"
              >
                <option value="Pendente">⚠️ Pendente</option>
                <option value="Pago">✓ Pago (Em Dia)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Observações (Opcional)</label>
              <input
                type="text"
                placeholder="Ex: Paga todo dia 10..."
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
                className="border border-gray-300 bg-white p-2 rounded-lg text-xs w-full focus:outline-emerald-600"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-emerald-100">
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="px-3 py-1.5 text-xs text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-100 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-1.5 text-xs bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-lg shadow-sm disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? 'Cadastrando...' : `Cadastrar Participante (${newQuotas} cota${newQuotas > 1 ? 's' : ''})`}
            </button>
          </div>
        </form>
      )}

      {memberFilterTab === 'receipts' ? (
        <div className="w-full">
          <ReceiptsList onMemberUpdated={fetchMembers} />
        </div>
      ) : (
        <div className="space-y-3 md:space-y-0">
          {displayedMembers.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-slate-50/70 py-10 px-4 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-700">Nenhum participante encontrado</p>
              <p className="text-xs text-slate-500">
                {memberFilterTab === 'pending'
                  ? 'Nenhum participante na listagem regular (veja os quadros de pedidos pendentes acima).'
                  : memberFilterTab === 'unpaid'
                    ? 'Nenhum participante com pagamento pendente.'
                    : 'Nenhum contato encontrado nesta categoria.'}
              </p>
            </div>
          ) : (
            <>
              {/* MOBILE VIEW: Cards Modernos */}
              <div className="md:hidden space-y-3">
                {displayedMembers.map((member) => {
                  const quotas = getMemberPoolQuotas(member);
                  const isPaid = isMemberPaidInMonth(member, monthKey);
                  const monthlyValue = quotas * 20.00;
                  const memberName = member.displayName || 'Sem Nome';
                  const initials = memberName.split(' ').map((n: string) => n[0]).slice(0, 2).join('').toUpperCase();

                  return (
                    <div
                      key={member.id}
                      onDoubleClick={() => canEditMember && handleOpenEdit(member)}
                      className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs space-y-3.5 transition hover:shadow-md"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-10 h-10 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                            isPaid
                              ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80'
                              : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80'
                          }`}>
                            {initials || '👥'}
                          </div>
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 text-sm truncate flex items-center gap-1.5">
                              {memberName}
                              {member.isLocalOnly && (
                                <span className="text-[9px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full uppercase">
                                  Dispositivo
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                              {formatPhoneDisplay(member.phone || '')}
                            </div>
                          </div>
                        </div>

                        <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          member.role === 'counselor'
                            ? 'bg-purple-50 text-purple-700 border border-purple-200/80'
                            : 'bg-blue-50 text-blue-700 border border-blue-200/80'
                        }`}>
                          <span>{member.role === 'counselor' ? '🛡️' : '👥'}</span>
                          <span>{member.role === 'counselor' ? 'Conselheiro' : 'Membro'}</span>
                        </span>
                      </div>

                      {/* Cotas e Valor */}
                      <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="text-slate-500 font-medium">Cotas:</span>
                          {canTogglePayment ? (
                            <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg p-0.5">
                              <button
                                onClick={() => handleQuickChangeQuotas(member, -1)}
                                className="w-6 h-6 bg-white hover:bg-slate-100 text-slate-700 rounded-md flex items-center justify-center font-bold text-xs shadow-2xs cursor-pointer"
                              >
                                -
                              </button>
                              <span className="font-bold text-slate-900 px-1.5 tabular-nums">
                                {quotas} {quotas === 1 ? 'cota' : 'cotas'}
                              </span>
                              <button
                                onClick={() => handleQuickChangeQuotas(member, 1)}
                                className="w-6 h-6 bg-white hover:bg-slate-100 text-slate-700 rounded-md flex items-center justify-center font-bold text-xs shadow-2xs cursor-pointer"
                              >
                                +
                              </button>
                            </div>
                          ) : (
                            <span className="font-bold text-slate-800 tabular-nums">
                              {quotas} {quotas === 1 ? 'cota' : 'cotas'}
                            </span>
                          )}
                        </div>

                        {isAdmin && (
                          <div className="text-right">
                            <span className="text-slate-400 text-[10px] block uppercase font-medium">Mensalidade</span>
                            <span className="font-bold text-slate-900 tabular-nums">
                              R$ {monthlyValue.toFixed(2).replace('.', ',')}
                            </span>
                          </div>
                        )}
                      </div>

                      {isAdmin && (
                        <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                if (canTogglePayment) togglePaymentStatus(member);
                              }}
                              disabled={!canTogglePayment}
                              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
                                isPaid
                                  ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                  : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200'
                              }`}
                            >
                              <span>{isPaid ? '✓' : '⏳'}</span>
                              <span>{isPaid ? 'Pago' : 'Pendente'}</span>
                            </button>

                            <span className={`px-2 py-1 rounded-lg text-[10px] font-bold uppercase ${
                              member.approved ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                            }`}>
                              {member.approved ? 'Ativo' : 'Pendente'}
                            </span>
                          </div>

                          <div className="flex items-center gap-1">
                            {canEditMember && (
                              <button
                                onClick={() => handleOpenEdit(member)}
                                className="h-8 px-2.5 rounded-lg bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-medium border border-slate-200 transition"
                              >
                                ✏️ Editar
                              </button>
                            )}
                            {canSendReminder && (
                              <div className="relative">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenChargeMenu(openChargeMenu === member.id ? null : member.id);
                                  }}
                                  className={`h-8 px-2.5 rounded-lg text-xs font-bold transition flex items-center gap-1 shadow-xs border ${
                                    openChargeMenu === member.id
                                      ? 'bg-emerald-600 text-white border-emerald-500'
                                      : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                  }`}
                                >
                                  <span>💬</span> Cobrar {openChargeMenu === member.id ? '▲' : '▼'}
                                </button>
                                {openChargeMenu === member.id && (
                                  <div className="absolute right-0 bottom-full mb-1 w-44 bg-white rounded-xl shadow-xl border border-indigo-100 z-[100] overflow-hidden">
                                    <div className="p-2 bg-indigo-50 text-[10px] font-black text-indigo-900 uppercase text-center border-b border-indigo-100">Lembrar Pagamento:</div>
                                    {['02', '07', '12'].map(day => (
                                      <button
                                        key={day}
                                        type="button"
                                        onClick={async (e) => {
                                          e.stopPropagation();
                                          setOpenChargeMenu(null);
                                          sendWhatsApp(member);
                                          try {
                                            const colName = member.collectionName || 'members';
                                            await updateDoc(doc(db, colName, member.id), {
                                              [`charge_history.${monthKey}.d${day}`]: true
                                            });
                                            addToast(`Cobrança do dia ${day} (${monthKey}) enviada!`, 'success');
                                          } catch (err) {
                                            console.error('Erro ao registrar cobrança:', err);
                                          }
                                        }}
                                        className="w-full text-left px-3.5 py-2.5 text-xs font-bold text-gray-700 hover:bg-emerald-50 hover:text-emerald-800 transition flex items-center justify-between cursor-pointer"
                                      >
                                        <span>📅 Dia {day}</span>
                                        <span className="text-[10px] text-emerald-600">Enviar</span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* DESKTOP VIEW: Tabela SaaS Limpa e Moderna */}
              <div className="hidden md:block rounded-2xl border border-slate-200/90 bg-white overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                        <th className="py-3 px-4">Participante</th>
                        <th className="py-3 px-3 text-center">Função</th>
                        <th className="py-3 px-3 text-center">Cotas</th>
                        {isAdmin && (
                          <>
                            <th className="py-3 px-3 text-center">Valor Mensal</th>
                            <th className="py-3 px-3 text-center">Pagamento</th>
                            <th className="py-3 px-3 text-center">Status</th>
                            <th className="py-3 px-4 text-right">Ações</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {displayedMembers.map((member) => {
                        const quotas = getMemberPoolQuotas(member);
                        const isPaid = isMemberPaidInMonth(member, monthKey);
                        const monthlyValue = quotas * 20.00;
                        const memberName = member.displayName || 'Sem Nome';
                        const initials = memberName.split(' ').map((n: string) => n[0]).slice(0, 2).join('').toUpperCase();

                        return (
                          <tr
                            key={member.id}
                            onDoubleClick={() => canEditMember && handleOpenEdit(member)}
                            className="hover:bg-slate-50/85 transition-colors cursor-pointer select-none"
                            title={canEditMember ? "Dica: Clique 2 vezes para editar este cadastro" : undefined}
                          >
                            <td className="py-3.5 px-4">
                              <div className="flex items-center gap-3">
                                <div className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                                  isPaid
                                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80'
                                    : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80'
                                }`}>
                                  {initials || '👥'}
                                </div>
                                <div className="min-w-0">
                                  <div className="font-semibold text-slate-900 truncate flex items-center gap-1.5">
                                    {memberName}
                                    {member.isLocalOnly && (
                                      <span className="text-[9px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full uppercase">
                                        Dispositivo
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-xs text-slate-400 font-mono tabular-nums mt-0.5">
                                    {formatPhoneDisplay(member.phone || '')}
                                  </div>
                                </div>
                              </div>
                            </td>

                            <td className="py-3.5 px-3 text-center whitespace-nowrap">
                              <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                                member.role === 'counselor'
                                  ? 'bg-purple-50 text-purple-700 border border-purple-200/80'
                                  : 'bg-blue-50 text-blue-700 border border-blue-200/80'
                              }`}>
                                <span>{member.role === 'counselor' ? '🛡️' : '👥'}</span>
                                <span>{member.role === 'counselor' ? 'Conselheiro' : 'Membro'}</span>
                              </span>
                            </td>

                            <td className="py-3.5 px-3 text-center whitespace-nowrap">
                              {canTogglePayment ? (
                                <div className="inline-flex items-center justify-center gap-1 bg-slate-50 border border-slate-200 rounded-lg p-0.5">
                                  <button
                                    onClick={(e) => { e.stopPropagation(); handleQuickChangeQuotas(member, -1); }}
                                    className="w-6 h-6 bg-white hover:bg-slate-100 text-slate-700 rounded-md flex items-center justify-center font-bold text-xs shadow-2xs cursor-pointer"
                                  >
                                    -
                                  </button>
                                  <span className="font-bold text-slate-900 px-1.5 tabular-nums">
                                    {quotas} {quotas === 1 ? 'cota' : 'cotas'}
                                  </span>
                                  <button
                                    onClick={(e) => { e.stopPropagation(); handleQuickChangeQuotas(member, 1); }}
                                    className="w-6 h-6 bg-white hover:bg-slate-100 text-slate-700 rounded-md flex items-center justify-center font-bold text-xs shadow-2xs cursor-pointer"
                                  >
                                    +
                                  </button>
                                </div>
                              ) : (
                                <span className="font-bold text-slate-800 tabular-nums">
                                  {quotas} {quotas === 1 ? 'cota' : 'cotas'}
                                </span>
                              )}
                            </td>

                            {isAdmin && (
                              <>
                                <td className="py-3.5 px-3 text-center font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                                  R$ {monthlyValue.toFixed(2).replace('.', ',')}
                                </td>

                                <td className="py-3.5 px-3 text-center whitespace-nowrap">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (canTogglePayment) togglePaymentStatus(member);
                                    }}
                                    disabled={!canTogglePayment}
                                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition inline-flex items-center gap-1.5 ${
                                      isPaid
                                        ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                        : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200'
                                    }`}
                                  >
                                    <span>{isPaid ? '✓' : '⏳'}</span>
                                    <span>{isPaid ? 'Pago' : 'Pendente'}</span>
                                  </button>
                                </td>

                                <td className="py-3.5 px-3 text-center whitespace-nowrap">
                                  <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase ${
                                    member.approved ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                                  }`}>
                                    {member.approved ? 'Ativo' : 'Pendente'}
                                  </span>
                                </td>

                                <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                  <div className="flex items-center justify-end gap-1.5">
                                    {canEditMember && (
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); handleOpenEdit(member); }}
                                        className="h-8 px-2.5 rounded-lg bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-medium border border-slate-200 transition"
                                        title="Editar Cadastro"
                                      >
                                        ✏️ Editar
                                      </button>
                                    )}
                                    {canSendReminder && (
                                      <div className="relative">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setOpenChargeMenu(openChargeMenu === member.id ? null : member.id);
                                          }}
                                          className={`h-8 px-2.5 rounded-lg text-xs font-bold transition flex items-center gap-1 shadow-xs border ${
                                            openChargeMenu === member.id
                                              ? 'bg-emerald-600 text-white border-emerald-500'
                                              : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                          }`}
                                        >
                                          <span>💬</span> Cobrar {openChargeMenu === member.id ? '▲' : '▼'}
                                        </button>
                                        {openChargeMenu === member.id && (
                                          <div className="absolute right-0 top-full mt-1 w-44 bg-white rounded-xl shadow-xl border border-indigo-100 z-[100] overflow-hidden">
                                            <div className="p-2 bg-indigo-50 text-[10px] font-black text-indigo-900 uppercase text-center border-b border-indigo-100">Lembrar Pagamento:</div>
                                            {['02', '07', '12'].map(day => (
                                              <button
                                                key={day}
                                                type="button"
                                                onClick={async (e) => {
                                                  e.stopPropagation();
                                                  setOpenChargeMenu(null);
                                                  sendWhatsApp(member);
                                                  try {
                                                    const colName = member.collectionName || 'members';
                                                    await updateDoc(doc(db, colName, member.id), {
                                                      [`charge_history.${monthKey}.d${day}`]: true
                                                    });
                                                    addToast(`Cobrança do dia ${day} (${monthKey}) enviada!`, 'success');
                                                  } catch (err) {
                                                    console.error('Erro ao registrar cobrança:', err);
                                                  }
                                                }}
                                                className="w-full text-left px-3.5 py-2.5 text-xs font-bold text-gray-700 hover:bg-emerald-50 hover:text-emerald-800 transition flex items-center justify-between cursor-pointer"
                                              >
                                                <span>📅 Dia {day}</span>
                                                <span className="text-[10px] text-emerald-600">Enviar</span>
                                              </button>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </>
                            )}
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
      )}

      {/* Modal de Edição */}
      {editingMember && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in duration-200">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 border border-gray-100 space-y-4">
            <div className="flex justify-between items-center border-b pb-3">
              <h3 className="font-black text-gray-900 text-sm">✏️ Editar Cadastro de Contato</h3>
              <button onClick={handleCloseEdit} className="text-gray-400 hover:text-gray-700 font-bold text-lg p-1 cursor-pointer">✕</button>
            </div>

            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div className="flex justify-between items-center">
                <label className="block text-xs font-semibold text-gray-700 mb-1">Nome Completo *</label>
                <button 
                  type="button"
                  onClick={async () => {
                    const win = window as any;
                    const isNative = !!(win.Capacitor && win.Capacitor.isNativePlatform());
                    if (!isNative) {
                      addToast('A busca na agenda só está disponível no app instalado.', 'info');
                      return;
                    }
                    try {
                      const permissions = await Contacts.requestPermissions();
                      if (permissions.contacts !== 'granted') return;
                      const result: any = await Contacts.pickContact({ projection: { name: true, phones: true } });
                      if (result.contact) {
                        if (result.contact.name?.display) setEditName(result.contact.name.display);
                        if (result.contact.phones && result.contact.phones.length > 0) setEditPhone(result.contact.phones[0].number || '');
                      }
                    } catch (e) { addToast('Erro ao acessar agenda.', 'error'); }
                  }}
                  className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800"
                >
                  <UserSearch size={14} /> Buscar
                </button>
              </div>
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="w-full border border-gray-300 rounded-lg p-2 text-xs font-semibold focus:outline-emerald-600 bg-gray-50"
                required
              />

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">WhatsApp / Telefone</label>
                <input
                  type="tel"
                  placeholder="ex: 11 99999-8888"
                  value={editPhone}
                  onChange={(e) => setEditPhone(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg p-2 text-xs focus:outline-emerald-600 bg-gray-50"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Cotas Cadastradas</label>
                  <input
                    type="number"
                    min="1"
                    value={editQuotas}
                    onChange={(e) => setEditQuotas(Math.max(1, Number(e.target.value)))}
                    className="w-full border border-gray-300 rounded-lg p-2 text-xs font-black focus:outline-emerald-600 bg-gray-50"
                    required
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Função no Grupo</label>
                  <select
                    value={editRole}
                    onChange={(e: any) => setEditRole(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg p-2 text-xs font-semibold focus:outline-emerald-600 bg-gray-50"
                  >
                    <option value="participant">👥 Membro</option>
                    <option value="counselor">🛡️ Conselheiro</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Observações (Opcional)</label>
                <input
                  type="text"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg p-2 text-xs focus:outline-emerald-600 bg-gray-50"
                />
              </div>

              <div className="flex flex-col gap-2 pt-2 border-t">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleCloseEdit}
                    className="flex-1 bg-gray-100 hover:bg-gray-200 text-gray-700 py-2 rounded-lg text-xs font-bold transition cursor-pointer"
                  >
                    Voltar
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingEdit}
                    className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white py-2 rounded-lg text-xs font-black shadow-md transition disabled:opacity-50 cursor-pointer"
                  >
                    {isSavingEdit ? 'Salvando...' : 'Salvar Alterações'}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    if (window.confirm(`Deseja excluir/desativar o contato "${editingMember.displayName || editingMember.name}" a partir do mês atual? Ele continuará visível no histórico anterior.`)) {
                      await deleteMember(editingMember);
                      handleCloseEdit();
                    }
                  }}
                  className="w-full bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 py-2 rounded-lg text-xs font-bold transition cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <span>🗑️</span> Excluir Contato (Manter Histórico)
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
