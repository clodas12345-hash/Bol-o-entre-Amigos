import { useState, useEffect, useMemo } from 'react';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { FileText, Image as ImageIcon, Upload, Download, Trash2, Sparkles, X, CheckCircle2 } from 'lucide-react';
import { useToast } from './NotificationManager';
import { isQuotaError } from '../lib/firebase';
import { getApiUrl, safeFetchJson } from '../lib/apiHelper';
import {
  ACCEPT_PDF_AND_ANY_IMAGE,
  compressImage,
  getBase64Size,
  inferImageMimeType,
  isAnyImageFile,
  isPdfFile,
  readFileAsDataUrl
} from '../lib/imageUtils';
import {
  attachResultPdfToGames,
  removeResultPdfFromGame,
  extractContestNumFromGame,
  extractNumbersFromGame
} from '../lib/pdfReceiptMatcher';

interface TicketAndResultModalProps {
  game: any;
  initialTab?: 'ticket' | 'result_pdf';
  canEdit?: boolean;
  onClose: () => void;
  onOpenAiBatchUpload?: () => void;
}

export default function TicketAndResultModal({
  game,
  initialTab,
  canEdit = false,
  onClose,
  onOpenAiBatchUpload
}: TicketAndResultModalProps) {
  const { addToast } = useToast();

  const [localGame, setLocalGame] = useState<any>(game);
  useEffect(() => {
    setLocalGame(game);
  }, [game]);

  const hasTicketImage = Boolean(localGame?.receiptURL);
  const hasResultPdf = Boolean(localGame?.resultPdfUrl);

  const [activeTab, setActiveTab] = useState<'ticket' | 'result_pdf'>(() => {
    if (initialTab) return initialTab;
    if (game?.receiptURL) return 'ticket';
    if (game?.resultPdfUrl) return 'result_pdf';
    return 'result_pdf';
  });

  const [isUploadingPdf, setIsUploadingPdf] = useState(false);
  const [isRemovingPdf, setIsRemovingPdf] = useState(false);

  const contestNum = extractContestNumFromGame(localGame);
  const numbers = useMemo(() => extractNumbersFromGame(localGame), [localGame]);

  const resultUrl: string = localGame?.resultPdfUrl || '';
  const resultMime: string = localGame?.resultPdfMimeType || (resultUrl.startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');
  const isResultPdfFile = resultMime === 'application/pdf' || resultUrl.startsWith('data:application/pdf');
  const resultFileName: string = localGame?.resultPdfName || `resultado_conc_${contestNum || 'aposta'}.pdf`;

  // Gera Blob URL segura para pré-visualização e download de PDF
  const pdfBlobUrl = useMemo(() => {
    if (!resultUrl || !isResultPdfFile) return null;
    try {
      const base64Part = resultUrl.includes(',') ? resultUrl.split(',')[1] : resultUrl;
      const binary = atob(base64Part);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: 'application/pdf' });
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  }, [resultUrl, isResultPdfFile]);

  useEffect(() => {
    return () => {
      if (pdfBlobUrl) {
        URL.revokeObjectURL(pdfBlobUrl);
      }
    };
  }, [pdfBlobUrl]);

  const handleUploadDirectPdf = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !localGame?.id) return;

    const isPdf = isPdfFile(file);
    const isImage = isAnyImageFile(file);
    if (!isPdf && !isImage) {
      addToast('Selecione um arquivo PDF ou qualquer formato de imagem/foto (JPG, PNG, WEBP, HEIC, etc.).', 'error');
      return;
    }

    setIsUploadingPdf(true);
    try {
      let dataUrl = '';
      let mimeType = isPdf ? 'application/pdf' : inferImageMimeType(file);

      if (isImage) {
        try {
          dataUrl = await compressImage(file, 1400, 0.78);
          mimeType = 'image/jpeg';
        } catch {
          // Formatos como HEIC/HEIF/TIFF que o browser não decodifica nativamente: normaliza via servidor (Sharp)
          const rawDataUrl = await readFileAsDataUrl(file);
          const normRes = await safeFetchJson<{ success: boolean; dataUrl?: string; mimeType?: string }>(
            getApiUrl('/api/lotofacil/normalize-image'),
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                imageBase64: rawDataUrl,
                fileName: file.name,
                mimeType: inferImageMimeType(file)
              })
            },
            30000
          );
          if (normRes.success && normRes.data?.dataUrl) {
            dataUrl = normRes.data.dataUrl;
            mimeType = normRes.data.mimeType || 'image/jpeg';
          } else {
            dataUrl = rawDataUrl;
            mimeType = inferImageMimeType(file);
          }
        }
      } else {
        dataUrl = await readFileAsDataUrl(file);
        mimeType = 'application/pdf';
      }

      const existingBytes = localGame.receiptURL ? getBase64Size(String(localGame.receiptURL)) : 0;
      const newBytes = getBase64Size(dataUrl);
      if (existingBytes + newBytes > 950_000) {
        addToast('Arquivo muito grande para este volante (limite 1MB). Se for PDF com várias páginas, use "Anexar Lote com IA".', 'error');
        return;
      }

      const { attachedCount } = await attachResultPdfToGames([
        {
          game: localGame,
          dataUrl,
          fileName: file.name,
          mimeType,
          summary: `Anexado manualmente ao volante${contestNum ? ` · Conc. #${contestNum}` : ''}`
        }
      ]);

      if (attachedCount > 0) {
        setLocalGame((prev: any) => ({
          ...prev,
          resultPdfUrl: dataUrl,
          resultPdfName: file.name,
          resultPdfMimeType: mimeType,
          resultPdfSummary: `Anexado manualmente ao volante${contestNum ? ` · Conc. #${contestNum}` : ''}`
        }));
        setActiveTab('result_pdf');
        addToast(
          isPdf ? 'PDF do resultado anexado ao volante com sucesso!' : 'Imagem do resultado anexada ao volante com sucesso!',
          'success'
        );
      }
    } catch (err: any) {
      console.error('Erro ao anexar comprovante ao volante:', err);
      if (isQuotaError(err)) {
        addToast('Limite de cota atingido no banco de dados.', 'error');
      } else {
        addToast(err?.message || 'Erro ao anexar comprovante ao volante.', 'error');
      }
    } finally {
      setIsUploadingPdf(false);
    }
  };

  const handleRemovePdf = async () => {
    if (!localGame?.id || isRemovingPdf) return;
    setIsRemovingPdf(true);
    try {
      await removeResultPdfFromGame(String(localGame.id));
      setLocalGame((prev: any) => ({
        ...prev,
        resultPdfUrl: null,
        resultPdfName: null,
        resultPdfMimeType: null,
        resultPdfSummary: null,
        resultPdfHitsCount: null,
        resultPdfPrizeAmount: null
      }));
      addToast('PDF do resultado removido deste volante.', 'info');
    } catch (err: any) {
      console.error('Erro ao remover PDF:', err);
      addToast('Não foi possível remover o PDF.', 'error');
    } finally {
      setIsRemovingPdf(false);
    }
  };

  const handleDownloadOrSharePdf = async () => {
    if (!resultUrl) return;
    try {
      if (Capacitor.isNativePlatform()) {
        const cleanB64 = resultUrl.includes(',') ? resultUrl.split(',')[1] : resultUrl;
        const safeName = resultFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const written = await Filesystem.writeFile({
          path: safeName,
          data: cleanB64,
          directory: Directory.Cache
        });
        await Share.share({
          title: `Comprovante ${contestNum ? `#${contestNum}` : ''}`,
          url: written.uri
        });
        return;
      }

      const href = pdfBlobUrl || resultUrl;
      const link = document.createElement('a');
      link.href = href;
      link.download = resultFileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      console.error('Erro ao baixar/abrir comprovante:', err);
      addToast('Não foi possível abrir o arquivo neste dispositivo.', 'error');
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 animate-in fade-in duration-150">
      <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden border border-slate-200">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h3 className="font-bold text-slate-900 text-base leading-tight">
              Bilhete &amp; Resultado do Volante
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums truncate">
              {contestNum ? `Concurso #${contestNum}` : String(localGame?.contest || 'Aposta')}
              {localGame?.month ? ` · Mês ${localGame.month}` : ''}
              {numbers.length > 0 ? ` · ${numbers.length} dezenas` : ''}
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

        {/* Dezenas resumidas do volante */}
        {numbers.length > 0 && (
          <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap gap-1.5 items-center shrink-0">
            <span className="text-[11px] font-semibold text-slate-600 mr-1">Dezenas:</span>
            {numbers.map((n) => (
              <span
                key={n}
                className="w-6 h-6 rounded-full bg-white border border-slate-300 text-slate-800 text-[11px] font-bold flex items-center justify-center tabular-nums"
              >
                {String(n).padStart(2, '0')}
              </span>
            ))}
          </div>
        )}

        {/* Abas de visualização */}
        <div className="px-5 pt-2.5 bg-slate-50/70 border-b border-slate-200 flex items-center justify-between gap-2 flex-wrap shrink-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('ticket')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === 'ticket'
                  ? 'border-slate-900 text-slate-900 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>Imagem do Jogo</span>
              {hasTicketImage && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('result_pdf')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === 'result_pdf'
                  ? 'border-emerald-700 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Resultado</span>
              {hasResultPdf && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
            </button>
          </div>

          {canEdit && onOpenAiBatchUpload && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenAiBatchUpload();
              }}
              className="mb-1 text-xs font-semibold text-emerald-800 hover:text-emerald-950 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-3 py-1.5 rounded-lg transition cursor-pointer flex items-center gap-1.5 whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Anexar Lote com IA</span>
            </button>
          )}
        </div>

        {/* Conteúdo */}
        <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4">
          {activeTab === 'ticket' ? (
            hasTicketImage ? (
              <div className="bg-slate-100 rounded-xl p-2 flex items-center justify-center">
                <img
                  src={localGame.receiptURL}
                  alt="Bilhete oficial da aposta"
                  className="max-h-[60vh] object-contain rounded-lg"
                />
              </div>
            ) : (
              <div className="py-12 px-4 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl">
                <ImageIcon className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                <p className="text-sm font-semibold text-slate-700">
                  Este volante foi cadastrado sem foto de bilhete
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  Você pode anexar ou consultar o PDF do resultado na aba ao lado.
                </p>
              </div>
            )
          ) : (
            <>
              {hasResultPdf ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-emerald-50/70 border border-emerald-200 rounded-xl px-3.5 py-2.5">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900 truncate">
                        {resultFileName}
                      </p>
                      <p className="text-[11px] text-emerald-800 mt-0.5 tabular-nums">
                        {localGame.resultPdfSummary || 'Comprovante anexado ao volante'}
                        {localGame.resultPdfHitsCount ? ` · ${localGame.resultPdfHitsCount} acertos` : ''}
                        {localGame.resultPdfPrizeAmount ? ` · R$ ${Number(localGame.resultPdfPrizeAmount).toFixed(2)}` : ''}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={handleDownloadOrSharePdf}
                        className="min-h-[38px] px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Abrir / Baixar</span>
                      </button>

                      {canEdit && (
                        <button
                          type="button"
                          onClick={handleRemovePdf}
                          disabled={isRemovingPdf}
                          title="Remover PDF anexado"
                          className="min-h-[38px] px-2.5 py-1.5 bg-white hover:bg-red-50 text-red-600 border border-slate-200 hover:border-red-200 text-xs font-semibold rounded-lg transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isResultPdfFile ? (
                    pdfBlobUrl ? (
                      <div className="border border-slate-200 rounded-xl overflow-hidden bg-slate-100">
                        <iframe
                          src={pdfBlobUrl}
                          title={resultFileName}
                          className="w-full h-[52vh] bg-white"
                        />
                      </div>
                    ) : (
                      <div className="p-6 text-center bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600">
                        Use o botão <strong>Abrir / Baixar</strong> acima para visualizar o documento PDF.
                      </div>
                    )
                  ) : (
                    <div className="bg-slate-100 rounded-xl p-2 flex items-center justify-center">
                      <img
                        src={resultUrl}
                        alt="Comprovante do resultado"
                        className="max-h-[55vh] object-contain rounded-lg"
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div className="py-10 px-5 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl space-y-2">
                  <FileText className="w-9 h-9 text-slate-400 mx-auto" />
                  <p className="text-sm font-semibold text-slate-800">
                    Nenhum comprovante de resultado anexado a este volante
                  </p>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    {canEdit
                      ? 'Anexe um PDF ou foto/imagem em qualquer formato (JPG, PNG, WEBP, HEIC, etc.) ou envie em lote para a IA vincular automaticamente.'
                      : 'Quando o administrador anexar o comprovante de resultado em PDF ou imagem, ele aparecerá aqui.'}
                  </p>
                </div>
              )}

              {/* Upload direto para este volante */}
              {canEdit && (
                <div className="pt-1 flex flex-col sm:flex-row gap-2.5">
                  <label className="flex-1 min-h-[44px] px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold rounded-xl transition flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap">
                    <Upload className="w-4 h-4 shrink-0" />
                    <span>
                      {isUploadingPdf
                        ? 'Convertendo e anexando...'
                        : hasResultPdf
                        ? 'Substituir PDF ou Imagem'
                        : 'Adicionar PDF ou Imagem do Resultado'}
                    </span>
                    <input
                      type="file"
                      accept={ACCEPT_PDF_AND_ANY_IMAGE}
                      onChange={handleUploadDirectPdf}
                      disabled={isUploadingPdf}
                      className="hidden"
                    />
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
