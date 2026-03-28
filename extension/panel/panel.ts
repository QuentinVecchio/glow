// extension/panel/panel.ts — Debug panel entry point
// Connects to background service worker and renders debug UI

import type { IntentVector, BlockReplacement } from '@glow/core';
import type { ExtensionMessage, GenerationSource } from '../background/messages.js';
import { renderIntentMeter } from './components/intent-meter.js';
import { appendSignalEntry } from './components/signal-log.js';
import { renderBlockList, type BlockEntry } from './components/block-map.js';
import { renderTimingBreakdown } from './components/timing-breakdown.js';
import { renderContentByPage, type LlmPromptEntry, type ContentViewerOptions } from './components/content-viewer.js';
import { renderGenerationReport } from './components/generation-report.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentIntent: IntentVector | null = null;
let signalCount = 0;
let chatgptReady = false;
let chatgptSignalCount = 0;
const generatedBlocks: BlockEntry[] = [];
let llmPrompts: LlmPromptEntry[] = [];

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------

const statusBadge = document.getElementById('status-badge')!;
const settingsApiKey = document.getElementById('settings-api-key') as HTMLInputElement;
const settingsServerHost = document.getElementById('settings-server-host') as HTMLInputElement;
const settingsSaveBtn = document.getElementById('settings-save-btn')!;
const settingsStatus = document.getElementById('settings-status')!;
const intentContent = document.getElementById('intent-content')!;
const signalLog = document.getElementById('signal-log')!;
const blockList = document.getElementById('block-list')!;
const timingContent = document.getElementById('timing-content')!;
const importBtn = document.getElementById('import-btn')!;
const importFile = document.getElementById('import-file') as HTMLInputElement;
const exportBtn = document.getElementById('export-btn') as HTMLButtonElement;
const importStatus = document.getElementById('import-status')!;
const indexContent = document.getElementById('index-content')!;
const generateSignalsBtn = document.getElementById('generate-signals-btn') as HTMLButtonElement;
const generateChatgptBtn = document.getElementById('generate-chatgpt-btn') as HTMLButtonElement;
const signalCountLabel = document.getElementById('signal-count-label')!;
const chatgptCountLabel = document.getElementById('chatgpt-count-label')!;
const generateStatus = document.getElementById('generate-status')!;
const clearBtn = document.getElementById('clear-btn')!;
const contentPagesContainer = document.getElementById('content-pages')!;
const contentRefreshBtn = document.getElementById('content-refresh-btn')!;
const reportSection = document.getElementById('report-section')!;
const reportContent = document.getElementById('report-content')!;
const llmImportBtn = document.getElementById('llm-import-btn')!;
const llmImportFile = document.getElementById('llm-import-file') as HTMLInputElement;
const llmImportStatus = document.getElementById('llm-import-status')!;
const contentSearch = document.getElementById('content-search') as HTMLInputElement;
const settingsModel = document.getElementById('settings-model') as HTMLSelectElement;

