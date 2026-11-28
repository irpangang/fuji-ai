export type PlanId = 'FREE' | 'BASIC' | 'PRO' | 'PREMIUM';

export type ThinkingLevelOption = 'LOW' | 'MEDIUM' | 'HIGH';

export type FeatureType = 'chat' | 'vision' | 'document' | 'transcribe' | 'tts' | 'image';

export type AdminRole = 'super_admin' | 'moderator';

export interface AdminDoc {
  uid: string;
  email: string;
  role: AdminRole;
  createdAt?: unknown;
}

export interface PlanDefinition {
  id: PlanId;
  name: string;
  tagline: string;
  priceIdr: number;
  priceUsd: number;
  dailyLimit: number;
  monthlyLimit: number;
  allowedModels: string[];
  features: string[];
}

export const DEFAULT_PLANS: Record<PlanId, PlanDefinition> = {
  FREE: {
    id: 'FREE',
    name: 'Free',
    tagline: 'Untuk eksplorasi & produktivitas harian',
    priceIdr: 0,
    priceUsd: 0,
    dailyLimit: 25,
    monthlyLimit: 500,
    allowedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-3.5-transcribe', 'gemini-3.8-flash-lite-tts'],
    features: ['25 permintaan/hari', '500 permintaan/bulan', 'Chat & Multimodal Flash', 'Transkripsi & TTS dasar'],
  },
  BASIC: {
    id: 'BASIC',
    name: 'Basic',
    tagline: 'Untuk kreator & pelajar aktif',
    priceIdr: 79000,
    priceUsd: 5,
    dailyLimit: 150,
    monthlyLimit: 3000,
    allowedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-3.5-transcribe', 'gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'],
    features: ['150 permintaan/hari', '3.000 permintaan/bulan', 'Analisis PDF & Dokumen prioritas', 'Ekspresif TTS & Voice Chat'],
  },
  PRO: {
    id: 'PRO',
    name: 'Pro',
    tagline: 'Untuk profesional & tim kecil',
    priceIdr: 249000,
    priceUsd: 16,
    dailyLimit: 600,
    monthlyLimit: 12000,
    allowedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-3.5-transcribe', 'gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-4-neon', 'gemini-3.1-flash-lite-image'],
    features: ['600 permintaan/hari', '12.000 permintaan/bulan', 'Akses model Pro & Image (jika billing aktif)', 'Bebas iklan platform'],
  },
  PREMIUM: {
    id: 'PREMIUM',
    name: 'Premium',
    tagline: 'Untuk beban kerja intensif & skala bisnis',
    priceIdr: 599000,
    priceUsd: 39,
    dailyLimit: 2500,
    monthlyLimit: 50000,
    allowedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-3.5-transcribe', 'gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-4-neon', 'gemini-3.1-flash-lite-image'],
    features: ['2.500 permintaan/hari', '50.000 permintaan/bulan', 'Semua model reasoning & multimodal', 'Dukungan prioritas & bebas iklan'],
  },
};

export function mergePlansWithDefaults(
  rawPlans?: Partial<Record<PlanId, Partial<PlanDefinition>>> | null
): Record<PlanId, PlanDefinition> {
  const planIds: PlanId[] = ['FREE', 'BASIC', 'PRO', 'PREMIUM'];
  const merged = {} as Record<PlanId, PlanDefinition>;
  for (const id of planIds) {
    const def = DEFAULT_PLANS[id];
    const custom = rawPlans?.[id];
    merged[id] = {
      id,
      name: typeof custom?.name === 'string' && custom.name.trim() ? custom.name : def.name,
      tagline: typeof custom?.tagline === 'string' ? custom.tagline : def.tagline,
      priceIdr: typeof custom?.priceIdr === 'number' && Number.isFinite(custom.priceIdr) ? custom.priceIdr : def.priceIdr,
      priceUsd: typeof custom?.priceUsd === 'number' && Number.isFinite(custom.priceUsd) ? custom.priceUsd : def.priceUsd,
      dailyLimit: typeof custom?.dailyLimit === 'number' && Number.isFinite(custom.dailyLimit) ? custom.dailyLimit : def.dailyLimit,
      monthlyLimit: typeof custom?.monthlyLimit === 'number' && Number.isFinite(custom.monthlyLimit) ? custom.monthlyLimit : def.monthlyLimit,
      allowedModels: Array.isArray(custom?.allowedModels) ? custom.allowedModels : [...def.allowedModels],
      features: Array.isArray(custom?.features) ? custom.features : [...def.features],
    };
  }
  return merged;
}

export interface ModelCatalogItem {
  id: string;
  label: string;
  category: 'text-multimodal' | 'transcribe' | 'tts' | 'image';
  description: string;
  requiresPaidKey: boolean;
  supportsThinking: boolean;
}

