import { Sparkles, X } from 'lucide-react';
import ResultPdfUploadPanel from './ResultPdfUploadPanel';

interface ResultPdfBatchModalProps {
  games: any[];
  onClose: () => void;
  onAttached?: (count: number) => void;
}

export default function ResultPdfBatchModal({
  games,
  onClose,
  onAttached
}: ResultPdfBatchModalProps) {
  return (
    <div className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 animate-in fade-in duration-150">
      <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden border border-slate-200">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
          <div>
            <p className="text-xs font-semibold text-emerald-700 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" />
              <span>Reconhecimento Automático por IA</span>
            </p>
            <h3 className="text-base sm:text-lg font-bold text-slate-900 mt-0.5">
              Anexar PDFs ou Imagens de Resultado aos Volantes
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Envie PDFs (únicos ou multipágina) ou fotos/imagens em qualquer formato. A IA lê o concurso e as dezenas e vincula ao volante certo.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ResultPdfUploadPanel
          games={games}
          onClose={onClose}
          onAttached={onAttached}
        />
      </div>
    </div>
  );
}
