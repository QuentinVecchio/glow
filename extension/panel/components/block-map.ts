// extension/panel/components/block-map.ts — Block visualization
// CC-3.3.4 + CC-3.3.5: Block list showing original vs generative blocks

import type { BlockReplacement } from '@glow/core';

export interface BlockEntry {
  block: BlockReplacement;
  pageUrl: string;
  timestamp: number;
  source?: 'signals' | 'chatgpt';
}

/** Scroll to a block in the active tab. */
function focusBlock(selector: string): void {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (!tabId) return;
    chrome.tabs.sendMessage(tabId, { type: 'FOCUS_BLOCK', selector });
  });
}

/** Render the block list showing generated blocks. */
export function renderBlockList(
  container: HTMLElement,
  blocks: BlockEntry[],
): void {
  if (blocks.length === 0) {
    container.innerHTML = '<div class="empty-state">No blocks generated</div>';
    return;
  }

  container.innerHTML = '';

  for (const entry of blocks) {
    const item = document.createElement('div');
    item.className = 'block-item';

    const timeMs = entry.block.generationTimeMs;
    const confidence = Math.round(entry.block.confidence * 100);
    const source = entry.source ?? entry.block.source ?? 'signals';
    const sourceBadge = `<span class="source-badge ${source}">${source}</span>`;

    item.innerHTML = `
      <span class="block-indicator generated"></span>
      ${sourceBadge}
      <span>${entry.block.templateId}</span>
      <span class="block-meta">${entry.block.model} · ${timeMs}ms · ${confidence}%</span>
    `;

    // Click to focus in page and inspect
    item.style.cursor = 'pointer';
    item.addEventListener('click', () => {
      focusBlock(entry.block.selector);
      showBlockInspector(container, entry);
    });

    container.appendChild(item);
  }
}

/** Truncate a string for display. */
function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.substring(0, max) + '…' : clean;
}

/** Escape HTML for safe rendering. */
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Build the changes diff section. */
function buildChangesHtml(block: BlockReplacement): string {
  const slotValues = block.slotValues;
  const originals = block.originalSlotValues;

  let html = `<div style="margin-top: 10px; border-top: 1px solid var(--glow-border); padding-top: 8px;">
    <strong style="font-size: 11px;">Changes</strong>`;

  // Slot-level diff when available
  if (slotValues && Object.keys(slotValues).length > 0) {
    for (const slot of Object.keys(slotValues)) {
      const generated = slotValues[slot];
      if (!generated || generated === '[object Object]') continue;
      const original = originals?.[slot];
      const isImage = generated.startsWith('http') && /\.(jpe?g|png|webp|avif|gif|svg)/i.test(generated);

      html += `<div style="margin-top: 8px;">
        <div style="color: var(--glow-accent); font-weight: 600; font-size: 10px; text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 3px;">${esc(slot)}</div>`;

      if (original && original !== generated) {
        html += `<div style="background: rgba(239, 68, 68, 0.08); border-left: 2px solid var(--glow-red); padding: 4px 8px; margin-bottom: 2px; border-radius: 0 4px 4px 0; word-break: break-word;">
          <span style="color: var(--glow-red); font-size: 9px; font-weight: 600;">ORIGINAL</span><br/>
          <span style="color: var(--glow-muted);">${esc(truncate(original, 200))}</span>
        </div>`;
      }

      html += `<div style="background: rgba(34, 197, 94, 0.08); border-left: 2px solid var(--glow-green); padding: 4px 8px; border-radius: 0 4px 4px 0; word-break: break-word;">
        <span style="color: var(--glow-green); font-size: 9px; font-weight: 600;">GENERATED</span><br/>
        <span>${isImage ? esc(truncate(generated, 80)) : esc(truncate(generated, 200))}</span>
      </div>`;

      html += `</div>`;
    }
  } else if (block.html) {
    // No slot values — show the generated HTML as a preview (insertAfter or overlay mode)
    const mode = block.insertAfter ? 'Inserted after' : 'Replaced';
    html += `<div style="margin-top: 8px;">
      <div style="color: var(--glow-muted); font-size: 10px; margin-bottom: 4px;">${mode} <code style="font-size: 10px;">${esc(truncate(block.selector, 60))}</code></div>
      <div style="background: rgba(34, 197, 94, 0.08); border-left: 2px solid var(--glow-green); padding: 4px 8px; border-radius: 0 4px 4px 0; word-break: break-word; max-height: 120px; overflow-y: auto;">
        <span style="color: var(--glow-green); font-size: 9px; font-weight: 600;">GENERATED HTML</span><br/>
        <code style="font-size: 10px; color: var(--glow-muted);">${esc(truncate(block.html, 500))}</code>
      </div>
    </div>`;
  } else {
    html += `<div style="margin-top: 8px; color: var(--glow-muted);">No change details available</div>`;
  }

  html += `</div>`;
  return html;
}

/** Show detailed inspector for a block (CC-3.3.5). */
function showBlockInspector(
  container: HTMLElement,
  entry: BlockEntry,
): void {
  const inspector = document.createElement('div');
  inspector.style.cssText = `
    background: var(--glow-surface);
    border: 1px solid var(--glow-border);
    border-radius: 6px;
    padding: 12px;
    margin-top: 8px;
    font-size: 11px;
  `;

  const b = entry.block;
  inspector.innerHTML = `
    <div style="display: flex; justify-content: space-between; margin-bottom: 8px;">
      <strong>Block Inspector</strong>
      <button class="btn btn-secondary" style="padding: 2px 8px; font-size: 10px;" id="close-inspector">✕</button>
    </div>
    <dl class="intent-details">
      <dt>Template</dt><dd>${b.templateId}</dd>
      <dt>Selector</dt><dd style="font-family: monospace; word-break: break-all;">${esc(b.selector)}</dd>
      <dt>Model</dt><dd>${b.model}</dd>
      <dt>Gen Time</dt><dd>${b.generationTimeMs}ms</dd>
      <dt>Confidence</dt><dd>${Math.round(b.confidence * 100)}%</dd>
      <dt>Atoms Used</dt><dd>${b.atomIds.length} atoms</dd>
      <dt>Source</dt><dd><span class="source-badge ${entry.source ?? 'signals'}">${entry.source ?? 'signals'}</span></dd>
    </dl>
    ${buildChangesHtml(b)}
  `;

  // Remove existing inspector
  const existing = container.querySelector('[data-inspector]');
  if (existing) existing.remove();

  inspector.setAttribute('data-inspector', 'true');
  container.appendChild(inspector);

  inspector.querySelector('#close-inspector')?.addEventListener('click', () => {
    inspector.remove();
  });
}
