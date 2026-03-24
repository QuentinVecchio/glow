// indexer/extractor/block-detector.ts — Heuristic block boundary detection on rendered DOM
// SLICC-1.4.1: Detect discrete content sections using DOM structure, semantic elements,
// visual gaps, and background color boundaries.

/** Represents a detected content block boundary in the DOM. */
export interface DetectedBlock {
  /** The root element of this block */
  element: Element;
  /** CSS selector that uniquely identifies this element */
  selector: string;
  /** Semantic tag name if applicable (section, article, aside, header, footer, main, nav) */
  semanticTag: string | null;
  /** Block depth in the page hierarchy (0 = top-level) */
  depth: number;
  /** Bounding rectangle relative to the document */
  rect: { top: number; left: number; width: number; height: number };
  /** Background color of this block (computed) */
  backgroundColor: string;
  /** Whether this block contains meaningful text content */
  hasContent: boolean;
}

export interface BlockDetectorOptions {
  /** Minimum height in px for a block to be considered (default: 40) */
  minBlockHeight?: number;
  /** Minimum margin/padding gap in px to consider as a boundary (default: 16) */
  gapThreshold?: number;
  /** Maximum DOM depth to search (default: 8) */
  maxDepth?: number;
  /** Minimum text content length to count as "has content" (default: 10) */
  minContentLength?: number;
}

const SEMANTIC_BLOCK_TAGS = new Set([
  'section', 'article', 'aside', 'header', 'footer', 'main', 'nav',
]);

const SKIP_TAGS = new Set([
  'script', 'style', 'link', 'meta', 'noscript', 'svg', 'iframe',
]);

/** Patterns in id/class/role that indicate non-content elements. */
const NON_CONTENT_PATTERNS = /chatbot|cookie|consent|modal|popup|overlay|tooltip|drawer|dialog|notification|toast|banner-cookie|gdpr|onetrust|privacy/i;

const DEFAULT_OPTIONS: Required<BlockDetectorOptions> = {
  minBlockHeight: 40,
  gapThreshold: 16,
  maxDepth: 15,
  minContentLength: 10,
};

/**
 * Detect content block boundaries in a rendered DOM document.
 * Uses a combination of semantic elements, DOM depth changes, visual gap analysis,
 * and background color boundaries to identify discrete content sections.
 */
export function detectBlocks(
  doc: Document,
  options: BlockDetectorOptions = {},
): DetectedBlock[] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const body = doc.body;
  if (!body) return [];

  const blocks: DetectedBlock[] = [];
  const seen = new WeakSet<Element>();

  walkForBlocks(body, 0, opts, blocks, seen, doc);

  // Filter out blocks that are too small or empty.
  // When no layout engine is available (e.g. jsdom), rect.height is 0 —
  // in that case, skip the height filter and rely on hasContent alone.
  return blocks.filter(
    (b) =>
      b.hasContent &&
      (b.rect.height >= opts.minBlockHeight || b.rect.height === 0),
  );
}

function walkForBlocks(
  el: Element,
  depth: number,
  opts: Required<BlockDetectorOptions>,
  blocks: DetectedBlock[],
  seen: WeakSet<Element>,
  doc: Document,
): void {
  if (depth > opts.maxDepth) return;
  if (seen.has(el)) return;

  const tag = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return;

  // Skip <nav> elements — navigation menus are never good personalization targets.
  // Note: we do NOT skip <header> or <footer> because many sites put hero/content inside them.
  if (tag === 'nav') return;

  // Check if this element qualifies as a block boundary
  if (isBlockBoundary(el, depth, opts, doc)) {
    // Container semantic elements (main, header, footer, nav) may hold
    // more specific child blocks — recurse into them instead of
    // treating them as leaf sections.
    if (isContainerSemantic(tag) && hasChildSemanticBlocks(el)) {
      const children = el.children;
      for (let i = 0; i < children.length; i++) {
        walkForBlocks(children[i], depth + 1, opts, blocks, seen, doc);
      }
      return;
    }

    // If this block contains multiple distinct content groups (heading + text/link),
    // recurse into children to find more specific sub-blocks. This handles deeply
    // nested sites (Shopify, Next.js) where wrapper divs with padding capture too
    // broadly, swallowing smaller personalizable sections inside them.
    if (hasMultipleContentGroups(el)) {
      const childBlocks: DetectedBlock[] = [];
      const children = el.children;
      for (let i = 0; i < children.length; i++) {
        walkForBlocks(children[i], depth + 1, opts, childBlocks, seen, doc);
      }
      if (childBlocks.length > 0) {
        blocks.push(...childBlocks);
        return;
      }
      // No child blocks found — fall through and register this one
    }

    seen.add(el);
    blocks.push(buildDetectedBlock(el, depth, opts, doc));
    return;
  }

  // Recurse into children
  const children = el.children;
  for (let i = 0; i < children.length; i++) {
    walkForBlocks(children[i], depth + 1, opts, blocks, seen, doc);
  }
}

