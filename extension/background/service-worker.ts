// extension/background/service-worker.ts — Background service worker
// CC-3.1.3: Lifecycle, message routing between content script and panel

import type { Signal, BlockReplacement } from '@glow/core';
import { DefaultIntentEngine } from '@glow/core';
import { DefaultOrchestrator } from '@glow/core';
import { DefaultCerebrasClient } from '@glow/core';
import type {
  ExtensionMessage,
  IconState,
  SignalBatchMessage,
  IndexSiteMessage,
  ImportIndexMessage,
  GenerateMessage,
  GenerationSource,
} from './messages.js';
import { SessionManager } from './session.js';
import { IndexedDBStorageAdapter } from '../storage/indexeddb-adapter.js';

// ---------------------------------------------------------------------------
// Build info — check this in SW console to verify you have the latest build
// ---------------------------------------------------------------------------
console.log(`[glow] Service worker loaded — build: ${__BUILD_TIMESTAMP__}`);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const sessionManager = new SessionManager();
const intentEngine = new DefaultIntentEngine();
let orchestrator: DefaultOrchestrator | null = null;

// Panel connections for real-time updates
const panelPorts = new Map<number, chrome.runtime.Port>();

// Per-tab lock to prevent concurrent signal processing
const processingTabs = new Set<number>();

// ---------------------------------------------------------------------------
// Icon state management (CC-3.1.6)
// ---------------------------------------------------------------------------

const ICON_COLORS: Record<IconState, string> = {
  inactive: '#9CA3AF',   // gray
  indexing: '#F59E0B',   // amber (pulse)
  active: '#8B5CF6',     // purple
  generating: '#3B82F6', // blue (animated)
};

function setIconState(tabId: number, state: IconState): void {
  const color = ICON_COLORS[state];
  chrome.action.setBadgeBackgroundColor({ color, tabId });

  switch (state) {
    case 'inactive':
      chrome.action.setBadgeText({ text: '', tabId });
      break;
    case 'indexing':
      chrome.action.setBadgeText({ text: '⟳', tabId });
      break;
    case 'active':
      chrome.action.setBadgeText({ text: '✦', tabId });
      break;
    case 'generating':
      chrome.action.setBadgeText({ text: '…', tabId });
      break;
  }
}

// ---------------------------------------------------------------------------
// API key management (CC-3.1.5)
// ---------------------------------------------------------------------------

// Fallback API key from .env — avoids manual entry in panel
const BUILTIN_API_KEY = 'csk-hd95yw8mc843685x2rnfpekdkvkfppyfmvy253y6k5cctcdj';

async function getApiKey(): Promise<string | null> {
  const result = await chrome.storage.local.get('cerebras_api_key');
  return result.cerebras_api_key ?? BUILTIN_API_KEY;
}

async function setApiKey(key: string): Promise<void> {
  await chrome.storage.local.set({ cerebras_api_key: key });
  await initOrchestrator();
}

async function getWorkerHost(): Promise<string> {
  const result = await chrome.storage.local.get('worker_host');
  return result.worker_host ?? '';
}

async function setWorkerHost(host: string): Promise<void> {
  await chrome.storage.local.set({ worker_host: host });
}

let storageAdapter: IndexedDBStorageAdapter | null = null;

function getStorage(): IndexedDBStorageAdapter {
  if (!storageAdapter) {
    storageAdapter = new IndexedDBStorageAdapter();
  }
  return storageAdapter;
}

async function initOrchestrator(siteId?: string): Promise<DefaultOrchestrator | null> {
  const apiKey = await getApiKey();
  if (!apiKey) return null;

  const storage = getStorage();
  const cerebrasClient = new DefaultCerebrasClient({
    apiKey,
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultTimeoutMs: 5000,
  });

  // Load brand profile from IndexedDB for the current site
  let brandProfile = siteId ? await storage.getBrandProfile(siteId) : null;
  if (!brandProfile) {
    brandProfile = {
      siteId: siteId ?? '',
      voice: {
        tone: ['professional'],
        formality: 'balanced' as const,
        personPerspective: 'second' as const,
        characteristicPhrases: [],
      },
      visual: {
        primaryColors: [],
        fontFamilies: [],
        spacingScale: [],
      },
      guardrails: {
        forbiddenTerms: [],
        requiredDisclaimers: [],
        approvalRequired: false,
        maxGeneratedBlocksPerPage: 5,
      },
      siteType: 'other' as const,
      skillConfig: 'default',
    };
  }

  orchestrator = new DefaultOrchestrator({
    intentEngine,
    storage,
    cerebrasClient,
    brandProfile,
  });

  return orchestrator;
}

