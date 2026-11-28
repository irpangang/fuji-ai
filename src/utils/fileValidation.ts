import { DOCX_MIME } from '../types';

export const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_AVATAR_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB

const ALLOWED_FILE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  DOCX_MIME,
  'text/plain',
  'text/markdown',
  'text/csv',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
]);

export function resolveFileMimeType(file: File): string {
  if (file.type) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.docx')) return DOCX_MIME;
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'text/plain';
}

const ALLOWED_AVATAR_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function validateUploadFile(file: File, isAvatar = false): string | null {
  if (isAvatar) {
    if (!ALLOWED_AVATAR_MIMES.has(file.type)) {
      return 'Foto profil hanya mendukung format gambar PNG, JPG/JPEG, WEBP, atau GIF.';
    }
    if (file.size > MAX_AVATAR_SIZE_BYTES) {
      return 'Ukuran foto profil maksimal 2 MB.';
    }
    return null;
  }

  const lower = file.name.toLowerCase();
  if (
    !ALLOWED_FILE_MIMES.has(file.type) &&
    !lower.endsWith('.md') &&
    !lower.endsWith('.txt') &&
    !lower.endsWith('.csv') &&
    !lower.endsWith('.docx')
  ) {
    return `Tipe file "${file.type || file.name}" tidak didukung. Gunakan gambar, PDF, DOCX, teks/CSV/MD, atau audio.`;
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'Ukuran file maksimal 20 MB.';
  }
  return null;
}
