// extension/content-script/live-indexer.ts — On-the-fly content indexer
// Extracts atoms, templates, and brand profile from the live DOM

import type { ContentAtom, BlockTemplate, BrandProfile } from '@glow/core';
import { detectBlocks } from '../../indexer/extractor/block-detector.js';
import { filterPersonalizableBlocks } from '../../indexer/extractor/block-filter.js';
import { extractAllAtoms } from '../../indexer/extractor/atom-extractor.js';
import { extractTemplates } from '../../indexer/extractor/template-extractor.js';

const MAX_BLOCKS = 20;
const SETTLE_IDLE_MS = 500;
const SETTLE_MAX_WAIT_MS = 3000;

export interface LiveIndexResult {
  siteId: string;
  pageUrl: string;
  atoms: ContentAtom[];
  templates: BlockTemplate[];
  brandProfile: BrandProfile;
}

/** Track which URLs have been indexed in this session. */
const indexedUrls = new Set<string>();

/**
 * Index the current page by extracting content from the live DOM.
 * Waits for the DOM to settle, then extracts atoms, templates, and brand profile.
 * Sends the result to the service worker for storage.
 */
export async function indexCurrentPage(opts?: { skipSettle?: boolean }): Promise<void> {
  const pageUrl = location.href;
  console.log(`[glow] Live indexer: starting for ${pageUrl}`);

  // Skip if already indexed this URL in this session
  if (indexedUrls.has(pageUrl)) {
    console.log(`[glow] Live indexer: already indexed ${pageUrl}, skipping`);
    return;
  }

  // Wait for DOM to settle (skip on re-index — page is already loaded)
  if (!opts?.skipSettle) {
    console.log(`[glow] Live indexer: waiting for DOM to settle...`);
    await waitForDomSettle();
    console.log(`[glow] Live indexer: DOM settled`);
  }

  const start = performance.now();
  const siteId = location.hostname;

  try {
    // Detect content blocks
    const allBlocks = detectBlocks(document);
    const blocks = allBlocks.slice(0, MAX_BLOCKS);

    if (blocks.length === 0) {
      console.log(`[glow] Live indexer: no blocks detected on ${pageUrl}`);
      return;
    }

    // Filter blocks for personalization safety
    const personalizableBlocks = filterPersonalizableBlocks(blocks);
    console.log(`[glow] Live indexer: ${personalizableBlocks.length}/${blocks.length} blocks are personalizable`);

    // Extract atoms from all blocks (atoms are granular and safer)
    const atoms = extractAllAtoms(blocks, { sourceUrl: pageUrl });

    // Populate topics on atoms from page context
    const pageTopics = extractPageTopics();
    for (const atom of atoms) {
      atom.metadata.topics = extractAtomTopics(atom.content, pageTopics);
    }

    // Extract templates (only from personalizable blocks)
    const templates = extractTemplates(
      personalizableBlocks,
      { siteId, sourceUrl: pageUrl },
      document,
    );

    // Extract brand profile from computed styles
    const brandProfile = extractBrandProfile(siteId);

    const elapsed = Math.round(performance.now() - start);
    console.log(`[glow] Live indexer: ${atoms.length} atoms, ${templates.length} templates in ${elapsed}ms`);

    indexedUrls.add(pageUrl);

    // Send to service worker
    chrome.runtime.sendMessage(
      {
        type: 'LIVE_INDEX',
        siteId,
        pageUrl,
        atoms,
        templates,
        brandProfile,
      },
      (response) => {
        if (chrome.runtime.lastError) {
          console.warn(`[glow] Live index send failed:`, chrome.runtime.lastError.message);
        } else if (response?.success) {
          console.log(`[glow] Live index stored: ${response.atomCount} atoms, ${response.templateCount} templates`);
        }
      },
    );
  } catch (err) {
    console.error(`[glow] Live indexer error:`, err);
  }
}

/** Reset the indexed URL cache (e.g., on SPA navigation to force re-index). */
export function resetIndexedUrl(url: string): void {
  indexedUrls.delete(url);
}

/** Clear all indexed URL tracking (e.g., after Start Fresh). */
export function resetAllIndexedUrls(): void {
  indexedUrls.clear();
}

// ---------------------------------------------------------------------------
// DOM settle detection
// ---------------------------------------------------------------------------

function waitForDomSettle(): Promise<void> {
  return new Promise((resolve) => {
    if (document.readyState === 'complete') {
      // Page loaded, but dynamic content may still be rendering
      waitForMutationIdle(resolve);
    } else {
      window.addEventListener('load', () => waitForMutationIdle(resolve), { once: true });
    }
  });
}

