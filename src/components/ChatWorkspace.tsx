import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  Copy,
  Edit3,
  FileText,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  MODEL_CATALOG,
  type AdvertisementDoc,
  type ConversationDoc,
  type MessageDoc,
  type ThinkingLevelOption,
  type UserProfile,
} from '../types';
import {
  addChatMessage,
  createConversation,
  deleteChatMessage,
  deleteConversationWithMessages,
  recordAdClick,
  recordAdImpression,
  recordUsageAndIncrementQuota,
  subscribeMessages,
  updateConversationMeta,
} from '../services/firestoreService';
import { fileToBase64, resolveFileMimeType, validateUploadFile } from '../services/storageService';
import { formatMicrophoneError, useMicrophone } from '../hooks/useMicrophone';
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

interface PendingAttachment {
  name: string;
  mimeType: string;
  dataBase64: string;
  sizeBytes: number;
}

interface ChatWorkspaceProps {
  firebaseUser: FirebaseUser;
  userProfile: UserProfile;
  conversations: ConversationDoc[];
  activeConversationId: string | null;
  onSelectConversation: (id: string | null) => void;
  sidebarAd: AdvertisementDoc | null;
  adsEnabled: boolean;
  onNavigate?: (target: RecoveryTarget) => void;
}

export function ChatWorkspace({
  firebaseUser,
  userProfile,
  conversations,
  activeConversationId,
  onSelectConversation,
  sidebarAd,
  adsEnabled,
  onNavigate,
}: ChatWorkspaceProps) {
  const [messages, setMessages] = useState<MessageDoc[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [promptInput, setPromptInput] = useState('');
  const [selectedModel, setSelectedModel] = useState('gemini-4-hydrogen');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>('HIGH');
  const [systemInstruction, setSystemInstruction] = useState('');
  const [showSettingsPanel, setShowSettingsPanel] = useState(false);

  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatError, setChatError] = useState<ActionableError | null>(null);
  const [streamRetryNonce, setStreamRetryNonce] = useState(0);
  const [lastFailedTurn, setLastFailedTurn] = useState<{
    text: string;
    files: PendingAttachment[];
    historyOverride?: { role: 'user' | 'model'; text: string }[];
    conversationId?: string;
    userAlreadySaved: boolean;
  } | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [loadingTtsMsgId, setLoadingTtsMsgId] = useState<string | null>(null);
  const [playingMsgId, setPlayingMsgId] = useState<string | null>(null);
  const [ttsAudioPlayer, setTtsAudioPlayer] = useState<{ msgId: string; url: string } | null>(null);

  // Rename conversation inline
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Voice recording for chat prompt (persistent permission + cross-browser MIME)
  const [isTranscribing, setIsTranscribing] = useState(false);
  const {
    permissionState: micPermission,
    isRecording,
    requestPermanentPermission,
    startRecording,
    stopRecording,
  } = useMicrophone();

  const abortControllerRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const adImpressedRef = useRef<string | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsAudioUrlRef = useRef<string | null>(null);

  const activeConv = conversations.find((c) => c.id === activeConversationId) || null;

  const resolveEnabledTextModel = (candidate?: string): string => {
    const match = MODEL_CATALOG.find(
      (m) => m.category === 'text-multimodal' && !m.requiresPaidKey && m.id === candidate
    );
    return match ? match.id : 'gemini-4-hydrogen';
  };

  useEffect(() => {
    if (activeConv) {
      setSelectedModel(resolveEnabledTextModel(activeConv.model));
      setThinkingLevel(activeConv.thinkingLevel || 'HIGH');
      setSystemInstruction(activeConv.systemInstruction || '');
    } else if (!activeConversationId) {
      setSystemInstruction('');
    }
  }, [activeConv?.id, activeConversationId]);

  useEffect(() => {
    setLastFailedTurn(null);
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current = null;
    }
    stopBrowserSpeechSynthesis();
    setPlayingMsgId(null);
    setTtsAudioPlayer((prev) => {
      if (prev?.url) revokeAudioBlobUrl(prev.url);
      return null;
    });
    ttsAudioUrlRef.current = null;
  }, [activeConversationId]);

  useEffect(() => {
    if (!userProfile.privacyAllowHistory) {
      setMessages([]);
      return;
    }
    if (!activeConversationId) {
      setMessages([]);
      return;
    }
    const unsub = subscribeMessages(
      firebaseUser.uid,
      activeConversationId,
      (items) => {
        setMessages(items);
        setChatError((prev) => (prev?.source === 'subscribeMessages' ? null : prev));
      },
      (err) =>
        setChatError(
          captureAndLogError(err, { source: 'subscribeMessages' })
        )
    );
    return () => unsub();
  }, [firebaseUser.uid, activeConversationId, userProfile.privacyAllowHistory, streamRetryNonce]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: isStreaming ? 'auto' : 'smooth' });
  }, [messages.length, streamingText, isStreaming]);

  useEffect(() => {
    return () => {
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause();
        ttsAudioRef.current = null;
      }
      stopBrowserSpeechSynthesis();
      revokeAudioBlobUrl(ttsAudioUrlRef.current);
      ttsAudioUrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (
      sidebarAd &&
      adsEnabled &&
      userProfile.plan !== 'PRO' &&
      userProfile.plan !== 'PREMIUM' &&
      adImpressedRef.current !== sidebarAd.id
    ) {
      adImpressedRef.current = sidebarAd.id;
      void recordAdImpression(sidebarAd);
    }
  }, [sidebarAd?.id, adsEnabled, userProfile.plan]);

  const filteredConversations = conversations.filter((c) =>
    c.title.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const handleNewConversation = async () => {
    setChatError(null);
    if (!userProfile.privacyAllowHistory) {
      setMessages([]);
      setAttachments([]);
      onSelectConversation(null);
      return;
    }
    try {
      const id = await createConversation({
        userId: firebaseUser.uid,
        title: 'Percakapan Baru',
        model: selectedModel,
        systemInstruction,
        thinkingLevel,
      });
      onSelectConversation(id);
    } catch (err) {
      setChatError(
        captureAndLogError(err, { source: 'ChatWorkspace.newConversation', category: 'CLIENT_ERROR' })
      );
    }
  };

  const handleSaveConvSettings = async () => {
    if (!activeConversationId || !userProfile.privacyAllowHistory) {
      setShowSettingsPanel(false);
      return;
    }
    setChatError(null);
    try {
      await updateConversationMeta(activeConversationId, {
        model: selectedModel,
        thinkingLevel,
        systemInstruction,
      });
      setShowSettingsPanel(false);
    } catch (err) {
      setChatError(
        captureAndLogError(err, { source: 'ChatWorkspace.saveSettings', category: 'CLIENT_ERROR' })
      );
    }
  };

  const handleAttachFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setChatError(null);

    const remainingSlots = Math.max(0, 4 - attachments.length);
    if (remainingSlots === 0) {
      setChatError(
        captureAndLogError('Maksimal 4 file lampiran per pesan. Hapus salah satu lampiran terlebih dahulu.', {
          source: 'ChatWorkspace.attachFile',
          category: 'CLIENT_ERROR',
        })
      );
      e.target.value = '';
      return;
    }

    const next: PendingAttachment[] = [];
    for (const file of files.slice(0, remainingSlots)) {
      const err = validateUploadFile(file, false);
      if (err) {
        setChatError(captureAndLogError(err, { source: 'ChatWorkspace.attachFile', category: 'CLIENT_ERROR' }));
        continue;
      }
      try {
        const dataBase64 = await fileToBase64(file);
        next.push({
          name: file.name,
          mimeType: resolveFileMimeType(file),
          dataBase64,
          sizeBytes: file.size,
        });
      } catch (readErr) {
        setChatError(
          captureAndLogError(readErr, { source: 'ChatWorkspace.attachFile', category: 'CLIENT_ERROR' })
        );
      }
    }
    setAttachments((prev) => [...prev, ...next]);
    e.target.value = '';
  };

  const toggleVoiceInput = async () => {
    if (isRecording) {
      stopRecording();
      return;
    }

    setChatError(null);
    try {
      await startRecording(
        async (blob, cleanMimeType) => {
          setIsTranscribing(true);
          try {
            const reader = new FileReader();
            const base64 = await new Promise<string>((resolve, reject) => {
              reader.onload = () => {
                const s = String(reader.result || '');
                resolve(s.slice(s.indexOf(',') + 1));
              };
              reader.onerror = () => reject(new Error('Gagal membaca rekaman suara.'));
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
                  mimeType: cleanMimeType,
                  dataBase64: base64,
                  languageHint: 'Indonesian',
                  dailyLimit: userProfile.dailyLimit,
                }),
              },
              { timeoutMs: 45_000, source: '/api/ai/transcribe' }
            );
            if (!res.ok) {
              throw await parseAndTrackApiError(res, '/api/ai/transcribe', 'Gagal transkripsi suara.');
            }
            const data = await res.json();
            const transcriptText = String(data.transcript || '').trim();
            if (!transcriptText) {
              throw new Error(
                'Tidak ada ucapan yang terdeteksi dalam rekaman suara. Coba berbicara lebih dekat ke mikrofon.'
              );
            }
            setPromptInput((prev) => (prev ? `${prev} ${transcriptText}` : transcriptText));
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
              console.warn('[ChatWorkspace] Gagal mencatat kuota transkripsi:', usageErr);
            });
          } catch (err) {
            setChatError(
              captureAndLogError(err, { source: '/api/ai/transcribe', category: 'GEMINI_API_FAILURE' })
            );
          } finally {
            setIsTranscribing(false);
          }
        },
        (recErr) => {
          setChatError(
            captureAndLogError(formatMicrophoneError(recErr), {
              source: 'ChatWorkspace.microphone',
              category: 'CLIENT_ERROR',
            })
          );
        }
      );
    } catch (err) {
      setChatError(
        captureAndLogError(formatMicrophoneError(err), {
          source: 'ChatWorkspace.microphone',
          category: 'CLIENT_ERROR',
        })
      );
    }
  };

  const runAbortableStep = <T,>(
    promise: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal,
    timeoutMessage: string,
    firestorePath?: string
  ): Promise<T> => {
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError' }));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          Object.assign(new Error(timeoutMessage), {
            name: 'TimeoutError',
            code: firestorePath ? 'FIRESTORE_STREAM_TIMEOUT' : 'NETWORK_TIMEOUT',
            ...(firestorePath ? { firestorePath, firestoreOp: 'write' } : {}),
          })
        );
      }, timeoutMs);

      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  };

  const executeChatTurn = async (
    textToSend: string,
    filesToSend: PendingAttachment[],
    skipUserSave = false,
    historyOverride?: { role: 'user' | 'model'; text: string }[],
    targetConversationId?: string
  ) => {
    if (userProfile.status === 'blocked') {
      setChatError(
        captureAndLogError('Akun Anda sedang diblokir oleh administrator. Hubungi dukungan untuk bantuan.', {
          source: 'ChatWorkspace.accountStatus',
          category: 'CLIENT_ERROR',
        })
      );
      return;
    }
    if (userProfile.dailyUsed >= userProfile.dailyLimit) {
      setChatError(
        captureAndLogError('Kuota harian Anda telah habis. Silakan upgrade paket pada menu Dashboard.', {
          source: 'ChatWorkspace.dailyQuota',
          category: 'CLIENT_ERROR',
          httpStatus: 429,
          code: 'USER_DAILY_QUOTA',
        })
      );
      return;
    }
    if (userProfile.monthlyUsed >= userProfile.monthlyLimit) {
      setChatError(
        captureAndLogError('Kuota bulanan Anda telah habis.', {
          source: 'ChatWorkspace.monthlyQuota',
          category: 'CLIENT_ERROR',
          httpStatus: 429,
          code: 'USER_DAILY_QUOTA',
        })
      );
      return;
    }

    const effectiveModel = resolveEnabledTextModel(selectedModel);
    if (effectiveModel !== selectedModel) {
      setSelectedModel(effectiveModel);
    }

    setChatError(null);
    setLastFailedTurn(null);
    setIsStreaming(true);
    setStreamingText('');
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const saveHistory = userProfile.privacyAllowHistory !== false;
    let convId = saveHistory ? (targetConversationId ?? activeConversationId) : 'ephemeral';
    let fullReply = '';
    let userMessageSaved = skipUserSave;
    let activeStageSource = '/api/ai/chat/stream';

    const baseMessageCount = messages.length;
    const rawHistorySource =
      skipUserSave && !historyOverride && messages[messages.length - 1]?.role === 'user'
        ? messages.slice(0, -1)
        : messages;
    const historyPayload =
      historyOverride ??
      rawHistorySource.slice(-16).map((m) => ({
        role: m.role,
        text: m.content,
      }));

    try {
      if (saveHistory && !convId) {
        activeStageSource = 'createConversation';
        const autoTitle = textToSend.trim().slice(0, 50) || filesToSend[0]?.name || 'Percakapan Baru';
        convId = await runAbortableStep(
          createConversation({
            userId: firebaseUser.uid,
            title: autoTitle,
            model: effectiveModel,
            systemInstruction,
            thinkingLevel,
          }),
          15_000,
          controller.signal,
          'Koneksi Firestore melebihi batas waktu saat membuat percakapan baru.',
          'conversations'
        );
        onSelectConversation(convId);
      }

      if (!skipUserSave) {
        const userMsgContent = textToSend || `[Lampiran: ${filesToSend.map((f) => f.name).join(', ')}]`;
        if (saveHistory && convId) {
          activeStageSource = 'addChatMessage';
          await runAbortableStep(
            addChatMessage({
              conversationId: convId,
              userId: firebaseUser.uid,
              role: 'user',
              content: userMsgContent,
              model: effectiveModel,
              tokensUsed: 0,
              attachmentName: filesToSend[0]?.name,
              attachmentMimeType: filesToSend[0]?.mimeType,
            }),
            15_000,
            controller.signal,
            'Koneksi Firestore melebihi batas waktu saat menyimpan pesan Anda.',
            'messages'
          );
          userMessageSaved = true;

          const nextTitle = textToSend.trim().slice(0, 60) || filesToSend[0]?.name.slice(0, 60);
          if (activeConv && activeConv.title === 'Percakapan Baru' && nextTitle) {
            void updateConversationMeta(convId, {
              title: nextTitle,
              messageCount: baseMessageCount + 1,
            }).catch((metaErr) => {
              console.warn('[ChatWorkspace] Gagal memperbarui judul percakapan:', metaErr);
            });
          }
        } else {
          setMessages((prev) => [
            ...prev,
            {
              id: `local_u_${Date.now()}`,
              conversationId: 'ephemeral',
              userId: firebaseUser.uid,
              role: 'user',
              content: userMsgContent,
              model: effectiveModel,
              tokensUsed: 0,
              attachmentName: filesToSend[0]?.name,
              attachmentMimeType: filesToSend[0]?.mimeType,
              createdAt: new Date().toISOString(),
            },
          ]);
          userMessageSaved = true;
        }
      }

      activeStageSource = 'firebaseUser.getIdToken';
      const idToken = await runAbortableStep(
        firebaseUser.getIdToken(),
        12_000,
        controller.signal,
        'Gagal menyegarkan token autentikasi Firebase (batas waktu 12 detik).'
      );

      activeStageSource = '/api/ai/chat/stream';
      const res = await fetchWithTimeout(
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
            model: effectiveModel,
            message: textToSend,
            systemInstruction,
            thinkingLevel,
            dailyLimit: userProfile.dailyLimit,
            history: historyPayload,
            attachments: filesToSend.map((f) => ({
              name: f.name,
              mimeType: f.mimeType,
              dataBase64: f.dataBase64,
            })),
          }),
        },
        { timeoutMs: 45_000, source: '/api/ai/chat/stream' }
      );

      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/ai/chat/stream', `Gagal memanggil Gemini API (HTTP ${res.status})`);
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error('Stream tidak tersedia dari server.');

      const decoder = new TextDecoder();
      let buffer = '';
      let usageMeta: {
        promptTokens: number;
        outputTokens: number;
        totalTokens: number;
        latencyMs: number;
        usedModel?: string;
      } = { promptTokens: 0, outputTokens: 0, totalTokens: 0, latencyMs: 0 };

      const processSseBlock = (block: string) => {
        for (const line of block.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const rawJson = line.slice(6).trim();
          if (!rawJson) continue;
          let payload: {
            error?: string;
            httpStatus?: number;
            errorCode?: string;
            text?: string;
            done?: boolean;
            usage?: typeof usageMeta;
          };
          try {
            payload = JSON.parse(rawJson);
          } catch {
            continue;
          }
          if (payload.error) {
            const sseErr = new Error(payload.error) as Error & {
              httpStatus?: number;
              code?: string;
            };
            if (typeof payload.httpStatus === 'number') sseErr.httpStatus = payload.httpStatus;
            if (typeof payload.errorCode === 'string') sseErr.code = payload.errorCode;
            throw sseErr;
          }
          if (payload.text) {
            fullReply += payload.text;
            setStreamingText(fullReply);
          }
          if (payload.done && payload.usage) {
            usageMeta = payload.usage;
          }
        }
      };

      let streamTimedOut = false;
      const resetStreamWatchdog = () =>
        setTimeout(() => {
          streamTimedOut = true;
          controller.abort();
        }, 60_000);

      let streamTimer = resetStreamWatchdog();
      try {
        while (true) {
          const { done, value } = await reader.read();
          clearTimeout(streamTimer);
          if (done) break;
          streamTimer = resetStreamWatchdog();
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            processSseBlock(block);
          }
        }
      } catch (readErr) {
        clearTimeout(streamTimer);
        if (streamTimedOut) {
          throw Object.assign(
            new Error('Stream respons Gemini API terputus karena melebihi batas waktu tunggu (60 detik).'),
            { name: 'TimeoutError', code: 'NETWORK_TIMEOUT' }
          );
        }
        throw readErr;
      } finally {
        clearTimeout(streamTimer);
      }

      if (buffer.trim()) {
        processSseBlock(buffer);
      }

      if (!fullReply.trim()) {
        throw new Error('Model tidak mengembalikan teks respons. Silakan coba kirim ulang pesan Anda.');
      }

      const resolvedModel = usageMeta.usedModel || effectiveModel;

      if (saveHistory && convId) {
        activeStageSource = 'addChatMessage.reply';
        await runAbortableStep(
          addChatMessage({
            conversationId: convId,
            userId: firebaseUser.uid,
            role: 'model',
            content: fullReply,
            model: resolvedModel,
            tokensUsed: usageMeta.totalTokens || 0,
          }),
          15_000,
          controller.signal,
          'Respons AI diterima, namun gagal menyimpan balasan ke Firestore karena timeout.',
          'messages'
        );

        setIsStreaming(false);
        setStreamingText('');

        const nextCount = skipUserSave ? Math.max(baseMessageCount, 1) + 1 : baseMessageCount + 2;
        void updateConversationMeta(convId, {
          messageCount: nextCount,
        }).catch((metaErr) => {
          console.warn('[ChatWorkspace] Gagal memperbarui metadata percakapan:', metaErr);
        });
      } else {
        setIsStreaming(false);
        setStreamingText('');
        setMessages((prev) => [
          ...prev,
          {
            id: `local_m_${Date.now()}`,
            conversationId: 'ephemeral',
            userId: firebaseUser.uid,
            role: 'model',
            content: fullReply,
            model: resolvedModel,
            tokensUsed: usageMeta.totalTokens || 0,
            createdAt: new Date().toISOString(),
          },
        ]);
      }

      void recordUsageAndIncrementQuota({
        userProfile,
        model: resolvedModel,
        feature: filesToSend.some((f) => f.mimeType.startsWith('image/'))
          ? 'vision'
          : filesToSend.length > 0
            ? 'document'
            : 'chat',
        promptTokens: usageMeta.promptTokens,
        outputTokens: usageMeta.outputTokens,
        totalTokens: usageMeta.totalTokens,
        latencyMs: usageMeta.latencyMs,
        status: 'success',
      }).catch((usageErr) => {
        console.warn('[ChatWorkspace] Gagal mencatat log kuota chat:', usageErr);
      });
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'AbortError') {
        if (fullReply.trim()) {
          if (saveHistory && convId) {
            await addChatMessage({
              conversationId: convId,
              userId: firebaseUser.uid,
              role: 'model',
              content: `${fullReply}\n\n*(Dihentikan oleh pengguna)*`,
              model: effectiveModel,
              tokensUsed: 0,
            }).catch(() => {});
          } else {
            setMessages((prev) => [
              ...prev,
              {
                id: `local_m_${Date.now()}`,
                conversationId: 'ephemeral',
                userId: firebaseUser.uid,
                role: 'model',
                content: `${fullReply}\n\n*(Dihentikan oleh pengguna)*`,
                model: effectiveModel,
                tokensUsed: 0,
                createdAt: new Date().toISOString(),
              },
            ]);
          }
        }
      } else {
        setLastFailedTurn({
          text: textToSend,
          files: filesToSend,
          historyOverride: historyPayload,
          conversationId: saveHistory && convId && convId !== 'ephemeral' ? convId : undefined,
          userAlreadySaved: userMessageSaved,
        });
        setChatError(
          captureAndLogError(err, { source: activeStageSource })
        );
        void recordUsageAndIncrementQuota({
          userProfile,
          model: effectiveModel,
          feature: 'chat',
          promptTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: 0,
          status: 'error',
        }).catch(() => {});
      }
    } finally {
      setIsStreaming(false);
      setStreamingText('');
      abortControllerRef.current = null;
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isStreaming || isRecording || isTranscribing) return;
    if (!promptInput.trim() && attachments.length === 0) return;

    const text = promptInput.trim();
    const files = [...attachments];
    setPromptInput('');
    setAttachments([]);
    await executeChatTurn(text, files, false);
  };

  const handleStopGeneration = () => {
    abortControllerRef.current?.abort();
  };

  const handleRegenerate = async () => {
    if (isStreaming || messages.length === 0) return;
    const lastMsg = messages[messages.length - 1];
    const lastUserIdx = [...messages].map((m) => m.role).lastIndexOf('user');
    if (lastUserIdx < 0) return;
    const lastUserMsg = messages[lastUserIdx];

    const historyBeforeLastUser = messages
      .slice(0, lastUserIdx)
      .slice(-16)
      .map((m) => ({ role: m.role, text: m.content }));

    try {
      if (lastMsg.role === 'model') {
        if (userProfile.privacyAllowHistory !== false) {
          await deleteChatMessage(lastMsg.id);
        } else {
          setMessages((prev) => prev.slice(0, -1));
        }
      }
      await executeChatTurn(lastUserMsg.content, [], true, historyBeforeLastUser);
    } catch (err) {
      setChatError(
        captureAndLogError(err, { source: 'ChatWorkspace.regenerate', category: 'CLIENT_ERROR' })
      );
    }
  };

  const handleSpeakMessage = async (msg: MessageDoc) => {
    if (playingMsgId === msg.id) {
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause();
        ttsAudioRef.current.currentTime = 0;
      }
      stopBrowserSpeechSynthesis();
      setPlayingMsgId(null);
      return;
    }

    if (userProfile.status === 'blocked') {
      setChatError(
        captureAndLogError('Akun Anda sedang diblokir oleh administrator.', {
          source: 'ChatWorkspace.tts',
          category: 'CLIENT_ERROR',
        })
      );
      return;
    }
    if (userProfile.dailyUsed >= userProfile.dailyLimit) {
      setChatError(
        captureAndLogError('Kuota harian Anda telah habis.', {
          source: 'ChatWorkspace.tts',
          category: 'CLIENT_ERROR',
          httpStatus: 429,
        })
      );
      return;
    }
    if (userProfile.monthlyUsed >= userProfile.monthlyLimit) {
      setChatError(
        captureAndLogError('Kuota bulanan Anda telah habis.', {
          source: 'ChatWorkspace.tts',
          category: 'CLIENT_ERROR',
          httpStatus: 429,
        })
      );
      return;
    }

    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current = null;
    }
    stopBrowserSpeechSynthesis();

    setLoadingTtsMsgId(msg.id);
    setPlayingMsgId(null);
    setChatError(null);
    try {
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
            text: msg.content.slice(0, 4000),
            voiceName: 'Kore',
            dailyLimit: userProfile.dailyLimit,
          }),
        },
        { timeoutMs: 45_000, source: '/api/ai/tts' }
      );
      if (!res.ok) {
        throw await parseAndTrackApiError(res, '/api/ai/tts', 'Gagal membuat suara TTS.');
      }
      const data = await res.json();
      if (!data.audioBase64) throw new Error('Audio TTS kosong dari server.');

      const blobUrl = base64ToAudioBlobUrl(data.audioBase64, data.mimeType || 'audio/wav');
      ttsAudioUrlRef.current = blobUrl;
      setTtsAudioPlayer((prev) => {
        if (prev?.url && prev.url !== blobUrl) revokeAudioBlobUrl(prev.url);
        return { msgId: msg.id, url: blobUrl };
      });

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
        console.warn('[ChatWorkspace] Gagal mencatat kuota TTS:', usageErr);
      });

      const audio = new Audio(blobUrl);
      ttsAudioRef.current = audio;
      audio.onended = () => setPlayingMsgId(null);
      audio.onerror = () => {
        setPlayingMsgId(null);
        setChatError(
          captureAndLogError(
            'Browser gagal memutar audio TTS secara langsung.',
            { source: 'ChatWorkspace.audioPlayback', category: 'CLIENT_ERROR' }
          )
        );
      };

      try {
        setPlayingMsgId(msg.id);
        await audio.play();
      } catch {
        setPlayingMsgId(null);
      }
    } catch (err) {
      setPlayingMsgId(null);
      const tracked = captureAndLogError(err, { source: '/api/ai/tts', category: 'GEMINI_API_FAILURE' });
      // Fallback to native Browser Web Speech Synthesis when Gemini TTS fails/quota-exhausted
      if (isBrowserSpeechSynthesisSupported()) {
        const started = speakWithBrowserSynthesis(msg.content, {
          onStart: () => setPlayingMsgId(msg.id),
          onEnd: () => setPlayingMsgId(null),
          onError: () => setPlayingMsgId(null),
        });
        if (!started) {
          setChatError(tracked);
        }
      } else {
        setChatError(tracked);
      }
    } finally {
      setLoadingTtsMsgId(null);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard API tidak tersedia');
      }
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedId(id);
        setTimeout(() => setCopiedId(null), 1800);
      } catch (copyErr) {
        setChatError(
          captureAndLogError(copyErr, { source: 'ChatWorkspace.copy', category: 'CLIENT_ERROR' })
        );
      }
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:h-[calc(100vh-140px)] lg:min-h-[600px]">
      {/* Left Sidebar: Conversations & Ad */}
      <aside className="lg:col-span-3 flex flex-col max-h-64 lg:max-h-none rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] overflow-hidden">
        <div className="p-3 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
          <button
            type="button"
            onClick={handleNewConversation}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium transition-colors"
          >
            <Plus className="w-4 h-4" />
            Percakapan Baru
          </button>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari percakapan..."
              className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {userProfile.privacyAllowHistory === false && (
            <div className="mb-1.5 p-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-[11px] text-amber-800 dark:text-amber-200">
              Mode Privasi aktif: percakapan baru tidak disimpan ke cloud (ubah di Dashboard &gt; Pengaturan Akun).
            </div>
          )}
          {filteredConversations.length === 0 ? (
            <p className="text-xs text-slate-400 text-center py-6 px-3">
              Belum ada percakapan. Mulai chat baru di sebelah kanan.
            </p>
          ) : (
            filteredConversations.map((conv) => {
              const isActive = conv.id === activeConversationId;
              return (
                <div
                  key={conv.id}
                  className={`group flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs transition-colors ${
                    isActive
                      ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 font-medium'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                  }`}
                >
                  {renamingId === conv.id ? (
                    <form
                      className="flex-1 flex items-center gap-1"
                      onSubmit={async (e) => {
                        e.preventDefault();
                        try {
                          await updateConversationMeta(conv.id, { title: renameValue });
                          setRenamingId(null);
                        } catch (err) {
                          setChatError(
                            captureAndLogError(err, {
                              source: 'ChatWorkspace.renameConversation',
                              category: 'CLIENT_ERROR',
                            })
                          );
                        }
                      }}
                    >
                      <input
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        className="w-full px-1.5 py-0.5 rounded border border-indigo-400 bg-white dark:bg-slate-900 text-xs"
                      />
                      <button type="submit" className="text-emerald-600 p-0.5" title="Simpan">
                        <Check className="w-3.5 h-3.5" />
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => onSelectConversation(conv.id)}
                        className="flex-1 text-left truncate"
                      >
                        {conv.title}
                      </button>
                      <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingId(conv.id);
                            setRenameValue(conv.title);
                          }}
                          className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                          title="Ubah nama"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await deleteConversationWithMessages(firebaseUser.uid, conv.id);
                              if (activeConversationId === conv.id) onSelectConversation(null);
                            } catch (err) {
                              setChatError(
                                captureAndLogError(err, {
                                  source: 'ChatWorkspace.deleteConversation',
                                  category: 'CLIENT_ERROR',
                                })
                              );
                            }
                          }}
                          className="p-1 text-slate-400 hover:text-red-600"
                          title="Hapus percakapan"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Sponsored Ad Placement (Sidebar) */}
        {sidebarAd && adsEnabled && userProfile.plan !== 'PRO' && userProfile.plan !== 'PREMIUM' && (
          <div className="m-2 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 space-y-1.5">
            <div className="text-[11px] text-slate-400">Sponsor</div>
            <div className="text-xs font-semibold text-slate-900 dark:text-white">{sidebarAd.title}</div>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">{sidebarAd.body}</p>
            <a
              href={sidebarAd.targetUrl.startsWith('http') ? sidebarAd.targetUrl : '#'}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => void recordAdClick(sidebarAd)}
              className="inline-block text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              {sidebarAd.ctaText}
            </a>
          </div>
        )}
      </aside>

      {/* Main Chat Pane */}
      <section className="lg:col-span-9 flex flex-col min-h-[540px] lg:min-h-0 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#11151E] overflow-hidden">
        {/* Top Parameter Bar */}
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              aria-label="Pilih Model AI"
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500"
            >
              {MODEL_CATALOG.filter((m) => m.category === 'text-multimodal').map((m) => (
                <option key={m.id} value={m.id} disabled={m.requiresPaidKey}>
                  {m.label} {m.requiresPaidKey ? '(Butuh Paid Key)' : ''}
                </option>
              ))}
            </select>

            <select
              value={thinkingLevel}
              onChange={(e) => setThinkingLevel(e.target.value as ThinkingLevelOption)}
              aria-label="Level Penalaran"
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500"
            >
              <option value="LOW">Penalaran: Cepat (Low)</option>
              <option value="MEDIUM">Penalaran: Seimbang (Medium)</option>
              <option value="HIGH">Penalaran: Mendalam (High)</option>
            </select>
          </div>

          <div className="flex items-center gap-3">
            <span className="text-xs font-mono-tabular text-slate-500 dark:text-slate-400">
              Kuota: {userProfile.dailyUsed}/{userProfile.dailyLimit} hari ini
            </span>
            <button
              type="button"
              onClick={() => setShowSettingsPanel((v) => !v)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium transition-colors"
            >
              <Settings2 className="w-3.5 h-3.5" />
              System Instruction
            </button>
          </div>
        </div>

        {/* Collapsible System Instruction Drawer */}
        {showSettingsPanel && (
          <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                System Instruction Percakapan
              </span>
              <button
                type="button"
                onClick={handleSaveConvSettings}
                className="px-3 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
              >
                Simpan Pengaturan
              </button>
            </div>
            <textarea
              rows={2}
              value={systemInstruction}
              onChange={(e) => setSystemInstruction(e.target.value)}
              placeholder="Contoh: Bertindaklah sebagai Senior Software Architect dan jawab ringkas dengan contoh TypeScript..."
              className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
          </div>
        )}

        {/* Messages Feed */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
          {messages.length === 0 && !isStreaming && (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-3 py-12">
              <h3 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                Mulai Percakapan dengan FUJI AI
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                Kirim pertanyaan teks, lampirkan gambar, PDF, dokumen kode, atau rekam suara langsung. Semua jawaban di-stream real-time melalui server Gemini aman.
              </p>
              <div className="flex flex-wrap justify-center gap-2 pt-2">
                {[
                  'Buatkan arsitektur REST API Express + TypeScript',
                  'Ringkas dokumen atau PDF yang saya lampirkan',
                  'Bantu review logika keamanan Firestore Rules',
                ].map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => setPromptInput(suggestion)}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-indigo-400 text-xs text-slate-600 dark:text-slate-300 transition-colors"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            const isLast = idx === messages.length - 1;
            return (
              <div
                key={msg.id}
                className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                    isUser
                      ? 'bg-indigo-600 text-white'
                      : 'border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 text-slate-800 dark:text-slate-100'
                  }`}
                >
                  {msg.attachmentName && (
                    <div className="mb-2 flex items-center gap-1.5 text-xs opacity-90 border-b border-white/20 pb-1.5">
                      <FileText className="w-3.5 h-3.5" />
                      <span>{msg.attachmentName}</span>
                    </div>
                  )}
                  {isUser ? (
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  ) : (
                    <div className="prose prose-sm dark:prose-invert max-w-none break-words [&_pre]:bg-slate-900 [&_pre]:text-slate-100 [&_pre]:p-3 [&_pre]:rounded-lg [&_pre]:overflow-x-auto [&_code]:font-mono-tabular">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                    </div>
                  )}
                </div>

                {!isUser && (
                  <div className="mt-1.5 flex items-center gap-3 text-[11px] text-slate-400">
                    <span>{msg.model}</span>
                    {msg.tokensUsed > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{msg.tokensUsed} token</span>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCopy(msg.id, msg.content)}
                      className="inline-flex items-center gap-1 hover:text-slate-700 dark:hover:text-white transition-colors"
                    >
                      {copiedId === msg.id ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                      {copiedId === msg.id ? 'Disalin' : 'Salin'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSpeakMessage(msg)}
                      disabled={loadingTtsMsgId === msg.id}
                      className="inline-flex items-center gap-1 hover:text-slate-700 dark:hover:text-white transition-colors disabled:opacity-50"
                    >
                      <Volume2 className="w-3 h-3" />
                      {loadingTtsMsgId === msg.id
                        ? 'Menyiapkan...'
                        : playingMsgId === msg.id
                          ? 'Hentikan'
                          : 'Dengar'}
                    </button>
                    {isLast && !isStreaming && (
                      <button
                        type="button"
                        onClick={handleRegenerate}
                        className="inline-flex items-center gap-1 hover:text-slate-700 dark:hover:text-white transition-colors"
                      >
                        <RefreshCw className="w-3 h-3" />
                        Regenerate
                      </button>
                    )}
                  </div>
                )}

                {!isUser && ttsAudioPlayer?.msgId === msg.id && (
                  <div className="mt-2 flex items-center gap-2">
                    <audio
                      controls
                      src={ttsAudioPlayer.url}
                      onError={() =>
                        setChatError(
                          captureAndLogError('Gagal memutar file audio TTS di browser.', {
                            source: 'ChatWorkspace.audioElement',
                            category: 'CLIENT_ERROR',
                          })
                        )
                      }
                      className="h-8 max-w-xs"
                    />
                  </div>
                )}
              </div>
            );
          })}

          {isStreaming && (
            <div className="flex flex-col items-start">
              <div className="max-w-[85%] rounded-xl px-4 py-3 text-sm border border-indigo-200 dark:border-indigo-900/60 bg-slate-50 dark:bg-slate-900/70 text-slate-800 dark:text-slate-100">
                {streamingText ? (
                  <div className="prose prose-sm dark:prose-invert max-w-none break-words">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{streamingText}</ReactMarkdown>
                  </div>
                ) : (
                  <span className="text-xs text-slate-400">FUJI AI sedang berpikir...</span>
                )}
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Actionable Error Banner */}
        {chatError && (
          <div className="mx-4 mb-2">
            <ActionableErrorAlert
              error={chatError}
              onRetry={
                lastFailedTurn
                  ? () =>
                      void executeChatTurn(
                        lastFailedTurn.text,
                        lastFailedTurn.files,
                        lastFailedTurn.userAlreadySaved,
                        lastFailedTurn.historyOverride,
                        lastFailedTurn.conversationId
                      )
                  : chatError.source === 'subscribeMessages'
                    ? () => {
                        setChatError(null);
                        setStreamRetryNonce((n) => n + 1);
                      }
                    : undefined
              }
              onNavigate={onNavigate}
              onDismiss={() => setChatError(null)}
            />
          </div>
        )}

        {/* Composer */}
        <form onSubmit={handleSend} className="p-3 sm:p-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {attachments.map((att, idx) => (
                <div
                  key={`${att.name}-${idx}`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs"
                >
                  <FileText className="w-3.5 h-3.5 text-indigo-500" />
                  <span className="max-w-[160px] truncate">{att.name}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-slate-400 hover:text-red-500"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,text/csv,audio/*"
              className="hidden"
              onChange={handleAttachFiles}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors shrink-0"
              title="Lampirkan gambar, PDF, DOCX, dokumen, atau audio"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={toggleVoiceInput}
              disabled={isTranscribing}
              className={`p-2.5 rounded-lg border transition-colors shrink-0 ${
                isRecording
                  ? 'border-red-500 bg-red-50 dark:bg-red-950/50 text-red-600'
                  : micPermission === 'granted'
                    ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-300'
                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}
              title={
                isRecording
                  ? 'Hentikan rekaman'
                  : micPermission === 'granted'
                    ? 'Mikrofon diizinkan · Klik untuk rekam suara'
                    : 'Izinkan & rekam suara (Speech-to-Text)'
              }
            >
              {isRecording ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            {micPermission !== 'granted' && (
              <button
                type="button"
                onClick={async () => {
                  setChatError(null);
                  try {
                    await requestPermanentPermission();
                  } catch (err) {
                    setChatError(
                      captureAndLogError(formatMicrophoneError(err), {
                        source: 'ChatWorkspace.requestMicPermission',
                        category: 'CLIENT_ERROR',
                      })
                    );
                  }
                }}
                className="hidden sm:inline-flex items-center px-2.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-[11px] font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0"
                title="Izinkan akses mikrofon di browser"
              >
                Izinkan Mic
              </button>
            )}

            <textarea
              rows={1}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(e);
                }
              }}
              placeholder={
                isTranscribing
                  ? 'Mentranskripsi rekaman suara...'
                  : 'Tulis pesan untuk FUJI AI... (Shift+Enter baris baru)'
              }
              className="flex-1 resize-none px-3.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 max-h-36"
            />

            {isStreaming ? (
              <button
                type="button"
                onClick={handleStopGeneration}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-medium transition-colors shrink-0"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={(!promptInput.trim() && attachments.length === 0) || isRecording || isTranscribing}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-sm font-medium transition-colors shrink-0"
              >
                <Send className="w-4 h-4" />
                Kirim
              </button>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}
