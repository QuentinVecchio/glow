// extension/content-script/index.ts — Content script entry point
// Initializes signal collection, batching, and SPA observation

import { SignalCollector } from './signals.js';
import { SignalBatcher } from './batcher.js';
import { SPAObserver } from './observer.js';
import { injectBlocks, restoreAll } from './injector.js';
import { indexCurrentPage, resetIndexedUrl, resetAllIndexedUrls } from './live-indexer.js';

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------
console.log(`[glow] Content script loaded — build: ${__BUILD_TIMESTAMP__}`);

const batcher = new SignalBatcher(location.href);

const collector = new SignalCollector((signal) => {
  batcher.push(signal);
});

const spaObserver = new SPAObserver((newUrl) => {
  // On SPA navigation: update batcher URL, flush pending signals,
  // emit a new page visit, restart signal collection
  batcher.setPageUrl(newUrl);
  batcher.flush();
  collector.stop();
  collector.start();
  // Re-index the new page
  resetIndexedUrl(newUrl);
  indexCurrentPage().catch(err => console.error('[glow] Live indexer failed:', err));
});

// Start everything
collector.start();
spaObserver.start();

// Auto-index the current page
indexCurrentPage().catch(err => console.error('[glow] Live indexer failed:', err));

// Listen for messages from background (e.g., block injection commands)
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'INJECT_BLOCKS' && message.blocks) {
    injectBlocks(message.blocks);
  }
  if (message.type === 'RESTORE_ALL') {
    restoreAll();
  }
  if (message.type === 'REINDEX') {
    resetAllIndexedUrls();
    indexCurrentPage({ skipSettle: true }).catch(err => console.error('[glow] Re-index failed:', err));
  }
  if (message.type === 'FOCUS_BLOCK' && message.selector) {
    focusBlockElement(message.selector);
  }
});

function focusBlockElement(selector: string): void {
  // Try the exact selector, then glow-injected/inserted elements
  let el = document.querySelector(selector) as HTMLElement | null;
  if (!el) el = document.querySelector('[data-glow-inserted]') as HTMLElement | null;
  if (!el) el = document.querySelector('[data-glow-injected]') as HTMLElement | null;

  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });

    // Use a floating overlay ring that can't be overridden by site CSS
    const rect = el.getBoundingClientRect();
    const ring = document.createElement('div');
    ring.style.cssText = `
      position: fixed;
      top: ${rect.top - 4}px;
      left: ${rect.left - 4}px;
      width: ${rect.width + 8}px;
      height: ${rect.height + 8}px;
      border: 3px solid rgba(139, 92, 246, 0.8);
      border-radius: 6px;
      pointer-events: none;
      z-index: 2147483647;
      box-shadow: 0 0 12px rgba(139, 92, 246, 0.4);
      transition: opacity 300ms ease;
    `;
    document.body.appendChild(ring);
    setTimeout(() => { ring.style.opacity = '0'; }, 2000);
    setTimeout(() => { ring.remove(); }, 2500);
  } else {
    console.warn(`[glow] FOCUS_BLOCK: no element found for "${selector}"`);
  }
}

// Cleanup on page unload
window.addEventListener('beforeunload', () => {
  collector.stop();
  spaObserver.stop();
  batcher.stop();
});