// ---------------------------------------------------------------------------
// Signal processing
// ---------------------------------------------------------------------------

/** Track the last known page URL per tab for use in explicit generation. */
const tabPageUrls = new Map<number, string>();

/** Accumulated page_visit signals for the journey summary at generation time. */
const tabPageVisits = new Map<number, import('@glow/core').Signal[]>();

/** Max page visits to keep per tab. */
const MAX_PAGE_VISITS = 50;

/** Track the generation source for chatgpt signals per tab. */
const tabHasChatGptSignals = new Map<number, boolean>();

/**
 * Track accumulated intent per tab.
 * Uses chrome.storage.session as backing store to survive SW dormancy.
 * The in-memory Map is a write-through cache.
 */
const tabIntents = new Map<number, import('@glow/core').IntentVector>();

/** Track which tab+pageUrl combos have been indexed (LIVE_INDEX received). */
const indexedPages = new Map<number, string>();

/** Pending index resolvers — handleGenerate can await indexing completion. */
const pendingIndexResolvers = new Map<number, Array<() => void>>();

/** Check if chrome.storage.session is available (MV3, Chrome 102+). */
const hasSessionStorage = typeof chrome !== 'undefined' && chrome.storage?.session != null;

/** Persist tabIntents to chrome.storage.session so SW restarts don't lose state. */
function persistIntent(tabId: number, intent: import('@glow/core').IntentVector): void {
  tabIntents.set(tabId, intent);
  if (!hasSessionStorage) return;
  try {
    chrome.storage.session.get('tabIntents', (result) => {
      if (chrome.runtime.lastError) return;
      const stored = result?.tabIntents ?? {};
      stored[String(tabId)] = intent;
      chrome.storage.session.set({ tabIntents: stored });
    });
  } catch { /* ignore */ }
}

/** Also persist page URLs. */
function persistPageUrl(tabId: number, url: string): void {
  tabPageUrls.set(tabId, url);
  if (!hasSessionStorage) return;
  try {
    chrome.storage.session.get('tabPageUrls', (result) => {
      if (chrome.runtime.lastError) return;
      const stored = result?.tabPageUrls ?? {};
      stored[String(tabId)] = url;
      chrome.storage.session.set({ tabPageUrls: stored });
    });
  } catch { /* ignore */ }
}

/**
 * Restore persisted state on SW startup.
 * Returns a promise so handlers can await it before accessing tabIntents.
 */
let restorePromise: Promise<void> | null = null;

function restorePersistedState(): Promise<void> {
  if (!hasSessionStorage) return Promise.resolve();
  if (restorePromise) return restorePromise;

  restorePromise = new Promise<void>((resolve) => {
    try {
      chrome.storage.session.get(['tabIntents', 'tabPageUrls'], (result) => {
        if (chrome.runtime.lastError) {
          console.warn(`[glow] Failed to restore session state:`, chrome.runtime.lastError.message);
          resolve();
          return;
        }
        if (result?.tabIntents) {
          for (const [tabId, intent] of Object.entries(result.tabIntents)) {
            tabIntents.set(Number(tabId), intent as import('@glow/core').IntentVector);
          }
          console.log(`[glow] Restored ${tabIntents.size} tab intents from session storage`);
        }
        if (result?.tabPageUrls) {
          for (const [tabId, url] of Object.entries(result.tabPageUrls)) {
            tabPageUrls.set(Number(tabId), url as string);
          }
        }
        resolve();
      });
    } catch (err) {
      console.warn(`[glow] Session storage restore error:`, err);
      resolve();
    }
  });
  return restorePromise;
}

/** Ensure persisted state is restored before accessing tabIntents/tabPageUrls. */
async function ensureRestored(): Promise<void> {
  if (restorePromise) await restorePromise;
}

// Restore state immediately on SW load
restorePersistedState();

/**
 * Handle a signal batch: update intent only, do NOT generate blocks.
 * Generation is triggered explicitly via GENERATE message.
 */
