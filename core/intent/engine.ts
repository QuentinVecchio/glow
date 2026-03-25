import type {
  IntentVector,
  IntentArchetype,
  IntentSnapshot,
  Signal,
  AudienceDepth,
  ContentDepth,
  EmotionalRegister,
} from '../types.js';
import type { AggregatedSignals } from './signals.js';
import { DefaultSignalNormalizer, DefaultSignalAggregator } from './signals.js';
import { ARCHETYPE_PROFILES, type ArchetypeProfile } from './archetypes.js';

/**
 * Rules-based intent inference engine. No LLM calls — must be sub-100ms.
 * Uses signal aggregation + cosine similarity against pre-computed archetypes.
 */
export interface IntentEngine {
  /** Update intent state with a new batch of signals. */
  ingestSignals(currentIntent: IntentVector | null, signals: Signal[]): IntentVector;

  /** Infer intent from already-aggregated signals. */
  inferFromAggregated(
    currentIntent: IntentVector | null,
    aggregated: AggregatedSignals,
    sessionId: string
  ): IntentVector;
}

// =============================================================================
// Implementation
// =============================================================================

/** Momentum weight for blending new inference with prior intent (0-1). */
const MOMENTUM = 0.3;

/**
 * Default rules-based intent engine.
 * Converts aggregated signals into a feature vector, then matches against
 * archetype profiles using cosine similarity. No LLM calls.
 */
export class DefaultIntentEngine implements IntentEngine {
  private normalizer = new DefaultSignalNormalizer();
  private aggregator = new DefaultSignalAggregator();

  /** Stash raw signals for topic extraction (not persisted). */
  private pendingSignals: Signal[] = [];

  ingestSignals(currentIntent: IntentVector | null, signals: Signal[]): IntentVector {
    this.pendingSignals = signals;
    const batched = this.normalizer.batch(signals);
    const aggregated = this.aggregator.aggregate(batched);
    const sessionId = currentIntent?.sessionId ?? generateSessionId();
    return this.inferFromAggregated(currentIntent, aggregated, sessionId);
  }

  inferFromAggregated(
    currentIntent: IntentVector | null,
    aggregated: AggregatedSignals,
    sessionId: string
  ): IntentVector {
    // 1. Extract feature vector from aggregated signals
    const features = extractFeatures(aggregated);

    // 2. Score each archetype by cosine similarity
    const scores = scoreArchetypes(features);

    // 3. Find best match
    let bestArchetype: IntentArchetype = 'explore';
    let bestScore = -Infinity;
    for (const [archetype, score] of scores) {
      if (score > bestScore) {
        bestScore = score;
        bestArchetype = archetype;
      }
    }

    // 4. Compute confidence from how much the best archetype stands out
    // Subtract the minimum score to remove shared-feature baseline inflation,
    // then compute the best's share of the remaining discriminating signal.
    const allScores = [...scores.values()];
    const minScore = Math.min(...allScores);
    const adjusted = allScores.map((s) => Math.max(0, s - minScore));
    const adjustedTotal = adjusted.reduce((a, b) => a + b, 0);
    const adjustedBest = bestScore - minScore;
    let rawConfidence = adjustedTotal > 0 ? adjustedBest / adjustedTotal : 0;

    // Boost confidence with signal count (more signals = more confident)
    // Low signal counts get penalized — saturates at 10 signals for real browsing behavior
    const batchSignals = Object.values(aggregated.signalCounts).reduce((a, b) => a + (b ?? 0), 0);
    const totalSignals = batchSignals + (currentIntent?.signalCount ?? 0);
    const signalBoost = Math.min(1, totalSignals / 10);
    rawConfidence = rawConfidence * (0.5 + 0.5 * signalBoost);

    // 5. Apply momentum blending with prior intent
    let confidence = rawConfidence;
    if (currentIntent) {
      if (currentIntent.archetype === bestArchetype) {
        // Reinforce — confidence grows
        confidence = Math.min(1, currentIntent.confidence * MOMENTUM + rawConfidence * (1 - MOMENTUM) + 0.05);
      } else {
        // Switching — need strong signal to override
        if (rawConfidence < currentIntent.confidence * 0.8) {
          // Not strong enough — keep current archetype
          bestArchetype = currentIntent.archetype;
          confidence = currentIntent.confidence * 0.95; // slight decay
        }
      }
    }

    confidence = clamp(confidence, 0, 1);

    // 6. Derive audience mode, content depth, emotional register
    const audienceMode = inferAudienceMode(aggregated);
    const contentDepth = inferContentDepth(aggregated, bestArchetype);
    const emotionalRegister = inferEmotionalRegister(bestArchetype, aggregated);

    // 7. Build history
    const history: IntentSnapshot[] = currentIntent?.history
      ? [...currentIntent.history]
      : [];
    history.push({
      archetype: bestArchetype,
      confidence,
      timestamp: new Date().toISOString(),
    });
    // Keep last 20 snapshots
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }

    // 8. Extract topic keywords from search queries and other signals
    const { topics, topicScores } = extractTopicsFromSignals(this.pendingSignals, currentIntent?.topics ?? [], currentIntent?.topicScores ?? []);

    return {
      sessionId,
      archetype: bestArchetype,
      confidence,
      topicEmbedding: currentIntent?.topicEmbedding ?? [],
      topics,
      topicScores,
      audienceMode,
      contentDepth,
      emotionalRegister,
      signalCount: totalSignals,
      history,
      updatedAt: new Date().toISOString(),
    };
  }
}

// =============================================================================
// Feature extraction
// =============================================================================

interface FeatureVector {
  pagesVisitedDiversity: number;
  avgTimePerPage: number;
  scrollDepthAvg: number;
  ctaClickRate: number;
  comparisonRate: number;
  returnVisitRate: number;
}

/** Extract a normalized feature vector from aggregated signals. */
function extractFeatures(agg: AggregatedSignals): FeatureVector {
  const pageCount = Math.max(1, agg.pagesVisited.length);
  const categories = new Set(agg.pagesVisited.map((p) => p.category));

  // Page diversity: ratio of unique categories to pages visited, capped at 1
  const pagesVisitedDiversity = Math.min(1, categories.size / Math.max(1, Math.min(pageCount, 10)));

  // Avg time per page: normalize to 0-1 scale (60s = 1.0)
  const totalTime = Object.values(agg.engagementDepth.timeDistribution)
    .reduce((a, b) => a + b, 0);
  const avgTimeMs = totalTime / pageCount;
  const avgTimePerPage = Math.min(1, avgTimeMs / 60000);

  // Scroll depth average: already 0-1
  const scrollDepthAvg = clamp(agg.engagementDepth.avgScrollPercent, 0, 1);

  // Click intent rates: normalize by signal count
  const totalClicks = agg.clickIntent.ctaClicks + agg.clickIntent.comparisonClicks + agg.clickIntent.detailExpansions;
  const ctaClickRate = totalClicks > 0 ? agg.clickIntent.ctaClicks / totalClicks : 0;
  const comparisonRate = totalClicks > 0 ? agg.clickIntent.comparisonClicks / totalClicks : 0;

  // Return visit rate: how many pages were visited more than once
  const returnVisitRate = agg.navigationPattern === 'returning' ? 0.8 : 0.1;

  return {
    pagesVisitedDiversity,
    avgTimePerPage,
    scrollDepthAvg,
    ctaClickRate,
    comparisonRate,
    returnVisitRate,
  };
}

/** Score each archetype against the feature vector using dot product. */
function scoreArchetypes(features: FeatureVector): Map<IntentArchetype, number> {
  const scores = new Map<IntentArchetype, number>();

  for (const profile of ARCHETYPE_PROFILES) {
    const score = dotProduct(features, profile.featureWeights);
    scores.set(profile.archetype, score);
  }

  return scores;
}

/** Dot product between feature vector and archetype weights. */
function dotProduct(features: FeatureVector, weights: ArchetypeProfile['featureWeights']): number {
  return (
    features.pagesVisitedDiversity * weights.pagesVisitedDiversity +
    features.avgTimePerPage * weights.avgTimePerPage +
    features.scrollDepthAvg * weights.scrollDepthAvg +
    features.ctaClickRate * weights.ctaClickRate +
    features.comparisonRate * weights.comparisonRate +
    features.returnVisitRate * weights.returnVisitRate
  );
}

// =============================================================================
// Derived inference helpers
// =============================================================================

