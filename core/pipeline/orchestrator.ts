// core/pipeline/orchestrator.ts — Main pipeline: signals → personalized blocks
// CC-2.4.1 to CC-2.4.4: Intent → Retrieval → Generation with budget enforcement

import type {
  Signal,
  IntentVector,
  PipelineResult,
  BlockReplacement,
  BlockPosition,
  ContentAtom,
  BlockTemplate,
  BrandProfile,
  StorageInterface,
  GenerationModel,
  LlmoPromptEntry,
} from '../types.js';
import {
  MAX_GENERATION_TIME_MS,
  MAX_EXPLICIT_GENERATION_TIME_MS,
  MIN_CONFIDENCE_THRESHOLD,
  MODERATE_CONFIDENCE_THRESHOLD,
} from '../types.js';
import type { IntentEngine } from '../intent/engine.js';
import { getPersonalizationLevel, getMaxBlocksForLevel } from '../intent/progressive.js';
import type { CerebrasClient, CompletionResponse } from '../generation/cerebras-client.js';
import { DefaultModelRouter } from '../generation/model-router.js';
import { DefaultPromptBuilder } from '../generation/prompt-builder.js';
import { DefaultAtomSelector } from '../retrieval/atom-selector.js';
import { DefaultQueryBuilder } from '../retrieval/query-builder.js';
import { DefaultBlockAssembler } from '../blocks/assembler.js';
import { TimeBudget } from './timeout.js';

/**
 * Main pipeline: signals in → personalized blocks out.
 * Coordinates intent → retrieval → generation within the 2.5s budget.
 */
export interface Orchestrator {
  process(
    siteId: string,
    sessionId: string,
    pageUrl: string,
    signals: Signal[],
    options?: { explicitGeneration?: boolean },
  ): Promise<PipelineResult>;
}

/** Dependencies for the pipeline orchestrator. */
export interface OrchestratorDeps {
  intentEngine: IntentEngine;
  storage: StorageInterface;
  cerebrasClient: CerebrasClient;
  brandProfile: BrandProfile;
}

/**
 * Default pipeline orchestrator.
 * Wires intent → retrieval → generation with parallel execution and budget enforcement.
 */
export class DefaultOrchestrator implements Orchestrator {
  private deps: OrchestratorDeps;
  private modelRouter = new DefaultModelRouter();
  private promptBuilder = new DefaultPromptBuilder();
  private atomSelector = new DefaultAtomSelector();
  private queryBuilder = new DefaultQueryBuilder();
  private assembler = new DefaultBlockAssembler();

  /** Session-scoped cache for speculative pre-generation. */
  private cache = new Map<string, { html: string; expiry: number }>();

  /** Session-scoped intent state. */
  private intentState = new Map<string, IntentVector>();

