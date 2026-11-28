import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Download,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Lock,
  Mic,
  MicOff,
  Play,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import type { UploadedFileDoc, UserProfile } from '../types';
import { FIREBASE_STORAGE_ENABLED } from '../lib/firebase';
import { formatTimestamp, recordUsageAndIncrementQuota } from '../services/firestoreService';
import {
  fileToBase64,
  removeUserFileFromStorage,
  resolveFileMimeType,
  uploadUserFileToStorage,
  validateUploadFile,
} from '../services/storageService';
import {
  formatMicrophoneError,
  isBrowserSpeechRecognitionSupported,
  normalizeAudioMime,
  useMicrophone,
} from '../hooks/useMicrophone';
import {
  base64ToAudioBlobUrl,
  isBrowserSpeechSynthesisSupported,
  revokeAudioBlobUrl,
  speakWithBrowserSynthesis,
  stopBrowserSpeechSynthesis,
} from '../utils/audioPlayback';
import { ActionableErrorAlert } from './ActionableErrorAlert';
import {
  captureAndLogError,
  fetchWithTimeout,
  parseAndTrackApiError,
  type ActionableError,
  type RecoveryTarget,
} from '../utils/logger';

interface MultimodalStudioProps {
  firebaseUser: FirebaseUser;
  userProfile: UserProfile;
  uploadedFiles: UploadedFileDoc[];
  onNavigate?: (target: RecoveryTarget) => void;
}

