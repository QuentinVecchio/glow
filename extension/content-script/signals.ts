// extension/content-script/signals.ts — DOM event listeners for behavioral signals
// SLICC-3.2.1: Signal collector for scroll, click, hover, visibility, navigation, forms

import type { Signal, SignalType } from '@glow/core';
import {
  SCROLL_THROTTLE_MS,
  HOVER_DWELL_THRESHOLD_MS,
} from '@glow/core';

export type SignalCallback = (signal: Signal) => void;

/**
 * Collects behavioral signals from the page DOM.
 * Attaches throttled event listeners and reports via callback.
 */
export class SignalCollector {
  private callback: SignalCallback;
  private cleanupFns: (() => void)[] = [];
  private hoverTimers = new Map<string, number>();
  private intersectionObserver: IntersectionObserver | null = null;

  constructor(callback: SignalCallback) {
    this.callback = callback;
  }

  /** Start collecting signals from the page. */
  start(): void {
    this.attachScrollListener();
    this.attachClickListener();
    this.attachHoverListener();
    this.attachVisibilityObserver();
    this.attachNavigationListener();
    this.attachFormListener();
    this.emitPageVisit();
  }

  /** Stop collecting and remove all listeners. */
  stop(): void {
    for (const cleanup of this.cleanupFns) {
      cleanup();
    }
    this.cleanupFns = [];
    this.hoverTimers.clear();
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
  }

  /** Emit a page visit signal for the current page, enriched with DOM metadata. */
  private emitPageVisit(): void {
    this.emit('page_visit', {
      url: location.href,
      referrer: document.referrer,
      title: document.title,
      ...extractPageMetadata(),
    });
  }

  // -------------------------------------------------------------------------
  // Scroll tracking (throttled to 200ms)
  // -------------------------------------------------------------------------

  private attachScrollListener(): void {
    let maxDepth = 0;
    let lastMilestone = 0;
    // Only emit at 25% milestones instead of every throttle tick
    const MILESTONE_STEP = 0.25;

    const handler = () => {
      const depth =
        window.scrollY / (document.body.scrollHeight - window.innerHeight);
      const clampedDepth = Math.min(1, Math.max(0, depth));
      maxDepth = Math.max(maxDepth, clampedDepth);

      // Emit only when crossing the next 25% milestone
      const milestone = Math.floor(maxDepth / MILESTONE_STEP) * MILESTONE_STEP;
      if (milestone > lastMilestone) {
        lastMilestone = milestone;
        this.emit('scroll_depth', {
          depth: Math.round(clampedDepth * 100) / 100,
          maxDepth: Math.round(maxDepth * 100) / 100,
        });
      }
    };

    window.addEventListener('scroll', handler, { passive: true });
    this.cleanupFns.push(() =>
      window.removeEventListener('scroll', handler),
    );
  }

  // -------------------------------------------------------------------------
  // Click tracking
  // -------------------------------------------------------------------------

  private lastClickSelector = '';
  private lastClickTime = 0;

  private attachClickListener(): void {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target) return;

      const selector = buildSelector(target);
      const now = Date.now();
      // Deduplicate rapid clicks on the same element (within 2s)
      if (selector === this.lastClickSelector && now - this.lastClickTime < 2000) return;
      this.lastClickSelector = selector;
      this.lastClickTime = now;

      const text = (target.textContent ?? '').trim().slice(0, 100);
      const href = target.closest('a')?.href;
      const semanticParent = findSemanticParent(target);