export const MODEL_CATALOG: ModelCatalogItem[] = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen (Flash)',
    category: 'text-multimodal',
    description: 'Model multimodal cepat untuk chat, kode, gambar, PDF, dokumen, dan audio.',
    requiresPaidKey: false,
    supportsThinking: true,
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite',
    category: 'text-multimodal',
    description: 'Model ultra-ringan dengan latensi terendah untuk ringkasan & Q&A cepat.',
    requiresPaidKey: false,
    supportsThinking: true,
  },
  {
    id: 'gemini-3.5-transcribe',
    label: 'Gemini 3.5 Transcribe',
    category: 'transcribe',
    description: 'Model khusus Speech-to-Text akurasi tinggi untuk rekaman audio.',
    requiresPaidKey: false,
    supportsThinking: false,
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    label: 'Gemini 3.8 Flash Lite TTS',
    category: 'tts',
    description: 'Text-to-Speech cepat dengan pilihan suara natural (24kHz WAV).',
    requiresPaidKey: false,
    supportsThinking: false,
  },
  {
    id: 'gemini-3.8-flash-tts',
    label: 'Gemini 3.8 Flash TTS (Expressive)',
    category: 'tts',
    description: 'Text-to-Speech ekspresif untuk dialog & narasi dengan gaya suara.',
    requiresPaidKey: false,
    supportsThinking: false,
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon (Pro)',
    category: 'text-multimodal',
    description: 'Penalaran tingkat lanjut untuk rekayasa & STEM (memerlukan Paid API Key).',
    requiresPaidKey: true,
    supportsThinking: true,
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    label: 'Gemini 3.1 Flash Image',
    category: 'image',
    description: 'Pembuatan & penyuntingan gambar AI (memerlukan Paid API Key).',
    requiresPaidKey: true,
    supportsThinking: false,
  },
];

export interface UserProfile {
  uid: string;
  displayName: string;
  email: string;
  photoURL?: string;
  plan: PlanId;
  status: 'active' | 'blocked';
  dailyLimit: number;
  monthlyLimit: number;
  dailyUsed: number;
  monthlyUsed: number;
  privacyAllowHistory: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ConversationDoc {
  id: string;
  userId: string;
  title: string;
  model: string;
  systemInstruction: string;
  thinkingLevel: ThinkingLevelOption;
  messageCount: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface MessageDoc {
  id: string;
  conversationId: string;
  userId: string;
  role: 'user' | 'model';
  content: string;
  model: string;
  attachmentName?: string;
  attachmentMimeType?: string;
  tokensUsed: number;
  createdAt?: unknown;
}

export interface SubscriptionDoc {
  id: string;
  userId: string;
  plan: PlanId;
  status: 'active' | 'canceled' | 'expired' | 'pending';
  provider: string;
  expiresAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TransactionDoc {
  id: string;
  userId: string;
  plan: PlanId;
  amount: number;
  currency: string;
  provider: string;
  externalRef: string;
  status: 'pending' | 'paid' | 'failed' | 'refunded';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface UsageLogDoc {
  id: string;
  userId: string;
  model: string;
  feature: FeatureType;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: 'success' | 'error';
  createdAt?: unknown;
}

export interface AdvertisementDoc {
  id: string;
  title: string;
  body: string;
  ctaText: string;
  targetUrl: string;
  position: 'sidebar' | 'banner_top' | 'dashboard_card';
  active: boolean;
  impressions: number;
  clicks: number;
  startDate?: string;
  endDate?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface NotificationDoc {
  id: string;
  userId: string;
  category: 'account' | 'payment' | 'quota' | 'subscription' | 'announcement' | 'system';
  title: string;
  message: string;
  read: boolean;
  createdAt?: unknown;
}

export interface AuditLogDoc {
  id: string;
  actorId: string;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
  createdAt?: unknown;
}

export interface UploadedFileDoc {
  id: string;
  userId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  downloadUrl?: string;
  createdAt?: unknown;
}

export interface AppSettingsDoc {
  id: string;
  key: string;
  maintenanceMode?: boolean;
  announcement?: string;
  adsEnabled?: boolean;
  plans?: Record<PlanId, PlanDefinition>;
  allowedModels?: string[];
  updatedAt?: unknown;
}

export type SupportTicketCategory = 'bug' | 'billing' | 'account' | 'feature' | 'other';
export type SupportTicketStatus = 'open' | 'in_progress' | 'resolved';

export interface SupportTicketDoc {
  id: string;
  userId: string;
  email: string;
  category: SupportTicketCategory;
  subject: string;
  message: string;
  status: SupportTicketStatus;
  adminNote?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