const CONTAINER_SEMANTIC_TAGS = new Set(['main', 'header', 'footer', 'nav']);

function isContainerSemantic(tag: string): boolean {
  return CONTAINER_SEMANTIC_TAGS.has(tag);
}

function hasChildSemanticBlocks(el: Element): boolean {
  for (let i = 0; i < el.children.length; i++) {
    const child = el.children[i];
    const childTag = child.tagName.toLowerCase();
    if (SEMANTIC_BLOCK_TAGS.has(childTag)) return true;
    if (hasChildSemanticBlocks(child)) return true;
  }
  return false;
}

function isBlockBoundary(
  el: Element,
  depth: number,
  opts: Required<BlockDetectorOptions>,
  doc: Document,
): boolean {
  const tag = el.tagName.toLowerCase();

  // Skip non-content elements (chatbots, cookie banners, modals, etc.)
  const elId = el.id || '';
  const elClass = el.className || '';
  const elIdAndClass = `${elId} ${typeof elClass === 'string' ? elClass : ''}`;
  if (NON_CONTENT_PATTERNS.test(elIdAndClass)) return false;

  // Skip elements inside navigation or non-content containers
  if (isInsideNav(el)) return false;
  if (isInsideNonContent(el)) return false;

  // Skip elements that have layout but are collapsed (hidden).
  // In jsdom all rects are 0,0 — allow those through.
  const rect = getBoundingRectSafe(el);
  const hasPartialLayout = (rect.width > 0) !== (rect.height > 0); // one dimension is 0
  if (hasPartialLayout) return false;

  // Semantic elements are always block boundaries
  if (SEMANTIC_BLOCK_TAGS.has(tag)) return true;

  // Divs with significant visual separation
  if (tag === 'div' || tag === 'form') {
    // Check for role attributes that indicate a section
    const role = el.getAttribute('role');
    const hasBlockRole =
      role === 'region' ||
      role === 'complementary' ||
      role === 'banner' ||
      role === 'contentinfo' ||
      role === 'main';

    if (hasBlockRole) return true;

    // Check computed styles (works in browser, limited in jsdom)
    const style = getComputedStyleSafe(el, doc);
    if (style) {
      const marginTop = parseFloat(style.marginTop) || 0;
      const marginBottom = parseFloat(style.marginBottom) || 0;
      const paddingTop = parseFloat(style.paddingTop) || 0;
      const paddingBottom = parseFloat(style.paddingBottom) || 0;

      const hasVisualGap =
        marginTop >= opts.gapThreshold ||
        marginBottom >= opts.gapThreshold ||
        paddingTop >= opts.gapThreshold ||
        paddingBottom >= opts.gapThreshold;

      const hasBackgroundBoundary = hasDistinctBackground(el, doc);

      if (hasVisualGap && hasTextContent(el, opts.minContentLength)) return true;
      if (hasBackgroundBoundary && hasTextContent(el, opts.minContentLength))
        return true;
    }

    // Content-based heuristic: divs that contain headings + text/images
    // are likely content blocks, even without computed style info.
    // This enables block detection in jsdom where getComputedStyle is limited.
    if (hasTextContent(el, opts.minContentLength) && isContentBlock(el)) {
      return true;
    }
  }

  return false;
}

/**
 * Content-based block detection heuristic.
 * A div is likely a content block if it contains headings paired with
 * body text, images, or links — common patterns for content sections.
 * Avoids matching pure wrapper divs that just nest other divs.
 */