function inferAudienceMode(agg: AggregatedSignals): AudienceDepth {
  // Deep readers with many pages = expert
  if (agg.temporalPattern === 'deep-reading' && agg.pagesVisited.length > 5) return 'expert';
  // Rapid scanning or few pages = novice
  if (agg.temporalPattern === 'rapid-scanning' || agg.pagesVisited.length <= 2) return 'novice';
  return 'intermediate';
}

function inferContentDepth(agg: AggregatedSignals, archetype: IntentArchetype): ContentDepth {
  if (archetype === 'dive_deep') return 'comprehensive';
  if (archetype === 'explore' || agg.temporalPattern === 'rapid-scanning') return 'overview';
  return 'detailed';
}

function inferEmotionalRegister(
  archetype: IntentArchetype,
  agg: AggregatedSignals
): EmotionalRegister {
  switch (archetype) {
    case 'seek_action':
      return 'urgent';
    case 'dive_deep':
      return 'authoritative';
    case 'compare':
      return 'rational';
    case 'return':
      return 'empathetic';
    case 'explore':
    default:
      return 'inspiring';
  }
}

// =============================================================================
// Utilities
// =============================================================================

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function generateSessionId(): string {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// Stop words to exclude from topic extraction
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'can', 'shall', 'to', 'of', 'in', 'for',
  'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'about',
  'that', 'this', 'it', 'its', 'and', 'or', 'but', 'not', 'no', 'if',
  'so', 'than', 'too', 'very', 'just', 'also', 'more', 'how', 'what',
  'when', 'where', 'which', 'who', 'why', 'all', 'each', 'every',
  'both', 'few', 'some', 'any', 'most', 'other', 'new', 'old', 'get',
  'want', 'here', 'there', 'me', 'my', 'i', 'you', 'your', 'we',
  'our', 'they', 'them', 'their', 'he', 'she', 'him', 'her',
  // Generic web/page terms
  'model', 'models', 'overview', 'features', 'specs', 'specifications',
  'details', 'information', 'options', 'option', 'select', 'selected',
  'available', 'include', 'includes', 'included', 'including',
  'different', 'various', 'several', 'many', 'much',
  'show', 'shows', 'find', 'found', 'search', 'results',
  'best', 'top', 'great', 'good', 'like', 'make', 'made',
  'use', 'used', 'using', 'start', 'started',
  'way', 'ways', 'part', 'parts', 'type', 'types',
  'smart', 'standard', 'special', 'offer', 'offers',
  'packages', 'package', 'series', 'system', 'systems',
  'page', 'home', 'site', 'click', 'view', 'see', 'read', 'learn',
  // Conjunctions / prepositions / filler often found in chat messages
  'because', 'since', 'while', 'after', 'before', 'although', 'though',
  'toward', 'towards', 'against', 'around', 'between', 'during', 'without',
  'within', 'upon', 'along', 'among', 'across', 'behind', 'above', 'below',
  'under', 'over', 'up', 'down', 'back', 'still', 'even', 'already',
  'again', 'once', 'then', 'now', 'yet', 'ever', 'never', 'always',
  // Common verbs / adjectives that leak through
  'am', 'go', 'going', 'looking', 'leaning', 'thinking', 'considering',
  'trying', 'getting', 'take', 'takes', 'taken', 'come', 'comes',
  'true', 'false', 'right', 'wrong', 'sure', 'know', 'think', 'feel',
  'need', 'seems', 'seem', 'looks', 'look', 'current', 'currently',
  'really', 'actually', 'basically', 'simply', 'generally', 'usually',
  // URL noise
  'com', 'www', 'http', 'https', 'html', 'php', 'asp', 'net', 'org', 'io',
]);

/**
 * Extract topic keywords from raw signals.
 * Uses engagement-weighted scoring:
 * - Scroll depth and dwell time on a page boost that page's topics
 * - Recency matters — recent signals score higher
 * - Existing topics decay to let new interests surface
 */