export function MultimodalStudio({
  firebaseUser,
  userProfile,
  uploadedFiles,
  onNavigate,
}: MultimodalStudioProps) {
  const [activeTab, setActiveTab] = useState<'document' | 'voice' | 'tts' | 'image' | 'files'>('document');
  const [error, setError] = useState<ActionableError | null>(null);
  const [busy, setBusy] = useState(false);

  // Document & Vision state
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docPrompt, setDocPrompt] = useState('Ekstrak ringkasan, poin utama, dan entitas penting dari file ini.');
  const [structuredMode, setStructuredMode] = useState(true);
  const [docResult, setDocResult] = useState<{
    structured?: { summary?: string; keyPoints?: string[]; entities?: string[]; answer?: string };
    text?: string;
  } | null>(null);

  // Voice & STT state
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [transcript, setTranscript] = useState('');
  const [voiceReplyText, setVoiceReplyText] = useState('');
  const [voiceReplyAudioUrl, setVoiceReplyAudioUrl] = useState<string | null>(null);
  const [voiceConversationMode, setVoiceConversationMode] = useState(true);
  const {
    permissionState: micPermission,
    keepWarm: micKeepWarm,
    setKeepWarm: setMicKeepWarm,
    isRecording,
    isBrowserListening,
    requestPermanentPermission,
    startRecording,
    stopRecording,
    startBrowserDictation,
    stopBrowserDictation,
  } = useMicrophone();

  // TTS state
  const [ttsText, setTtsText] = useState('Selamat datang di FUJI AI, platform kecerdasan buatan multimodal terpadu.');
  const [ttsVoice, setTtsVoice] = useState<'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr'>('Kore');
  const [ttsStyle, setTtsStyle] = useState('Jelas, hangat, dan profesional');
  const [ttsExpressive, setTtsExpressive] = useState(false);
  const [ttsAudioUrl, setTtsAudioUrl] = useState<string | null>(null);
  const [ttsAudioMime, setTtsAudioMime] = useState<string>('audio/wav');
  const [ttsSourceNote, setTtsSourceNote] = useState<string | null>(null);
  const [isBrowserSpeaking, setIsBrowserSpeaking] = useState(false);

  // File manager upload state
  const [storageNotice, setStorageNotice] = useState<string | null>(null);

  useEffect(() => {
    return () => revokeAudioBlobUrl(ttsAudioUrl);
  }, [ttsAudioUrl]);

  useEffect(() => {
    return () => revokeAudioBlobUrl(voiceReplyAudioUrl);
  }, [voiceReplyAudioUrl]);

  useEffect(() => {
    return () => stopBrowserSpeechSynthesis();
  }, []);

  const checkQuotaBeforeCall = () => {
    if (userProfile.status === 'blocked') {
      throw new Error('Akun Anda sedang diblokir oleh administrator.');
    }
    if (userProfile.dailyUsed >= userProfile.dailyLimit) {
      throw new Error('Kuota harian Anda telah habis.');
    }
    if (userProfile.monthlyUsed >= userProfile.monthlyLimit) {
      throw new Error('Kuota bulanan Anda telah habis.');
    }
  };

  const handleAnalyzeDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docFile) return;
    setError(null);
    setBusy(true);
    try {
      checkQuotaBeforeCall();
      const validationErr = validateUploadFile(docFile, false);
      if (validationErr) throw new Error(validationErr);

      const base64 = await fileToBase64(docFile);
      const idToken = await firebaseUser.getIdToken();
      const res = await fetchWithTimeout(
        '/api/ai/analyze-document',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            prompt: docPrompt,
            fileName: docFile.name,
            mimeType: resolveFileMimeType(docFile),
            dataBase64: base64,
            structuredExtraction: structuredMode,
            dailyLimit: userProfile.dailyLimit,
          }),
        },
        { timeoutMs: 60_000, source: '/api/ai/analyze-document' }
      );
      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/ai/analyze-document', 'Gagal menganalisis file.');
      }
      const data = await res.json();
      setDocResult(data);

      void recordUsageAndIncrementQuota({
        userProfile,
        model: data.model || 'gemini-4-hydrogen',
        feature: docFile.type.startsWith('image/') ? 'vision' : 'document',
        promptTokens: data.usage?.promptTokens || 0,
        outputTokens: data.usage?.outputTokens || 0,
        totalTokens: data.usage?.totalTokens || 0,
        latencyMs: data.usage?.latencyMs || 0,
        status: 'success',
      }).catch((usageErr) => {
        console.warn('[MultimodalStudio] Gagal mencatat kuota analisis dokumen:', usageErr);
      });
    } catch (err) {
      setError(
        captureAndLogError(err, { source: '/api/ai/analyze-document', category: 'GEMINI_API_FAILURE' })
      );
    } finally {
      setBusy(false);
    }
  };

  const runVoiceConversationTurn = async (spokenText: string) => {
    const idToken = await firebaseUser.getIdToken();
    const controller = new AbortController();
    const chatRes = await fetchWithTimeout(
      '/api/ai/chat/stream',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          model: 'gemini-4-hydrogen',
          message: spokenText,
          systemInstruction: 'Jawab secara ringkas, natural, dan siap dibacakan sebagai percakapan suara.',
          thinkingLevel: 'LOW',
          dailyLimit: userProfile.dailyLimit,
        }),
      },
      { timeoutMs: 45_000, source: '/api/ai/chat/stream' }
    );
    if (!chatRes.ok || !chatRes.body) {
      throw await parseAndTrackApiError(chatRes, '/api/ai/chat/stream', 'Gagal mendapatkan jawaban suara AI.');
    }

    const streamReader = chatRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let reply = '';
    let usedModel = 'gemini-4-hydrogen';
    let usageMeta = { promptTokens: 0, outputTokens: 0, totalTokens: 0, latencyMs: 0 };

    const handleSseBlock = (block: string) => {
      for (const line of block.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const rawJson = line.slice(6).trim();
        if (!rawJson) continue;
        let parsed: {
          error?: string;
          httpStatus?: number;
          errorCode?: string;
          text?: string;
          done?: boolean;
          usage?: typeof usageMeta & { usedModel?: string };
        };
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          continue;
        }
        if (parsed.error) {
          const sseErr = new Error(parsed.error) as Error & { httpStatus?: number; code?: string };
          if (typeof parsed.httpStatus === 'number') sseErr.httpStatus = parsed.httpStatus;
          if (typeof parsed.errorCode === 'string') sseErr.code = parsed.errorCode;
          throw sseErr;
        }
        if (parsed.text) reply += parsed.text;
        if (parsed.done && parsed.usage) {
          usedModel = parsed.usage.usedModel || usedModel;
          usageMeta = parsed.usage;
        }
      }
    };

    let streamTimedOut = false;
    const armTimer = () =>
      setTimeout(() => {
        streamTimedOut = true;
        controller.abort();
      }, 60_000);
    let timer = armTimer();
    try {
      while (true) {
        const { done, value } = await streamReader.read();
        clearTimeout(timer);
        if (done) break;
        timer = armTimer();
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          handleSseBlock(p);
        }
      }
    } catch (readErr) {
      clearTimeout(timer);
      if (streamTimedOut) {
        throw Object.assign(
          new Error('Stream voice conversation melebihi batas waktu tunggu (60 detik).'),
          { name: 'TimeoutError', code: 'NETWORK_TIMEOUT' }
        );
      }
      throw readErr;
    } finally {
      clearTimeout(timer);
    }
    if (buf.trim()) {
      handleSseBlock(buf);
    }

    setVoiceReplyText(reply);

    if (reply.trim()) {
      void recordUsageAndIncrementQuota({
        userProfile,
        model: usedModel,
        feature: 'chat',
        promptTokens: usageMeta.promptTokens || 0,
        outputTokens: usageMeta.outputTokens || 0,
        totalTokens: usageMeta.totalTokens || 0,
        latencyMs: usageMeta.latencyMs || 0,
        status: 'success',
      }).catch((usageErr) => {
        console.warn('[MultimodalStudio] Gagal mencatat kuota voice chat:', usageErr);
      });

      try {
        const ttsRes = await fetchWithTimeout(
          '/api/ai/tts',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              requestId: crypto.randomUUID(),
              text: reply.slice(0, 2000),
              voiceName: ttsVoice,
              dailyLimit: userProfile.dailyLimit,
            }),
          },
          { timeoutMs: 45_000, source: '/api/ai/tts' }
        );
        if (!ttsRes.ok) {
          throw await parseAndTrackApiError(ttsRes, '/api/ai/tts', 'Gagal menghasilkan audio balasan TTS.');
        }
        const ttsData = await ttsRes.json();
        if (!ttsData.audioBase64) {
          throw new Error('Server tidak mengembalikan audio balasan TTS.');
        }
        const replyBlobUrl = base64ToAudioBlobUrl(
          ttsData.audioBase64,
          ttsData.mimeType || 'audio/wav'
        );
        setVoiceReplyAudioUrl(replyBlobUrl);

        void recordUsageAndIncrementQuota({
          userProfile,
          model: ttsData.model || 'gemini-3.8-flash-lite-tts',
          feature: 'tts',
          promptTokens: ttsData.usage?.promptTokens || 0,
          outputTokens: ttsData.usage?.outputTokens || 0,
          totalTokens: ttsData.usage?.totalTokens || 0,
          latencyMs: ttsData.usage?.latencyMs || 0,
          status: 'success',
        }).catch((usageErr) => {
          console.warn('[MultimodalStudio] Gagal mencatat kuota TTS voice chat:', usageErr);
        });
      } catch (ttsErr) {
        const trackedTts = captureAndLogError(ttsErr, { source: '/api/ai/tts', category: 'GEMINI_API_FAILURE' });
        if (isBrowserSpeechSynthesisSupported()) {
          speakWithBrowserSynthesis(reply, {
            onStart: () => setIsBrowserSpeaking(true),
            onEnd: () => setIsBrowserSpeaking(false),
            onError: () => setIsBrowserSpeaking(false),
          });
        } else {
          setError(trackedTts);
        }
      }
    }
  };

  const processAudioBlob = async (blob: Blob, mimeType: string) => {
    setError(null);
    setBusy(true);
    setVoiceReplyText('');
    setVoiceReplyAudioUrl(null);
    stopBrowserSpeechSynthesis();
    try {
      checkQuotaBeforeCall();
      const reader = new FileReader();
      const base64 = await new Promise<string>((resolve, reject) => {
        reader.onload = () => {
          const s = String(reader.result || '');
          resolve(s.slice(s.indexOf(',') + 1));
        };
        reader.onerror = () => reject(new Error('Gagal membaca file audio.'));
        reader.readAsDataURL(blob);
      });

      const idToken = await firebaseUser.getIdToken();
      const res = await fetchWithTimeout(
        '/api/ai/transcribe',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            mimeType: normalizeAudioMime(mimeType),
            dataBase64: base64,
            languageHint: 'Indonesian',
            dailyLimit: userProfile.dailyLimit,
          }),
        },
        { timeoutMs: 45_000, source: '/api/ai/transcribe' }
      );
      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/ai/transcribe', 'Gagal transkripsi audio.');
      }
      const data = await res.json();
      const text = String(data.transcript || '').trim();
      setTranscript(text);

      if (!text) {
        throw new Error('Tidak ada ucapan yang terdeteksi dalam audio. Coba rekam ulang lebih jelas.');
      }

      void recordUsageAndIncrementQuota({
        userProfile,
        model: data.model || 'gemini-3.5-transcribe',
        feature: 'transcribe',
        promptTokens: data.usage?.promptTokens || 0,
        outputTokens: data.usage?.outputTokens || 0,
        totalTokens: data.usage?.totalTokens || 0,
        latencyMs: data.usage?.latencyMs || 0,
        status: 'success',
      }).catch((usageErr) => {
        console.warn('[MultimodalStudio] Gagal mencatat kuota transkripsi:', usageErr);
      });

      if (voiceConversationMode && text) {
        await runVoiceConversationTurn(text);
      }
    } catch (err) {
      setError(
        captureAndLogError(err, { source: 'MultimodalStudio.voiceChat', category: 'GEMINI_API_FAILURE' })
      );
    } finally {
      setBusy(false);
    }
  };

  const toggleVoiceRecording = async () => {
    if (isRecording) {
      stopRecording();
      return;
    }
    setError(null);
    try {
      await startRecording(
        async (blob, cleanMimeType) => {
          await processAudioBlob(blob, cleanMimeType);
        },
        (recErr) => {
          setError(
            captureAndLogError(formatMicrophoneError(recErr), {
              source: 'MultimodalStudio.microphone',
              category: 'CLIENT_ERROR',
            })
          );
        }
      );
    } catch (err) {
      setError(
        captureAndLogError(formatMicrophoneError(err), {
          source: 'MultimodalStudio.microphone',
          category: 'CLIENT_ERROR',
        })
      );
    }
  };

  const toggleBrowserDictation = () => {
    if (isBrowserListening) {
      stopBrowserDictation();
      return;
    }
    setError(null);
    setVoiceReplyText('');
    setVoiceReplyAudioUrl(null);
    startBrowserDictation(
      (text, isFinal) => {
        setTranscript(text);
        if (isFinal && voiceConversationMode && text.trim()) {
          setBusy(true);
          void runVoiceConversationTurn(text.trim())
            .catch((err) => {
              setError(
                captureAndLogError(err, { source: 'MultimodalStudio.voiceChat', category: 'GEMINI_API_FAILURE' })
              );
            })
            .finally(() => setBusy(false));
        }
      },
      (recErr) => {
        setError(
          captureAndLogError(formatMicrophoneError(recErr), {
            source: 'MultimodalStudio.browserDictation',
            category: 'CLIENT_ERROR',
          })
        );
      }
    );
  };

  const handlePlayBrowserTts = (textToSpeak: string) => {
    if (isBrowserSpeaking) {
      stopBrowserSpeechSynthesis();
      setIsBrowserSpeaking(false);
      return;
    }
    setError(null);
    speakWithBrowserSynthesis(textToSpeak, {
      onStart: () => {
        setIsBrowserSpeaking(true);
        setTtsSourceNote('Diputar menggunakan Suara Browser (Web Speech API)');
      },
      onEnd: () => setIsBrowserSpeaking(false),
      onError: (e) => {
        setIsBrowserSpeaking(false);
        setError(captureAndLogError(e, { source: 'MultimodalStudio.browserSpeech', category: 'CLIENT_ERROR' }));
      },
    });
  };

  const handleGenerateTts = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    setTtsAudioUrl(null);
    setTtsSourceNote(null);
    stopBrowserSpeechSynthesis();
    setIsBrowserSpeaking(false);
    try {
      checkQuotaBeforeCall();
      const idToken = await firebaseUser.getIdToken();
      const res = await fetchWithTimeout(
        '/api/ai/tts',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            text: ttsText,
            voiceName: ttsVoice,
            style: ttsStyle,
            expressive: ttsExpressive,
            dailyLimit: userProfile.dailyLimit,
          }),
        },
        { timeoutMs: 45_000, source: '/api/ai/tts' }
      );
      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/ai/tts', 'Gagal menghasilkan suara.');
      }
      const data = await res.json();
      if (!data.audioBase64) throw new Error('Server tidak mengembalikan data audio TTS.');

      const mime = data.mimeType || 'audio/wav';
      setTtsAudioMime(mime);
      setTtsAudioUrl(base64ToAudioBlobUrl(data.audioBase64, mime));
      setTtsSourceNote(`Dihasilkan oleh ${data.model || 'gemini-3.8-flash-lite-tts'}`);

      void recordUsageAndIncrementQuota({
        userProfile,
        model: data.model || 'gemini-3.8-flash-lite-tts',
        feature: 'tts',
        promptTokens: data.usage?.promptTokens || 0,
        outputTokens: data.usage?.outputTokens || 0,
        totalTokens: data.usage?.totalTokens || 0,
        latencyMs: data.usage?.latencyMs || 0,
        status: 'success',
      }).catch((usageErr) => {
        console.warn('[MultimodalStudio] Gagal mencatat kuota TTS:', usageErr);
      });
    } catch (err) {
      const tracked = captureAndLogError(err, { source: '/api/ai/tts', category: 'GEMINI_API_FAILURE' });
      setError(tracked);
      if (isBrowserSpeechSynthesisSupported()) {
        speakWithBrowserSynthesis(ttsText, {
          onStart: () => {
            setIsBrowserSpeaking(true);
            setTtsSourceNote('Mode Cadangan: Suara Browser (Web Speech API)');
          },
          onEnd: () => setIsBrowserSpeaking(false),
          onError: () => setIsBrowserSpeaking(false),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStorageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!FIREBASE_STORAGE_ENABLED) {
      setStorageNotice('Firebase Storage sementara belum diaktifkan.');
      e.target.value = '';
      return;
    }
    setError(null);
    setStorageNotice(null);
    setBusy(true);
    try {
      await uploadUserFileToStorage(firebaseUser.uid, file, false);
      setStorageNotice(`File "${file.name}" berhasil disimpan ke Firebase Storage & Firestore.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload gagal.';
      const friendly =
        msg.includes('unauthorized') || msg.includes('storage/')
          ? `${msg} (Pastikan Storage Rules telah di-deploy melalui Firebase Console atau CLI: firebase deploy --only storage)`
          : msg;
      setError(
        captureAndLogError(friendly, { source: 'MultimodalStudio.storageUpload', category: 'CLIENT_ERROR' })
      );
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
            Studio Multimodal
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Analisis dokumen, gambar, transkripsi audio, voice conversation, sintesis suara, dan file pengguna.
          </p>
        </div>

        <div className="flex flex-wrap gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-lg">
          {[
            { id: 'document', label: 'Dokumen & Gambar' },
            { id: 'voice', label: 'Suara & Voice Chat' },
            { id: 'tts', label: 'Text-to-Speech' },
            { id: 'image', label: 'Pembuatan Gambar' },
            { id: 'files', label: 'File Saya' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id as typeof activeTab);
                setError(null);
              }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === tab.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <ActionableErrorAlert
        error={error}
        onNavigate={onNavigate}
        onDismiss={() => setError(null)}
      />

      {/* TAB 1: Document, PDF & Image Analysis */}
      {activeTab === 'document' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={handleAnalyzeDocument}
            className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4"
          >
            <h2 className="font-display text-base font-semibold">Unggah PDF, DOCX, Gambar, atau Dokumen</h2>
            <label className="block border border-dashed border-slate-300 dark:border-slate-700 rounded-xl p-6 text-center cursor-pointer hover:border-indigo-500 transition-colors">
              <Upload className="w-6 h-6 text-slate-400 mx-auto mb-2" />
              <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
                {docFile ? docFile.name : 'Pilih file PDF, DOCX, PNG/JPG/WEBP, TXT, CSV, atau Markdown'}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Maksimal 20 MB</div>
              <input
                type="file"
                accept="image/*,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,text/csv"
                className="hidden"
                onChange={(e) => setDocFile(e.target.files?.[0] || null)}
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Instruksi Analisis
              </span>
              <textarea
                rows={3}
                value={docPrompt}
                onChange={(e) => setDocPrompt(e.target.value)}
                className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </label>

            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={structuredMode}
                onChange={(e) => setStructuredMode(e.target.checked)}
                className="rounded border-slate-300"
              />
              Ekstraksi Informasi Terstruktur (JSON Schema: Ringkasan, Poin, Entitas)
            </label>

            <button
              type="submit"
              disabled={!docFile || busy}
              className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-medium transition-colors"
            >
              {busy ? 'Menganalisis dengan Gemini...' : 'Analisis Sekarang'}
            </button>
          </form>

          <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <h2 className="font-display text-base font-semibold">Hasil Analisis &amp; Ekstraksi</h2>
            {!docResult ? (
              <p className="text-xs text-slate-400 py-12 text-center">
                Unggah dokumen atau gambar di sebelah kiri untuk melihat hasil analisis AI.
              </p>
            ) : docResult.structured ? (
              <div className="space-y-4 text-sm">
                <div>
                  <div className="text-xs font-semibold text-slate-500 mb-1">Ringkasan</div>
                  <p className="text-slate-800 dark:text-slate-200 leading-relaxed">
                    {docResult.structured.summary || '-'}
                  </p>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-500 mb-1">Jawaban Spesifik</div>
                  <p className="text-slate-800 dark:text-slate-200 leading-relaxed">
                    {docResult.structured.answer || '-'}
                  </p>
                </div>
                {Array.isArray(docResult.structured.keyPoints) && docResult.structured.keyPoints.length > 0 && (
                  <div>
                    <div className="text-xs font-semibold text-slate-500 mb-1">Poin Penting</div>
                    <ul className="list-disc pl-5 space-y-1 text-slate-700 dark:text-slate-300 text-xs">
                      {docResult.structured.keyPoints.map((pt, i) => (
                        <li key={i}>{pt}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {Array.isArray(docResult.structured.entities) && docResult.structured.entities.length > 0 && (
                  <div>
                    <div className="text-xs font-semibold text-slate-500 mb-1">Entitas &amp; Data Kunci</div>
                    <div className="text-xs text-slate-600 dark:text-slate-300">
                      {docResult.structured.entities.join(' · ')}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="prose prose-sm dark:prose-invert max-w-none">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{docResult.text || ''}</ReactMarkdown>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: Voice, Speech-to-Text & Voice Conversation */}
      {activeTab === 'voice' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <h2 className="font-display text-base font-semibold">Transkripsi &amp; Percakapan Suara</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Gunakan mikrofon untuk berbicara langsung atau unggah rekaman audio (MP3, WAV, WebM, OGG).
            </p>

            <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Status Izin Mikrofon Browser:</span>
                <span
                  className={`font-semibold ${
                    micPermission === 'granted'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : micPermission === 'denied'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {micPermission === 'granted'
                    ? 'Diizinkan (Siap Digunakan)'
                    : micPermission === 'denied'
                      ? 'Diblokir oleh Browser'
                      : 'Belum Diizinkan'}
                </span>
              </div>
              {micPermission !== 'granted' && (
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      await requestPermanentPermission();
                    } catch (err) {
                      setError(
                        captureAndLogError(formatMicrophoneError(err), {
                          source: 'MultimodalStudio.requestMicPermission',
                          category: 'CLIENT_ERROR',
                        })
                      );
                    }
                  }}
                  className="w-full py-1.5 rounded-md border border-indigo-300 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 font-medium hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors"
                >
                  Izinkan Akses Mikrofon Sekarang
                </button>
              )}
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={micKeepWarm}
                  onChange={(e) => setMicKeepWarm(e.target.checked)}
                />
                Pertahankan sesi mikrofon siap selama tab terbuka (kurangi prompt ulang)
              </label>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={voiceConversationMode}
                onChange={(e) => setVoiceConversationMode(e.target.checked)}
              />
              Mode Voice Conversation (Transkripsi → Jawaban AI → Suara Balasan)
            </label>

            <button
              type="button"
              disabled={busy || isBrowserListening}
              onClick={toggleVoiceRecording}
              className={`w-full flex items-center justify-center gap-2 py-3 rounded-lg text-xs font-medium transition-colors ${
                isRecording
                  ? 'bg-red-600 hover:bg-red-700 text-white'
                  : 'bg-indigo-600 hover:bg-indigo-700 text-white'
              }`}
            >
              {isRecording ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {isRecording ? 'Hentikan & Proses Rekaman' : 'Mulai Rekam Suara (Gemini STT)'}
            </button>

            {isBrowserSpeechRecognitionSupported() && (
              <button
                type="button"
                disabled={busy || isRecording}
                onClick={toggleBrowserDictation}
                className={`w-full flex items-center justify-center gap-2 py-2.5 rounded-lg border text-xs font-medium transition-colors ${
                  isBrowserListening
                    ? 'border-red-500 bg-red-50 dark:bg-red-950/40 text-red-600'
                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200'
                }`}
              >
                {isBrowserListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                {isBrowserListening ? 'Hentikan Dikte Browser' : 'Dikte Langsung Browser (Tanpa Kuota STT)'}
              </button>
            )}

            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300 block">
                Atau Unggah File Audio
              </span>
              <input
                type="file"
                accept="audio/*"
                onChange={(e) => setAudioFile(e.target.files?.[0] || null)}
                className="text-xs w-full"
              />
              <button
                type="button"
                disabled={!audioFile || busy}
                onClick={() => audioFile && void processAudioBlob(audioFile, audioFile.type || 'audio/mp3')}
                className="w-full py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-medium"
              >
                {busy ? 'Memproses Audio...' : 'Transkripsikan File Audio'}
              </button>
            </div>
          </div>

          <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <h2 className="font-display text-base font-semibold">Output Transkripsi &amp; Balasan Suara</h2>
            <div className="space-y-3">
              <div>
                <div className="text-xs font-semibold text-slate-500 mb-1">Transkripsi (gemini-3.5-transcribe)</div>
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm min-h-[72px]">
                  {transcript || <span className="text-xs text-slate-400">Belum ada hasil transkripsi.</span>}
                </div>
              </div>

              {voiceReplyText && (
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="text-xs font-semibold text-slate-500">Jawaban FUJI AI</span>
                    {isBrowserSpeechSynthesisSupported() && (
                      <button
                        type="button"
                        onClick={() => handlePlayBrowserTts(voiceReplyText)}
                        className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                      >
                        <Volume2 className="w-3 h-3" />
                        {isBrowserSpeaking ? 'Hentikan Suara Browser' : 'Bacakan via Suara Browser'}
                      </button>
                    )}
                  </div>
                  <div className="p-3 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50 text-sm">
                    {voiceReplyText}
                  </div>
                </div>
              )}

              {voiceReplyAudioUrl && (
                <div>
                  <div className="text-xs font-semibold text-slate-500 mb-1">Audio Balasan</div>
                  <audio
                    controls
                    autoPlay
                    src={voiceReplyAudioUrl}
                    onError={() =>
                      setError(
                        captureAndLogError('Browser gagal memutar audio balasan TTS.', {
                          source: 'MultimodalStudio.voiceReplyAudio',
                          category: 'CLIENT_ERROR',
                        })
                      )
                    }
                    className="w-full"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Text-to-Speech */}
      {activeTab === 'tts' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={handleGenerateTts}
            className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4"
          >
            <h2 className="font-display text-base font-semibold">Sintesis Suara (Text-to-Speech)</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium">Karakter Suara</span>
                <select
                  value={ttsVoice}
                  onChange={(e) => setTtsVoice(e.target.value as typeof ttsVoice)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <option value="Kore">Kore (Natural)</option>
                  <option value="Puck">Puck (Energetik)</option>
                  <option value="Charon">Charon (Berwibawa)</option>
                  <option value="Fenrir">Fenrir (Tegas)</option>
                  <option value="Zephyr">Zephyr (Tenang)</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">Gaya Narasi</span>
                <input
                  type="text"
                  value={ttsStyle}
                  onChange={(e) => setTtsStyle(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                />
              </label>
            </div>

            <label className="flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={ttsExpressive}
                onChange={(e) => setTtsExpressive(e.target.checked)}
              />
              Gunakan Model Ekspresif (gemini-3.8-flash-tts)
            </label>

            <textarea
              rows={4}
              required
              value={ttsText}
              onChange={(e) => setTtsText(e.target.value)}
              placeholder="Masukkan teks yang ingin diubah menjadi suara..."
              className="w-full p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm"
            />

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-medium"
              >
                <Volume2 className="w-4 h-4" />
                {busy ? 'Menghasilkan Audio...' : 'Buat Audio WAV (Gemini TTS)'}
              </button>
              {isBrowserSpeechSynthesisSupported() && (
                <button
                  type="button"
                  disabled={!ttsText.trim()}
                  onClick={() => handlePlayBrowserTts(ttsText)}
                  className="inline-flex items-center gap-2 px-3.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-medium text-slate-700 dark:text-slate-200"
                >
                  <Play className="w-3.5 h-3.5" />
                  {isBrowserSpeaking ? 'Hentikan Suara Browser' : 'Putar via Suara Browser'}
                </button>
              )}
            </div>
          </form>

          <div className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
            <h2 className="font-display text-base font-semibold">Pemutar &amp; Unduhan Audio</h2>
            {ttsSourceNote && (
              <div className="text-xs text-slate-500 dark:text-slate-400">{ttsSourceNote}</div>
            )}
            {ttsAudioUrl ? (
              <div className="space-y-4">
                <audio
                  controls
                  autoPlay
                  src={ttsAudioUrl}
                  onError={() =>
                    setError(
                      captureAndLogError('Browser gagal memuat atau memutar file audio TTS.', {
                        source: 'MultimodalStudio.audioElement',
                        category: 'CLIENT_ERROR',
                      })
                    )
                  }
                  className="w-full"
                />
                <a
                  href={ttsAudioUrl}
                  download={`fuji-ai-tts-${Date.now()}.${ttsAudioMime.includes('mpeg') || ttsAudioMime.includes('mp3') ? 'mp3' : ttsAudioMime.includes('ogg') ? 'ogg' : 'wav'}`}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium"
                >
                  <Download className="w-4 h-4" />
                  Unduh File Audio ({ttsAudioMime})
                </a>
              </div>
            ) : (
              <div className="py-14 text-center text-xs text-slate-400">
                <Play className="w-6 h-6 mx-auto mb-2 opacity-40" />
                {isBrowserSpeaking
                  ? 'Sedang memutar teks menggunakan Suara Browser (Web Speech API)...'
                  : 'Audio WAV hasil sintesis akan muncul di sini.'}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: AI Image Generation (Honest Paid-Tier Requirement Notice) */}
      {activeTab === 'image' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-6 max-w-2xl space-y-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold">
                Pembuatan Gambar AI Dinonaktifkan Sementara (Memerlukan Billing)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Status: Nonaktif Sementara · Model: gemini-3.1-flash-lite-image &amp; gemini-nano-banana-2.1
              </p>
            </div>
          </div>

          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            Sesuai prinsip transparansi FUJI AI, fitur pembuatan gambar AI tidak disimulasikan atau dipalsukan. Layanan berbayar dinonaktifkan sementara agar aplikasi berjalan aman tanpa akun Billing aktif.
          </p>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 p-4 text-xs space-y-2 text-slate-600 dark:text-slate-300">
            <div className="font-semibold text-slate-900 dark:text-white">Langkah mengaktifkan Pembuatan Gambar AI:</div>
            <ol className="list-decimal pl-4 space-y-1">
              <li>Buka Google AI Studio &gt; <strong>Settings &gt; Secrets</strong> dan lampirkan Gemini API Key dari Google Cloud project dengan Billing aktif.</li>
              <li>Atau gunakan fitur <strong>Analisis Gambar</strong> pada tab Dokumen &amp; Gambar yang sudah aktif penuh dengan <code>gemini-4-hydrogen</code>.</li>
            </ol>
          </div>
        </div>
      )}

      {/* TAB 5: File Manager */}
      {activeTab === 'files' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold">Pengelola File Pengguna (Firebase Storage)</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Setiap file divalidasi tipe dan batas ukurannya (maks 20 MB) dan diisolasi per ID pengguna.
              </p>
            </div>
            <label
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium ${
                FIREBASE_STORAGE_ENABLED
                  ? 'bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400 cursor-not-allowed'
              }`}
            >
              <Upload className="w-4 h-4" />
              {!FIREBASE_STORAGE_ENABLED
                ? 'Storage Nonaktif'
                : busy
                  ? 'Mengunggah...'
                  : 'Unggah File'}
              <input
                type="file"
                disabled={busy || !FIREBASE_STORAGE_ENABLED}
                accept="image/*,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,text/csv,audio/*"
                className="hidden"
                onChange={handleStorageUpload}
              />
            </label>
          </div>

          {!FIREBASE_STORAGE_ENABLED && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-xs text-amber-800 dark:text-amber-200">
              Status Firebase Storage: Penyimpanan file cloud (Firebase Storage) sementara belum diaktifkan. Analisis dokumen dan gambar di tab studio tetap berjalan normal.
            </div>
          )}

          {storageNotice && (
            <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
              {storageNotice}
            </div>
          )}

          {uploadedFiles.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              <FolderOpen className="w-6 h-6 mx-auto mb-2 opacity-40" />
              Belum ada file yang diunggah ke Firebase Storage.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-2.5 pr-4 font-medium">Nama File</th>
                    <th className="py-2.5 pr-4 font-medium">Tipe</th>
                    <th className="py-2.5 pr-4 font-medium text-right">Ukuran</th>
                    <th className="py-2.5 pr-4 font-medium">Diunggah</th>
                    <th className="py-2.5 text-right font-medium">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {uploadedFiles.map((f) => (
                    <tr key={f.id}>
                      <td className="py-2.5 pr-4 font-medium text-slate-900 dark:text-slate-100 flex items-center gap-2">
                        {f.mimeType.startsWith('image/') ? (
                          <ImageIcon className="w-3.5 h-3.5 text-indigo-500" />
                        ) : (
                          <FileText className="w-3.5 h-3.5 text-slate-400" />
                        )}
                        <span className="truncate max-w-[220px]">{f.name}</span>
                      </td>
                      <td className="py-2.5 pr-4 text-slate-500">{f.mimeType}</td>
                      <td className="py-2.5 pr-4 text-right font-mono-tabular">
                        {(f.sizeBytes / 1024).toFixed(1)} KB
                      </td>
                      <td className="py-2.5 pr-4 text-slate-500">{formatTimestamp(f.createdAt)}</td>
                      <td className="py-2.5 text-right space-x-2">
                        {f.downloadUrl && (
                          <a
                            href={f.downloadUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            Buka
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => void removeUserFileFromStorage(f.id, f.storagePath)}
                          className="text-red-600 hover:underline inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" />
                          Hapus
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
