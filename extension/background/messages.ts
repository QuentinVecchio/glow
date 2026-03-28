// extension/background/messages.ts — Message types for extension communication

import type {
  Signal,
  IntentVector,
  BlockReplacement,
  ContentIndex,
} from '@glow/core';

// ---------------------------------------------------------------------------
// Content Script → Background messages
// ---------------------------------------------------------------------------

export interface SignalBatchMessage {
  type: 'SIGNAL_BATCH';
  signals: Signal[];
  pageUrl: string;
  tabId?: number;
}

export interface IndexSiteMessage {
  type: 'INDEX_SITE';
  url: string;
}

export interface GetStatusMessage {
  type: 'GET_STATUS';
}

// ---------------------------------------------------------------------------
// Background → Content Script messages
// ---------------------------------------------------------------------------

export interface InjectBlocksMessage {
  type: 'INJECT_BLOCKS';
  blocks: BlockReplacement[];
}

export interface IndexProgressMessage {
  type: 'INDEX_PROGRESS';
  stage: 'crawling' | 'extracting' | 'embedding' | 'profiling' | 'complete' | 'error';
  progress: number; // 0-1
  message: string;
}

// ---------------------------------------------------------------------------
// Panel ↔ Background messages
// ---------------------------------------------------------------------------

export interface GetIntentMessage {
  type: 'GET_INTENT';
  sessionId: string;
}

export interface IntentUpdateMessage {
  type: 'INTENT_UPDATE';
  intent: IntentVector;
}

export interface SignalLogMessage {
  type: 'SIGNAL_LOG';
  signal: Signal;
}

export interface BlockGeneratedMessage {
  type: 'BLOCK_GENERATED';
  block: BlockReplacement;
  pageUrl: string;
  source: GenerationSource;
}

export interface SetApiKeyMessage {
  type: 'SET_API_KEY';
  apiKey: string;
}

export interface GetApiKeyMessage {
  type: 'GET_API_KEY';
}

export interface SetServerHostMessage {
  type: 'SET_SERVER_HOST';
  serverHost: string;
}

export interface GetServerHostMessage {
  type: 'GET_SERVER_HOST';
}

export interface GetIndexStatusMessage {
  type: 'GET_INDEX_STATUS';
  siteId: string;
}

export interface ImportIndexMessage {
  type: 'IMPORT_INDEX';
  index: ContentIndex;
}

export interface LiveIndexMessage {
  type: 'LIVE_INDEX';
  siteId: string;
  pageUrl: string;
  atoms: import('@glow/core').ContentAtom[];
  templates: import('@glow/core').BlockTemplate[];
  brandProfile: import('@glow/core').BrandProfile;
}

export interface IndexUpdatedMessage {
  type: 'INDEX_UPDATED';
  atomCount: number;
  templateCount: number;
  siteId: string;
  pageUrl: string;
  source: 'live' | 'import';
}

export interface ExportIndexMessage {
  type: 'EXPORT_INDEX';
  siteId: string;
}

export interface GenerateMessage {
  type: 'GENERATE';
  source: GenerationSource;
  tabId?: number;
  llmoPrompts?: import('@glow/core').LlmoPromptEntry[];
  /** Override the model used for generation. When absent, auto-route by budget. */
  modelOverride?: string;
}

export interface ClearAllMessage {
  type: 'CLEAR_ALL';
  tabId?: number;
}

export interface ClearIndexMessage {
  type: 'CLEAR_INDEX';
}

export interface FocusBlockMessage {
  type: 'FOCUS_BLOCK';
  selector: string;
  tabId?: number;
}

export type GenerationSource = 'signals' | 'chatgpt';

/** Detailed generation report sent to the panel after Generate completes. */
export interface GenerationReportMessage {
  type: 'GENERATION_REPORT';
  report: GenerationReport;
}

export interface GenerationReport {
  source: GenerationSource;
  timestamp: number;
  intent: {
    archetype: string;
    confidence: number;
    topics: string[];
    signalCount: number;
    contentDepth: string;
    audienceMode: string;
    emotionalRegister: string;
  };
  content: {
    totalAtoms: number;
    currentPageAtoms: number;
    totalTemplates: number;
    currentPageTemplates: number;
  };
  templateResults: {
    templateId: string;
    selector: string;
    position: string;
    slotCount: number;
    status: 'generated' | 'skipped' | 'failed';
    reason?: string;
    prompt?: { system: string; user: string; estimatedTokens: number };
    response?: string;
    slotValues?: Record<string, string>;
    generationTimeMs?: number;
    model?: string;
  }[];
  totalTimeMs: number;
  blocksGenerated: number;
}

export interface IndexStatusResponse {
  indexed: boolean;
  atomCount: number;
  templateCount: number;
  siteType: string;
  indexedAt?: string;
}

// ---------------------------------------------------------------------------
// Union types
// ---------------------------------------------------------------------------

export type ExtensionMessage =
  | SignalBatchMessage
  | IndexSiteMessage
  | GetStatusMessage
  | InjectBlocksMessage
  | IndexProgressMessage
  | GetIntentMessage
  | IntentUpdateMessage
  | SignalLogMessage
  | BlockGeneratedMessage
  | SetApiKeyMessage
  | GetApiKeyMessage
  | SetServerHostMessage
  | GetServerHostMessage
  | GetIndexStatusMessage
  | ImportIndexMessage
  | GenerateMessage
  | ClearAllMessage
  | ClearIndexMessage
  | FocusBlockMessage
  | LiveIndexMessage
  | IndexUpdatedMessage
  | ExportIndexMessage
  | GenerationReportMessage;

/** Icon state for the extension action badge. */
export type IconState = 'inactive' | 'indexing' | 'active' | 'generating';
