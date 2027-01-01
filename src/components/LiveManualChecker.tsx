import React, { useState, useMemo } from 'react';
import { buildWhatsAppUrl } from '../lib/formatters';

export interface LiveCheckerTicket {
  id: string;
  label: string;
  numbers: number[];
  contestLabel?: string;
  subtitle?: string;
}

export function buildLiveCheckerWhatsAppMessage({
  title,
  contestLabel,
  drawnNumbers,
  tickets,
  isMegaSena
}: {
  title: string;
  contestLabel?: string;
  drawnNumbers: number[];
  tickets: LiveCheckerTicket[];
  isMegaSena: boolean;
}): string {
  const sortedDrawn = Array.from(
    new Set(drawnNumbers.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0))
  ).sort((a, b) => a - b);
  const drawnSet = new Set(sortedDrawn);

  const getBadge = (hits: number) => {
    if (isMegaSena) {
      if (hits === 6) return '🏆 SENA (6 acertos)';
      if (hits === 5) return '⭐ QUINA (5 acertos)';
      if (hits === 4) return '🎯 QUADRA (4 acertos)';
    } else if (hits >= 11) {
      return `🎉 ${hits} pontos`;
    }
    return hits === 1 ? '1 acerto' : `${hits} acertos`;
  };

  const matched = tickets
    .map(ticket => {
      const nums = Array.isArray(ticket.numbers)
        ? ticket.numbers.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0).sort((a, b) => a - b)
        : [];
      const hits = nums.filter(n => drawnSet.has(n)).length;
      return { ...ticket, numbers: nums, hits };
    })
    .filter(t => t.hits > 0)
    .sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.label.localeCompare(b.label, 'pt-BR', { numeric: true });
    });

  const minPrizeHits = isMegaSena ? 4 : 11;
  const winnersCount = matched.filter(t => t.hits >= minPrizeHits).length;

  const lines: string[] = [
    `🍀 *${title}*${contestLabel ? ` — *${contestLabel}*` : ''}`,
    `🎯 *Números Sorteados (${sortedDrawn.length}):* ${sortedDrawn.map(n => String(n).padStart(2, '0')).join(' - ')}`,
    ''
  ];

  if (matched.length === 0) {
    lines.push('_Nenhum volante possui os números sorteados até o momento._');
  } else {
    const MAX_TICKETS = 25;
    const shown = matched.slice(0, MAX_TICKETS);
    lines.push(`📋 *Volantes com os números sorteados (${matched.length} de ${tickets.length}):*`);
    lines.push('');

    shown.forEach(ticket => {
      const formattedNums = ticket.numbers
        .map(n => {
          const pad = String(n).padStart(2, '0');
          return drawnSet.has(n) ? `*[${pad}]*` : pad;
        })
        .join(' - ');
      lines.push(`🎟️ *${ticket.label}*${ticket.contestLabel ? ` (${ticket.contestLabel})` : ''} — *${getBadge(ticket.hits)}*`);
      lines.push(`   ${formattedNums}`);
      if (ticket.subtitle) {
        lines.push(`   _${ticket.subtitle}_`);
      }
    });

    if (matched.length > MAX_TICKETS) {
      lines.push('');
      lines.push(`_...e mais ${matched.length - MAX_TICKETS} volante(s) com acertos no aplicativo._`);
    }
  }

  lines.push('');
  lines.push(
    `📊 *Resumo:* ${matched.length} de ${tickets.length} volante(s) com acerto` +
      (winnersCount > 0 ? ` • 🏆 *${winnersCount} premiado(s)!*` : '')
  );

  return lines.join('\n');
}

interface LiveManualCheckerProps {
  numbers: number[];
  onChangeNumbers: (nextNumbers: number[]) => void;
  maxSelectable: number;
  maxNumber: number;
  isMegaSena: boolean;
  tickets: LiveCheckerTicket[];
  showGridToggle?: boolean;
  defaultGridOpen?: boolean;
  emptyScopeMessage?: string;
  shareTitle?: string;
  contestLabel?: string;
}

