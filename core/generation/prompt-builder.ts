// core/generation/prompt-builder.ts — Assemble generation prompts
// CC-2.3.3: Build prompts from brand brief + intent + template + atoms
// Total must stay under MAX_INPUT_TOKENS (2000) for speed

import type {
  BrandProfile,
  ContentAtom,
  IntentVector,
  Signal,
  SlotDefinition,
  GenerationTask,
  LlmoPromptEntry,
} from '../types.js';
import { MAX_INPUT_TOKENS } from '../types.js';

export interface PromptComponents {
  systemPrompt: string;
  userPrompt: string;
  estimatedTokens: number;
}

/**
 * Assembles generation prompts from brand brief + intent + template + atoms.
 * Total prompt must stay under MAX_INPUT_TOKENS (2000) for speed.
 */
export interface PromptBuilder {
  build(
    task: GenerationTask,
    atoms: ContentAtom[],
    slots: SlotDefinition[],
    intent: IntentVector,
    brand: BrandProfile,
    llmoPrompts?: LlmoPromptEntry[],
    pageUrl?: string,
    accumulatedSignals?: Signal[],
  ): PromptComponents;
}

const CHARS_PER_TOKEN = 4;

/**
 * Default prompt builder. Constructs system + user prompts for each
 * generation task type, staying within the token budget.
 */
export class DefaultPromptBuilder implements PromptBuilder {
  build(
    task: GenerationTask,
    atoms: ContentAtom[],
    slots: SlotDefinition[],
    intent: IntentVector,
    brand: BrandProfile,
    llmoPrompts: LlmoPromptEntry[] = [],
    pageUrl: string = '',
    accumulatedSignals: Signal[] = [],
  ): PromptComponents {
    const systemPrompt = this.buildSystemPrompt(task, brand);
    const userPrompt = this.buildUserPrompt(task, atoms, slots, intent, llmoPrompts, pageUrl, accumulatedSignals);

    // Estimate total tokens
    const totalChars = systemPrompt.length + userPrompt.length;
    const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN);

    // If over budget, trim atom content
    if (estimatedTokens > MAX_INPUT_TOKENS) {
      const trimmedUser = this.trimToFit(
        userPrompt,
        MAX_INPUT_TOKENS * CHARS_PER_TOKEN - systemPrompt.length,
      );
      return {
        systemPrompt,
        userPrompt: trimmedUser,
        estimatedTokens: MAX_INPUT_TOKENS,
      };
    }

    return { systemPrompt, userPrompt, estimatedTokens };
  }

  private buildSystemPrompt(
    task: GenerationTask,
    brand: BrandProfile,
  ): string {
    const brandBrief = [
      `Voice: ${brand.voice.tone.join(', ')}`,
      `Formality: ${brand.voice.formality}`,
      `Perspective: ${brand.voice.personPerspective} person`,
      brand.voice.characteristicPhrases.length > 0
        ? `Characteristic phrases: ${brand.voice.characteristicPhrases.join('; ')}`
        : '',
    ]
      .filter(Boolean)
      .join('. ');

    const guardrails: string[] = [];
    if (brand.guardrails.forbiddenTerms.length > 0) {
      guardrails.push(
        `FORBIDDEN terms: ${brand.guardrails.forbiddenTerms.join(', ')}`,
      );
    }
    for (const d of brand.guardrails.requiredDisclaimers) {
      guardrails.push(`When ${d.context}: include "${d.text}"`);
    }

    const taskInstruction = TASK_SYSTEM_INSTRUCTIONS[task];

    return [
      taskInstruction,
      '',
      `Brand: ${brandBrief}`,
      guardrails.length > 0 ? `\nConstraints:\n${guardrails.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private buildUserPrompt(
    task: GenerationTask,
    atoms: ContentAtom[],
    slots: SlotDefinition[],
    intent: IntentVector,
    llmoPrompts: LlmoPromptEntry[] = [],
    pageUrl: string = '',
    accumulatedSignals: Signal[] = [],
  ): string {
    const intentDesc = describeIntent(intent);
    const atomSection = formatAtoms(atoms);
    const slotSection = formatSlots(slots);

    switch (task) {
      case 'content_fill': {
        const journeySection = buildJourneySummary(accumulatedSignals);
        const promptSection = formatLlmoPrompts(llmoPrompts);
        const pageContext = pageUrl ? formatPageContext(pageUrl) : '';
        const topicGuidance = buildTopicGuidance(intent);

        return [
          // Lead with the concrete journey — this is the most useful context for the model
          journeySection,
          pageContext,
          promptSection,
          // Then the source content and slots
          atomSection.length > 0 ? `\n## Source Content (from the website)\n${atomSection}` : '',
          `\n## Slots to Personalize\n${slotSection}`,
          // Clear, concise instructions
          `\nRewrite each slot to speak directly to this user's browsing journey.`,
          topicGuidance,
          'Use facts from the source content and journey context. Do NOT invent product names or features not mentioned above.',
          'Make meaningful changes — generic rewording is not useful.',
          'RESPOND WITH ONLY A JSON OBJECT mapping slot names to new content. Example: {"headline": "...", "body": "..."}',
        ].filter(Boolean).join('\n');
      }

      case 'layout_adapt':
        return [
          `## User Intent\n${intentDesc}`,
          `\n## Source Content\n${atomSection}`,
          `\n## Template Slots\n${slotSection}`,
          '\nProduce an HTML block that serves the user intent.',
          'Use inline styles. Maintain visual consistency with the brand.',
        ].join('\n');

      case 'atom_select':
        return [
          `## User Intent\n${intentDesc}`,
          `\n## Available Content\n${atomSection}`,
          `\n## Slots Required\n${slotSection}`,
          '\nSelect the best atoms for each slot.',
          'Respond with JSON: {"slotName": "atomId", ...}',
        ].join('\n');

      case 'compliance_check':
        return [
          `## Generated Content to Review\n${atomSection}`,
          `\n## Check Against\n- Brand guardrails\n- Factual accuracy\n- Tone consistency`,
          '\nRespond with JSON: {"pass": true/false, "issues": ["issue1", ...]}',
        ].join('\n');

      default:
        return `## Content\n${atomSection}\n\n## Slots\n${slotSection}`;
    }
  }

  private trimToFit(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return text.slice(0, maxChars - 20) + '\n\n[Content truncated]';
  }
}