function extractTopicsFromSignals(
  signals: Signal[],
  existingTopics: string[],
  existingScores: number[] = [],
): { topics: string[]; topicScores: number[] } {
  // Score map: topic → cumulative score
  const scores = new Map<string, number>();

  // Carry over existing topics with decay (0.6x — faster decay so journey evolves)
  for (let i = 0; i < existingTopics.length; i++) {
    const prevScore = existingScores[i] ?? 0.7;
    scores.set(existingTopics[i].toLowerCase(), (scores.get(existingTopics[i].toLowerCase()) ?? 0) + prevScore * 0.6);
  }

  // Phase 1: Build per-page engagement scores from scroll/visibility/dwell signals
  const pageEngagement = new Map<string, number>();
  for (const signal of signals) {
    const pageKey = normalizePageUrl(signal.pageUrl);
    if (!pageKey) continue;

    if (signal.type === 'scroll_depth') {
      const maxDepth = Number(signal.data.maxDepth ?? 0);
      // Deep scroll = high engagement (0.25=low, 1.0=read the whole page)
      pageEngagement.set(pageKey, (pageEngagement.get(pageKey) ?? 0) + maxDepth * 3.0);
    }

    if (signal.type === 'viewport_block_visibility') {
      const durationMs = Number(signal.data.durationMs ?? 0);
      // Long dwell on a block = high interest (2s+ required by collector)
      pageEngagement.set(pageKey, (pageEngagement.get(pageKey) ?? 0) + Math.min(3.0, durationMs / 3000));
    }

    if (signal.type === 'hover_dwell') {
      pageEngagement.set(pageKey, (pageEngagement.get(pageKey) ?? 0) + 0.5);
    }

    if (signal.type === 'click_target') {
      pageEngagement.set(pageKey, (pageEngagement.get(pageKey) ?? 0) + 1.0);
    }
  }

  // Phase 2: Score topics, weighting by page engagement
  for (let i = 0; i < signals.length; i++) {
    const recency = 0.5 + 0.5 * (i / Math.max(1, signals.length - 1));
    const signal = signals[i];
    const pageKey = normalizePageUrl(signal.pageUrl);
    // Pages with more engagement get a multiplier (1.0x base, up to 3.0x for deep engagement)
    const engagement = pageKey ? Math.min(3.0, 1.0 + (pageEngagement.get(pageKey) ?? 0) / 5.0) : 1.0;

    if (signal.type === 'search_query') {
      const query = String(signal.data.query ?? '');
      for (const word of extractTopicWords(query)) {
        scores.set(word, (scores.get(word) ?? 0) + 3.0 * recency * engagement);
      }
    }

    if (signal.type === 'click_target') {
      const text = String(signal.data.text ?? '');
      for (const word of extractTopicWords(text)) {
        scores.set(word, (scores.get(word) ?? 0) + 1.5 * recency * engagement);
      }
    }

    if (signal.type === 'page_visit') {
      const title = String(signal.data.title ?? '');
      for (const word of extractTopicWords(title)) {
        scores.set(word, (scores.get(word) ?? 0) + 2.0 * recency * engagement);
      }
      const url = String(signal.data.url ?? '');
      for (const seg of extractUrlTopics(url)) {
        scores.set(seg, (scores.get(seg) ?? 0) + 1.5 * recency * engagement);
      }

      // Page headings (H1/H2) — very strong topical signal
      const headings = signal.data.headings as string[] | undefined;
      if (headings) {
        for (const heading of headings.slice(0, 5)) {
          for (const word of extractTopicWords(heading)) {
            scores.set(word, (scores.get(word) ?? 0) + 3.0 * recency * engagement);
          }
        }
      }

      // Meta description — moderate signal, broad context
      const metaDesc = signal.data.metaDescription as string | undefined;
      if (metaDesc) {
        for (const word of extractTopicWords(metaDesc)) {
          scores.set(word, (scores.get(word) ?? 0) + 1.0 * recency * engagement);
        }
      }

      // OG title — often more descriptive than page title
      const ogTitle = signal.data.ogTitle as string | undefined;
      if (ogTitle) {
        for (const word of extractTopicWords(ogTitle)) {
          scores.set(word, (scores.get(word) ?? 0) + 2.0 * recency * engagement);
        }
      }

      // Breadcrumbs — category hierarchy, strong signal
      const breadcrumbs = signal.data.breadcrumbs as string[] | undefined;
      if (breadcrumbs) {
        for (const crumb of breadcrumbs) {
          for (const word of extractTopicWords(crumb)) {
            scores.set(word, (scores.get(word) ?? 0) + 2.5 * recency * engagement);
          }
        }
      }

      // JSON-LD names (product names, article titles) — strongest structured signal
      const jsonLdNames = signal.data.jsonLdNames as string[] | undefined;
      if (jsonLdNames) {
        for (const name of jsonLdNames) {
          for (const word of extractTopicWords(name)) {
            scores.set(word, (scores.get(word) ?? 0) + 3.5 * recency * engagement);
          }
        }
      }

      // JSON-LD types — useful for context (e.g. "product", "article")
      const jsonLdTypes = signal.data.jsonLdTypes as string[] | undefined;
      if (jsonLdTypes) {
        for (const t of jsonLdTypes) {
          const lower = t.toLowerCase();
          if (lower.length >= 3 && !STOP_WORDS.has(lower)) {
            scores.set(lower, (scores.get(lower) ?? 0) + 1.5 * recency * engagement);
          }
        }
      }
    }

    if (signal.type === 'navigation') {
      const to = String(signal.data.to ?? '');
      for (const seg of extractUrlTopics(to)) {
        scores.set(seg, (scores.get(seg) ?? 0) + 1.0 * recency * engagement);
      }
    }

    // Hover dwell — user lingered on a content block, extract its text as topic signal
    if (signal.type === 'hover_dwell') {
      const blockText = String(signal.data.blockText ?? '');
      if (blockText) {
        for (const word of extractTopicWords(blockText)) {
          scores.set(word, (scores.get(word) ?? 0) + 2.0 * recency * engagement);
        }
      }
    }

    // Viewport block visibility — user read a section for 2s+, weight by duration
    if (signal.type === 'viewport_block_visibility') {
      const blockText = String(signal.data.blockText ?? '');
      const durationMs = Number(signal.data.durationMs ?? 0);
      if (blockText) {
        // Longer dwell = stronger signal: 2s=1.0x, 5s=2.0x, 10s+=3.0x
        const durationWeight = Math.min(3.0, durationMs / 5000 + 0.5);
        for (const word of extractTopicWords(blockText)) {
          scores.set(word, (scores.get(word) ?? 0) + durationWeight * recency * engagement);
        }
      }
    }
  }

  // Sort by score descending, return top 15 with normalized scores
  const sorted = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);

  const maxScore = sorted[0]?.[1] ?? 1;
  return {
    topics: sorted.map(([topic]) => topic),
    topicScores: sorted.map(([, score]) => Math.round((score / maxScore) * 100) / 100),
  };
}

