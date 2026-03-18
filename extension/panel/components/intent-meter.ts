// extension/panel/components/intent-meter.ts — Confidence visualization
// CC-3.3.2: Confidence gauge, archetype label, topic keywords, history

import type { IntentVector } from '@glow/core';

const ARCHETYPE_COLORS: Record<string, string> = {
  explore: '#3b82f6',     // blue
  compare: '#f59e0b',     // amber
  dive_deep: '#8b5cf6',   // purple
  seek_action: '#22c55e', // green
  return: '#94a3b8',      // gray
};

const LEVEL_COLORS = {
  none: '#6b7280',
  subtle: '#3b82f6',
  moderate: '#f59e0b',
  full: '#22c55e',
};

/** Render the intent meter into the given container. */
export function renderIntentMeter(
  container: HTMLElement,
  intent: IntentVector,
): void {
  const confidence = Math.round(intent.confidence * 100);
  const color = ARCHETYPE_COLORS[intent.archetype] ?? '#8b5cf6';

  let level: string;
  let levelColor: string;
  if (intent.confidence < 0.3) {
    level = 'none';
    levelColor = LEVEL_COLORS.none;
  } else if (intent.confidence < 0.6) {
    level = 'subtle';
    levelColor = LEVEL_COLORS.subtle;
  } else if (intent.confidence < 0.8) {
    level = 'moderate';
    levelColor = LEVEL_COLORS.moderate;
  } else {
    level = 'full';
    levelColor = LEVEL_COLORS.full;
  }

  // Topics display — sized by importance score
  const topics = intent.topics ?? [];
  const topicScores = intent.topicScores ?? [];
  const topicsHtml = topics.length > 0
    ? topics.map((t, i) => {
        const score = topicScores[i] ?? 0.5;
        // Opacity scales with score (0.4 min → 1.0 max)
        const opacity = (0.4 + 0.6 * score).toFixed(2);
        // Font size scales slightly with score
        const fontSize = Math.round(9 + 3 * score);
        return `<span style="display: inline-block; padding: 1px 6px; margin: 2px; border-radius: 3px; font-size: ${fontSize}px; background: ${color}15; color: ${color}; border: 1px solid ${color}30; opacity: ${opacity};" title="relevance: ${Math.round(score * 100)}%">${escHtml(t)}</span>`;
      }).join('')
    : '<span style="color: var(--glow-muted); font-size: 11px;">No topics detected</span>';

  container.innerHTML = `
    <div class="intent-meter">
      <div class="confidence-bar">
        <div class="confidence-fill" style="width: ${confidence}%; background: ${color};"></div>
      </div>
      <div class="confidence-value" style="color: ${color}">${confidence}%</div>
    </div>

    <dl class="intent-details">
      <dt>Archetype</dt>
      <dd>
        <span class="archetype-badge" style="background: ${color}20; color: ${color}">
          ${intent.archetype.replace('_', ' ')}
        </span>
      </dd>
      <dt>Level</dt>
      <dd style="color: ${levelColor}">${level}</dd>
      <dt>Signals</dt>
      <dd>${intent.signalCount}</dd>
      <dt>Depth</dt>
      <dd>${intent.contentDepth}</dd>
      <dt>Audience</dt>
      <dd>${intent.audienceMode}</dd>
      <dt>Emotion</dt>
      <dd>${intent.emotionalRegister}</dd>
    </dl>

    <div style="margin-top: 8px;">
      <div style="font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--glow-muted); margin-bottom: 4px;">Topics</div>
      <div style="display: flex; flex-wrap: wrap; gap: 0;">${topicsHtml}</div>
    </div>

  `;
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