export default function LiveManualChecker({
  numbers,
  onChangeNumbers,
  maxSelectable,
  maxNumber,
  isMegaSena,
  tickets,
  showGridToggle = true,
  defaultGridOpen = false,
  emptyScopeMessage = 'Nenhum volante encontrado neste concurso para conferir.',
  shareTitle,
  contestLabel
}: LiveManualCheckerProps) {
  const [inputValue, setInputValue] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [showGrid, setShowGrid] = useState(defaultGridOpen);
  const [copiedWhatsApp, setCopiedWhatsApp] = useState(false);

  const numbersSet = useMemo(() => new Set(numbers), [numbers]);

  const tryAddSingleNumber = (rawNum: number, currentList: number[]): { next: number[]; msg: string | null } => {
    if (!Number.isInteger(rawNum) || rawNum < 1 || rawNum > maxNumber) {
      return { next: currentList, msg: `Informe um número entre 01 e ${String(maxNumber).padStart(2, '0')}.` };
    }
    if (currentList.includes(rawNum)) {
      return { next: currentList, msg: `Dezena ${String(rawNum).padStart(2, '0')} já foi digitada.` };
    }
    if (currentList.length >= maxSelectable) {
      return { next: currentList, msg: `Limite de ${maxSelectable} dezenas atingido.` };
    }
    return { next: [...currentList, rawNum], msg: null };
  };

  const handleCommitRawText = (rawText: string) => {
    const tokens = rawText
      .split(/[\s,;.\-]+/)
      .map(s => s.trim())
      .filter(Boolean);

    if (tokens.length === 0) return;

    let working = [...numbers];
    let lastError: string | null = null;

    for (const token of tokens) {
      const parsed = Number(token);
      const res = tryAddSingleNumber(parsed, working);
      working = res.next;
      if (res.msg) lastError = res.msg;
    }

    if (working.length !== numbers.length) {
      onChangeNumbers(working);
    }
    setFeedback(lastError);
    setInputValue('');
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setFeedback(null);

    // Se o usuário colou/digitou separadores (espaço, vírgula, traço), confirma imediatamente
    if (/[\s,;\-]/.test(raw)) {
      handleCommitRawText(raw);
      return;
    }

    const digitsOnly = raw.replace(/\D/g, '').slice(0, 2);
    setInputValue(digitsOnly);

    // Ao digitar 2 dígitos válidos (ex: "05", "12", "57"), adiciona automaticamente para agilizar conferência ao vivo
    if (digitsOnly.length === 2) {
      const parsed = Number(digitsOnly);
      if (parsed >= 1 && parsed <= maxNumber) {
        const res = tryAddSingleNumber(parsed, numbers);
        if (res.next.length !== numbers.length) {
          onChangeNumbers(res.next);
        }
        setFeedback(res.msg);
        setInputValue('');
      } else {
        setFeedback(`Informe um número entre 01 e ${String(maxNumber).padStart(2, '0')}.`);
      }
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (inputValue.trim()) {
        handleCommitRawText(inputValue);
      }
    } else if (e.key === 'Backspace' && inputValue === '' && numbers.length > 0) {
      onChangeNumbers(numbers.slice(0, -1));
      setFeedback(null);
    }
  };

  const handleToggleGridNumber = (n: number) => {
    setFeedback(null);
    if (numbersSet.has(n)) {
      onChangeNumbers(numbers.filter(x => x !== n));
    } else {
      const res = tryAddSingleNumber(n, numbers);
      if (res.next.length !== numbers.length) {
        onChangeNumbers(res.next);
      }
      setFeedback(res.msg);
    }
  };

  const handleRemoveNumber = (n: number) => {
    setFeedback(null);
    onChangeNumbers(numbers.filter(x => x !== n));
  };

  const matchingTickets = useMemo(() => {
    if (numbers.length === 0) return [];

    return tickets
      .map(ticket => {
        const ticketNums = Array.isArray(ticket.numbers)
          ? ticket.numbers.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)
          : [];
        const matchedNumbers = ticketNums.filter(n => numbersSet.has(n));
        return {
          ...ticket,
          numbers: ticketNums,
          matchedNumbers,
          hits: matchedNumbers.length
        };
      })
      .filter(t => t.hits > 0)
      .sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        return a.label.localeCompare(b.label, 'pt-BR', { numeric: true });
      });
  }, [tickets, numbers, numbersSet]);

  const winningTierCount = useMemo(() => {
    const minPrizeHits = isMegaSena ? 4 : 11;
    return matchingTickets.filter(t => t.hits >= minPrizeHits).length;
  }, [matchingTickets, isMegaSena]);

  const getPrizeBadgeLabel = (hits: number) => {
    if (isMegaSena) {
      if (hits === 6) return '🏆 SENA (6 acertos)';
      if (hits === 5) return '⭐ QUINA (5 acertos)';
      if (hits === 4) return '🎯 QUADRA (4 acertos)';
    } else {
      if (hits >= 11) return `🎉 ${hits} acertos`;
    }
    return hits === 1 ? '1 acerto' : `${hits} acertos`;
  };

  const isWinningHits = (hits: number) => (isMegaSena ? hits >= 4 : hits >= 11);

  const whatsappText = useMemo(() => {
    if (numbers.length === 0) return '';
    return buildLiveCheckerWhatsAppMessage({
      title: shareTitle || (isMegaSena ? 'Bolão Mega-Sena' : 'Bolão Lotofácil'),
      contestLabel,
      drawnNumbers: numbers,
      tickets,
      isMegaSena
    });
  }, [numbers, shareTitle, contestLabel, tickets, isMegaSena]);

  const whatsappUrl = useMemo(() => {
    if (!whatsappText) return '';
    return buildWhatsAppUrl(null, whatsappText);
  }, [whatsappText]);

  const handleCopyWhatsApp = async () => {
    if (!whatsappText) return;
    try {
      await navigator.clipboard.writeText(whatsappText);
      setCopiedWhatsApp(true);
      setTimeout(() => setCopiedWhatsApp(false), 2500);
    } catch {
      setFeedback('Não foi possível copiar automaticamente. Use o botão Enviar no WhatsApp.');
    }
  };

  return (
    <div className="space-y-3">
      {/* Entrada rápida de dezena ao vivo */}
      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <label className="text-[11px] font-black text-slate-700 uppercase tracking-wide">
            Digitar Dezenas Sorteadas ({numbers.length}/{maxSelectable})
          </label>
          <div className="flex items-center gap-2">
            {showGridToggle && (
              <button
                type="button"
                onClick={() => setShowGrid(v => !v)}
                className="text-[11px] font-bold text-purple-700 hover:text-purple-900 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded-lg transition cursor-pointer"
              >
                {showGrid ? 'Ocultar Grade' : `Grade 01–${maxNumber}`}
              </button>
            )}
            {numbers.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  onChangeNumbers([]);
                  setInputValue('');
                  setFeedback(null);
                }}
                className="text-[11px] font-bold text-red-600 hover:text-red-700 underline cursor-pointer"
              >
                Limpar
              </button>
            )}
          </div>
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            inputMode="numeric"
            placeholder={
              numbers.length >= maxSelectable
                ? `Limite de ${maxSelectable} dezenas atingido`
                : `Digite uma dezena (01 a ${maxNumber})...`
            }
            disabled={numbers.length >= maxSelectable}
            value={inputValue}
            onChange={handleInputChange}
            onKeyDown={handleInputKeyDown}
            className="flex-1 min-w-0 bg-white border-2 border-slate-200 focus:border-emerald-600 rounded-xl px-3 py-2 text-sm font-black text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
          />
          <button
            type="button"
            disabled={!inputValue.trim() || numbers.length >= maxSelectable}
            onClick={() => handleCommitRawText(inputValue)}
            className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-black text-xs rounded-xl transition cursor-pointer shrink-0"
          >
            + Add
          </button>
        </div>

        <p className="text-[10px] text-slate-500 leading-snug">
          Digite de 2 dígitos (ex.: <span className="font-bold">05</span>, <span className="font-bold">28</span>) ou aperte Enter/<strong>+ Add</strong>. A lista abaixo filtra na hora só os volantes com os números digitados.
        </p>

        {feedback && (
          <p className="text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1">
            {feedback}
          </p>
        )}

        {/* Dezenas já digitadas */}
        {numbers.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {numbers.map(num => (
              <button
                key={num}
                type="button"
                onClick={() => handleRemoveNumber(num)}
                title="Toque para remover esta dezena"
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-black text-white shadow-xs transition active:scale-95 cursor-pointer tabular-nums ${
                  isMegaSena ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-purple-700 hover:bg-purple-800'
                }`}
              >
                <span>{String(num).padStart(2, '0')}</span>
                <span className="text-[10px] opacity-80">✕</span>
              </button>
            ))}
          </div>
        )}

        {/* Grade opcional clicável */}
        {showGrid && (
          <div className={`grid ${isMegaSena ? 'grid-cols-6 sm:grid-cols-10' : 'grid-cols-5 sm:grid-cols-5'} gap-1.5 pt-2 border-t border-slate-200`}>
            {Array.from({ length: maxNumber }, (_, i) => i + 1).map(n => {
              const selected = numbersSet.has(n);
              return (
                <button
                  key={n}
                  type="button"
                  onClick={() => handleToggleGridNumber(n)}
                  className={`h-8 rounded-lg font-black text-xs transition cursor-pointer tabular-nums ${
                    selected
                      ? isMegaSena
                        ? 'bg-emerald-600 text-white shadow-sm'
                        : 'bg-purple-600 text-white shadow-sm'
                      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {String(n).padStart(2, '0')}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Resultado ao vivo nos volantes */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="px-3.5 py-2.5 bg-slate-900 text-white flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-xs font-black">
            <span>🎯</span>
            <span>
              {numbers.length === 0
                ? `Conferência ao Vivo (${tickets.length} volantes)`
                : `${matchingTickets.length} de ${tickets.length} volante(s) com acerto`}
            </span>
          </div>
          {winningTierCount > 0 && (
            <span className="bg-amber-400 text-slate-950 text-[10px] font-black px-2 py-0.5 rounded-full">
              🏆 {winningTierCount} premiado(s)
            </span>
          )}
        </div>

        {numbers.length > 0 && (
          <div className="px-3 py-2 bg-emerald-50 border-b border-emerald-200 flex items-center justify-between gap-2 flex-wrap">
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 min-w-[180px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white font-black text-xs shadow-xs transition"
              title="Enviar resultado e volantes com números escolhidos para um grupo no WhatsApp"
            >
              <span>📲</span>
              <span>Enviar no WhatsApp (Grupo)</span>
            </a>
            <button
              type="button"
              onClick={handleCopyWhatsApp}
              className="px-3 py-2 rounded-xl bg-white hover:bg-emerald-100 text-emerald-800 border border-emerald-300 font-bold text-xs transition cursor-pointer shrink-0"
              title="Copiar texto formatado do resultado e volantes"
            >
              {copiedWhatsApp ? '✓ Copiado!' : '📋 Copiar'}
            </button>
          </div>
        )}

        <div className="p-3 space-y-2.5 max-h-72 overflow-y-auto bg-slate-50/60">
          {tickets.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-4">{emptyScopeMessage}</p>
          ) : numbers.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-4">
              Digite o 1º número sorteado acima para filtrar e acompanhar os volantes ao vivo.
            </p>
          ) : matchingTickets.length === 0 ? (
            <p className="text-xs font-semibold text-slate-600 text-center py-4">
              Nenhum volante possui {numbers.length === 1 ? 'a dezena informada' : 'as dezenas informadas'} até agora.
            </p>
          ) : (
            matchingTickets.map(ticket => {
              const winner = isWinningHits(ticket.hits);
              return (
                <div
                  key={ticket.id}
                  className={`rounded-xl border p-2.5 space-y-2 transition ${
                    winner
                      ? 'bg-emerald-50 border-emerald-400 shadow-xs'
                      : 'bg-white border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="min-w-0">
                      <span className="text-xs font-black text-slate-900">{ticket.label}</span>
                      {ticket.contestLabel && (
                        <span className="ml-1.5 text-[10px] font-bold text-slate-500">
                          {ticket.contestLabel}
                        </span>
                      )}
                      {ticket.subtitle && (
                        <p className="text-[10px] text-slate-500 truncate">{ticket.subtitle}</p>
                      )}
                    </div>
                    <span
                      className={`text-[10px] font-black px-2 py-0.5 rounded-full whitespace-nowrap ${
                        winner
                          ? 'bg-emerald-600 text-white'
                          : 'bg-amber-100 text-amber-900 border border-amber-300'
                      }`}
                    >
                      {getPrizeBadgeLabel(ticket.hits)}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1">
                    {ticket.numbers.map(n => {
                      const isHit = numbersSet.has(n);
                      return (
                        <span
                          key={n}
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-black tabular-nums ${
                            isHit
                              ? 'bg-emerald-600 text-white ring-2 ring-amber-300 shadow-xs'
                              : 'bg-slate-100 text-slate-500 border border-slate-200'
                          }`}
                        >
                          {String(n).padStart(2, '0')}
                        </span>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
