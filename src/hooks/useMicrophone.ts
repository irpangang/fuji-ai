import { useCallback, useEffect, useRef, useState } from 'react';

export type MicPermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

const KEEP_MIC_STORAGE_KEY = 'fuji_mic_keep_warm';

function pickSupportedAudioMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

export function normalizeAudioMime(mime: string | undefined): string {
  const base = (mime || 'audio/webm').split(';')[0]?.trim().toLowerCase();
  if (!base || !base.startsWith('audio/')) return 'audio/webm';
  return base;
}

export function formatMicrophoneError(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Izin mikrofon diblokir. Klik ikon gembok / pengaturan di bilah alamat browser, ubah Mikrofon menjadi "Izinkan (Always Allow)", lalu muat ulang halaman.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Tidak ada perangkat mikrofon yang terdeteksi pada perangkat Anda.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Mikrofon sedang digunakan oleh aplikasi lain. Tutup aplikasi lain lalu coba lagi.';
  }
  if (name === 'SecurityError') {
    return 'Akses mikrofon membutuhkan koneksi HTTPS atau izin frame yang valid.';
  }
  return err instanceof Error ? err.message : 'Gagal mengakses mikrofon di browser ini.';
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function isBrowserSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function useMicrophone() {
  const [permissionState, setPermissionState] = useState<MicPermissionState>('unknown');
  const [keepWarm, setKeepWarmState] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const saved = localStorage.getItem(KEEP_MIC_STORAGE_KEY);
    return saved === 'true';
  });
  const [isRecording, setIsRecording] = useState(false);
  const [isBrowserListening, setIsBrowserListening] = useState(false);

  const warmStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const refreshPermissionState = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      setPermissionState('unknown');
      return;
    }
    try {
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });
      setPermissionState(status.state as MicPermissionState);
      status.onchange = () => {
        setPermissionState(status.state as MicPermissionState);
      };
    } catch {
      setPermissionState('unknown');
    }
  }, []);

  useEffect(() => {
    void refreshPermissionState();
    return () => {
      warmStreamRef.current?.getTracks().forEach((t) => t.stop());
      warmStreamRef.current = null;
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore teardown errors
      }
    };
  }, [refreshPermissionState]);

  const setKeepWarm = useCallback((next: boolean) => {
    setKeepWarmState(next);
    if (typeof window !== 'undefined') {
      localStorage.setItem(KEEP_MIC_STORAGE_KEY, String(next));
    }
    if (!next && warmStreamRef.current) {
      warmStreamRef.current.getTracks().forEach((t) => t.stop());
      warmStreamRef.current = null;
    }
  }, []);

  const acquireStream = useCallback(async (): Promise<MediaStream> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Browser ini tidak mendukung perekaman audio (getUserMedia).');
    }

    const existing = warmStreamRef.current;
    if (
      existing &&
      existing.getAudioTracks().some((t) => t.readyState === 'live' && !t.muted)
    ) {
      existing.getAudioTracks().forEach((t) => {
        t.enabled = true;
      });
      return existing;
    }

    if (existing) {
      existing.getTracks().forEach((t) => t.stop());
      warmStreamRef.current = null;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    setPermissionState('granted');
    if (keepWarm) {
      warmStreamRef.current = stream;
    }
    return stream;
  }, [keepWarm]);

  const requestPermanentPermission = useCallback(async (): Promise<boolean> => {
    const stream = await acquireStream();
    // Always stop probe tracks when not keeping warm so hardware mic doesn't lock or record silence
    if (!keepWarm) {
      stream.getTracks().forEach((t) => t.stop());
      warmStreamRef.current = null;
    } else {
      stream.getAudioTracks().forEach((t) => {
        t.enabled = false;
      });
    }
    await refreshPermissionState();
    return true;
  }, [acquireStream, keepWarm, refreshPermissionState]);

  const startRecording = useCallback(
    async (
      onAudioReady: (blob: Blob, cleanMimeType: string) => void | Promise<void>,
      onRecordingError?: (err: unknown) => void
    ) => {
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('Browser ini tidak mendukung MediaRecorder untuk merekam audio.');
      }

      const stream = await acquireStream();
      const chosenMime = pickSupportedAudioMime();
      let recorder: MediaRecorder;
      try {
        recorder = chosenMime
          ? new MediaRecorder(stream, { mimeType: chosenMime })
          : new MediaRecorder(stream);
      } catch {
        recorder = new MediaRecorder(stream);
      }

      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onerror = (ev) => {
        setIsRecording(false);
        stream.getTracks().forEach((t) => t.stop());
        warmStreamRef.current = null;
        const err = (ev as { error?: unknown })?.error || new Error('MediaRecorder gagal merekam audio.');
        onRecordingError?.(err);
      };

      recorder.onstop = () => {
        setIsRecording(false);
        if (keepWarm) {
          stream.getAudioTracks().forEach((t) => {
            t.enabled = false;
          });
        } else {
          stream.getTracks().forEach((t) => t.stop());
          warmStreamRef.current = null;
        }
        const rawMime = recorder.mimeType || chosenMime || 'audio/webm';
        const cleanMime = normalizeAudioMime(rawMime);
        const blob = new Blob(chunksRef.current, { type: cleanMime });
        if (blob.size < 100) {
          onRecordingError?.(
            new Error(
              'Rekaman suara terlalu singkat atau mikrofon tidak menangkap audio. Tahan minimal 1 detik saat berbicara.'
            )
          );
          return;
        }
        void onAudioReady(blob, cleanMime);
      };

      recorderRef.current = recorder;
      recorder.start(250);
      setIsRecording(true);
    },
    [acquireStream, keepWarm]
  );

  const stopRecording = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    setIsRecording(false);
  }, []);

  const startBrowserDictation = useCallback(
    (
      onTranscript: (text: string, isFinal: boolean) => void,
      onError?: (err: unknown) => void,
      lang = 'id-ID'
    ) => {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        onError?.(new Error('Browser ini belum mendukung Web Speech Recognition.'));
        return;
      }
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }

      const rec = new Ctor();
      rec.lang = lang;
      rec.continuous = false;
      rec.interimResults = true;

      let latestFinal = '';
      rec.onresult = (event) => {
        let interim = '';
        let finalStr = '';
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          const txt = res[0]?.transcript || '';
          if (res.isFinal) {
            finalStr += txt + ' ';
          } else {
            interim += txt;
          }
        }
        const combined = (finalStr || interim).trim();
        if (finalStr.trim()) {
          latestFinal = finalStr.trim();
          onTranscript(latestFinal, true);
        } else if (combined) {
          onTranscript(combined, false);
        }
      };

      rec.onerror = (ev) => {
        setIsBrowserListening(false);
        const code = ev.error || 'unknown';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          onError?.(Object.assign(new Error('Izin mikrofon ditolak.'), { name: 'NotAllowedError' }));
        } else if (code !== 'aborted') {
          onError?.(new Error(`Dikte suara browser gagal (${code}).`));
        }
      };

      rec.onend = () => {
        setIsBrowserListening(false);
      };

      recognitionRef.current = rec;
      rec.start();
      setIsBrowserListening(true);
    },
    []
  );

  const stopBrowserDictation = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    setIsBrowserListening(false);
  }, []);

  return {
    permissionState,
    keepWarm,
    setKeepWarm,
    isRecording,
    isBrowserListening,
    requestPermanentPermission,
    startRecording,
    stopRecording,
    startBrowserDictation,
    stopBrowserDictation,
    refreshPermissionState,
  };
}