// ---------------------------------------------------------------------------
// Tab navigation
// ---------------------------------------------------------------------------

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = (btn as HTMLElement).dataset.tab!;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${tab}`)!.classList.add('active');

    // Auto-load content when switching to the Content tab
    if (tab === 'content') {
      loadContentIndex();
    }
  });
});

// ---------------------------------------------------------------------------
// Settings management
// ---------------------------------------------------------------------------

// Load existing settings
chrome.runtime.sendMessage({ type: 'GET_API_KEY' }, (response) => {
  if (response?.apiKey) {
    settingsApiKey.value = '••••••••';
    settingsApiKey.placeholder = 'Key saved';
    updateStatus('active');
  } else {
    settingsApiKey.placeholder = 'Built-in key active';
    updateStatus('active');
  }
});

chrome.runtime.sendMessage({ type: 'GET_SERVER_HOST' }, (response) => {
  if (response?.serverHost) {
    settingsServerHost.value = response.serverHost;
  }
});

// Load model setting
chrome.storage.local.get('generation_model', (result) => {
  if (result.generation_model) {
    settingsModel.value = result.generation_model;
  }
});

settingsSaveBtn.addEventListener('click', () => {
  let saved = 0;
  let total = 0;

  const key = settingsApiKey.value.trim();
  if (key && key !== '••••••••') {
    total++;
    chrome.runtime.sendMessage({ type: 'SET_API_KEY', apiKey: key }, (response) => {
      if (response?.success) {
        settingsApiKey.value = '••••••••';
        saved++;
        if (saved === total) showSettingsSaved();
      }
    });
  }

  const host = settingsServerHost.value.trim();
  if (host) {
    total++;
    chrome.runtime.sendMessage({ type: 'SET_SERVER_HOST', serverHost: host }, (response) => {
      if (response?.success) {
        saved++;
        if (saved === total) showSettingsSaved();
      }
    });
  }

  // Always save model selection
  const model = settingsModel.value;
  total++;
  chrome.storage.local.set({ generation_model: model }, () => {
    saved++;
    if (saved === total) showSettingsSaved();
  });
});

function showSettingsSaved(): void {
  settingsStatus.textContent = 'Saved';
  setTimeout(() => { settingsStatus.textContent = ''; }, 2000);
}

// ---------------------------------------------------------------------------
// Background connection
// ---------------------------------------------------------------------------

// Get current tab ID for port name
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tabId = tabs[0]?.id;
  if (!tabId) return;

  const port = chrome.runtime.connect({ name: `glow-panel-${tabId}` });

  port.onMessage.addListener((message: ExtensionMessage) => {
    switch (message.type) {
      case 'INTENT_UPDATE':
        currentIntent = message.intent;
        signalCount = message.intent.signalCount;
        renderIntentMeter(intentContent, message.intent);
        updateGenerateButtons();
        updateStatus('active');
        break;

      case 'SIGNAL_LOG':
        appendSignalEntry(signalLog, message.signal);
        break;

      case 'INDEX_UPDATED':
        updateIndexDisplay(message.atomCount, message.templateCount, message.source, message.pageUrl);
        exportBtn.disabled = false;
        break;

      case 'BLOCK_GENERATED':
        generatedBlocks.push({
          block: message.block,
          pageUrl: message.pageUrl,
          timestamp: Date.now(),
          source: message.source,
        });
        renderBlockList(blockList, generatedBlocks);
        if (currentIntent) {
          renderTimingBreakdown(
            timingContent,
            generatedBlocks.map((b) => b.block),
            generatedBlocks.reduce(
              (sum, b) => sum + b.block.generationTimeMs,
              0,
            ),
          );
        }
        updateStatus('generating');
        setTimeout(() => updateStatus('active'), 1000);
        break;

      case 'GENERATION_REPORT':
        reportSection.style.display = 'block';
        renderGenerationReport(reportContent, message.report);
        break;
    }
  });

  port.onDisconnect.addListener(() => {
    updateStatus('inactive');
  });

  // Request initial state
  chrome.runtime.sendMessage(
    { type: 'GET_STATUS' },
    (response) => {
      if (response?.session?.intent) {
        currentIntent = response.session.intent;
        renderIntentMeter(intentContent, response.session.intent);
        updateStatus('active');
      }
    },
  );

  // Check index status for current site
  const currentTab = tabs[0];
  if (currentTab?.url) {
    try {
      const siteId = new URL(currentTab.url).hostname;
      chrome.runtime.sendMessage(
        { type: 'GET_INDEX_STATUS', siteId },
        (response) => {
          if (response?.indexed) {
            updateIndexDisplay(response.atomCount, response.templateCount, 'cached', currentTab.url);
            exportBtn.disabled = false;
          }
        },
      );
    } catch { /* not a valid URL */ }
  }
});

// ---------------------------------------------------------------------------
// ChatGPT import
// ---------------------------------------------------------------------------

const chatgptBtn = document.getElementById('chatgpt-btn')!;
const chatgptFile = document.getElementById('chatgpt-file') as HTMLInputElement;
const chatgptStatus = document.getElementById('chatgpt-status')!;

chatgptBtn.addEventListener('click', () => {
  chatgptFile.click();
});

chatgptFile.addEventListener('change', async () => {
  const file = chatgptFile.files?.[0];
  if (!file) return;

  chatgptStatus.textContent = 'Reading...';
  chatgptBtn.setAttribute('disabled', 'true');

  try {
    const text = await file.text();
    const data = JSON.parse(text);

    const { parseExport } = await import('../../core/conversation/parser.js');

    // Determine current page URL for signal association
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const pageUrl = tabs[0]?.url ?? 'https://unknown/';

    const conversations = Array.isArray(data) ? data : data.conversations ?? [data];
    const signals = parseExport(conversations, pageUrl, { maxConversations: 5 });

    if (signals.length === 0) {
      chatgptStatus.textContent = 'No signals extracted';
      chatgptBtn.removeAttribute('disabled');
      return;
    }

    chatgptStatus.textContent = `Sending ${signals.length} signals...`;

    // Send chatgpt signals to update intent (no auto-generation)
    const targetTabId = tabs[0]?.id ?? 0;
    chrome.runtime.sendMessage(
      { type: 'SIGNAL_BATCH', signals, pageUrl, tabId: targetTabId },
      (response) => {
        chatgptBtn.removeAttribute('disabled');
        if (chrome.runtime.lastError) {
          chatgptStatus.textContent = `Error: ${chrome.runtime.lastError.message}`;
        } else {
          chatgptSignalCount = signals.length;
          chatgptReady = true;
          chatgptStatus.textContent = `${signals.length} signals ingested — click Generate`;
          updateGenerateButtons();
        }
      },
    );
  } catch (err) {
    chatgptStatus.textContent = `Parse error: ${err}`;
    chatgptBtn.removeAttribute('disabled');
  }

  chatgptFile.value = '';
});

// ---------------------------------------------------------------------------
// LLM Prompt CSV import
// ---------------------------------------------------------------------------

llmImportBtn.addEventListener('click', () => {
  llmImportFile.click();
});

llmImportFile.addEventListener('change', async () => {
  const file = llmImportFile.files?.[0];
  if (!file) return;

  llmImportStatus.textContent = 'Reading...';
  llmImportBtn.setAttribute('disabled', 'true');

  try {
    const text = await file.text();
    const parsed = parseCsv(text);

    if (parsed.length === 0) {
      llmImportStatus.textContent = 'No valid rows found (need url, prompt columns)';
      llmImportBtn.removeAttribute('disabled');
      return;
    }

    llmPrompts = parsed;
    llmImportStatus.textContent = `${parsed.length} prompts loaded — see Content tab`;
    llmImportBtn.removeAttribute('disabled');
  } catch (err) {
    llmImportStatus.textContent = `Parse error: ${err}`;
    llmImportBtn.removeAttribute('disabled');
  }

  llmImportFile.value = '';
});

/** Parse a CSV string into LlmPromptEntry[]. Handles quoted fields. */
function parseCsv(text: string): LlmPromptEntry[] {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return [];

  // Parse header to find column indices
  const headerFields = parseCsvLine(lines[0]);
  const headers = headerFields.map((h) => h.trim().toLowerCase());

  const urlIdx = headers.indexOf('url');
  const promptIdx = headers.indexOf('prompt');
  const topicIdx = headers.indexOf('topic');
  const categoryIdx = headers.indexOf('category');

  if (urlIdx === -1 || promptIdx === -1) return [];

  const entries: LlmPromptEntry[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const fields = parseCsvLine(line);
    const url = (fields[urlIdx] ?? '').trim();
    const prompt = (fields[promptIdx] ?? '').trim();

    if (!url || !prompt) continue;

    entries.push({
      url,
      prompt,
      topic: topicIdx >= 0 ? (fields[topicIdx] ?? '').trim() : '',
      category: categoryIdx >= 0 ? (fields[categoryIdx] ?? '').trim() : '',
    });
  }

  return entries;
}

/** Parse a single CSV line, handling quoted fields with commas inside. */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++; // skip escaped quote
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        fields.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  fields.push(current);
  return fields;
}

// ---------------------------------------------------------------------------
// Index import
// ---------------------------------------------------------------------------

importBtn.addEventListener('click', () => {
  importFile.click();
});

importFile.addEventListener('change', async () => {
  const file = importFile.files?.[0];
  if (!file) return;

  importStatus.textContent = 'Reading...';
  importBtn.setAttribute('disabled', 'true');

  try {
    const text = await file.text();
    const index = JSON.parse(text);

    if (!index.atoms || !index.templates || !index.brandProfile) {
      importStatus.textContent = 'Invalid index file';
      importBtn.removeAttribute('disabled');
      return;
    }

    importStatus.textContent = `Importing ${index.atoms.length} atoms...`;

    chrome.runtime.sendMessage(
      { type: 'IMPORT_INDEX', index },
      (response) => {
        importBtn.removeAttribute('disabled');
        if (response?.success) {
          importStatus.textContent = `${response.atomCount} atoms, ${response.templateCount} templates`;
          updateIndexDisplay(response.atomCount, response.templateCount, 'import');
          exportBtn.disabled = false;
        } else {
          importStatus.textContent = `Error: ${response?.error ?? 'unknown'}`;
        }
      },
    );
  } catch (err) {
    importStatus.textContent = `Parse error: ${err}`;
    importBtn.removeAttribute('disabled');
  }

  // Reset file input
  importFile.value = '';
});

// ---------------------------------------------------------------------------
// Index display helper
// ---------------------------------------------------------------------------

function updateIndexDisplay(atomCount: number, templateCount: number, source: string, pageUrl?: string): void {
  let pagePath = '';
  if (pageUrl) {
    try { pagePath = new URL(pageUrl).pathname; } catch { pagePath = pageUrl; }
  }
  const pageLabel = pagePath
    ? `<div style="color: var(--glow-muted); font-size: 11px; margin-bottom: 4px; word-break: break-all;">${escHtml(pagePath)}</div>`
    : '';
  indexContent.innerHTML = `
    <div style="font-size: 12px;">
      ${pageLabel}
      <div><strong>${atomCount}</strong> atoms &middot; <strong>${templateCount}</strong> templates</div>
      <div style="color: var(--glow-green); margin-top: 2px;">Indexed (${source})</div>
    </div>
  `;
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// Index export
// ---------------------------------------------------------------------------

exportBtn.addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const url = tabs[0]?.url;
    if (!url) return;

    let siteId: string;
    try {
      siteId = new URL(url).hostname;
    } catch { return; }

    exportBtn.disabled = true;
    importStatus.textContent = 'Exporting...';

    chrome.runtime.sendMessage({ type: 'EXPORT_INDEX', siteId }, (response) => {
      exportBtn.disabled = false;
      if (!response || !response.atoms) {
        importStatus.textContent = 'Export failed';
        return;
      }

      const blob = new Blob([JSON.stringify(response, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `glow-index-${siteId}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      importStatus.textContent = 'Exported';
      setTimeout(() => { importStatus.textContent = ''; }, 2000);
    });
  });
});

