/**
 * Utilitários para processamento e compressão de imagens no cliente (browser).
 */

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'jfif',
  'pjpeg',
  'pjp',
  'png',
  'webp',
  'heic',
  'heif',
  'avif',
  'bmp',
  'gif',
  'tif',
  'tiff',
  'svg',
  'ico',
  'dng',
  'raw'
]);

export const ACCEPT_PDF_AND_ANY_IMAGE =
  'application/pdf,.pdf,image/*,.jpg,.jpeg,.jfif,.png,.webp,.heic,.heif,.avif,.bmp,.gif,.tif,.tiff,.svg,.dng';

export const ACCEPT_ANY_IMAGE =
  'image/*,.jpg,.jpeg,.jfif,.png,.webp,.heic,.heif,.avif,.bmp,.gif,.tif,.tiff,.svg,.dng';

export function getFileExtension(fileName?: string): string {
  if (!fileName) return '';
  const parts = fileName.toLowerCase().trim().split('.');
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

export function isPdfFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);
  return mime === 'application/pdf' || ext === 'pdf';
}

export function isAnyImageFile(file: File): boolean {
  if (!file) return false;
  if (isPdfFile(file)) return false;
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/')) return true;
  const ext = getFileExtension(file.name);
  if (IMAGE_EXTENSIONS.has(ext)) return true;
  // Alguns seletores de câmera no Android/iOS retornam MIME vazio sem extensão explícita
  if (!mime && !ext) return true;
  return false;
}

export function inferImageMimeType(file: File): string {
  const mime = (file.type || '').toLowerCase().trim();
  if (mime.startsWith('image/')) return mime;
  const ext = getFileExtension(file.name);
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'heic':
      return 'image/heic';
    case 'heif':
      return 'image/heif';
    case 'avif':
      return 'image/avif';
    case 'bmp':
      return 'image/bmp';
    case 'gif':
      return 'image/gif';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    case 'svg':
      return 'image/svg+xml';
    case 'jpg':
    case 'jpeg':
    case 'jfif':
    case 'pjpeg':
    case 'pjp':
    default:
      return 'image/jpeg';
  }
}

export function readFileAsDataUrl(file: File, timeoutMs = 12000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const reader = new FileReader();
    const cleanup = () => {
      clearTimeout(timer);
      reader.onloadend = null;
      reader.onerror = null;
      reader.onabort = null;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        reader.abort();
      } catch {}
      cleanup();
      reject(new Error(`Timeout (${Math.round(timeoutMs / 1000)}s) ao ler o arquivo ${file.name || ''}`.trim()));
    }, timeoutMs);

    reader.onloadend = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(String(reader.result || ''));
    };
    reader.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Falha ao ler arquivo ${file.name || ''}`.trim()));
    };
    reader.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Leitura abortada do arquivo ${file.name || ''}`.trim()));
    };

    try {
      reader.readAsDataURL(file);
    } catch (err: any) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(`Falha ao iniciar leitura de ${file.name || ''}`.trim()));
    }
  });
}

/**
 * Comprime uma imagem utilizando o Canvas API para garantir que o tamanho do Base64
 * seja compatível com os limites do Firestore (1MB) e melhore a velocidade de upload.
 */
export async function compressImage(
  file: File,
  maxWidth = 1024,
  quality = 0.6,
  timeoutMs = 15000
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!isAnyImageFile(file)) {
      reject(new Error('O arquivo não é uma imagem válida.'));
      return;
    }

    let settled = false;
    let img: HTMLImageElement | null = null;
    const reader = new FileReader();

    const cleanup = () => {
      clearTimeout(timer);
      reader.onload = null;
      reader.onerror = null;
      reader.onabort = null;
      if (img) {
        img.onload = null;
        img.onerror = null;
        img.src = '';
        img = null;
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (dataUrl: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(dataUrl);
    };

    const timer = setTimeout(() => {
      try {
        reader.abort();
      } catch {}
      fail(new Error(`Timeout (${Math.round(timeoutMs / 1000)}s) ao comprimir imagem ${file.name || ''}`.trim()));
    }, timeoutMs);

    reader.onload = (event) => {
      if (settled) return;
      const src = event.target?.result;
      if (typeof src !== 'string' || !src) {
        fail(new Error('Falha ao decodificar conteúdo da imagem.'));
        return;
      }

      img = new Image();
      img.onload = () => {
        if (settled || !img) return;
        try {
          const canvas = document.createElement('canvas');
          let width = img.naturalWidth || img.width;
          let height = img.naturalHeight || img.height;

          if (!width || !height) {
            fail(new Error('Dimensões inválidas ao ler a imagem.'));
            return;
          }

          // Redimensiona mantendo a proporção se for maior que o limite
          if (width > maxWidth || height > maxWidth) {
            if (width > height) {
              height = Math.round((height * maxWidth) / width);
              width = maxWidth;
            } else {
              width = Math.round((width * maxWidth) / height);
              height = maxWidth;
            }
          }

          canvas.width = width;
          canvas.height = height;

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            fail(new Error('Não foi possível obter o contexto do canvas.'));
            return;
          }

          // Fundo branco para evitar fundo preto ao converter PNG/WebP transparente para JPEG
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);

          // Exporta como JPEG comprimido e libera a memória do canvas
          const compressedBase64 = canvas.toDataURL('image/jpeg', quality);
          canvas.width = 0;
          canvas.height = 0;
          succeed(compressedBase64);
        } catch (canvasErr: any) {
          fail(canvasErr instanceof Error ? canvasErr : new Error(String(canvasErr || 'Erro ao comprimir imagem')));
        }
      };
      img.onerror = () => fail(new Error(`Formato de imagem não suportado pelo navegador (${file.name || 'imagem'}).`));
      img.src = src;
    };
    reader.onerror = () => fail(new Error(`Erro ao ler arquivo de imagem ${file.name || ''}`.trim()));
    reader.onabort = () => fail(new Error(`Compressão abortada para ${file.name || ''}`.trim()));

    try {
      reader.readAsDataURL(file);
    } catch (err: any) {
      fail(err instanceof Error ? err : new Error(String(err || 'Erro ao iniciar leitura da imagem')));
    }
  });
}

/**
 * Verifica o tamanho aproximado de uma string Base64 em bytes.
 */
export function getBase64Size(base64String: string): number {
  const padding = base64String.endsWith('==') ? 2 : base64String.endsWith('=') ? 1 : 0;
  return (base64String.length * 3) / 4 - padding;
}