// ---------------------------------------------------------------------------
// Task-specific system instructions
// ---------------------------------------------------------------------------

const TASK_SYSTEM_INSTRUCTIONS: Record<GenerationTask, string> = {
  content_fill:
    'You personalize website content based on a user\'s browsing journey. You receive: their browsing history on this site, the page being personalized, source content, and template slots to fill.\n\nYour job: rewrite each slot so it speaks directly to what this specific user has been exploring. Be concrete — reference the specific products, features, or topics they browsed. Do not be generic.\n\nKeep reasoning brief. The last thing in your response MUST be a JSON object with all slot values.',
  layout_adapt:
    'You are a layout-aware HTML generator. Produce modified HTML blocks that serve the user\'s intent while maintaining visual consistency. Use inline styles only — no external stylesheets.',
  atom_select:
    'You are a content selector. Choose the most relevant content atoms for each template slot based on user intent. Output valid JSON mapping slot names to atom IDs.',
  compliance_check:
    'You are a brand compliance checker. Review generated content against brand guardrails, factual accuracy, and tone consistency. Output valid JSON with pass/fail and any issues.',
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function describeIntent(intent: IntentVector): string {
  // Keep intent description minimal — the journey summary carries the detail now
  if (intent.topics.length === 0) return '';

  const scores = intent.topicScores ?? [];
  const weighted = intent.topics.slice(0, 10).map((t, i) => {
    const pct = Math.round((scores[i] ?? 0.5) * 100);
    return `${t} (${pct}%)`;
  });
  return `User interests (ranked): ${weighted.join(', ')}`;
}

function formatAtoms(atoms: ContentAtom[]): string {
  return atoms
    .map(
      (a) =>
        `[${a.id}] (${a.contentType}) ${a.content.slice(0, 300)}`,
    )
    .join('\n');
}

/** Build dynamic topic guidance from actual user topics. */
function buildTopicGuidance(intent: IntentVector): string {
  if (intent.topics.length === 0) return '';

  // Filter out junk but keep short tokens (e.g. "x5") and dashed product names (e.g. "x-models")
  const cleanTopics = intent.topics.filter((t) =>
    !/html?$/i.test(t) && t.length >= 2 && t.length <= 30
  );
  const topTopics = (cleanTopics.length > 0 ? cleanTopics : intent.topics).slice(0, 10).join(', ');

  // Pick the most specific topic — prefer longer, non-generic words
  const specific = cleanTopics
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)[0] ?? intent.topics[0];

  // Pick a secondary topic for variety (first topic that isn't the specific one)
  const secondary = cleanTopics.find((t) => t !== specific && t.length >= 2) ?? '';

  const secondaryNote = secondary
    ? ` Also reference "${secondary}" where it adds relevant context.`
    : '';

  return `The user has been browsing pages related to: ${topTopics}. ` +
    `Every slot MUST be rewritten to highlight these topics — especially "${specific}".${secondaryNote} ` +
    `Generic content should become specific: reference "${specific}" by name where relevant. ` +
    `If a slot currently has generic text, replace it with content focused on "${specific}".`;
}

// ---------------------------------------------------------------------------
// Browsing journey summary
// ---------------------------------------------------------------------------