// ---------------------------------------------------------------------------
// Generate buttons
// ---------------------------------------------------------------------------

function updateGenerateButtons(): void {
  // Signals button: enabled when we have enough signals for intent
  const hasIntent = currentIntent && currentIntent.confidence > 0;
  generateSignalsBtn.disabled = !hasIntent;
  signalCountLabel.textContent = hasIntent
    ? `${signalCount} signals · ${currentIntent!.archetype}`
    : 'No signals yet';

  // ChatGPT button: enabled after conversation import
  generateChatgptBtn.disabled = !chatgptReady;
  chatgptCountLabel.textContent = chatgptReady
    ? `${chatgptSignalCount} signals ingested`
    : 'Import a conversation first';
}

function triggerGenerate(source: GenerationSource): void {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (!tabId) return;

    // Clear previous generation results
    generatedBlocks.length = 0;
    blockList.innerHTML = '<div class="empty-state">Generating...</div>';
    timingContent.innerHTML = '<div class="empty-state">Generating...</div>';
    reportSection.style.display = 'none';
    reportContent.innerHTML = '';

    generateStatus.textContent = `Generating from ${source}...`;
    generateSignalsBtn.disabled = true;
    generateChatgptBtn.disabled = true;
    updateStatus('generating');

    chrome.runtime.sendMessage(
      { type: 'GENERATE', source, tabId, llmoPrompts: llmPrompts.length > 0 ? llmPrompts : undefined, modelOverride: settingsModel.value !== 'auto' ? settingsModel.value : undefined },
      (response) => {
        const blockCount = response?.blocks?.length ?? 0;
        generateStatus.textContent = blockCount > 0
          ? `${blockCount} block${blockCount > 1 ? 's' : ''} generated from ${source}`
          : `No blocks generated (confidence too low or no templates)`;
        updateGenerateButtons();
        updateStatus('active');
      },
    );
  });
}