function waitForMutationIdle(resolve: () => void): void {
  let timer: number | null = null;
  const maxTimer = window.setTimeout(() => {
    observer.disconnect();
    if (timer) clearTimeout(timer);
    resolve();
  }, SETTLE_MAX_WAIT_MS);

  const observer = new MutationObserver(() => {
    if (timer) clearTimeout(timer);
    timer = window.setTimeout(() => {
      observer.disconnect();
      clearTimeout(maxTimer);
      resolve();
    }, SETTLE_IDLE_MS);
  });

  observer.observe(document.body, { childList: true, subtree: true });

  // Start the idle timer immediately in case no mutations happen
  timer = window.setTimeout(() => {
    observer.disconnect();
    clearTimeout(maxTimer);
    resolve();
  }, SETTLE_IDLE_MS);
}

// ---------------------------------------------------------------------------
// Topic extraction
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  // Common English
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'can', 'shall', 'to', 'of', 'in', 'for',
  'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
  'before', 'after', 'above', 'below', 'between', 'out', 'off', 'over',
  'under', 'again', 'further', 'then', 'once', 'and', 'but', 'or', 'nor',
  'not', 'so', 'yet', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'no', 'only', 'own', 'same', 'than', 'too', 'very',
  'just', 'because', 'about', 'up', 'it', 'its', 'this', 'that', 'these',
  'those', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'they', 'them', 'their', 'what', 'which', 'who', 'when', 'where', 'how',
  'all', 'any', 'new', 'also', 'get', 'one', 'two', 'if', 'us',
  // URL / tech / CDN noise
  'http', 'https', 'www', 'com', 'org', 'net', 'edu', 'gov', 'ico',
  'html', 'css', 'jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'avif',
  'mp4', 'mp3', 'm3u8', 'webm', 'pdf', 'json', 'xml',
  'cdn', 'assets', 'static', 'images', 'media', 'content', 'uploads',
  'scene7', 'cloudfront', 'akamai', 'fastly', 'cloudinary',
  'src', 'img', 'url', 'href', 'alt', 'div', 'span', 'class',
  'contenturl', 'uploa', 'dsk', 'avs',
  // Generic web
  'click', 'here', 'read', 'more', 'learn', 'view', 'see', 'page',
  'home', 'site', 'website', 'cookie', 'cookies', 'privacy', 'terms',
  // Generic adjectives/verbs that don't convey intent
  'available', 'include', 'includes', 'included', 'including',
  'different', 'various', 'several', 'many', 'much',
  'model', 'models', 'overview', 'features', 'specs', 'specifications',
  'details', 'information', 'options', 'option', 'select', 'selected',
  'show', 'shows', 'find', 'found', 'search', 'results',
  'best', 'top', 'great', 'good', 'like', 'make', 'made',
  'use', 'used', 'using', 'start', 'started', 'every',
  'way', 'ways', 'part', 'parts', 'type', 'types',
  'smart', 'standard', 'special', 'offer', 'offers',
  'packages', 'package', 'series', 'system', 'systems',
]);

/** Extract page-level topics from meta tags, JSON-LD, and headings. */
function extractPageTopics(): string[] {
  const topics: string[] = [];

  // Meta description and keywords
  const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
  const metaKeywords = document.querySelector('meta[name="keywords"]')?.getAttribute('content') ?? '';
  topics.push(...extractKeywords(metaDesc));
  topics.push(...metaKeywords.split(',').map(k => k.trim().toLowerCase()).filter(k => k.length > 2));

  // OG tags
  const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '';
  const ogDesc = document.querySelector('meta[property="og:description"]')?.getAttribute('content') ?? '';
  topics.push(...extractKeywords(ogTitle));
  topics.push(...extractKeywords(ogDesc));

  // JSON-LD — only extract @type and human-readable name/about fields, skip URLs
  document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
    try {
      const data = JSON.parse(script.textContent ?? '');
      if (data['@type']) topics.push(data['@type'].toLowerCase());
      if (data.name && typeof data.name === 'string') topics.push(...extractKeywords(data.name));
      if (data.about) {
        const aboutText = typeof data.about === 'string' ? data.about : data.about?.name ?? '';
        if (aboutText) topics.push(...extractKeywords(aboutText));
      }
    } catch { /* ignore parse errors */ }
  });

  // H1 headings
  document.querySelectorAll('h1').forEach(h1 => {
    topics.push(...extractKeywords(h1.textContent ?? ''));
  });

  // Deduplicate
  return [...new Set(topics)].filter(t => t.length > 2);
}