/** Build a human-readable summary of the user's browsing journey from accumulated signals. */
function buildJourneySummary(signals: Signal[]): string {
  if (signals.length === 0) return '';

  // Collect page visits with metadata
  interface PageVisit {
    url: string;
    title: string;
    headings: string[];
    breadcrumbs: string[];
    jsonLdNames: string[];
    engagement: number; // accumulated engagement score
    clicks: string[];   // clicked text on this page
  }

  const pages = new Map<string, PageVisit>();
  const pageOrder: string[] = [];

  for (const signal of signals) {
    const pageKey = normalizeUrl(signal.pageUrl);
    if (!pageKey) continue;

    if (signal.type === 'page_visit') {
      if (!pages.has(pageKey)) {
        pageOrder.push(pageKey);
        pages.set(pageKey, {
          url: signal.pageUrl,
          title: String(signal.data.title ?? ''),
          headings: (signal.data.headings as string[] ?? []).slice(0, 3),
          breadcrumbs: signal.data.breadcrumbs as string[] ?? [],
          jsonLdNames: signal.data.jsonLdNames as string[] ?? [],
          engagement: 0,
          clicks: [],
        });
      }
    }

    const page = pages.get(pageKey);
    if (!page) continue;

    if (signal.type === 'scroll_depth') {
      const depth = Number(signal.data.maxDepth ?? 0);
      page.engagement += depth * 2;
    }
    if (signal.type === 'click_target') {
      const text = String(signal.data.text ?? '').trim();
      if (text.length > 2 && text.length < 80 && page.clicks.length < 5) {
        page.clicks.push(text);
      }
      page.engagement += 1;
    }
    if (signal.type === 'viewport_block_visibility') {
      page.engagement += 0.5;
    }
    if (signal.type === 'hover_dwell') {
      page.engagement += 0.3;
    }
  }

  if (pages.size === 0) return '';

  // Build the summary — ordered by visit time, with engagement info
  const lines: string[] = ['## Browsing Journey'];
  lines.push(`The user visited ${pages.size} page${pages.size > 1 ? 's' : ''} on this site:\n`);

  for (const key of pageOrder) {
    const page = pages.get(key)!;
    // Page title or best available name
    const name = page.jsonLdNames[0] ?? page.title ?? page.url;
    const cleanName = name.replace(/\s*[|–—]\s*.*$/, '').trim(); // strip " | Site Name" suffix

    let line = `- **${cleanName}**`;

    // Add breadcrumb context if available
    if (page.breadcrumbs.length > 1) {
      line += ` (${page.breadcrumbs.join(' > ')})`;
    }

    // Add engagement indicator
    if (page.engagement > 4) {
      line += ' — high engagement';
    } else if (page.engagement > 2) {
      line += ' — moderate engagement';
    }

    // Add key headings if not redundant with title
    const uniqueHeadings = page.headings.filter(h =>
      h.toLowerCase() !== cleanName.toLowerCase() && h.length > 3
    );
    if (uniqueHeadings.length > 0) {
      line += `\n  Sections: ${uniqueHeadings.slice(0, 3).join(', ')}`;
    }

    // Add key clicks
    if (page.clicks.length > 0) {
      line += `\n  Clicked: ${page.clicks.slice(0, 3).map(c => `"${c}"`).join(', ')}`;
    }

    lines.push(line);
  }

  return lines.join('\n');
}

function normalizeUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Format page URL context for sparse-atom situations. */
function formatPageContext(pageUrl: string): string {
  try {
    const url = new URL(pageUrl);
    const pathSegments = url.pathname
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => s.replace(/\.html?$/, '').replace(/-/g, ' '))
      .join(' > ');
    const siteName = url.hostname.replace(/^www\./, '');
    const parts = [`\n## Page Context`];
    parts.push(`Site: ${siteName}`);
    if (pathSegments) parts.push(`Page path: ${pathSegments}`);
    parts.push('Use this context to stay on-topic when source atoms are limited.');
    return parts.join('\n');
  } catch {
    return '';
  }
}

function formatLlmoPrompts(prompts: LlmoPromptEntry[]): string {
  if (prompts.length === 0) return '';
  const lines = prompts.slice(0, 10).map((p) => {
    const parts = [`- "${p.prompt.slice(0, 200)}"`];
    if (p.topic) parts.push(`[topic: ${p.topic}]`);
    if (p.category) parts.push(`[${p.category}]`);
    return parts.join(' ');
  });
  return `\n## Questions that led the user to this page (from AI assistants)\n${lines.join('\n')}`;
}

function formatSlots(slots: SlotDefinition[]): string {
  return slots
    .map(
      (s) => {
        let desc = `- ${s.name} (${s.type}): ${s.constraints.required ? 'required' : 'optional'}, ` +
          `${s.constraints.minLength ?? 0}-${s.constraints.maxLength ?? '∞'} chars`;
        if (s.originalContent) {
          const preview = s.originalContent.replace(/\s+/g, ' ').trim().slice(0, 120);
          desc += `\n  Current content: "${preview}"`;
        }
        if (s.type === 'image') {
          desc += `\n  Value must be an image URL from the source atoms.`;
        }
        return desc;
      },
    )
    .join('\n');
}