      this.emit('click_target', {
        selector,
        text,
        href,
        semanticParent,
      });
    };

    document.addEventListener('click', handler, { passive: true });
    this.cleanupFns.push(() =>
      document.removeEventListener('click', handler),
    );
  }

  // -------------------------------------------------------------------------
  // Hover/dwell tracking (500ms threshold)
  // -------------------------------------------------------------------------

  private emittedHovers = new Set<string>();

  private attachHoverListener(): void {
    const handleMouseEnter = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target || !target.tagName || !isContentBlock(target)) return;

      const selector = buildSelector(target);
      // Only emit once per unique block
      if (this.emittedHovers.has(selector)) return;

      this.hoverTimers.set(
        selector,
        window.setTimeout(() => {
          this.emittedHovers.add(selector);
          this.emit('hover_dwell', {
            selector,
            dwellMs: HOVER_DWELL_THRESHOLD_MS,
            blockType: target.tagName.toLowerCase(),
            blockText: extractBlockText(target),
          });
          this.hoverTimers.delete(selector);
        }, HOVER_DWELL_THRESHOLD_MS),
      );
    };

    const handleMouseLeave = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target || !target.tagName) return;
      const selector = buildSelector(target);
      const timer = this.hoverTimers.get(selector);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.hoverTimers.delete(selector);
      }
    };

    document.addEventListener('mouseenter', handleMouseEnter, {
      passive: true,
      capture: true,
    });
    document.addEventListener('mouseleave', handleMouseLeave, {
      passive: true,
      capture: true,
    });
    this.cleanupFns.push(() => {
      document.removeEventListener('mouseenter', handleMouseEnter, {
        capture: true,
      });
      document.removeEventListener('mouseleave', handleMouseLeave, {
        capture: true,
      });
    });
  }

  // -------------------------------------------------------------------------
  // Viewport block visibility (IntersectionObserver)
  // -------------------------------------------------------------------------

  private attachVisibilityObserver(): void {
    const visibilityTimers = new Map<Element, number>();
    const emittedBlocks = new Set<string>(); // only emit once per block

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target;
          if (entry.isIntersecting) {
            if (!visibilityTimers.has(el)) {
              visibilityTimers.set(el, Date.now());
            }
          } else {
            const startTime = visibilityTimers.get(el);
            if (startTime) {
              const durationMs = Date.now() - startTime;
              const selector = buildSelector(el as HTMLElement);
              // Only report once per block, and only if dwelt > 2s
              if (durationMs > 2000 && !emittedBlocks.has(selector)) {
                emittedBlocks.add(selector);
                this.emit('viewport_block_visibility', {
                  blockSelector: selector,
                  visiblePercent: 100,
                  durationMs,
                  blockText: extractBlockText(el),
                });
              }
              visibilityTimers.delete(el);
            }
          }
        }
      },
      { threshold: [0, 0.5] },
    );

    // Observe major content blocks
    const blocks = document.querySelectorAll(
      'section, article, [role="main"], .hero, .content, main > div',
    );
    for (const block of blocks) {
      this.intersectionObserver.observe(block);
    }
  }

  // -------------------------------------------------------------------------
  // Navigation tracking (popstate, pushstate, link clicks)
  // -------------------------------------------------------------------------

  private attachNavigationListener(): void {
    let currentUrl = location.href;

    const handleNavigation = (method: 'popstate' | 'pushstate' | 'click') => {
      const newUrl = location.href;
      if (newUrl !== currentUrl) {
        this.emit('navigation', {
          from: currentUrl,
          to: newUrl,
          method,
        });
        currentUrl = newUrl;
      }
    };

    // Intercept pushState/replaceState for SPA routing
    const origPushState = history.pushState.bind(history);
    const origReplaceState = history.replaceState.bind(history);

    history.pushState = function (...args) {
      origPushState(...args);
      handleNavigation('pushstate');
    };

    history.replaceState = function (...args) {
      origReplaceState(...args);
      handleNavigation('pushstate');
    };

    const popstateHandler = () => handleNavigation('popstate');
    window.addEventListener('popstate', popstateHandler);

    this.cleanupFns.push(() => {
      history.pushState = origPushState;
      history.replaceState = origReplaceState;
      window.removeEventListener('popstate', popstateHandler);
    });
  }

  // -------------------------------------------------------------------------
  // Form interaction (no PII capture)
  // -------------------------------------------------------------------------

  private attachFormListener(): void {
    const handleFocus = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      if (!isFormField(target)) return;

      this.emit('form_interaction', {
        formId: target.closest('form')?.id || undefined,
        fieldName: (target as HTMLInputElement).name || target.id || 'unknown',
        action: 'focus',
      });
    };

    const handleSubmit = (e: Event) => {
      const form = e.target as HTMLFormElement;
      this.emit('form_interaction', {
        formId: form.id || undefined,
        fieldName: '',
        action: 'submit',
      });
    };

    document.addEventListener('focusin', handleFocus, { passive: true });
    document.addEventListener('submit', handleSubmit, { passive: true });
    this.cleanupFns.push(() => {
      document.removeEventListener('focusin', handleFocus);
      document.removeEventListener('submit', handleSubmit);
    });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private emit(type: SignalType, data: Record<string, unknown>): void {
    this.callback({
      type,
      timestamp: new Date().toISOString(),
      data,
      pageUrl: location.href,
    });
  }
}

// ---------------------------------------------------------------------------
// DOM utility functions
// ---------------------------------------------------------------------------