function isContentBlock(el: Element): boolean {
  const hasHeading = el.querySelector('h1, h2, h3, h4, h5, h6') !== null;
  const hasImage = el.querySelector('img, picture, video') !== null;
  const hasLink = el.querySelector('a[href]') !== null;
  const hasParagraph = el.querySelector('p') !== null;

  // Must have a heading or image to qualify
  if (!hasHeading && !hasImage) return false;

  // Must also have body content (paragraph or link) — headings alone
  // are typically navigation items, not content blocks
  if (hasHeading && (hasParagraph || hasLink || hasImage)) return true;

  // Image sections with links (e.g., hero banners, card grids)
  if (hasImage && hasLink) return true;

  return false;
}

/**
 * Check if an element contains multiple distinct content groups.
 * A content group is a heading paired with body text or links.
 * When a single detected block contains ≥2 such groups, it's likely a wrapper
 * that should be split into more specific sub-blocks.
 */
function hasMultipleContentGroups(el: Element): boolean {
  // Count headings that are direct children or one level deep
  let contentGroupCount = 0;
  const children = el.children;

  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (isContentBlock(child)) {
      contentGroupCount++;
    }
  }

  return contentGroupCount >= 2;
}

function hasDistinctBackground(el: Element, doc: Document): boolean {
  const style = getComputedStyleSafe(el, doc);
  const parentStyle = el.parentElement
    ? getComputedStyleSafe(el.parentElement, doc)
    : null;

  if (!style) return false;

  const bg = style.backgroundColor;
  const parentBg = parentStyle?.backgroundColor ?? 'rgba(0, 0, 0, 0)';

  // Transparent backgrounds don't count
  if (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') return false;

  return bg !== parentBg;
}

function hasTextContent(el: Element, minLength: number): boolean {
  const text = el.textContent?.trim() ?? '';
  return text.length >= minLength;
}

function buildDetectedBlock(
  el: Element,
  depth: number,
  opts: Required<BlockDetectorOptions>,
  doc: Document,
): DetectedBlock {
  const tag = el.tagName.toLowerCase();
  const style = getComputedStyleSafe(el, doc);
  const rect = getBoundingRectSafe(el);

  return {
    element: el,
    selector: buildUniqueSelector(el),
    semanticTag: SEMANTIC_BLOCK_TAGS.has(tag) ? tag : null,
    depth,
    rect: {
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    },
    backgroundColor: style?.backgroundColor ?? 'rgba(0, 0, 0, 0)',
    hasContent: hasTextContent(el, opts.minContentLength),
  };
}

/**
 * Escape a CSS identifier. Uses the native CSS.escape when available,
 * falls back to a simple escaping implementation for environments
 * without a full CSS API (e.g. jsdom / headless).
 */
function cssEscape(value: string): string {
  if (typeof globalThis !== 'undefined' && 'CSS' in globalThis && typeof (globalThis as any).CSS?.escape === 'function') {
    return (globalThis as any).CSS.escape(value);
  }
  // Simple fallback: escape characters that are not valid in CSS identifiers
  return value.replace(/([^\w-])/g, '\\$1');
}

/** Detect IDs that look dynamically generated and are likely unstable across renders. */
function isDynamicId(id: string): boolean {
  // Hex-suffix patterns like "container-7f45527e7b", "afe0e6d297"
  if (/[0-9a-f]{6,}$/i.test(id)) return true;
  // UUID-like patterns
  if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(id)) return true;
  // Pure numeric IDs
  if (/^\d+$/.test(id)) return true;
  // React/framework generated IDs like ":r0:", "rc-1-2"
  if (/^:/.test(id) || /^rc-/.test(id)) return true;
  return false;
}

/** Stable data attributes that frameworks/teams commonly use — prefer these over classes. */
const STABLE_ATTRS = ['data-testid', 'data-component', 'data-section', 'data-block',
  'data-module', 'data-id', 'data-name', 'data-page-section', 'data-content'];

/** Class names that look like CSS-module hashes or framework-generated noise. */
function isUnstableClass(cls: string): boolean {
  // CSS-module hashes: "styles_hero__3xK2p", "css-1a2b3c", "_1fG7z"
  if (/^_[A-Za-z0-9]{4,}$/.test(cls)) return true;
  if (/^css-[a-z0-9]+$/i.test(cls)) return true;
  // Hash-suffixed: "Component_abc123"
  if (/[_-][a-f0-9]{5,}$/i.test(cls)) return true;
  // Extremely short or single-letter classes that are likely generated
  if (/^[a-z]{1,2}$/i.test(cls)) return true;
  return false;
}