async function handleSignalBatch(
  msg: SignalBatchMessage,
  tabId: number,
): Promise<void> {
  await ensureRestored();
  const siteId = new URL(msg.pageUrl).hostname;
  sessionManager.getSession(tabId, siteId);
  persistPageUrl(tabId, msg.pageUrl);

  // Track if chatgpt signals have been ingested
  const hasChatGpt = msg.signals.some((s) => (s.data as any).source === 'chatgpt');
  if (hasChatGpt) {
    tabHasChatGptSignals.set(tabId, true);
  }

  if (!orchestrator) {
    await initOrchestrator(siteId);
  }

  // Forward signals to panel for live display
  notifyPanel(tabId, {
    type: 'SIGNAL_LOG',
    signal: msg.signals[msg.signals.length - 1],
  });

  // Accumulate only page_visit signals for the journey summary at generation time.
  // Other signal types (scroll, hover, click) are only needed for topic extraction
  // which happens incrementally below.
  const pageVisits = tabPageVisits.get(tabId) ?? [];
  for (const sig of msg.signals) {
    if (sig.type === 'page_visit') pageVisits.push(sig);
  }
  if (pageVisits.length > MAX_PAGE_VISITS) {
    pageVisits.splice(0, pageVisits.length - MAX_PAGE_VISITS);
  }
  tabPageVisits.set(tabId, pageVisits);

  // Update intent with only the NEW batch signals. Topic state carries forward
  // via decay in extractTopicsFromSignals — no need to re-process old signals.
  const currentIntent = tabIntents.get(tabId) ?? null;
  const intent = intentEngine.ingestSignals(currentIntent, msg.signals);
  persistIntent(tabId, intent);

  // Sync intent to orchestrator so it's ready when Generate is clicked
  const session = sessionManager.getSession(tabId, siteId);
  orchestrator?.updateIntent(session.sessionId, intent);

  console.log(`[glow] Intent updated: archetype=${intent.archetype}, confidence=${intent.confidence.toFixed(3)}, signals=${intent.signalCount}, topics=[${intent.topics.join(', ')}]`);
  sessionManager.updateIntent(tabId, intent);

  notifyPanel(tabId, {
    type: 'INTENT_UPDATE',
    intent,
  });

  setIconState(tabId, 'active');
}

/**
 * Handle explicit generation request from the panel.
 */
