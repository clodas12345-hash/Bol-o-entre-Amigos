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

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Falha ao ler arquivo ${file.name || ''}`.trim()));
    reader.readAsDataURL(file);
  });
}

/**
 * Comprime uma imagem utilizando o Canvas API para garantir que o tamanho do Base64
 * seja compatível com os limites do Firestore (1MB) e melhore a velocidade de upload.
 */
export async function compressImage(file: File, maxWidth = 1024, quality = 0.6): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!isAnyImageFile(file)) {
      reject(new Error('O arquivo não é uma imagem válida.'));
      return;
    }

    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = (event) => {
      const img = new Image();
      img.src = event.target?.result as string;
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;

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
          reject(new Error('Não foi possível obter o contexto do canvas.'));
          return;
        }

        // Fundo branco para evitar fundo preto ao converter PNG/WebP transparente para JPEG
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        // Exporta como JPEG comprimido
        const compressedBase64 = canvas.toDataURL('image/jpeg', quality);
        resolve(compressedBase64);
      };
      img.onerror = (err) => reject(err);
    };
    reader.onerror = (err) => reject(err);
  });
}

/**
 * Verifica o tamanho aproximado de uma string Base64 em bytes.
 */
export function getBase64Size(base64String: string): number {
  const padding = base64String.endsWith('==') ? 2 : base64String.endsWith('=') ? 1 : 0;
  return (base64String.length * 3) / 4 - padding;
}