/** Build a concise CSS selector for an element. */
export function buildSelector(el: HTMLElement): string {
  if (!el || !el.tagName) return 'unknown';
  if (el.id) return `#${el.id}`;

  const tag = el.tagName.toLowerCase();
  const parent = el.parentElement;
  if (!parent) return tag;

  const siblings = Array.from(parent.children).filter(
    (c) => c.tagName === el.tagName,
  );
  if (siblings.length === 1) {
    const parentSelector = buildSelector(parent);
    return `${parentSelector} > ${tag}`;
  }

  const index = siblings.indexOf(el) + 1;
  const parentSelector = buildSelector(parent);
  return `${parentSelector} > ${tag}:nth-of-type(${index})`;
}

/** Find the nearest semantic parent element. */
export function findSemanticParent(el: HTMLElement): string {
  const semanticTags = new Set([
    'section',
    'article',
    'aside',
    'nav',
    'header',
    'footer',
    'main',
    'form',
  ]);

  let current: HTMLElement | null = el.parentElement;
  while (current) {
    if (semanticTags.has(current.tagName.toLowerCase())) {
      return buildSelector(current);
    }
    current = current.parentElement;
  }
  return 'body';
}

/** Check if an element is a meaningful content block. */
function isContentBlock(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  return (
    ['section', 'article', 'div', 'aside', 'main'].includes(tag) &&
    el.children.length > 0
  );
}

/** Check if an element is a form field. */
function isFormField(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  return ['input', 'textarea', 'select'].includes(tag);
}

// ---------------------------------------------------------------------------
// Block text extraction (for engagement signals)
// ---------------------------------------------------------------------------

/**
 * Extract the most meaningful text from a content block for topic extraction.
 * Prefers headings (h1-h3), then falls back to the first paragraph or direct text.
 * Returns a short string suitable for keyword extraction.
 */
function extractBlockText(el: Element): string {
  // Try headings first — strongest topic signal within a block
  const heading = el.querySelector('h1, h2, h3, h4');
  if (heading) {
    const text = (heading.textContent ?? '').trim();
    if (text.length > 2) return text.slice(0, 200);
  }

  // Try first paragraph
  const para = el.querySelector('p');
  if (para) {
    const text = (para.textContent ?? '').trim();
    if (text.length > 2) return text.slice(0, 200);
  }

  // Fall back to direct text content (trimmed)
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 200);
}

// ---------------------------------------------------------------------------
// Page metadata extraction
// ---------------------------------------------------------------------------

/** Extract structured metadata from the current page DOM. */
function extractPageMetadata(): {
  headings?: string[];
  metaDescription?: string;
  ogTitle?: string;
  breadcrumbs?: string[];
  jsonLdTypes?: string[];
  jsonLdNames?: string[];
  pageTopics?: string[];
} {
  const result: Record<string, unknown> = {};

  // H1 and H2 headings (strong topical signal)
  const headings: string[] = [];
  document.querySelectorAll('h1, h2').forEach((el) => {
    const text = (el.textContent ?? '').trim();
    if (text.length > 1 && text.length < 200) headings.push(text);
  });
  if (headings.length > 0) result.headings = headings.slice(0, 10);

  // Meta description
  const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content')?.trim();
  if (metaDesc) result.metaDescription = metaDesc.slice(0, 300);

  // OpenGraph title (often more descriptive than <title>)
  const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim();
  if (ogTitle) result.ogTitle = ogTitle.slice(0, 200);

  // Breadcrumbs — try common patterns
  const breadcrumbs = extractBreadcrumbs();
  if (breadcrumbs.length > 0) result.breadcrumbs = breadcrumbs;

  // JSON-LD structured data
  const jsonLdTypes: string[] = [];
  const jsonLdNames: string[] = [];
  document.querySelectorAll('script[type="application/ld+json"]').forEach((script) => {
    try {
      const data = JSON.parse(script.textContent ?? '');
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (item['@type']) {
          const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
          jsonLdTypes.push(...types.map((t: string) => String(t)));
        }
        if (item.name && typeof item.name === 'string') {
          jsonLdNames.push(item.name.trim());
        }
        // Also check nested items (e.g. mainEntity, itemListElement)
        if (item.mainEntity?.name) jsonLdNames.push(String(item.mainEntity.name).trim());
        if (Array.isArray(item.itemListElement)) {
          for (const li of item.itemListElement) {
            if (li.item?.name) jsonLdNames.push(String(li.item.name).trim());
            if (li.name) jsonLdNames.push(String(li.name).trim());
          }
        }
      }
    } catch { /* ignore parse errors */ }
  });
  if (jsonLdTypes.length > 0) result.jsonLdTypes = [...new Set(jsonLdTypes)].slice(0, 5);
  if (jsonLdNames.length > 0) result.jsonLdNames = [...new Set(jsonLdNames)].slice(0, 10);

  // Build 5 curated page topics from the metadata we just extracted
  result.pageTopics = buildPageTopics(
    headings,
    jsonLdNames,
    (result.ogTitle as string) ?? '',
    document.title,
    (result.breadcrumbs as string[]) ?? [],
  );

  return result;
}

