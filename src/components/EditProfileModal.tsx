import React, { useState } from 'react';
import { updateProfile } from 'firebase/auth';
import { auth, db, isNativeApk } from '../lib/firebase';
import { useToast } from './NotificationManager';
import { formatPhoneDisplay, normalizeBrazilianPhoneDigits } from '../lib/formatters';
import { updateLinkedMemberDocs, normalizeRole, getPoolQuotas, isPrincipalLotofacilPoolCheck } from '../lib/participantUtils';
import { usePool } from '../lib/PoolContext';
import { getPreviewSandboxMembers, setPreviewSandboxMembers } from '../lib/previewSandbox';

interface EditProfileModalProps {
  user: any;
  userData: any;
  onClose: () => void;
  onSaved?: (updatedData: any) => void;
}

export default function EditProfileModal({ user, userData, onClose, onSaved }: EditProfileModalProps) {
  const { addToast } = useToast();
  const { activePool, selectedModality } = usePool();
  const activeLotteryType = activePool?.lotteryType || selectedModality || 'lotofacil';
  const activePoolId = activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool = isPrincipalLotofacilPoolCheck(activePoolId, activeLotteryType, activePool?.name);

  const [displayName, setDisplayName] = useState(
    userData?.displayName || userData?.name || user?.displayName || ''
  );
  const [phone, setPhone] = useState(
    userData?.phone || user?.phoneNumber || ''
  );

  const [quotas, setQuotas] = useState<number>(
    getPoolQuotas(userData, activePoolId, isPrincipalLotofacilPool) || 1
  );
  const [notes, setNotes] = useState(
    userData?.notes || ''
  );
  const [isSaving, setIsSaving] = useState(false);

  const isAdmin = normalizeRole(userData?.role) === 'admin';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim()) {
      addToast('Por favor, informe seu nome completo.', 'error');
      return;
    }

    setIsSaving(true);
    const cleanPhone = normalizeBrazilianPhoneDigits(phone);
    const userId = userData?.id || userData?.uid || user?.uid || user?.id;
    const nowIso = new Date().toISOString();

    const updatedProfileData: Record<string, any> = {
      displayName: displayName.trim(),
      name: displayName.trim(),
      phone: cleanPhone,
      notes: notes.trim(),
      updatedAt: nowIso
    };

    // Apenas admin altera cotas diretamente, respeitando o bolão ativo
    if (isAdmin) {
      const safeQuotas = Math.max(isPrincipalLotofacilPool ? 1 : 0, Number(quotas) || 0);
      updatedProfileData[`poolQuotas.${activePoolId}`] = safeQuotas;
      if (isPrincipalLotofacilPool) {
        updatedProfileData.quotas = safeQuotas;
      }
    }

    try {
      // 1. Atualiza no Firebase Auth se estiver logado via Auth
      if (auth.currentUser) {
        try {
          await updateProfile(auth.currentUser, {
            displayName: displayName.trim()
          });
        } catch (authErr) {
          console.warn('Erro ao atualizar auth displayName:', authErr);
        }
      }

      // 2. Atualiza apenas os documentos REAIS vinculados (sem setDoc cego que cria fantasma)
      if (!isNativeApk && userId) {
        const current = getPreviewSandboxMembers();
        const next = current.map((m: any) =>
          m.id === userId || m.uid === userId
            ? {
                ...m,
                displayName: displayName.trim(),
                name: displayName.trim(),
                phone: cleanPhone,
                notes: notes.trim(),
                updatedAt: nowIso,
                ...(isAdmin
                  ? {
                      ...(isPrincipalLotofacilPool ? { quotas: Math.max(1, Number(quotas) || 1) } : {}),
                      poolQuotas: { ...(m.poolQuotas || {}), [activePoolId]: Math.max(isPrincipalLotofacilPool ? 1 : 0, Number(quotas) || 0) }
                    }
                  : {})
              }
            : m
        );
        setPreviewSandboxMembers(next);
      } else if (userId && !String(userId).startsWith('admin_phone_')) {
        const targetMember = {
          ...userData,
          id: userData?.id || userId,
          userDocId: userData?.userDocId || (auth.currentUser ? auth.currentUser.uid : undefined),
          memberDocId: userData?.memberDocId,
          collectionName: userData?.collectionName || (auth.currentUser ? 'users' : 'members')
        };
        await updateLinkedMemberDocs(db, targetMember, updatedProfileData);
      }

      // 3. Atualiza sessão local de login via celular e cache de usuário se aplicável
      const localPatch: Record<string, any> = {
        displayName: displayName.trim(),
        name: displayName.trim(),
        phone: cleanPhone,
        notes: notes.trim(),
        updatedAt: nowIso
      };
      if (isAdmin) {
        const safeQuotas = Math.max(isPrincipalLotofacilPool ? 1 : 0, Number(quotas) || 0);
        localPatch.poolQuotas = { ...(userData?.poolQuotas || {}), [activePoolId]: safeQuotas };
        if (isPrincipalLotofacilPool) localPatch.quotas = safeQuotas;
      }

      try {
        const savedPhoneUser = localStorage.getItem('bolao_phone_user');
        if (savedPhoneUser) {
          const parsed = JSON.parse(savedPhoneUser);
          const updated = {
            ...parsed,
            sessionUser: {
              ...parsed.sessionUser,
              displayName: displayName.trim()
            },
            memberData: {
              ...(parsed.memberData || {}),
              ...localPatch
            }
          };
          localStorage.setItem('bolao_phone_user', JSON.stringify(updated));
        }
      } catch (e) {
        console.warn('Erro ao atualizar cache local phone user:', e);
      }

      try {
        const savedUserData = localStorage.getItem('bolao_cache_user_data');
        if (savedUserData) {
          const parsed = JSON.parse(savedUserData);
          localStorage.setItem('bolao_cache_user_data', JSON.stringify({ ...parsed, ...localPatch }));
        }
      } catch {}

      localStorage.setItem('bolao_cached_user_name', displayName.trim());
      window.dispatchEvent(new Event('bolao-members-updated'));

      addToast('Cadastro atualizado com sucesso!', 'success');
      if (onSaved) {
        onSaved(localPatch);
      }
      onClose();
    } catch (error) {
      console.error('Erro ao salvar cadastro:', error);
      addToast('Ocorreu um erro ao salvar as alterações.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/75 z-50 flex items-center justify-center p-4 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="bg-white rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl border border-gray-100 animate-in zoom-in-95 duration-200">
        {/* Header do Modal */}
        <div className="bg-gradient-to-r from-blue-700 via-indigo-700 to-blue-800 p-5 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-white/20 flex items-center justify-center text-xl shadow-inner">
              👤
            </div>
            <div>
              <h3 className="font-black text-base sm:text-lg">Meu Cadastro</h3>
              <p className="text-[11px] text-blue-100">Atualize seus dados pessoais e chave PIX</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center font-black transition cursor-pointer"
          >
            ✕
          </button>
        </div>

        {/* Formulário de Edição */}
        <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          <div>
            <label className="block text-xs font-black text-gray-700 uppercase tracking-wider mb-1">
              Nome Completo *
            </label>
            <input
              type="text"
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Seu nome completo"
              className="w-full bg-gray-50 border-2 border-gray-200 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm font-bold text-gray-900 focus:bg-white focus:border-blue-600 focus:outline-none transition"
            />
          </div>

          <div>
            <label className="block text-xs font-black text-gray-700 uppercase tracking-wider mb-1">
              WhatsApp / Celular
            </label>
            <input
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="Ex: 11 99999-8888"
              className="w-full bg-gray-50 border-2 border-gray-200 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm font-bold text-gray-900 focus:bg-white focus:border-blue-600 focus:outline-none transition"
            />
            {phone && (
              <p className="text-[11px] text-gray-500 mt-1">
                Formatado: <strong>{formatPhoneDisplay(phone)}</strong>
              </p>
            )}
          </div>



          <div className="bg-blue-50 border border-blue-200 rounded-2xl p-3.5">
            <div className="flex items-center justify-between">
              <div>
                <label className="block text-xs font-black text-blue-950 uppercase tracking-wide">
                  Quantidade de Cotas
                </label>
                <p className="text-[11px] text-blue-700">
                  {isAdmin ? 'Você pode alterar diretamente como administrador' : 'Cotas ativas no bolão'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={quotas}
                  disabled={!isAdmin}
                  onChange={(e) => setQuotas(Math.max(1, Number(e.target.value) || 1))}
                  className="w-16 bg-white border-2 border-blue-300 rounded-xl px-2 py-1.5 text-center font-black text-sm text-blue-900 focus:outline-none disabled:bg-gray-100 disabled:text-gray-500"
                />
                <span className="text-xs font-black text-blue-900">
                  R$ {(quotas * 20).toFixed(2).replace('.', ',')} / mês
                </span>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-black text-gray-700 uppercase tracking-wider mb-1">
              Observações Pessoais
            </label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ex: Preferência por contato no WhatsApp, etc."
              className="w-full bg-gray-50 border-2 border-gray-200 rounded-xl px-3.5 py-2 text-xs font-medium text-gray-900 focus:bg-white focus:border-blue-600 focus:outline-none transition resize-none"
            />
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-gray-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl text-xs font-bold text-gray-600 hover:bg-gray-100 transition cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="px-5 py-2.5 rounded-xl text-xs font-black text-white bg-blue-700 hover:bg-blue-800 shadow-md transition cursor-pointer active:scale-95 disabled:opacity-50 flex items-center gap-1.5"
            >
              <span>{isSaving ? 'Salvando...' : '✓ Salvar Meu Cadastro'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