async function handleGenerate(
  msg: GenerateMessage,
  tabId: number,
): Promise<BlockReplacement[]> {
  await ensureRestored();
  if (processingTabs.has(tabId)) return [];

  const pageUrl = tabPageUrls.get(tabId) ?? '';
  if (!pageUrl) {
    console.warn(`[glow] No page URL known for tab ${tabId}`);
    return [];
  }

  const siteId = new URL(pageUrl).hostname;
  const session = sessionManager.getSession(tabId, siteId);

  // Ensure the page has been indexed before generating.
  // If LIVE_INDEX hasn't arrived yet, request a re-index and wait up to 5s.
  const indexedUrl = indexedPages.get(tabId);
  if (indexedUrl !== pageUrl) {
    console.log(`[glow] Page not yet indexed (have="${indexedUrl ?? 'none'}", need="${pageUrl}"). Requesting re-index...`);
    // Ask content script to re-index
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'REINDEX' });
    } catch (e) {
      console.warn(`[glow] Could not send REINDEX to tab ${tabId}:`, e);
    }
    // Wait for LIVE_INDEX to arrive (with timeout)
    await new Promise<void>((resolve) => {
      // Check again — might have arrived while we were sending the message
      if (indexedPages.get(tabId) === pageUrl) { resolve(); return; }
      const resolvers = pendingIndexResolvers.get(tabId) ?? [];
      resolvers.push(resolve);
      pendingIndexResolvers.set(tabId, resolvers);
      setTimeout(() => {
        // Timeout — proceed anyway (will show 0 atoms/templates in report)
        const arr = pendingIndexResolvers.get(tabId);
        if (arr) {
          const idx = arr.indexOf(resolve);
          if (idx >= 0) arr.splice(idx, 1);
        }
        resolve();
      }, 5000);
    });
    console.log(`[glow] Index wait complete for tab ${tabId}, indexed=${indexedPages.get(tabId) === pageUrl}`);
  }

  if (!orchestrator) {
    await initOrchestrator(siteId);
  }
  if (!orchestrator) {
    console.warn(`[glow] No orchestrator (no API key?)`);
    return [];
  }

  processingTabs.add(tabId);
  setIconState(tabId, 'generating');

  try {
    // Log what's actually in storage for this site
    const storage = getStorage();
    const indexStats = await storage.getIndexStats(siteId);
    console.log(`[glow] Generating blocks (source=${msg.source}) for ${siteId} — IndexedDB has ${indexStats.atomCount} atoms, ${indexStats.templateCount} templates`);

    // Re-sync intent from tabIntents into orchestrator (may have been lost on SW restart or orchestrator re-creation)
    const currentIntent = tabIntents.get(tabId);
    const session_ = sessionManager.getSession(tabId, siteId);
    if (currentIntent) {
      orchestrator.updateIntent(session_.sessionId, currentIntent);
      console.log(`[glow] Synced intent: archetype=${currentIntent.archetype}, confidence=${currentIntent.confidence.toFixed(3)}, topics=[${currentIntent.topics.join(', ')}]`);
    }

    // Restore the page to its original state before regenerating
    if (tabId > 0) {
      chrome.tabs.sendMessage(tabId, { type: 'RESTORE_ALL' });
    }

    // Clear generated templates so all positions get fresh blocks
    orchestrator.clearGeneratedTemplates(session_.sessionId);

    const result = await orchestrator.process(
      siteId,
      session_.sessionId,
      pageUrl,
      [], // empty signals — intent already accumulated
      { explicitGeneration: true, llmoPrompts: msg.llmoPrompts, accumulatedSignals: tabPageVisits.get(tabId) ?? [], modelOverride: msg.modelOverride },
    );

    console.log(`[glow] Result: archetype=${result.intent.archetype}, confidence=${result.intent.confidence.toFixed(3)}, blocks=${result.blocks.length}, totalTime=${result.totalTimeMs}ms`);

    // Tag blocks with generation source
    for (const block of result.blocks) {
      block.source = msg.source;
      sessionManager.recordGeneration(tabId);
      notifyPanel(tabId, {
        type: 'BLOCK_GENERATED',
        block,
        pageUrl,
        source: msg.source,
      });
    }

    // Send generation report to the panel
    const intentForReport = currentIntent ?? result.intent;

    // Use the orchestrator's full template results (includes skipped/failed with reasons)
    const templateResults = result.generationReport?.templateResults ?? result.blocks.map((b) => ({
      templateId: b.templateId,
      selector: b.selector,
      position: '',
      slotCount: b.slotValues ? Object.keys(b.slotValues).length : 0,
      status: 'generated' as const,
      slotValues: b.slotValues,
      generationTimeMs: b.generationTimeMs,
      model: b.model,
    }));

    // Use the orchestrator's report which correctly filters atoms/templates to the current page.
    const reportContent = {
      totalAtoms: result.generationReport?.totalAtoms ?? 0,
      currentPageAtoms: result.generationReport?.currentPageAtoms ?? 0,
      totalTemplates: result.generationReport?.totalTemplates ?? 0,
      currentPageTemplates: result.generationReport?.currentPageTemplates ?? 0,
    };
    console.log(`[glow] GENERATION_REPORT: atoms=${reportContent.currentPageAtoms}, templates=${reportContent.currentPageTemplates}, blocks=${result.blocks.length}`);

    notifyPanel(tabId, {
      type: 'GENERATION_REPORT',
      report: {
        source: msg.source,
        timestamp: Date.now(),
        intent: {
          archetype: intentForReport.archetype,
          confidence: intentForReport.confidence,
          topics: intentForReport.topics,
          signalCount: intentForReport.signalCount,
          contentDepth: intentForReport.contentDepth,
          audienceMode: intentForReport.audienceMode,
          emotionalRegister: intentForReport.emotionalRegister,
        },
        content: reportContent,
        templateResults,
        totalTimeMs: result.totalTimeMs,
        blocksGenerated: result.blocks.length,
      },
    });

    // Send blocks to the content script for injection
    if (result.blocks.length > 0 && tabId > 0) {
      chrome.tabs.sendMessage(tabId, {
        type: 'INJECT_BLOCKS',
        blocks: result.blocks,
      });
    }

    setIconState(tabId, 'active');
    processingTabs.delete(tabId);
    return result.blocks;
  } catch (err) {
    console.error(`[glow] Error generating blocks:`, err);
    setIconState(tabId, 'active');
    processingTabs.delete(tabId);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Clear all state
// ---------------------------------------------------------------------------

async function handleClearAll(tabId: number): Promise<void> {
  console.log(`[glow] Clearing all state for tab ${tabId}`);

  // Tell content script to restore the original page
  if (tabId > 0) {
    chrome.tabs.sendMessage(tabId, { type: 'RESTORE_ALL' });
  }

  // Clear per-tab state
  tabIntents.delete(tabId);
  tabPageUrls.delete(tabId);
  tabPageVisits.delete(tabId);
  tabHasChatGptSignals.delete(tabId);
  processingTabs.delete(tabId);

  // Clear from session storage too
  if (hasSessionStorage) {
    try {
      chrome.storage.session.get(['tabIntents', 'tabPageUrls'], (result) => {
        if (chrome.runtime.lastError) return;
        const intents = result?.tabIntents ?? {};
        const urls = result?.tabPageUrls ?? {};
        delete intents[String(tabId)];
        delete urls[String(tabId)];
        chrome.storage.session.set({ tabIntents: intents, tabPageUrls: urls });
      });
    } catch { /* ignore */ }
  }

  // Clear session
  sessionManager.removeSession(tabId);

  // Reset orchestrator caches
  orchestrator = null;

  setIconState(tabId, 'inactive');
}

// ---------------------------------------------------------------------------
// Panel communication
// ---------------------------------------------------------------------------

function notifyPanel(tabId: number, message: ExtensionMessage): void {
  const port = panelPorts.get(tabId);
  if (port) {
    try {
      port.postMessage(message);
    } catch {
      panelPorts.delete(tabId);
    }
  }
}

// ---------------------------------------------------------------------------
// Index import
// ---------------------------------------------------------------------------

async function handleImportIndex(
  msg: ImportIndexMessage,
): Promise<{ success: boolean; atomCount: number; templateCount: number; error?: string }> {
  try {
    const storage = getStorage();
    const { index } = msg;

    // Clear existing data before importing new index
    console.log(`[glow] Clearing existing index data...`);
    await storage.clear();
    console.log(`[glow] Cleared. Importing ${index.atoms.length} atoms, ${index.templates.length} templates`);

    // Store atoms, templates, and brand profile
    await storage.storeAtoms(index.atoms);
    await storage.storeTemplates(index.templates);
    await storage.storeBrandProfile(index.brandProfile);

    // Re-initialize orchestrator with new brand profile and clear caches
    orchestrator = null;
    sessionManager.clearAll();
    await initOrchestrator(index.siteId);

    return {
      success: true,
      atomCount: index.atoms.length,
      templateCount: index.templates.length,
    };
  } catch (err) {
    return {
      success: false,
      atomCount: 0,
      templateCount: 0,
      error: String(err),
    };
  }
}

async function handleLiveIndex(
  msg: { siteId: string; pageUrl: string; atoms: any[]; templates: any[]; brandProfile: any },
  senderTabId: number,
): Promise<{ success: boolean; atomCount: number; templateCount: number }> {
  try {
    const storage = getStorage();

    console.log(`[glow] Live index: storing ${msg.atoms.length} atoms, ${msg.templates.length} templates for ${msg.siteId}`);

    await storage.storeAtoms(msg.atoms);
    await storage.storeTemplates(msg.templates);
    await storage.storeBrandProfile(msg.brandProfile);

    // Initialize orchestrator if it doesn't exist yet — but DON'T destroy an
    // existing one, because that wipes accumulated intent state.
    if (!orchestrator) {
      await initOrchestrator(msg.siteId);
    }

    // Mark this tab+page as indexed and resolve any pending waiters
    indexedPages.set(senderTabId, msg.pageUrl);
    const resolvers = pendingIndexResolvers.get(senderTabId);
    if (resolvers) {
      for (const resolve of resolvers) resolve();
      pendingIndexResolvers.delete(senderTabId);
    }

    // Notify panel about the index update
    notifyPanel(senderTabId, {
      type: 'INDEX_UPDATED',
      atomCount: msg.atoms.length,
      templateCount: msg.templates.length,
      siteId: msg.siteId,
      pageUrl: msg.pageUrl,
      source: 'live',
    });

    return {
      success: true,
      atomCount: msg.atoms.length,
      templateCount: msg.templates.length,
    };
  } catch (err) {
    console.error(`[glow] Live index storage error:`, err);
    return { success: false, atomCount: 0, templateCount: 0 };
  }
}

async function handleExportIndex(
  siteId: string,
): Promise<{ atoms: any[]; templates: any[]; brandProfile: any; siteId: string } | null> {
  try {
    const storage = getStorage();
    const atoms = await storage.getAllAtoms(siteId);
    const templates = await storage.getAllTemplates(siteId);
    const brandProfile = await storage.getBrandProfile(siteId);
    return { siteId, atoms, templates, brandProfile };
  } catch (err) {
    console.error(`[glow] Export index error:`, err);
    return null;
  }
}

async function handleGetIndexStatus(
  siteId: string,
): Promise<{ indexed: boolean; atomCount: number; templateCount: number }> {
  try {
    const storage = getStorage();
    const stats = await storage.getIndexStats(siteId);
    return {
      indexed: stats.atomCount > 0,
      ...stats,
    };
  } catch {
    return { indexed: false, atomCount: 0, templateCount: 0 };
  }
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener(
  (message: ExtensionMessage, sender, sendResponse) => {
    const tabId = sender.tab?.id ?? 0;

    switch (message.type) {
      case 'SIGNAL_BATCH': {
        const effectiveTabId = message.tabId ?? tabId;
        handleSignalBatch(message, effectiveTabId).then(() => {
          sendResponse({ ok: true });
        });
        return true; // Async response
      }

      case 'GENERATE': {
        const genTabId = message.tabId ?? tabId;
        handleGenerate(message, genTabId).then((blocks) => {
          sendResponse({ blocks });
        });
        return true;
      }

      case 'CLEAR_ALL': {
        const clearTabId = message.tabId ?? tabId;
        handleClearAll(clearTabId).then(() => {
          sendResponse({ ok: true });
        });
        return true;
      }

      case 'CLEAR_INDEX': {
        const storage = getStorage();
        storage.clear().then(() => {
          orchestrator = null;
          sendResponse({ ok: true });
        });
        return true;
      }

      case 'FOCUS_BLOCK': {
        const focusTabId = message.tabId ?? tabId;
        if (focusTabId > 0) {
          chrome.tabs.sendMessage(focusTabId, {
            type: 'FOCUS_BLOCK',
            selector: message.selector,
          });
        }
        sendResponse({ ok: true });
        return false;
      }

      case 'SET_API_KEY':
        setApiKey(message.apiKey).then(() => {
          sendResponse({ success: true });
        });
        return true;

      case 'GET_API_KEY':
        getApiKey().then((apiKey) => {
          sendResponse({ apiKey });
        });
        return true;

      case 'SET_SERVER_HOST':
        setWorkerHost(message.serverHost).then(() => {
          sendResponse({ success: true });
        });
        return true;

      case 'GET_SERVER_HOST':
        getWorkerHost().then((serverHost) => {
          sendResponse({ serverHost });
        });
        return true;

      case 'GET_STATUS': {
        const session = tabId
          ? sessionManager.getSession(tabId, '')
          : null;
        sendResponse({
          hasApiKey: orchestrator !== null,
          session: session
            ? {
                signalCount: session.signalCount,
                generatedBlocks: session.generatedBlocks,
                intent: session.intent,
              }
            : null,
        });
        return false;
      }

      case 'GET_INTENT': {
        const sess = sessionManager.getSession(tabId, '');
        sendResponse({ intent: sess?.intent ?? null });
        return false;
      }

      case 'IMPORT_INDEX':
        handleImportIndex(message).then((result) => {
          sendResponse(result);
        });
        return true;

      case 'LIVE_INDEX':
        handleLiveIndex(message, tabId).then((result) => {
          sendResponse(result);
        });
        return true;

      case 'EXPORT_INDEX':
        handleExportIndex(message.siteId).then((result) => {
          sendResponse(result);
        });
        return true;

      case 'GET_INDEX_STATUS':
        handleGetIndexStatus(message.siteId).then((result) => {
          sendResponse(result);
        });
        return true;

      default:
        return false;
    }
  },
);

// Panel connection via long-lived port
chrome.runtime.onConnect.addListener((port) => {
  if (port.name.startsWith('glow-panel-')) {
    const tabId = parseInt(port.name.replace('glow-panel-', ''), 10);
    panelPorts.set(tabId, port);

    port.onDisconnect.addListener(() => {
      panelPorts.delete(tabId);
    });
  }
});

// Clean up sessions when tabs close
chrome.tabs.onRemoved.addListener((tabId) => {
  sessionManager.removeSession(tabId);
  panelPorts.delete(tabId);
  setIconState(tabId, 'inactive');
});

// Open side panel on action click
chrome.action.onClicked.addListener((tab) => {
  if (tab.id) {
    chrome.sidePanel.open({ tabId: tab.id });
  }
});

// Periodic cleanup
setInterval(() => {
  sessionManager.cleanExpired();
}, 60_000);