/** Stop words for topic filtering. */
const TOPIC_STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has',
  'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'may',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'and', 'or',
  'but', 'not', 'no', 'if', 'so', 'than', 'too', 'very', 'just', 'also',
  'more', 'how', 'what', 'when', 'where', 'which', 'who', 'why', 'all',
  'home', 'page', 'site', 'website', 'com', 'www', 'http', 'https',
  'click', 'here', 'read', 'learn', 'view', 'see', 'new', 'get',
  // Promotional/transactional words that aren't topics
  'lease', 'finance', 'offer', 'offers', 'deal', 'deals', 'discount',
  'discover', 'explore', 'around', 'you', 'your', 'our', 'now', 'today',
  'per', 'month', 'months', 'signing', 'due', 'qualified', 'buyers',
  'available', 'select', 'details',
]);

/**
 * Build 5 curated page topics from extracted metadata.
 * Preserves meaningful phrases and deduplicates.
 */
function buildPageTopics(
  headings: string[],
  jsonLdNames: string[],
  ogTitle: string,
  pageTitle: string,
  breadcrumbs: string[],
): string[] {
  const scores = new Map<string, number>();

  function addPhrase(text: string, weight: number): void {
    const clean = text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2) return;
    // Keep as phrase if short enough
    const words = clean.split(' ').filter(w => w.length > 1 && !TOPIC_STOP_WORDS.has(w));
    if (words.length === 0) return;
    const phrase = words.slice(0, 5).join(' ');
    if (phrase.length >= 2) {
      scores.set(phrase, (scores.get(phrase) ?? 0) + weight);
    }
  }

  // JSON-LD names — highest signal
  for (const name of jsonLdNames) addPhrase(name, 10);

  // H1 headings — skip promotional/transactional ones
  const PROMO_PATTERN = /\b(lease|finance|from \$|starting at|\$\d|per month|due at signing|save \$|now thro|offer|deals?|discount|free shipping)\b/i;
  for (const h of headings.slice(0, 3)) {
    if (!PROMO_PATTERN.test(h)) {
      addPhrase(h, 8);
    }
  }

  // OG title (strip site name suffix)
  if (ogTitle) addPhrase(ogTitle.replace(/\s*[|–—]\s*[^|–—]*$/, ''), 7);

  // Page title (strip site name suffix)
  addPhrase(pageTitle.replace(/\s*[|–—]\s*[^|–—]*$/, ''), 5);

  // Breadcrumbs (skip "Home")
  for (const crumb of breadcrumbs.filter(c => c.toLowerCase() !== 'home')) {
    addPhrase(crumb, 6);
  }

  // URL path segments
  for (const seg of location.pathname.split('/').filter(s => s.length > 1)) {
    addPhrase(seg.replace(/\.html?$/, '').replace(/-/g, ' '), 4);
  }

  // Rank and deduplicate
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const result: string[] = [];
  for (const topic of ranked) {
    if (result.length >= 5) break;
    const isDuplicate = result.some(existing =>
      existing.includes(topic) || topic.includes(existing)
    );
    if (!isDuplicate) result.push(topic);
  }

  return result;
}

/** Extract breadcrumb trail from common DOM patterns. */
function extractBreadcrumbs(): string[] {
  // Try aria breadcrumb
  let nav = document.querySelector('nav[aria-label*="breadcrumb" i], [role="navigation"][aria-label*="breadcrumb" i]');
  // Try common class names
  if (!nav) nav = document.querySelector('.breadcrumb, .breadcrumbs, [class*="breadcrumb"]');
  // Try schema.org BreadcrumbList
  if (!nav) nav = document.querySelector('[itemtype*="BreadcrumbList"]');

  if (!nav) return [];

  const items: string[] = [];
  // Try list items first, then links
  const elements = nav.querySelectorAll('li, a');
  const seen = new Set<string>();
  elements.forEach((el) => {
    const text = (el.textContent ?? '').trim().replace(/[>›»/|]/g, '').trim();
    if (text.length > 0 && text.length < 100 && !seen.has(text)) {
      seen.add(text);
      items.push(text);
    }
  });

  return items.slice(0, 8);
}
