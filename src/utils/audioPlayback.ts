export function base64ToAudioBlobUrl(base64: string, mimeType = 'audio/wav'): string {
  const cleanBase64 = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(cleanBase64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  return URL.createObjectURL(blob);
}

export function revokeAudioBlobUrl(url: string | null | undefined) {
  if (url && url.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
}

export function isBrowserSpeechSynthesisSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

export function stopBrowserSpeechSynthesis(): void {
  if (isBrowserSpeechSynthesisSupported()) {
    window.speechSynthesis.cancel();
  }
}

function cleanTextForSpeech(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, ' blok kode ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function speakWithBrowserSynthesis(
  text: string,
  options: {
    lang?: string;
    rate?: number;
    onStart?: () => void;
    onEnd?: () => void;
    onError?: (err: Error) => void;
  } = {}
): boolean {
  if (!isBrowserSpeechSynthesisSupported()) {
    options.onError?.(new Error('Browser ini tidak mendukung Web Speech Synthesis API.'));
    return false;
  }

  const cleaned = cleanTextForSpeech(text).slice(0, 4000);
  if (!cleaned) {
    options.onError?.(new Error('Teks kosong setelah dibersihkan untuk pembacaan suara.'));
    return false;
  }

  const synth = window.speechSynthesis;
  synth.cancel();

  const utterance = new SpeechSynthesisUtterance(cleaned);
  const targetLang = options.lang || 'id-ID';
  utterance.lang = targetLang;
  utterance.rate = options.rate ?? 1;

  const voices = synth.getVoices();
  const preferredVoice =
    voices.find((v) => v.lang.toLowerCase().startsWith(targetLang.toLowerCase().slice(0, 2))) ||
    voices.find((v) => v.default);
  if (preferredVoice) {
    utterance.voice = preferredVoice;
  }

  utterance.onstart = () => options.onStart?.();
  utterance.onend = () => options.onEnd?.();
  utterance.onerror = (ev) => {
    if (ev.error === 'canceled' || ev.error === 'interrupted') {
      options.onEnd?.();
      return;
    }
    options.onError?.(new Error(`Pemutaran suara browser gagal (${ev.error || 'unknown'}).`));
  };

  synth.speak(utterance);
  return true;
}