generateSignalsBtn.addEventListener('click', () => triggerGenerate('signals'));
generateChatgptBtn.addEventListener('click', () => triggerGenerate('chatgpt'));

// ---------------------------------------------------------------------------
// Clear all
// ---------------------------------------------------------------------------

function resetPanelUI(): void {
  currentIntent = null;
  signalCount = 0;
  chatgptReady = false;
  chatgptSignalCount = 0;
  generatedBlocks.length = 0;
  llmPrompts = [];

  intentContent.innerHTML = '<div class="empty-state">Waiting for signals...</div>';
  signalLog.innerHTML = '<div class="empty-state">No signals yet</div>';
  blockList.innerHTML = '<div class="empty-state">No blocks generated</div>';
  timingContent.innerHTML = '<div class="empty-state">No timing data</div>';
  generateStatus.textContent = '';
  chatgptStatus.textContent = '';
  importStatus.textContent = '';
  llmImportStatus.textContent = '';
  reportSection.style.display = 'none';
  reportContent.innerHTML = '';
  contentPagesContainer.innerHTML = '<div class="empty-state">No content indexed</div>';
  updateGenerateButtons();
  updateStatus('inactive');
}

clearBtn.addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (!tabId) return;

    chrome.runtime.sendMessage({ type: 'CLEAR_ALL', tabId }, () => {
      chrome.runtime.sendMessage({ type: 'CLEAR_INDEX' }, () => {
        resetPanelUI();
        indexContent.innerHTML = '<div class="empty-state">Re-indexing...</div>';
        exportBtn.disabled = true;
        chrome.tabs.sendMessage(tabId, { type: 'REINDEX' });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Content index viewer
// ---------------------------------------------------------------------------

/** Cached index data for re-rendering on search without re-fetching. */
let cachedIndexAtoms: import('@glow/core').ContentAtom[] = [];
let cachedIndexTemplates: import('@glow/core').BlockTemplate[] = [];
let cachedActiveUrl = '';

function loadContentIndex(): void {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const url = tabs[0]?.url;
    if (!url) return;

    let siteId: string;
    try {
      siteId = new URL(url).hostname;
    } catch { return; }

    cachedActiveUrl = url;
    contentPagesContainer.innerHTML = '<div class="empty-state">Loading...</div>';

    chrome.runtime.sendMessage({ type: 'EXPORT_INDEX', siteId }, (response) => {
      cachedIndexAtoms = response?.atoms ?? [];
      cachedIndexTemplates = response?.templates ?? [];

      if (cachedIndexAtoms.length === 0 && cachedIndexTemplates.length === 0 && llmPrompts.length === 0) {
        contentPagesContainer.innerHTML = '<div class="empty-state">No index data</div>';
        return;
      }
      renderContentView();
    });
  });
}

function renderContentView(): void {
  const opts: ContentViewerOptions = {
    activeUrl: cachedActiveUrl,
    searchQuery: contentSearch.value,
  };
  renderContentByPage(
    contentPagesContainer,
    cachedIndexAtoms,
    cachedIndexTemplates,
    llmPrompts,
    opts,
  );
}

contentRefreshBtn.addEventListener('click', loadContentIndex);

// Live search filtering
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
contentSearch.addEventListener('input', () => {
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    if (cachedIndexAtoms.length > 0 || cachedIndexTemplates.length > 0 || llmPrompts.length > 0) {
      renderContentView();
    }
  }, 150);
});

// ---------------------------------------------------------------------------
// Status management
// ---------------------------------------------------------------------------

function updateStatus(state: 'inactive' | 'active' | 'generating'): void {
  statusBadge.textContent =
    state === 'inactive'
      ? 'Inactive'
      : state === 'generating'
        ? 'Generating...'
        : 'Active';

  statusBadge.style.background =
    state === 'inactive'
      ? 'rgba(107, 114, 128, 0.2)'
      : state === 'generating'
        ? 'rgba(59, 130, 246, 0.2)'
        : 'rgba(139, 92, 246, 0.2)';

  statusBadge.style.color =
    state === 'inactive'
      ? '#6b7280'
      : state === 'generating'
        ? '#3b82f6'
        : '#8b5cf6';
}
