import { useState } from 'react';
import { collection, getDocs, doc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, isNativeApk } from '../lib/firebase';
import { normalizeBrazilianPhoneDigits } from '../lib/formatters';
import { isAdminPhoneExact, phonesMatch, pickBestLoginMember } from '../lib/participantUtils';
import { getPreviewSandboxMembers, setPreviewSandboxMembers } from '../lib/previewSandbox';
import { useToast } from './NotificationManager';
import bcrypt from 'bcryptjs';
import { Eye, EyeOff } from 'lucide-react';

interface PhoneLoginModalProps {
  onPhoneLoginSuccess: (memberData: any) => void;
  onClose?: () => void;
  isInline?: boolean;
}

export default function PhoneLoginModal({ onPhoneLoginSuccess, onClose, isInline = false }: PhoneLoginModalProps) {
  const [phoneInput, setPhoneInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [isAdminPrompt, setIsAdminPrompt] = useState(false);

  // Solicitação de Cadastro de Novo Membro
  const [showRegisterPrompt, setShowRegisterPrompt] = useState(false);
  const [newDisplayName, setNewDisplayName] = useState('');

  // Password requirement for existing members
  const [memberNeedsPassword, setMemberNeedsPassword] = useState(false);
  const [foundMember, setFoundMember] = useState<any>(null);

  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const { addToast } = useToast();

  const handlePhoneLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanPhone = normalizeBrazilianPhoneDigits(phoneInput);
    if (!cleanPhone || cleanPhone.length < 12) {
      addToast('Digite um número de celular válido com DDD (ex: 11953292570).', 'error');
      return;
    }

    const isAdminNumber = isAdminPhoneExact(cleanPhone);

    if (isAdminNumber && !isAdminPrompt) {
      setIsAdminPrompt(true);
      addToast('Este número pertence ao Administrador. Por favor, digite a senha de blindagem para prosseguir.', 'info');
      return;
    }

    if (isAdminNumber && isAdminPrompt) {
      const validAdminPasswords = ['192506', 'Clodas@2626'];
      if (!validAdminPasswords.includes(passwordInput.trim())) {
        addToast('Senha de blindagem incorreta!', 'error');
        return;
      }
    }

    setLoading(true);
    try {
      let matchedMember: any = foundMember;

      // Se já temos o membro e estamos apenas validando a senha
      if (!matchedMember) {
        // 1. Admin fixo para login imediato
        if (isAdminNumber) {
          matchedMember = {
            uid: 'admin_phone_clodas',
            id: 'admin_phone_clodas',
            email: 'clodas12345@gmail.com',
            displayName: 'Clodas (Admin)',
            role: 'admin',
            approved: true,
            phone: cleanPhone
          };
        }

        // 2. Busca em TODAS as fontes e escolhe o registro consolidado (prioriza aprovado + senha definida)
        if (!matchedMember) {
          const candidates: any[] = [];
          let usersReadFailed = false;
          let membersReadFailed = false;

          if (isNativeApk) {
            const [usersRes, membersRes] = await Promise.all([
              getDocs(collection(db, 'users')).catch((err) => {
                console.warn('[PhoneLogin] Falha ao ler users:', err);
                usersReadFailed = true;
                return null;
              }),
              getDocs(collection(db, 'members')).catch((err) => {
                console.warn('[PhoneLogin] Falha ao ler members:', err);
                membersReadFailed = true;
                return null;
              })
            ]);

            if (usersRes?.docs) {
              usersRes.docs.forEach(d => {
                const data = d.data();
                if (phonesMatch(data.phone, cleanPhone)) {
                  candidates.push({ id: d.id, collectionName: 'users', ...data });
                }
              });
            }

            if (membersRes?.docs) {
              membersRes.docs.forEach(d => {
                const data = d.data();
                if (phonesMatch(data.phone, cleanPhone)) {
                  candidates.push({ id: d.id, collectionName: 'members', ...data });
                }
              });
            }

            // Busca também no cache local
            try {
              const localSaved = localStorage.getItem('bolao_local_members');
              if (localSaved) {
                const parsed = JSON.parse(localSaved);
                if (Array.isArray(parsed)) {
                  parsed.forEach((m: any) => {
                    if (phonesMatch(m.phone, cleanPhone)) {
                      candidates.push({ ...m });
                    }
                  });
                }
              }
            } catch (err) {
              console.warn('Error reading local members in login:', err);
            }

            // Se AMBAS as leituras no Firestore falharam e não achou no cache local, NÃO induz recadastro duplicado!
            if (usersReadFailed && membersReadFailed && candidates.length === 0) {
              addToast('Sem conexão com o servidor para validar seu telefone. Tente novamente em instantes.', 'error');
              setLoading(false);
              return;
            }
          } else {
            // Web Preview sandbox
            const previewMembers = getPreviewSandboxMembers();
            previewMembers.forEach((m: any) => {
              if (phonesMatch(m.phone, cleanPhone)) {
                candidates.push({ ...m });
              }
            });
          }

          matchedMember = pickBestLoginMember(candidates);
        }
      }

      // Se não encontrou o celular cadastrado, abrimos o formulário para solicitar entrada
      if (!matchedMember) {
        if (!showRegisterPrompt) {
          setShowRegisterPrompt(true);
          setLoading(false);
          addToast('Celular não cadastrado. Insira seu Nome Completo para enviar uma solicitação de entrada ao bolão!', 'info');
          return;
        }

        if (!newDisplayName.trim()) {
          addToast('Por favor, preencha seu nome completo para prosseguir.', 'error');
          setLoading(false);
          return;
        }

        const nowIso = new Date().toISOString();
        let docId = `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        let wasSavedLocally = false;

        if (!isNativeApk) {
          docId = `preview_member_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const newPreviewMember = {
            id: docId,
            uid: docId,
            displayName: newDisplayName.trim(),
            name: newDisplayName.trim(),
            phone: cleanPhone,
            approved: false,
            role: 'participant',
            quotas: 1,
            poolQuotas: { default_lotofacil_pool: 1 },
            paymentStatus: 'Pendente',
            createdAt: nowIso,
            collectionName: 'members'
          };
          setPreviewSandboxMembers([...getPreviewSandboxMembers(), newPreviewMember]);
          window.dispatchEvent(new Event('bolao-members-updated'));
          addToast('Solicitação de cadastro registrada no ambiente de teste! Aguarde aprovação.', 'success');
          matchedMember = newPreviewMember;
        } else {
          try {
            // Gera ID determinístico antes do setDoc para evitar duplicidade em retry/timeout
            const newRef = doc(collection(db, 'members'));
            docId = newRef.id;
            await setDoc(newRef, {
              displayName: newDisplayName.trim(),
              name: newDisplayName.trim(),
              phone: cleanPhone,
              approved: false,
              role: 'participant',
              quotas: 1,
              poolQuotas: { default_lotofacil_pool: 1 },
              paymentStatus: 'Pendente',
              createdAt: serverTimestamp(),
              updatedAt: nowIso
            });
            addToast('Solicitação de cadastro enviada com sucesso! Aguarde aprovação do administrador.', 'success');
          } catch (dbErr) {
            console.warn('DB error, saving registration locally', dbErr);
            wasSavedLocally = true;
            const localMember = {
              id: docId,
              displayName: newDisplayName.trim(),
              name: newDisplayName.trim(),
              phone: cleanPhone,
              approved: false,
              role: 'participant',
              quotas: 1,
              poolQuotas: { default_lotofacil_pool: 1 },
              paymentStatus: 'Pendente',
              createdAt: nowIso,
              isLocalOnly: true,
              collectionName: 'members'
            };

            try {
              const currentLocal = localStorage.getItem('bolao_local_members');
              const parsed = currentLocal ? JSON.parse(currentLocal) : [];
              if (!parsed.some((m: any) => phonesMatch(m.phone, cleanPhone))) {
                parsed.push(localMember);
                localStorage.setItem('bolao_local_members', JSON.stringify(parsed));
              }
            } catch (e) {
              console.error('Failed to save registration in local storage:', e);
            }

            addToast('Solicitação de cadastro guardada localmente! Aguarde aprovação.', 'success');
          }

          window.dispatchEvent(new Event('bolao-members-updated'));
          matchedMember = {
            id: docId,
            uid: docId,
            displayName: newDisplayName.trim(),
            name: newDisplayName.trim(),
            phone: cleanPhone,
            approved: false,
            role: 'participant',
            quotas: 1,
            poolQuotas: { default_lotofacil_pool: 1 },
            paymentStatus: 'Pendente',
            collectionName: 'members',
            isLocalOnly: wasSavedLocally
          };
        }
      }

      if (matchedMember) {
        if (matchedMember.passwordHash && !isAdminNumber) {
          if (!memberNeedsPassword) {
            setFoundMember(matchedMember);
            setMemberNeedsPassword(true);
            setLoading(false);
            addToast('Este número possui uma senha cadastrada. Por favor, digite sua senha.', 'info');
            return;
          }

          const isPasswordCorrect = await bcrypt.compare(passwordInput, matchedMember.passwordHash);
          if (!isPasswordCorrect) {
            addToast('Senha incorreta! Tente novamente.', 'error');
            setLoading(false);
            return;
          }
        }

        if (matchedMember.approved) {
          addToast(`Bem-vindo(a) de volta, ${matchedMember.displayName || 'Participante'}!`, 'success');
        } else {
          addToast('Sua solicitação de cadastro foi registrada e está aguardando a aprovação do administrador.', 'info');
        }
        onPhoneLoginSuccess(matchedMember);
        window.dispatchEvent(new Event('bolao-auth-updated'));
      }
    } catch (err) {
      console.error('Erro ao autenticar por telefone:', err);
      addToast('Erro ao validar número de celular ou cadastrar solicitação.', 'error');
    } finally {
      setLoading(false);
    }
  };

  if (isInline) {
    return (
      <div className="bg-white rounded-2xl p-2 space-y-4">
        <form onSubmit={handlePhoneLogin} className="space-y-4">
          <div className="text-left">
            <label className="block text-xs font-bold text-gray-700 mb-1.5">Número do WhatsApp / Celular (com DDD)</label>
            <input
              type="tel"
              placeholder="Ex: 11 95329-2570"
              value={phoneInput}
              onChange={e => {
                setPhoneInput(e.target.value);
                if (isAdminPrompt) {
                  setIsAdminPrompt(false);
                  setPasswordInput('');
                }
                if (showRegisterPrompt) {
                  setShowRegisterPrompt(false);
                  setNewDisplayName('');
                }
                if (memberNeedsPassword) {
                  setMemberNeedsPassword(false);
                  setFoundMember(null);
                  setPasswordInput('');
                }
              }}
              className="w-full border border-gray-300 rounded-xl p-3 text-sm font-semibold focus:outline-emerald-600 bg-gray-50"
              required
              autoFocus
            />
            <p className="text-[10px] text-gray-500 mt-1">O número deve estar cadastrado previamente pelo administrador.</p>
          </div>

          {(isAdminPrompt || memberNeedsPassword) && (
            <div className="text-left animate-in fade-in slide-in-from-top-1 duration-200">
              <label className="block text-xs font-bold text-gray-700 mb-1.5">
                {isAdminPrompt ? '🔒 Senha de Blindagem Administrativa' : '🔒 Sua Senha de Acesso'}
              </label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder={isAdminPrompt ? "Digite a senha de 6 dígitos" : "Sua senha pessoal"}
                  value={passwordInput}
                  onChange={e => setPasswordInput(e.target.value)}
                  className={`w-full border rounded-xl p-3 text-sm font-semibold focus:outline-emerald-600 pr-10 ${isAdminPrompt ? 'border-red-300 bg-red-50/50' : 'border-gray-300 bg-gray-50'}`}
                  required
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-emerald-600 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>
          )}

          {showRegisterPrompt && (
            <div className="text-left animate-in fade-in slide-in-from-top-1 duration-200 space-y-2 bg-emerald-50/30 p-3 rounded-xl border border-emerald-100">
              <h4 className="text-xs font-black text-emerald-950">📋 Solicitar Entrada no Bolão</h4>
              <p className="text-[10px] text-emerald-700 leading-normal">Seu celular ainda não está cadastrado. Insira seu nome completo abaixo para que o administrador aprove o seu acesso.</p>
              <div>
                <label className="block text-[10px] font-bold text-gray-700 mb-1">Seu Nome Completo *</label>
                <input
                  type="text"
                  placeholder="Nome e Sobrenome"
                  value={newDisplayName}
                  onChange={e => setNewDisplayName(e.target.value)}
                  className="w-full border border-gray-300 rounded-xl p-2.5 text-xs font-semibold focus:outline-emerald-600 bg-white"
                  required
                  autoFocus
                />
              </div>
            </div>
          )}

          <div className="pt-2">
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-emerald-600 hover:bg-emerald-700 text-white py-3 rounded-xl text-xs font-black shadow-md transition disabled:opacity-50 cursor-pointer"
            >
              {loading ? 'Verificando...' : (isAdminPrompt || memberNeedsPassword) ? 'Confirmar Acesso' : showRegisterPrompt ? 'Enviar Solicitação de Entrada' : 'Entrar no Bolão'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in duration-200">
      <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-6 space-y-5 border border-gray-100">
        <div className="flex justify-between items-center border-b pb-3">
          <div className="flex items-center gap-2">
            <span className="text-2xl">📱</span>
            <div>
              <h3 className="font-black text-gray-900 text-sm">Acesso por Celular</h3>
              <p className="text-[11px] text-gray-500">Entre sem precisar de senha ou Google</p>
            </div>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 font-bold text-lg p-1 cursor-pointer">✕</button>
        </div>

        <form onSubmit={handlePhoneLogin} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1.5">Número do WhatsApp / Celular (com DDD)</label>
            <input
              type="tel"
              placeholder="Ex: 11 95329-2570"
              value={phoneInput}
              onChange={e => {
                setPhoneInput(e.target.value);
                if (isAdminPrompt) {
                  setIsAdminPrompt(false);
                  setPasswordInput('');
                }
                if (showRegisterPrompt) {
                  setShowRegisterPrompt(false);
                  setNewDisplayName('');
                }
                if (memberNeedsPassword) {
                  setMemberNeedsPassword(false);
                  setFoundMember(null);
                  setPasswordInput('');
                }
              }}
              className="w-full border border-gray-300 rounded-xl p-3 text-sm font-semibold focus:outline-emerald-600 bg-gray-50"
              required
              autoFocus
            />
            <p className="text-[10px] text-gray-500 mt-1">O número deve estar cadastrado previamente pelo administrador.</p>
          </div>

          {(isAdminPrompt || memberNeedsPassword) && (
            <div className="text-left animate-in fade-in slide-in-from-top-1 duration-200">
              <label className="block text-xs font-bold text-gray-700 mb-1.5">
                {isAdminPrompt ? '🔒 Senha de Blindagem Administrativa' : '🔒 Sua Senha de Acesso'}
              </label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder={isAdminPrompt ? "Digite a senha de 6 dígitos" : "Sua senha pessoal"}
                  value={passwordInput}
                  onChange={e => setPasswordInput(e.target.value)}
                  className={`w-full border rounded-xl p-3 text-sm font-semibold focus:outline-emerald-600 pr-10 ${isAdminPrompt ? 'border-red-300 bg-red-50/50' : 'border-gray-300 bg-gray-50'}`}
                  required
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-emerald-600 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>
          )}

          {showRegisterPrompt && (
            <div className="text-left animate-in fade-in slide-in-from-top-1 duration-200 space-y-2 bg-emerald-50/30 p-3 rounded-xl border border-emerald-100">
              <h4 className="text-xs font-black text-emerald-950">📋 Solicitar Entrada no Bolão</h4>
              <p className="text-[10px] text-emerald-700 leading-normal">Seu celular ainda não está cadastrado. Insira seu nome completo abaixo para que o administrador aprove o seu acesso.</p>
              <div>
                <label className="block text-[10px] font-bold text-gray-700 mb-1">Seu Nome Completo *</label>
                <input
                  type="text"
                  placeholder="Nome e Sobrenome"
                  value={newDisplayName}
                  onChange={e => setNewDisplayName(e.target.value)}
                  className="w-full border border-gray-300 rounded-xl p-2.5 text-xs font-semibold focus:outline-emerald-600 bg-white"
                  required
                  autoFocus
                />
              </div>
            </div>
          )}

          <div className="flex gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer"
            >
              Voltar
            </button>
            <button
              type="submit"
              disabled={loading}
              className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white py-2.5 rounded-xl text-xs font-black shadow-md transition disabled:opacity-50 cursor-pointer"
            >
              {loading ? 'Verificando...' : (isAdminPrompt || memberNeedsPassword) ? 'Confirmar' : showRegisterPrompt ? 'Solicitar Entrada' : 'Entrar no Bolão'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
