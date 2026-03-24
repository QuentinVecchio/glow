// indexer/extractor/block-filter.ts — Filter blocks by personalization safety and value
// Removes blocks that are too risky (pricing, transactional UI) or low-value (footers, specs)
// for generative personalization.

import type { DetectedBlock } from './block-detector.js';

export interface BlockFilterOptions {
  /** Minimum personalizability score (0-100) to keep a block (default: 40) */
  minScore?: number;
}

const DEFAULT_MIN_SCORE = 40;

/** Patterns that indicate non-personalizable content. */
const TRANSACTIONAL_PATTERNS = {
  pricing: /\$\d+|price|cost|from \$|starting at|save \$|was \$|now \$/i,
  cart: /add to (cart|bag)|buy now|checkout|quantity|in stock|out of stock/i,
  shipping: /free shipping|delivery|ships in|arrives|quickship/i,
  reviews: /\d+ reviews?|rating|stars|reviews|see all reviews/i,
  specs: /specifications|dimensions|weight|materials|sku|product (code|id)/i,
  legal: /terms|conditions|privacy|policy|disclaimer|copyright|all rights reserved/i,
  financing: /financing|apr|affirm|klarna|afterpay|payment plan|interest[- ]free/i,
};

/** Patterns that indicate good personalization candidates. */
const PERSONALIZABLE_PATTERNS = {
  benefits: /experience|discover|enjoy|feel|comfort|quality|perfect|designed|crafted/i,
  cta_marketing: /learn more|explore|find out|see how|get started|schedule|book/i,
  value_prop: /guarantee|trusted|award|certified|proven|innovative|patented/i,
  lifestyle: /luxury|premium|custom|personalized|tailored|unique|exclusive/i,
};

/** Element types that indicate transactional UI (not personalizable). */
const TRANSACTIONAL_ELEMENTS = ['form', 'input', 'select', 'button[type="submit"]'];

/**
 * Filter detected blocks to keep only those suitable for personalization.
 * Scores each block on personalizability and filters out low scores.
 */
export function filterPersonalizableBlocks(
  blocks: DetectedBlock[],
  options: BlockFilterOptions = {},
): DetectedBlock[] {
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;

  return blocks
    .map(block => ({
      block,
      score: scorePersonalizability(block),
    }))
    .filter(({ score }) => score >= minScore)
    .map(({ block }) => block);
}

/**
 * Score a block's personalizability from 0 (never personalize) to 100 (ideal).
 *
 * Scoring logic:
 * - Start at 50 (neutral)
 * - -50 for transactional content (pricing, cart, forms)
 * - -30 for footer position
 * - -20 for specs/reviews/legal
 * - +30 for marketing/benefit language
 * - +20 for value prop language
 * - +10 for CTA marketing language
 */
function scorePersonalizability(block: DetectedBlock): number {
  let score = 50;

  const text = block.element.textContent?.toLowerCase() ?? '';

  // Hard blockers: transactional UI elements
  if (hasTransactionalElements(block.element)) {
    score -= 50;
  }

  // Pricing blocks are very risky
  if (TRANSACTIONAL_PATTERNS.pricing.test(text)) {
    score -= 50;
  }

  // Cart/checkout UI
  if (TRANSACTIONAL_PATTERNS.cart.test(text)) {
    score -= 50;
  }

  // Footer position is low-value
  if (block.rect.top > 3000 || isFooterLike(block.element)) {
    score -= 30;
  }

  // Shipping/financing/reviews are static informational
  if (TRANSACTIONAL_PATTERNS.shipping.test(text)) {
    score -= 20;
  }
  if (TRANSACTIONAL_PATTERNS.financing.test(text)) {
    score -= 20;
  }
  if (TRANSACTIONAL_PATTERNS.reviews.test(text)) {
    score -= 20;
  }

  // Specs/legal are not personalizable
  if (TRANSACTIONAL_PATTERNS.specs.test(text)) {
    score -= 20;
  }
  if (TRANSACTIONAL_PATTERNS.legal.test(text)) {
    score -= 30;
  }

  // Positive signals: marketing/benefit language
  if (PERSONALIZABLE_PATTERNS.benefits.test(text)) {
    score += 30;
  }
  if (PERSONALIZABLE_PATTERNS.value_prop.test(text)) {
    score += 20;
  }
  if (PERSONALIZABLE_PATTERNS.cta_marketing.test(text)) {
    score += 10;
  }
  if (PERSONALIZABLE_PATTERNS.lifestyle.test(text)) {
    score += 15;
  }

  // Hero position is high-value
  if (block.rect.top < 100) {
    score += 10;
  }

  // Blocks with headings + substantial text are good candidates
  if (hasHeading(block.element) && text.length > 100) {
    score += 15;
  }

  return Math.max(0, Math.min(100, score));
}

function hasTransactionalElements(el: Element): boolean {
  for (const selector of TRANSACTIONAL_ELEMENTS) {
    if (el.querySelector(selector) !== null) return true;
  }
  return false;
}

function isFooterLike(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'footer') return true;

  const classes = (el.className || '').toLowerCase();
  const id = (el.id || '').toLowerCase();

  return (
    classes.includes('footer') ||
    id.includes('footer') ||
    classes.includes('site-footer') ||
    classes.includes('page-footer')
  );
}

function hasHeading(el: Element): boolean {
  return el.querySelector('h1, h2, h3, h4, h5, h6') !== null;
}