/** Normalize a page URL to hostname+pathname for engagement grouping. */
function normalizePageUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname;
  } catch {
    return null;
  }
}

/** Extract meaningful topic segments from a URL path. */
function extractUrlTopics(url: string): string[] {
  try {
    const pathname = new URL(url).pathname;
    const topics: string[] = [];
    const segments = pathname
      .split('/')
      .filter((s) => s.length >= 2 && !/^\d+$/.test(s))
      .map((s) => s.toLowerCase().replace(/\.html?$/, '').replace(/[^a-z0-9-]/g, ''));

    for (const seg of segments) {
      if (!seg || seg.length < 2 || STOP_WORDS.has(seg)) continue;

      // Keep the full segment if it's short enough (e.g. "x5", "x-models")
      if (seg.length <= 25) {
        topics.push(seg);
      }

      // Also split dashed segments into individual words
      // "sports-activity-vehicle" → ["sports", "activity", "vehicle"]
      if (seg.includes('-')) {
        for (const part of seg.split('-')) {
          if (part.length >= 2 && !STOP_WORDS.has(part) && !/^\d+$/.test(part)) {
            topics.push(part);
          }
        }
      }
    }

    return [...new Set(topics)];
  } catch {
    return [];
  }
}

/** Extract meaningful topic words from text (2+ chars, not stop words). */
function extractTopicWords(text: string): string[] {
  const words: string[] = [];
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/);

  for (const w of tokens) {
    if (w.length < 2 || w.length > 25 || STOP_WORDS.has(w) || /html?$/.test(w)) continue;
    words.push(w);
    // Also split dashed words (e.g. "sports-activity" → "sports", "activity")
    if (w.includes('-')) {
      for (const part of w.split('-')) {
        if (part.length >= 2 && !STOP_WORDS.has(part) && !/^\d+$/.test(part)) {
          words.push(part);
        }
      }
    }
  }

  return [...new Set(words)];
}
