import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';
import { FIREBASE_STORAGE_ENABLED, storage } from '../lib/firebase';
import { createUploadedFileDoc, deleteUploadedFileDoc } from './firestoreService';
import { resolveFileMimeType, validateUploadFile } from '../utils/fileValidation';

export { resolveFileMimeType, validateUploadFile };

export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Gagal membaca file lokal.'));
    reader.readAsDataURL(file);
  });
}

export async function uploadUserFileToStorage(uid: string, file: File, isAvatar = false) {
  if (!FIREBASE_STORAGE_ENABLED || !storage) {
    throw new Error('Firebase Storage sementara belum diaktifkan.');
  }

  const validationErr = validateUploadFile(file, isAvatar);
  if (validationErr) {
    throw new Error(validationErr);
  }

  const resolvedMime = resolveFileMimeType(file);
  const safeName = `${Date.now()}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const folder = isAvatar ? 'avatars' : 'files';
  const storagePath = `users/${uid}/${folder}/${safeName}`;
  const storageRef = ref(storage, storagePath);

  await uploadBytes(storageRef, file, {
    contentType: resolvedMime,
  });
  const downloadUrl = await getDownloadURL(storageRef);

  if (!isAvatar) {
    await createUploadedFileDoc({
      userId: uid,
      name: file.name,
      mimeType: resolvedMime,
      sizeBytes: file.size,
      storagePath,
      downloadUrl,
    });
  }

  return { storagePath, downloadUrl };
}

export async function removeUserFileFromStorage(fileId: string, storagePath: string) {
  if (FIREBASE_STORAGE_ENABLED && storage && storagePath) {
    try {
      await deleteObject(ref(storage, storagePath));
    } catch (err) {
      console.warn('Storage delete warning:', err);
    }
  }
  await deleteUploadedFileDoc(fileId);
}