/** Extract significant keywords from a text string. */
function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    // Strip URLs and URL-like paths before tokenizing
    .replace(/https?:\/\/[^\s"'>)]+/g, ' ')
    .replace(/[\w.-]+\.(com|org|net|io|dev|co)\b[^\s]*/g, ' ')
    // Strip file paths and CDN fragments
    .replace(/\/[\w./-]+\.(jpg|jpeg|png|gif|svg|webp|avif|mp4|mp3|m3u8|webm|pdf|json|xml|css|js|woff2?|ttf|eot)\b/gi, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w =>
      w.length > 2 &&
      w.length < 40 &&
      !STOP_WORDS.has(w) &&
      // Filter hex-like tokens (e.g. "a0f3", "na0")
      !/^[0-9a-f]{2,8}$/.test(w) &&
      // Filter tokens that are mostly digits
      !(/\d/.test(w) && w.replace(/\d/g, '').length <= 1) &&
      // Filter dash-separated URL slugs (e.g. "bmw-x5-m-modellehtml", "long-couch-stealthtech")
      !(w.includes('-') && (w.split('-').length > 2 || w.replace(/-/g, '').length <= 3)) &&
      // Filter tokens ending in "html", "htm", "php", "asp" (URL page names)
      !/(?:html?|php|aspx?|jsp)$/i.test(w)
    );
}

/** Extract topics specific to an atom's content, enriched with page context. */
function extractAtomTopics(content: string, pageTopics: string[]): string[] {
  const atomKeywords = extractKeywords(content);
  // Include atom keywords that also appear in page topics (higher confidence)
  const pageSet = new Set(pageTopics);
  const relevant = atomKeywords.filter(k => pageSet.has(k));
  // Also include the top atom keywords even if not in page topics
  const additional = atomKeywords.filter(k => !pageSet.has(k)).slice(0, 3);
  return [...new Set([...relevant, ...additional])].slice(0, 8);
}

// ---------------------------------------------------------------------------
// Brand profile extraction
// ---------------------------------------------------------------------------

function extractBrandProfile(siteId: string): BrandProfile {
  const colors = extractPrimaryColors();
  const fonts = extractFontFamilies();

  return {
    siteId,
    voice: {
      tone: ['professional'],
      formality: 'balanced' as const,
      personPerspective: 'second' as const,
      characteristicPhrases: [],
    },
    visual: {
      primaryColors: colors,
      fontFamilies: fonts,
      spacingScale: [],
    },
    guardrails: {
      forbiddenTerms: [],
      requiredDisclaimers: [],
      approvalRequired: false,
      maxGeneratedBlocksPerPage: 5,
    },
    siteType: inferSiteType(),
    skillConfig: 'default',
  };
}

function extractPrimaryColors(): string[] {
  const colorCounts = new Map<string, number>();
  const elements = document.querySelectorAll('h1, h2, h3, a, button, [class*="btn"], [class*="cta"]');

  elements.forEach(el => {
    try {
      const style = getComputedStyle(el);
      const bg = style.backgroundColor;
      const fg = style.color;

      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== 'rgb(255, 255, 255)') {
        colorCounts.set(bg, (colorCounts.get(bg) ?? 0) + 1);
      }
      if (fg && fg !== 'rgb(0, 0, 0)' && fg !== 'rgb(255, 255, 255)') {
        colorCounts.set(fg, (colorCounts.get(fg) ?? 0) + 1);
      }
    } catch { /* skip */ }
  });

  return [...colorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([color]) => color);
}

function extractFontFamilies(): string[] {
  const fontCounts = new Map<string, number>();
  const elements = document.querySelectorAll('body, h1, h2, h3, p, a');

  elements.forEach(el => {
    try {
      const font = getComputedStyle(el).fontFamily.split(',')[0].trim().replace(/['"]/g, '');
      if (font) {
        fontCounts.set(font, (fontCounts.get(font) ?? 0) + 1);
      }
    } catch { /* skip */ }
  });

  return [...fontCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([font]) => font);
}

function inferSiteType(): 'ecommerce' | 'saas' | 'media' | 'pharma' | 'other' {
  const jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
  for (const script of jsonLdScripts) {
    try {
      const data = JSON.parse(script.textContent ?? '');
      const type = (data['@type'] ?? '').toLowerCase();
      if (type.includes('product') || type.includes('offer')) return 'ecommerce';
      if (type.includes('software')) return 'saas';
      if (type.includes('article') || type.includes('news')) return 'media';
      if (type.includes('medical') || type.includes('drug')) return 'pharma';
    } catch { /* skip */ }
  }

  // Heuristic: check for common patterns
  const bodyText = document.body.textContent?.toLowerCase() ?? '';
  if (bodyText.includes('add to cart') || bodyText.includes('buy now')) return 'ecommerce';
  if (bodyText.includes('sign up free') || bodyText.includes('start your trial')) return 'saas';

  return 'other';
}