  /** Track which templates have already been generated per session. */
  private generatedTemplates = new Map<string, Set<string>>();

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
  }

  /** Update intent state externally (e.g., from signal batches processed outside the pipeline). */
  updateIntent(sessionId: string, intent: IntentVector): void {
    this.intentState.set(sessionId, intent);
  }

  /** Clear generated templates for a session (e.g., when switching generation source). */
  clearGeneratedTemplates(sessionId: string): void {
    this.generatedTemplates.delete(sessionId);
  }

  async process(
    siteId: string,
    sessionId: string,
    pageUrl: string,
    signals: Signal[],
    options?: { explicitGeneration?: boolean; llmoPrompts?: LlmoPromptEntry[]; accumulatedSignals?: Signal[]; modelOverride?: string },
  ): Promise<PipelineResult> {
    const budgetMs = options?.explicitGeneration ? MAX_EXPLICIT_GENERATION_TIME_MS : MAX_GENERATION_TIME_MS;
    const budget = new TimeBudget(budgetMs);
    const startTime = Date.now();

    // Step 1: Update intent state from signals (skip if no new signals)
    const currentIntent = this.intentState.get(sessionId) ?? null;
    let intent: IntentVector;
    if (signals.length > 0) {
      intent = this.deps.intentEngine.ingestSignals(currentIntent, signals);
      this.intentState.set(sessionId, intent);

      // If ChatGPT signals arrive, clear generated templates — major intent shift
      const hasChatGptSignals = signals.some((s) => (s as any).source === 'chatgpt');
      if (hasChatGptSignals) {
        this.generatedTemplates.delete(sessionId);
        console.log(`[glow] ChatGPT signals detected — cleared generated templates for session`);
      }
    } else if (currentIntent) {
      // No new signals — use accumulated intent (explicit generation)
      intent = currentIntent;
    } else if (options?.explicitGeneration) {
      // Explicit generation with no accumulated intent — use a default intent
      // so we still query storage and generate blocks.
      console.log(`[glow] Explicit generation with no intent — using default`);
      intent = createDefaultIntent(sessionId);
      intent.confidence = MODERATE_CONFIDENCE_THRESHOLD; // enough to pass threshold
      this.intentState.set(sessionId, intent);
    } else {
      console.log(`[glow] EARLY RETURN: no intent and not explicit generation`);
      const di = createDefaultIntent(sessionId);
      return { blocks: [], intent: di, totalTimeMs: Date.now() - startTime, cacheHit: false, generationReport: emptyReport() };
    }

    console.log(`[glow] Intent resolved: archetype=${intent.archetype}, confidence=${intent.confidence.toFixed(3)}, explicit=${!!options?.explicitGeneration}`);

    // Step 2: Check confidence threshold — skip for explicit generation
    if (!options?.explicitGeneration && intent.confidence < MIN_CONFIDENCE_THRESHOLD) {
      console.log(`[glow] EARLY RETURN: confidence ${intent.confidence.toFixed(3)} below threshold ${MIN_CONFIDENCE_THRESHOLD}`);
      return {
        blocks: [],
        intent,
        totalTimeMs: Date.now() - startTime,
        cacheHit: false,
        generationReport: emptyReport(),
      };
    }

    // Step 3: Check speculative cache
    const cacheKey = buildCacheKey(sessionId, pageUrl, intent.archetype);
    const cached = this.getFromCache(cacheKey);
    if (cached) {
      console.log(`[glow] EARLY RETURN: cache hit`);
      return {
        blocks: [
          {
            selector: 'main',
            html: cached,
            templateId: 'cached',
            atomIds: [],
            generationTimeMs: 0,
            model: 'llama3.1-8b',
            confidence: intent.confidence,
          },
        ],
        intent,
        totalTimeMs: Date.now() - startTime,
        cacheHit: true,
        generationReport: emptyReport(),
      };
    }

    // Step 4: Determine personalization level
    // When explicitly triggered by the user (Generate button), bypass the progressive cap
    const level = getPersonalizationLevel(intent.confidence);
    const maxBlocks = options?.explicitGeneration
      ? Math.max(5, getMaxBlocksForLevel(level))
      : getMaxBlocksForLevel(level);

    // Step 5: Retrieve atoms and templates in parallel
    const query = this.queryBuilder.build(siteId, intent);

    const [allAtoms, templateResult] = await Promise.all([
      this.deps.storage.queryAtoms(
        siteId,
        intent.topicEmbedding,
        query.metadataFilters,
        query.limit,
      ),
      this.getTemplatesForPage(siteId, pageUrl),
    ]);
    const templates = templateResult.current;
    const totalTemplateCount = templateResult.totalCount;

    // Start with atoms from the current page
    const currentPageAtoms = allAtoms.filter((a) => isSamePage(a.sourceUrl, pageUrl));

    // When current-page atoms are sparse, supplement with topic-relevant
    // cross-page atoms from the user's browsing session. This gives the model
    // real facts from pages the user actually visited (e.g. X5 specs when
    // personalizing the homepage for an X5-interested user).
    let retrievedAtoms = currentPageAtoms;
    const MIN_ATOMS_THRESHOLD = 5;
    if (currentPageAtoms.length < MIN_ATOMS_THRESHOLD && intent.topics.length > 0) {
      const crossPageAtoms = allAtoms.filter((a) => !isSamePage(a.sourceUrl, pageUrl));
      const intentTopics = new Set(intent.topics.map((t) => t.toLowerCase()));

      // Score cross-page atoms by topic overlap with intent
      const scored = crossPageAtoms.map((a) => {
        const atomTopics = a.metadata.topics.map((t) => t.toLowerCase());
        let topicScore = 0;
        for (const at of atomTopics) {
          for (const it of intentTopics) {
            if (at === it || at.includes(it) || it.includes(at)) { topicScore++; break; }
          }
        }
        return { atom: a, topicScore };
      });

      // Only include atoms with at least 1 topic match, sorted by relevance
      const relevant = scored
        .filter((s) => s.topicScore > 0)
        .sort((a, b) => b.topicScore - a.topicScore)
        .slice(0, MIN_ATOMS_THRESHOLD * 2)
        .map((s) => s.atom);

      if (relevant.length > 0) {
        console.log(`[glow] Supplementing ${currentPageAtoms.length} page atoms with ${relevant.length} cross-page atoms (topics: ${intent.topics.slice(0, 5).join(', ')})`);
        retrievedAtoms = [...currentPageAtoms, ...relevant];
      }
    }

    // Debug: log URL comparison when few atoms match
    if (currentPageAtoms.length < 5 && allAtoms.length > 0) {
      const sampleUrls = [...new Set(allAtoms.slice(0, 5).map((a) => a.sourceUrl))];
      console.log(`[glow] Orchestrator: pageUrl="${pageUrl}", sample atom URLs: ${sampleUrls.join(', ')}`);
    }

    console.log(`[glow] Orchestrator: atoms=${retrievedAtoms.length} (${currentPageAtoms.length} page + ${retrievedAtoms.length - currentPageAtoms.length} cross-page), templates=${templates.length}, level=${level}, maxBlocks=${maxBlocks}, explicit=${!!options?.explicitGeneration}, topics=${intent.topics.slice(0, 10).join(',')}, budgetExpired=${budget.isExpired}`);

    if (budget.isExpired) {
      return {
        blocks: [],
        intent,
        totalTimeMs: Date.now() - startTime,
        cacheHit: false,
        generationReport: {
          totalAtoms: allAtoms.length,
          currentPageAtoms: currentPageAtoms.length,
          totalTemplates: totalTemplateCount,
          currentPageTemplates: templates.length,
          templateResults: [],
        },
      };
    }

    // Step 6: Rank and select atoms
    const selectedAtoms = this.atomSelector.select(
      retrievedAtoms,
      intent,
      maxBlocks * 3, // Get extra atoms for selection variety
    );

    console.log(`[glow] Selected ${selectedAtoms.length} atoms. Top 5 sources: ${selectedAtoms.slice(0, 5).map(a => `${a.contentType}:${a.sourceUrl.split('/').slice(-2).join('/')}`).join(', ')}`);
    console.log(`[glow] Top atom topics: ${selectedAtoms.slice(0, 5).map(a => a.metadata.topics.slice(0, 3).join('+')).join(' | ')}`);

    // Step 7: Generate blocks in parallel (up to maxBlocks)
    // Skip templates already generated in this session
    // Skip templates whose requiredTopics don't overlap with intent topics
    const sessionGenerated = this.generatedTemplates.get(sessionId) ?? new Set();
    const freshTemplates = templates.filter((t) => {
      if (sessionGenerated.has(t.id)) {
        console.log(`[glow] Template ${t.id}: SKIP (already generated)`);
        return false;
      }

      // Skip templates that target navigation or other non-content elements
      if (isNonContentSelector(t.selector)) {
        console.log(`[glow] Template ${t.id}: SKIP (non-content selector: ${t.selector.slice(0, 60)})`);
        return false;
      }

      if (t.requiredTopics && t.requiredTopics.length > 0) {
        if (intent.topics.length === 0) {
          console.log(`[glow] Template ${t.id}: SKIP (requires topics but none in intent)`);
          return false;
        }
        const intentTopics = intent.topics.map((x) => x.toLowerCase());
        const matches = t.requiredTopics.some((rt) => {
          const rtLow = rt.toLowerCase();
          return intentTopics.some((it) => it.includes(rtLow) || rtLow.includes(it));
        });
        if (!matches) {
          console.log(`[glow] Template ${t.id}: SKIP (requiredTopics ${t.requiredTopics.join(',')} don't match intent topics)`);
        }
        return matches;
      }
      console.log(`[glow] Template ${t.id}: OK (${t.position}, ${t.slots.length} slots, source=${t.sourceUrl.split('/').slice(-2).join('/')})`);
      return true;
    });
    // Prioritize visible, high-impact positions — hero and above-fold first,
    // then mid-page. Footer and below-fold are lowest priority.
    const POSITION_PRIORITY: Record<string, number> = {
      'hero': 0,
      'above-fold': 1,
      'mid-page': 2,
      'below-fold': 3,
      'footer': 4,
    };
    const prioritized = [...freshTemplates].sort(
      (a, b) => (POSITION_PRIORITY[a.position] ?? 3) - (POSITION_PRIORITY[b.position] ?? 3),
    );
    const blocksToGenerate = prioritized.slice(0, maxBlocks);

    console.log(`[glow] Orchestrator: freshTemplates=${freshTemplates.length}, sessionGenerated=${sessionGenerated.size}, blocksToGenerate=${blocksToGenerate.length}`);

    // Build report for skipped templates
    type TemplateReport = NonNullable<PipelineResult['generationReport']>['templateResults'][number];
    const templateReports: TemplateReport[] = [];

    // Record skipped templates in report
    for (const t of templates) {
      if (!blocksToGenerate.includes(t) && !freshTemplates.includes(t)) {
        // Already logged the reason above; record it for the report
        templateReports.push({
          templateId: t.id,
          selector: t.selector,
          position: t.position,
          slotCount: t.slots.length,
          status: 'skipped',
          reason: sessionGenerated.has(t.id) ? 'already generated'
            : isNonContentSelector(t.selector) ? 'non-content selector'
            : 'topic mismatch or over limit',
        });
      }
    }

    if (blocksToGenerate.length === 0) {
      return {
        blocks: [],
        intent,
        totalTimeMs: Date.now() - startTime,
        cacheHit: false,
        generationReport: {
          totalAtoms: allAtoms.length,
          currentPageAtoms: currentPageAtoms.length,
          totalTemplates: totalTemplateCount,
          currentPageTemplates: templates.length,
          templateResults: templateReports,
        },
      };
    }

    // Filter LLMO prompts to those matching the current page URL
    const pagePrompts = (options?.llmoPrompts ?? []).filter((p) => {
      try {
        const pUrl = new URL(p.url);
        const curUrl = new URL(pageUrl);
        return pUrl.origin === curUrl.origin &&
          pUrl.pathname.replace(/\/+$/, '') === curUrl.pathname.replace(/\/+$/, '');
      } catch { return false; }
    });

    const accumulatedSignals = options?.accumulatedSignals ?? [];

    const modelOverride = options?.modelOverride as GenerationModel | undefined;

    const blockPromises = blocksToGenerate.map((template) =>
      this.generateBlock(
        template,
        selectedAtoms,
        intent,
        budget,
        pagePrompts,
        pageUrl,
        accumulatedSignals,
        modelOverride,
      ),
    );

    // CC-2.4.3: Return blocks as they complete
    const results = await Promise.allSettled(blockPromises);
    const blocks: BlockReplacement[] = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const template = blocksToGenerate[i];
      const detail = this._blockReportDetails.get(template.id);

      if (result.status === 'fulfilled' && result.value) {
        blocks.push(result.value);
        if (!this.generatedTemplates.has(sessionId)) {
          this.generatedTemplates.set(sessionId, new Set());
        }
        this.generatedTemplates.get(sessionId)!.add(result.value.templateId);

        templateReports.push({
          templateId: template.id,
          selector: template.selector,
          position: template.position,
          slotCount: template.slots.length,
          status: 'generated',
          slotValues: result.value.slotValues,
          generationTimeMs: result.value.generationTimeMs,
          model: result.value.model,
          prompt: detail?.prompt,
          response: detail?.response,
        });
      } else {
        templateReports.push({
          templateId: template.id,
          selector: template.selector,
          position: template.position,
          slotCount: template.slots.length,
          status: 'failed',
          reason: detail?.skipReason ?? (result.status === 'rejected' ? String(result.reason) : 'returned null'),
          prompt: detail?.prompt,
          response: detail?.response,
        });
      }
    }
    this._blockReportDetails.clear();

    return {
      blocks,
      intent,
      totalTimeMs: Date.now() - startTime,
      cacheHit: false,
      generationReport: {
        totalAtoms: allAtoms.length,
        currentPageAtoms: currentPageAtoms.length,
        totalTemplates: totalTemplateCount,
        currentPageTemplates: templates.length,
        templateResults: templateReports,
      },
    };
  }

  /** Per-template generation details for the report (populated during generateBlock). */
  private _blockReportDetails = new Map<string, {
    prompt?: { system: string; user: string; estimatedTokens: number };
    response?: string;
    skipReason?: string;
  }>();

  /** Generate a single personalized block. */
  private async generateBlock(
    template: BlockTemplate,
    atoms: ContentAtom[],
    intent: IntentVector,
    budget: TimeBudget,
    llmoPrompts: LlmoPromptEntry[] = [],
    pageUrl: string = '',
    accumulatedSignals: Signal[] = [],
    modelOverride?: GenerationModel,
  ): Promise<BlockReplacement | null> {
    const reportDetail: { prompt?: { system: string; user: string; estimatedTokens: number }; response?: string; skipReason?: string } = {};
    this._blockReportDetails.set(template.id, reportDetail);
    if (budget.isExpired) { reportDetail.skipReason = 'budget expired'; return null; }

    const genStartTime = Date.now();
    const remainingMs = budget.remainingMs;

    // CC-2.4.4: If less than 500ms remaining, skip
    if (remainingMs < 500) { reportDetail.skipReason = 'less than 500ms remaining'; return null; }

    // Route to the appropriate model (or use override from settings)
    const routing = modelOverride
      ? { model: modelOverride, reason: `user override: ${modelOverride}`, fallback: this.modelRouter.route('content_fill', remainingMs).fallback }
      : this.modelRouter.route('content_fill', remainingMs);

    // Filter atoms to useful content types — captions waste prompt tokens
    const USEFUL_ATOM_TYPES = new Set(['headline', 'subheading', 'body', 'cta', 'list-item', 'stat']);
    let effectiveAtoms = atoms
      .filter((a) => USEFUL_ATOM_TYPES.has(a.contentType))
      .slice(0, 5);

    // If template has image slots, try to find image atoms; if none exist, skip image slots
    const hasImageSlots = template.slots.some((s) => s.type === 'image');
    let effectiveSlots = template.slots;

    if (hasImageSlots) {
      const imageAtoms = atoms.filter((a) =>
        a.metadata.topics.includes('image') || a.contentType === 'image',
      );
      if (imageAtoms.length === 0) {
        // No image atoms available — skip image slots to avoid confusing the LLM
        effectiveSlots = template.slots.filter((s) => s.type !== 'image');
        console.log(`[glow] Template ${template.id}: no image atoms, skipping ${template.slots.length - effectiveSlots.length} image slots`);
      } else {
        effectiveAtoms = [...atoms, ...imageAtoms];
      }
    }

    if (effectiveSlots.length === 0) {
      reportDetail.skipReason = 'no usable slots (all image slots, no image atoms)';
      console.log(`[glow] Template ${template.id}: no usable slots after filtering, skipping`);
      return null;
    }

    // Build the prompt
    const prompt = this.promptBuilder.build(
      'content_fill',
      effectiveAtoms,
      effectiveSlots,
      intent,
      this.deps.brandProfile,
      llmoPrompts,
      pageUrl,
      accumulatedSignals,
    );

    reportDetail.prompt = { system: prompt.systemPrompt, user: prompt.userPrompt, estimatedTokens: prompt.estimatedTokens };

    console.log(`[glow] === PROMPT for ${template.id} (${prompt.estimatedTokens} tokens) ===`);
    console.log(`[glow] SYSTEM:\n${prompt.systemPrompt}`);
    console.log(`[glow] USER:\n${prompt.userPrompt}`);

    try {
      // Call the LLM
      const response = await this.deps.cerebrasClient.complete(
        {
          model: routing.model,
          messages: [
            { role: 'system', content: prompt.systemPrompt },
            { role: 'user', content: prompt.userPrompt },
          ],
          maxTokens: Math.min(8192, 1024 + effectiveSlots.length * 512),
          temperature: 0.7,
        },
        budget.createAbortSignal(),
      );

      // Parse the response into slot values
      reportDetail.response = response.content;
      console.log(`[glow] === LLM RESPONSE for ${template.id} ===\n${response.content}`);
      const filledSlots = parseSlotResponse(response.content);
      console.log(`[glow] Parsed slots:`, JSON.stringify(filledSlots, null, 2));

      // If LLM returned no usable slots, skip this block
      if (Object.keys(filledSlots).length === 0) {
        reportDetail.skipReason = 'LLM returned no slot values';
        console.warn(`[glow] Template ${template.id}: LLM returned no slot values, skipping`);
        return null;
      }

      // Require at least half of the required slots to be filled — otherwise
      // the injector will skip most slots and the block will barely change.
      const requiredSlots = effectiveSlots.filter((s) => s.constraints.required);
      const filledRequired = requiredSlots.filter((s) => filledSlots[s.name]?.trim());
      if (requiredSlots.length > 0 && filledRequired.length < Math.ceil(requiredSlots.length / 2)) {
        reportDetail.skipReason = `only ${filledRequired.length}/${requiredSlots.length} required slots filled`;
        console.warn(`[glow] Template ${template.id}: only ${filledRequired.length}/${requiredSlots.length} required slots filled, skipping`);
        return null;
      }

      // Assemble the final HTML (fallback for non-in-place injection)
      const html = this.assembler.assemble(
        template,
        filledSlots,
        template.cssRules,
      );

      // Build slot selector map and original values for in-place text replacement
      const slotSelectors: Record<string, string> = {};
      const originalSlotValues: Record<string, string> = {};
      for (const slot of template.slots) {
        if (slot.cssSelector) {
          slotSelectors[slot.name] = slot.cssSelector;
        }
        if (slot.originalContent) {
          originalSlotValues[slot.name] = slot.originalContent;
        }
      }

      return {
        selector: template.selector,
        html,
        templateId: template.id,
        atomIds: atoms.map((a) => a.id),
        generationTimeMs: Date.now() - genStartTime,
        model: routing.model,
        confidence: intent.confidence,
        slotValues: filledSlots,
        originalSlotValues: Object.keys(originalSlotValues).length > 0 ? originalSlotValues : undefined,
        slotSelectors: Object.keys(slotSelectors).length > 0 ? slotSelectors : undefined,
        insertAfter: template.insertAfter,
      };
    } catch (err) {
      // Generation failed (timeout, API error, etc.) — skip this block
      const errMsg = err instanceof Error ? err.message : String(err);
      const responseBody = (err as any)?.responseBody ?? '';
      reportDetail.skipReason = `error: ${errMsg}${responseBody ? ` — ${responseBody}` : ''}`;
      console.error(`[glow] Block generation failed for ${template.id}:`, errMsg, responseBody);
      return null;
    }
  }

  /** Get templates relevant to the current page. Returns { current, totalCount }. */
  private async getTemplatesForPage(
    siteId: string,
    pageUrl: string,
  ): Promise<{ current: BlockTemplate[]; totalCount: number }> {
    // Get templates for all positions
    const positions: BlockPosition[] = [
      'hero',
      'above-fold',
      'mid-page',
      'below-fold',
      'footer',
    ];

    const templatePromises = positions.map((pos) =>
      this.deps.storage.getTemplatesForPosition(siteId, pos),
    );

    const results = await Promise.all(templatePromises);
    const allTemplates = results.flat();

    // Only use templates from the CURRENT page — templates from other pages
    // have selectors that won't exist on this page's DOM.
    const currentPageTemplates = allTemplates.filter((t) => isSamePage(t.sourceUrl, pageUrl));

    console.log(`[glow] Templates: ${currentPageTemplates.length} from current page (${allTemplates.length - currentPageTemplates.length} from other pages excluded)`);

    return { current: currentPageTemplates, totalCount: allTemplates.length };
  }

  /** Get from speculative cache. */
  private getFromCache(key: string): string | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      this.cache.delete(key);
      return null;
    }
    return entry.html;
  }

  /** Set in speculative cache with TTL. */
  setCache(key: string, html: string, ttlMs: number): void {
    this.cache.set(key, { html, expiry: Date.now() + ttlMs });
  }

  /** Clear expired cache entries. */
  cleanCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now > entry.expiry) {
        this.cache.delete(key);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Check if two URLs refer to the same page (ignoring query/hash). */
function isSamePage(url1: string, url2: string): boolean {
  try {
    const a = new URL(url1);
    const b = new URL(url2);
    return a.hostname === b.hostname && a.pathname === b.pathname;
  } catch {
    return url1 === url2;
  }
}

/** Selectors that indicate non-content elements (nav, chatbot, etc.). */
const NON_CONTENT_SELECTOR_PATTERNS = [
  /\bnav\b/i,
  /\bnavigation\b/i,
  /\bnavbar\b/i,
  /\bglobalnavigation\b/i,
  /^header\b/i,
  /\bheader-wrapper\b/i,
  /^footer\b/i,
  /\bfooter-wrapper\b/i,
  /\bcookie\b/i,
  /\bconsent\b/i,
  /\bmodal\b/i,
  /\bchatbot\b/i,
  /\bonetrust\b/i,
  /\bprivacy\b/i,
  /\bgdpr\b/i,
];

function isNonContentSelector(selector: string): boolean {
  return NON_CONTENT_SELECTOR_PATTERNS.some((p) => p.test(selector));
}

function createDefaultIntent(sessionId: string): IntentVector {
  return {
    sessionId,
    archetype: 'explore',
    confidence: 0,
    topicEmbedding: [],
    topics: [],
    audienceMode: 'novice',
    contentDepth: 'overview',
    emotionalRegister: 'inspiring',
    signalCount: 0,
    history: [],
    updatedAt: new Date().toISOString(),
  };
}

function emptyReport(): NonNullable<PipelineResult['generationReport']> {
  return { totalAtoms: 0, currentPageAtoms: 0, totalTemplates: 0, currentPageTemplates: 0, templateResults: [] };
}

function buildCacheKey(
  sessionId: string,
  pageUrl: string,
  archetype: string,
): string {
  return `${sessionId}:${pageUrl}:${archetype}`;
}

/** Parse LLM response content as slot key-value pairs. */
function parseSlotResponse(content: string): Record<string, string> {
  // Strategy: find all candidate JSON objects, try parsing from the last one
  // (reasoning models dump chain-of-thought before the final JSON answer).
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (content[i] === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        candidates.push(content.slice(start, i + 1));
        start = -1;
      }
    }
  }

  // Try candidates from last to first (the final JSON is usually the answer)
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      let parsed = JSON.parse(candidates[i]);

      // Unwrap common wrapper keys like { "result": { ... } } or { "slots": { ... } }
      if (typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed);
        if (keys.length === 1 && typeof parsed[keys[0]] === 'object' && !Array.isArray(parsed[keys[0]])) {
          parsed = parsed[keys[0]];
        }
      }

      // Ensure all values are strings and we have at least 2 entries (not a random inline object)
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          result[key] = value;
        } else if (typeof value === 'object' && value !== null) {
          continue;
        } else {
          result[key] = String(value);
        }
      }
      if (Object.keys(result).length >= 1) return result;
    } catch {
      // Try next candidate
    }
  }
  // Fallback: no valid JSON found
  return {};
}