/** Build a CSS selector that uniquely identifies this element. */
export function buildUniqueSelector(el: Element): string {
  // If element has a stable id, use it
  if (el.id && !isDynamicId(el.id)) return `#${cssEscape(el.id)}`;

  // Check for stable data attributes on the element itself
  for (const attr of STABLE_ATTRS) {
    const val = el.getAttribute(attr);
    if (val) return `[${attr}="${cssEscape(val)}"]`;
  }

  // Check for a role + aria-label combo (very stable)
  const role = el.getAttribute('role');
  const ariaLabel = el.getAttribute('aria-label');
  if (role && ariaLabel) {
    return `[role="${cssEscape(role)}"][aria-label="${cssEscape(ariaLabel)}"]`;
  }

  const parts: string[] = [];
  let current: Element | null = el;

  while (current && current !== current.ownerDocument?.body) {
    let selector = current.tagName.toLowerCase();

    if (current.id && !isDynamicId(current.id)) {
      parts.unshift(`#${cssEscape(current.id)}`);
      break;
    }

    // Check stable data attributes as anchors while walking up
    for (const attr of STABLE_ATTRS) {
      const val = current.getAttribute(attr);
      if (val) {
        parts.unshift(`[${attr}="${cssEscape(val)}"]`);
        // Use this as an anchor — stop walking up
        return parts.join(' > ');
      }
    }

    // Add stable class names for specificity (skip framework hashes)
    if (current.classList.length > 0) {
      const stableClasses = Array.from(current.classList)
        .filter((c) => !isUnstableClass(c))
        .slice(0, 2);
      if (stableClasses.length > 0) {
        selector += stableClasses.map((c) => `.${cssEscape(c)}`).join('');
      }
    }

    // Add nth-of-type only as a last resort for disambiguation
    const parent = current.parentElement;
    if (parent) {
      const tag = current.tagName;
      const siblings = Array.from(parent.children).filter(
        (s) => s.tagName === tag,
      );
      if (siblings.length > 1) {
        const index = siblings.indexOf(current) + 1;
        selector += `:nth-of-type(${index})`;
      }
    }

    parts.unshift(selector);
    current = current.parentElement;
  }

  return parts.join(' > ');
}

/** Check if an element is a direct child (or near descendant) of <body> — i.e. a site-level header. */
function isInsideBody(el: Element): boolean {
  // Site-level <header> is typically a direct child of <body> or 1-2 levels deep.
  let parent = el.parentElement;
  let depth = 0;
  while (parent && depth < 3) {
    if (parent.tagName === 'BODY') return true;
    parent = parent.parentElement;
    depth++;
  }
  return false;
}

/** Check if an element is inside a non-content container (cookie popups, modals, etc.). */
function isInsideNonContent(el: Element): boolean {
  let parent = el.parentElement;
  while (parent) {
    if (parent.tagName.toLowerCase() === 'body') return false;
    const parentId = parent.id || '';
    const parentClass = parent.className || '';
    const parentIdAndClass = `${parentId} ${typeof parentClass === 'string' ? parentClass : ''}`;
    if (NON_CONTENT_PATTERNS.test(parentIdAndClass)) return true;
    parent = parent.parentElement;
  }
  return false;
}

/** Check if an element is inside a <nav> or navigation-like container. */
function isInsideNav(el: Element): boolean {
  let parent = el.parentElement;
  while (parent) {
    const tag = parent.tagName.toLowerCase();
    if (tag === 'nav') return true;
    if (tag === 'body') return false;
    const cls = (parent.className ?? '').toLowerCase();
    if (cls.includes('navigation') || cls.includes('navbar') || cls.includes('nav-menu')) return true;
    parent = parent.parentElement;
  }
  return false;
}

function getComputedStyleSafe(
  el: Element,
  doc: Document,
): CSSStyleDeclaration | null {
  try {
    return doc.defaultView?.getComputedStyle(el) ?? null;
  } catch {
    return null;
  }
}

function getBoundingRectSafe(el: Element): {
  top: number;
  left: number;
  width: number;
  height: number;
} {
  try {
    const r = el.getBoundingClientRect();
    return { top: r.top, left: r.left, width: r.width, height: r.height };
  } catch {
    return { top: 0, left: 0, width: 0, height: 0 };
  }
}
