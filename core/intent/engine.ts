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

/** Per-page topic + engagement tracking for the session. */
interface PageTopicEntry {
  topics: string[];
  engagement: number;
}

/**
 * Default rules-based intent engine.
 * Topics are derived from a page-engagement map: each visited page stores
 * its 5 curated topics and an engagement score. The final topic list
 * is built by ranking pages by engagement and taking topics from the top pages.
 */
export class DefaultIntentEngine implements IntentEngine {
  private normalizer = new DefaultSignalNormalizer();
  private aggregator = new DefaultSignalAggregator();

  /** Map of pageUrl → { topics, engagement } across the session. */
  private pageTopicMap = new Map<string, PageTopicEntry>();

  ingestSignals(currentIntent: IntentVector | null, signals: Signal[]): IntentVector {
    // Update the page topic map with signals from this batch
    this.updatePageTopicMap(signals);

    const batched = this.normalizer.batch(signals);
    const aggregated = this.aggregator.aggregate(batched);
    const sessionId = currentIntent?.sessionId ?? generateSessionId();
    return this.inferFromAggregated(currentIntent, aggregated, sessionId);
  }

  /** Update the page → { topics, engagement } map from a signal batch. */
  private updatePageTopicMap(signals: Signal[]): void {
    for (const signal of signals) {
      const pageKey = normalizePageUrl(signal.pageUrl);
      if (!pageKey) continue;

      let entry = this.pageTopicMap.get(pageKey);
      if (!entry) {
        entry = { topics: [], engagement: 0 };
        this.pageTopicMap.set(pageKey, entry);
      }

      // Store curated page topics (only from page_visit signals)
      if (signal.type === 'page_visit') {
        const pageTopics = signal.data.pageTopics as string[] | undefined;
        if (pageTopics && pageTopics.length > 0) {
          entry.topics = pageTopics.slice(0, 5);
        }
      }

      // Accumulate engagement from content consumption signals only.
      // Clicks are excluded — they're mostly navigation (leaving the page),
      // not content engagement, and they inflate the score of hub pages.
      if (signal.type === 'scroll_depth') {
        entry.engagement += Number(signal.data.maxDepth ?? 0) * 5.0;
      }
      if (signal.type === 'viewport_block_visibility') {
        entry.engagement += Math.min(3.0, Number(signal.data.durationMs ?? 0) / 3000);
      }
      if (signal.type === 'hover_dwell') {
        entry.engagement += 1.0;
      }
    }
  }

  /**
   * Derive the final topic list from the page engagement map.
   * Pages ranked by engagement → take topics from most-engaged first → deduplicate → cap at 8.
   */
  private deriveTopicsFromMap(): { topics: string[]; topicScores: number[] } {
    // Rank pages by engagement (highest first)
    const pages = [...this.pageTopicMap.entries()]
      .filter(([, entry]) => entry.topics.length > 0)
      .sort((a, b) => b[1].engagement - a[1].engagement);

    if (pages.length === 0) return { topics: [], topicScores: [] };

    const maxEngagement = pages[0][1].engagement || 1;
    const result: { topic: string; score: number }[] = [];

    for (const [, entry] of pages) {
      if (result.length >= 8) break;
      const pageWeight = entry.engagement / maxEngagement;

      for (const topic of entry.topics) {
        if (result.length >= 8) break;
        const lower = topic.toLowerCase();
        // Deduplicate: skip if a similar topic already exists
        const isDuplicate = result.some(({ topic: existing }) =>
          existing.includes(lower) || lower.includes(existing)
        );
        if (!isDuplicate) {
          result.push({ topic: lower, score: pageWeight });
        }
      }
    }

    // Normalize scores to 0-1
    const maxScore = result[0]?.score ?? 1;
    return {
      topics: result.map(r => r.topic),
      topicScores: result.map(r => Math.round((r.score / maxScore) * 100) / 100),
    };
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
    const allScores = [...scores.values()];
    const minScore = Math.min(...allScores);
    const adjusted = allScores.map((s) => Math.max(0, s - minScore));
    const adjustedTotal = adjusted.reduce((a, b) => a + b, 0);
    const adjustedBest = bestScore - minScore;
    let rawConfidence = adjustedTotal > 0 ? adjustedBest / adjustedTotal : 0;

    // Boost confidence with signal count
    const batchSignals = Object.values(aggregated.signalCounts).reduce((a, b) => a + (b ?? 0), 0);
    const totalSignals = batchSignals + (currentIntent?.signalCount ?? 0);
    const signalBoost = Math.min(1, totalSignals / 10);
    rawConfidence = rawConfidence * (0.5 + 0.5 * signalBoost);

    // 5. Apply momentum blending with prior intent
    let confidence = rawConfidence;
    if (currentIntent) {
      if (currentIntent.archetype === bestArchetype) {
        confidence = Math.min(1, currentIntent.confidence * MOMENTUM + rawConfidence * (1 - MOMENTUM) + 0.05);
      } else {
        if (rawConfidence < currentIntent.confidence * 0.8) {
          bestArchetype = currentIntent.archetype;
          confidence = currentIntent.confidence * 0.95;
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
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }

    // 8. Derive topics from the page engagement map
    const { topics, topicScores } = this.deriveTopicsFromMap();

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

  const pagesVisitedDiversity = Math.min(1, categories.size / Math.max(1, Math.min(pageCount, 10)));

  const totalTime = Object.values(agg.engagementDepth.timeDistribution)
    .reduce((a, b) => a + b, 0);
  const avgTimeMs = totalTime / pageCount;
  const avgTimePerPage = Math.min(1, avgTimeMs / 60000);

  const scrollDepthAvg = clamp(agg.engagementDepth.avgScrollPercent, 0, 1);

  const totalClicks = agg.clickIntent.ctaClicks + agg.clickIntent.comparisonClicks + agg.clickIntent.detailExpansions;
  const ctaClickRate = totalClicks > 0 ? agg.clickIntent.ctaClicks / totalClicks : 0;
  const comparisonRate = totalClicks > 0 ? agg.clickIntent.comparisonClicks / totalClicks : 0;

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
  if (agg.temporalPattern === 'deep-reading' && agg.pagesVisited.length > 5) return 'expert';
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

/** Normalize a page URL to hostname+pathname for engagement grouping. */
function normalizePageUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname;
  } catch {
    return null;
  }
}
