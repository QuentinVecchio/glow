// extension/panel/components/content-viewer.ts — Content index viewer
// Displays atoms, templates, and LLM prompts grouped by page (URL)

import type { ContentAtom, BlockTemplate } from '@glow/core';

/** A prompt entry from a CSV import (url, prompt, topic, category). */
export interface LlmPromptEntry {
  url: string;
  prompt: string;
  topic: string;
  category: string;
}

export interface ContentViewerOptions {
  activeUrl?: string;
  searchQuery?: string;
}

/** Render content index grouped by page URL. */
export function renderContentByPage(
  container: HTMLElement,
  atoms: ContentAtom[],
  templates: BlockTemplate[],
  llmPrompts: LlmPromptEntry[] = [],
  options: ContentViewerOptions = {},
): void {
  if (atoms.length === 0 && templates.length === 0 && llmPrompts.length === 0) {
    container.innerHTML = '<div class="empty-state">No content indexed</div>';
    return;
  }

  // Group atoms by source page
  const atomsByPage = new Map<string, ContentAtom[]>();
  for (const atom of atoms) {
    const page = atom.sourceUrl;
    if (!atomsByPage.has(page)) atomsByPage.set(page, []);
    atomsByPage.get(page)!.push(atom);
  }

  // Group templates by source page
  const templatesByPage = new Map<string, BlockTemplate[]>();
  for (const t of templates) {
    const page = t.sourceUrl;
    if (!templatesByPage.has(page)) templatesByPage.set(page, []);
    templatesByPage.get(page)!.push(t);
  }

  // Group LLM prompts by URL
  const promptsByPage = new Map<string, LlmPromptEntry[]>();
  for (const p of llmPrompts) {
    if (!promptsByPage.has(p.url)) promptsByPage.set(p.url, []);
    promptsByPage.get(p.url)!.push(p);
  }

  // Collect all unique page URLs
  const allPagesSet = new Set([...atomsByPage.keys(), ...templatesByPage.keys(), ...promptsByPage.keys()]);

  // Filter by search query
  const query = (options.searchQuery ?? '').toLowerCase().trim();
  let sortedPages = [...allPagesSet];
  if (query) {
    sortedPages = sortedPages.filter((url) => url.toLowerCase().includes(query));
  }

  // Sort: active URL first, then alphabetically
  const activeUrl = options.activeUrl ?? '';
  sortedPages.sort((a, b) => {
    const aActive = isUrlMatch(a, activeUrl);
    const bActive = isUrlMatch(b, activeUrl);
    if (aActive && !bActive) return -1;
    if (!aActive && bActive) return 1;
    return a.localeCompare(b);
  });

  // Summary parts
  const summaryParts: string[] = [];
  summaryParts.push(`${allPagesSet.size} page${allPagesSet.size !== 1 ? 's' : ''}`);
  if (atoms.length > 0) summaryParts.push(`${atoms.length} atoms`);
  if (templates.length > 0) summaryParts.push(`${templates.length} templates`);
  if (llmPrompts.length > 0) summaryParts.push(`${llmPrompts.length} prompts`);

  // Summary
  let html = `
    <div class="cv-summary">
      <div class="cv-total">${summaryParts.join(' &middot; ')}${query ? ` &middot; showing ${sortedPages.length}` : ''}</div>
    </div>
  `;

  // Render each page
  for (const pageUrl of sortedPages) {
    const pageAtoms = atomsByPage.get(pageUrl) ?? [];
    const pageTemplates = templatesByPage.get(pageUrl) ?? [];
    const pagePrompts = promptsByPage.get(pageUrl) ?? [];
    const label = shortenUrl(pageUrl);
    const isActive = isUrlMatch(pageUrl, activeUrl);

    // Count atom types for this page
    const typeCounts = new Map<string, number>();
    for (const atom of pageAtoms) {
      typeCounts.set(atom.contentType, (typeCounts.get(atom.contentType) ?? 0) + 1);
    }

    const countParts: string[] = [];
    if (pageTemplates.length > 0) countParts.push(`${pageTemplates.length} tmpl`);
    if (pageAtoms.length > 0) countParts.push(`${pageAtoms.length} atoms`);
    if (pagePrompts.length > 0) countParts.push(`${pagePrompts.length} prompts`);

    html += `<div class="cv-group${isActive ? ' cv-active-page' : ''}">
      <div class="cv-group-header" data-cv-toggle>
        <span class="cv-toggle-icon">&#9654;</span>
        ${isActive ? '<span class="cv-active-badge">active</span>' : ''}
        <span class="cv-group-title" title="${esc(pageUrl)}">${esc(label)}</span>
        <span class="cv-group-count">${countParts.join(' · ')}</span>
      </div>
      <div class="cv-group-body" style="display:none;">
        <a href="${esc(pageUrl)}" class="cv-page-link" data-cv-navigate title="Navigate to this page">${esc(pageUrl)}</a>`;

    // Templates section for this page
    if (pageTemplates.length > 0) {
      html += `<div class="cv-page-section-title">Templates (${pageTemplates.length})</div>`;
      for (const tmpl of pageTemplates) {
        const slotSummary = tmpl.slots
          .map((s) => `<span class="cv-slot-pill">${esc(s.name)} <span class="cv-slot-type">${esc(s.type)}</span></span>`)
          .join('');

        const selectorPreview = tmpl.selector.length > 60
          ? tmpl.selector.slice(0, 57) + '...'
          : tmpl.selector;

        html += `
          <div class="cv-template">
            <div class="cv-tmpl-header" data-cv-toggle>
              <span class="cv-toggle-icon">&#9654;</span>
              <span class="cv-tmpl-position cv-pos-${tmpl.position}">${esc(tmpl.position)}</span>
              <span class="cv-tmpl-selector" title="${esc(tmpl.selector)}">${esc(selectorPreview)}</span>
            </div>
            <div class="cv-tmpl-body" style="display:none;">
              <div class="cv-tmpl-row"><span class="cv-label">ID</span> <span class="cv-value">${esc(tmpl.id)}</span></div>
              <div class="cv-tmpl-row"><span class="cv-label">Block type</span> <span class="cv-value">${esc(tmpl.blockType)}</span></div>
              ${tmpl.requiredTopics?.length ? `<div class="cv-tmpl-row"><span class="cv-label">Required topics</span> <span class="cv-value">${tmpl.requiredTopics.map((t) => esc(t)).join(', ')}</span></div>` : ''}
              <div class="cv-tmpl-row"><span class="cv-label">Slots (${tmpl.slots.length})</span></div>
              <div class="cv-slots">${slotSummary || '<span class="cv-no-topics">none</span>'}</div>
              ${tmpl.slots.map((s) => `
                <div class="cv-slot-detail">
                  <div class="cv-slot-name">${esc(s.name)} <span class="cv-slot-type">${esc(s.type)}</span></div>
                  ${s.originalContent ? `<div class="cv-slot-original">${esc(s.originalContent.slice(0, 120))}${s.originalContent.length > 120 ? '...' : ''}</div>` : ''}
                  ${s.cssSelector ? `<div class="cv-slot-selector">${esc(s.cssSelector)}</div>` : ''}
                </div>
              `).join('')}
            </div>
          </div>`;
      }
    }

    // Atoms section for this page
    if (pageAtoms.length > 0) {
      const typeBreakdown = [...typeCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([type, count]) => `<span class="cv-type-pill">${esc(type)} <b>${count}</b></span>`)
        .join('');

      html += `<div class="cv-page-section-title">Atoms (${pageAtoms.length})</div>`;
      html += `<div class="cv-types" style="margin-bottom: 6px;">${typeBreakdown}</div>`;

      for (const atom of pageAtoms) {
        const topics = atom.metadata.topics.slice(0, 5);
        const topicTags = topics.length > 0
          ? topics.map((t) => `<span class="cv-topic">${esc(t)}</span>`).join('')
          : '<span class="cv-no-topics">no topics</span>';
        const preview = atom.content.replace(/\s+/g, ' ').trim().slice(0, 60);
        const fullContent = atom.content.replace(/\s+/g, ' ').trim();

        html += `
          <div class="cv-atom">
            <div class="cv-atom-header" data-cv-toggle>
              <span class="cv-toggle-icon">&#9654;</span>
              <span class="cv-atom-type cv-type-${atom.contentType}">${esc(atom.contentType)}</span>
              <span class="cv-atom-preview">${esc(preview)}${fullContent.length > 60 ? '...' : ''}</span>
              <span class="cv-atom-meta">${esc(atom.metadata.purpose)}</span>
            </div>
            <div class="cv-atom-body" style="display:none;">
              <div class="cv-atom-content">${esc(fullContent.slice(0, 300))}${fullContent.length > 300 ? '...' : ''}</div>
              <div class="cv-atom-detail"><span class="cv-label">Purpose</span> ${esc(atom.metadata.purpose)}</div>
              <div class="cv-atom-detail"><span class="cv-label">Depth</span> ${esc(atom.metadata.audienceDepth)}</div>
              <div class="cv-atom-topics">${topicTags}</div>
            </div>
          </div>`;
      }
    }

    // LLM Prompts section for this page
    if (pagePrompts.length > 0) {
      // Collect unique categories
      const categories = new Map<string, number>();
      for (const p of pagePrompts) {
        const cat = p.category || 'uncategorized';
        categories.set(cat, (categories.get(cat) ?? 0) + 1);
      }
      const catBreakdown = [...categories.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([cat, count]) => `<span class="cv-type-pill">${esc(cat)} <b>${count}</b></span>`)
        .join('');

      html += `<div class="cv-page-section-title">LLM Prompts (${pagePrompts.length})</div>`;
      html += `<div class="cv-types" style="margin-bottom: 6px;">${catBreakdown}</div>`;

      for (const p of pagePrompts) {
        const preview = p.prompt.replace(/\s+/g, ' ').trim().slice(0, 60);
        const fullPrompt = p.prompt.replace(/\s+/g, ' ').trim();

        html += `
          <div class="cv-prompt">
            <div class="cv-prompt-header" data-cv-toggle>
              <span class="cv-toggle-icon">&#9654;</span>
              ${p.category ? `<span class="cv-category-badge">${esc(p.category)}</span>` : ''}
              <span class="cv-prompt-preview">${esc(preview)}${fullPrompt.length > 60 ? '...' : ''}</span>
            </div>
            <div class="cv-prompt-body" style="display:none;">
              <div class="cv-prompt-text">${esc(fullPrompt)}</div>
              ${p.topic ? `<div class="cv-prompt-detail"><span class="cv-label">Topic</span> <span class="cv-prompt-topic">${esc(p.topic)}</span></div>` : ''}
              ${p.category ? `<div class="cv-prompt-detail"><span class="cv-label">Category</span> ${esc(p.category)}</div>` : ''}
              <div class="cv-prompt-detail"><span class="cv-label">URL</span> <span class="cv-value" style="font-size:10px;">${esc(p.url)}</span></div>
            </div>
          </div>`;
      }
    }

    html += '</div></div>';
  }

  container.innerHTML = html;
  bindGroupToggles(container);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bindGroupToggles(container: HTMLElement): void {
  container.querySelectorAll('[data-cv-toggle]').forEach((header) => {
    header.addEventListener('click', () => {
      const body = header.nextElementSibling as HTMLElement | null;
      const icon = header.querySelector('.cv-toggle-icon') as HTMLElement | null;
      if (!body) return;
      const visible = body.style.display !== 'none';
      body.style.display = visible ? 'none' : 'block';
      if (icon) icon.innerHTML = visible ? '&#9654;' : '&#9660;';
    });
  });

  // Navigate links — open in the current tab
  container.querySelectorAll('[data-cv-navigate]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const url = (link as HTMLAnchorElement).href;
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tabId = tabs[0]?.id;
        if (tabId) {
          chrome.tabs.update(tabId, { url });
        }
      });
    });
  });
}

function shortenUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname === '/' ? u.hostname : u.hostname + u.pathname;
  } catch {
    return url.slice(0, 80);
  }
}

/** Check if a page URL matches the active tab URL (ignoring trailing slashes and fragments). */
function isUrlMatch(pageUrl: string, activeUrl: string): boolean {
  if (!activeUrl) return false;
  try {
    const a = new URL(pageUrl);
    const b = new URL(activeUrl);
    return a.origin === b.origin &&
      a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch {
    return pageUrl === activeUrl;
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
