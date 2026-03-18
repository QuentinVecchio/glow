// extension/panel/components/generation-report.ts — Generation report viewer
// Shows what the AI understood, what it tried, and what it produced

import type { GenerationReport } from '../../background/messages.js';

export function renderGenerationReport(
  container: HTMLElement,
  report: GenerationReport,
): void {
  const conf = Math.round(report.intent.confidence * 100);
  const topicsHtml = report.intent.topics.length > 0
    ? report.intent.topics.slice(0, 15).map((t) =>
        `<span class="gr-topic">${esc(t)}</span>`
      ).join('')
    : '<span class="gr-muted">none detected</span>';

  // Separate non-content skips (header/footer/nav) from meaningful results
  const nonContentSkipped = report.templateResults.filter((r) => r.status === 'skipped' && r.reason === 'non-content selector');
  const meaningfulResults = report.templateResults.filter((r) => !(r.status === 'skipped' && r.reason === 'non-content selector'));
  const generated = meaningfulResults.filter((r) => r.status === 'generated');
  const skipped = meaningfulResults.filter((r) => r.status === 'skipped');
  const failed = meaningfulResults.filter((r) => r.status === 'failed');
  const generatedCount = report.blocksGenerated > 0 ? report.blocksGenerated : generated.length;

  // Build the plain-English summary
  const summary = buildSummary(report, generatedCount, generated, skipped, failed);

  let html = `
    <div class="gr-header">
      <span class="gr-badge gr-badge-${report.source}">${report.source}</span>
      <span class="gr-time">${new Date(report.timestamp).toLocaleTimeString()}</span>
      <span class="gr-duration">${report.totalTimeMs}ms</span>
    </div>

    <div class="gr-summary">${summary}</div>

    <div class="gr-section">
      <div class="gr-section-title" data-gr-toggle>What the AI understood</div>
      <div style="display:none;">
        <div class="gr-grid">
          <span class="gr-label">Archetype</span><span class="gr-val">${esc(report.intent.archetype)}</span>
          <span class="gr-label">Confidence</span><span class="gr-val">${conf}%</span>
          <span class="gr-label">Signals</span><span class="gr-val">${report.intent.signalCount}</span>
          <span class="gr-label">Depth</span><span class="gr-val">${esc(report.intent.contentDepth)}</span>
          <span class="gr-label">Audience</span><span class="gr-val">${esc(report.intent.audienceMode)}</span>
          <span class="gr-label">Emotion</span><span class="gr-val">${esc(report.intent.emotionalRegister)}</span>
        </div>
        <div style="margin-top: 6px;">
          <span class="gr-label">Topics</span>
          <div class="gr-topics">${topicsHtml}</div>
        </div>
      </div>
    </div>

    <div class="gr-section">
      <div class="gr-section-title" data-gr-toggle>Content available</div>
      <div style="display:none;">
        <div class="gr-grid">
          <span class="gr-label">Atoms (this page)</span><span class="gr-val">${report.content.currentPageAtoms}</span>
          <span class="gr-label">Atoms (all pages)</span><span class="gr-val gr-muted">${report.content.totalAtoms}</span>
          <span class="gr-label">Templates (this page)</span><span class="gr-val">${report.content.currentPageTemplates}</span>
        </div>
      </div>
    </div>

    <div class="gr-section">
      <div class="gr-section-title">
        Generation results
        <span class="gr-counts">
          <span class="gr-count-ok">${generatedCount} generated</span>
          ${skipped.length > 0 ? `<span class="gr-count-skip">${skipped.length} skipped</span>` : ''}
          ${failed.length > 0 ? `<span class="gr-count-fail">${failed.length} failed</span>` : ''}
        </span>
      </div>
  `;

  if (meaningfulResults.length === 0 && generatedCount === 0) {
    html += `<div class="gr-muted" style="padding: 8px 0;">No templates were available for generation on this page.</div>`;
  }

  if (nonContentSkipped.length > 0) {
    html += `<div class="gr-muted" style="padding: 4px 0; font-size: 11px;">${nonContentSkipped.length} header/footer/nav template${nonContentSkipped.length > 1 ? 's' : ''} excluded</div>`;
  }

  // Render each meaningful template result
  for (const tr of meaningfulResults) {
    const statusClass = tr.status === 'generated' ? 'gr-ok' : tr.status === 'skipped' ? 'gr-skip' : 'gr-fail';
    const statusIcon = tr.status === 'generated' ? '&#10003;' : tr.status === 'skipped' ? '&#8212;' : '&#10007;';

    html += `
      <div class="gr-tmpl ${statusClass}">
        <div class="gr-tmpl-header" data-gr-toggle>
          <span class="gr-status-icon">${statusIcon}</span>
          <span class="gr-tmpl-pos">${esc(tr.position || '?')}</span>
          <span class="gr-tmpl-id">${esc(tr.templateId.slice(0, 40))}</span>
          ${tr.generationTimeMs ? `<span class="gr-tmpl-time">${tr.generationTimeMs}ms</span>` : ''}
        </div>
        <div class="gr-tmpl-body" style="display:none;">
          <div class="gr-detail-row"><span class="gr-label">Selector</span><code class="gr-code">${esc(tr.selector)}</code></div>
          <div class="gr-detail-row"><span class="gr-label">Slots</span><span>${tr.slotCount}</span></div>
          ${tr.model ? `<div class="gr-detail-row"><span class="gr-label">Model</span><span>${esc(tr.model)}</span></div>` : ''}
          ${tr.reason ? `<div class="gr-detail-row"><span class="gr-label">Why</span><span class="gr-reason">${esc(tr.reason)}</span></div>` : ''}
    `;

    // Show what the AI was asked (prompt)
    if (tr.prompt) {
      html += `
        <div class="gr-prompt-section">
          <div class="gr-prompt-title" data-gr-toggle>What was sent to the LLM</div>
          <div class="gr-prompt-body" style="display:none;">
            <div class="gr-prompt-label">System prompt <span class="gr-muted">(${tr.prompt.estimatedTokens} est. tokens)</span></div>
            <pre class="gr-prompt-text">${esc(tr.prompt.system)}</pre>
            <div class="gr-prompt-label">User prompt</div>
            <pre class="gr-prompt-text">${esc(tr.prompt.user)}</pre>
          </div>
        </div>
      `;
    }

    // Show what the AI responded
    if (tr.response) {
      html += `
        <div class="gr-prompt-section">
          <div class="gr-prompt-title" data-gr-toggle>Raw LLM response</div>
          <pre class="gr-prompt-text" style="display:none;">${esc(tr.response)}</pre>
        </div>
      `;
    }

    // Show generated slot values (before → after)
    if (tr.slotValues && Object.keys(tr.slotValues).length > 0) {
      html += `<div class="gr-slots-title">Generated content</div>`;
      for (const [name, value] of Object.entries(tr.slotValues)) {
        const preview = value.length > 300 ? value.slice(0, 297) + '...' : value;
        html += `
          <div class="gr-slot">
            <span class="gr-slot-name">${esc(name)}</span>
            <span class="gr-slot-value">${esc(preview)}</span>
          </div>`;
      }
    }

    html += `</div></div>`;
  }

  html += `</div>`;

  container.innerHTML = html;

  // Bind toggles
  container.querySelectorAll('[data-gr-toggle]').forEach((header) => {
    header.addEventListener('click', () => {
      const body = header.nextElementSibling as HTMLElement | null;
      if (body) body.style.display = body.style.display === 'none' ? 'block' : 'none';
    });
  });
}

function buildSummary(
  report: GenerationReport,
  generatedCount: number,
  generated: GenerationReport['templateResults'],
  skipped: GenerationReport['templateResults'],
  failed: GenerationReport['templateResults'],
): string {
  const conf = Math.round(report.intent.confidence * 100);
  const lines: string[] = [];

  // 1. What triggered this
  const source = report.source === 'chatgpt' ? 'a ChatGPT conversation' : 'browsing signals';
  lines.push(`Triggered by <strong>${esc(source)}</strong> with <strong>${report.intent.signalCount}</strong> signal${report.intent.signalCount !== 1 ? 's' : ''}.`);

  // 2. What the AI understood about the user
  const arch = report.intent.archetype;
  const topics = report.intent.topics;
  if (arch && arch !== 'unknown') {
    let understood = `Identified user as <strong>${esc(arch)}</strong> (${conf}% confidence)`;
    if (topics.length > 0) {
      const topicList = topics.slice(0, 5).map((t) => `"${esc(t)}"`).join(', ');
      understood += `, interested in ${topicList}`;
    }
    understood += '.';
    lines.push(understood);
  } else {
    lines.push(`Could not determine a clear user archetype (${conf}% confidence).`);
  }

  // 3. What content was available
  const atoms = report.content.currentPageAtoms;
  const templates = report.content.currentPageTemplates;
  if (atoms === 0 && templates === 0) {
    lines.push('No content atoms or templates were available for this page.');
  } else {
    lines.push(`Found <strong>${atoms}</strong> content atom${atoms !== 1 ? 's' : ''} and <strong>${templates}</strong> template${templates !== 1 ? 's' : ''} on this page.`);
  }

  // 4. What the AI did
  if (generatedCount > 0) {
    const positions = generated
      .map((g) => g.position)
      .filter((p) => p && p !== '?');
    const uniquePositions = [...new Set(positions)];
    let genLine = `Generated <strong>${generatedCount}</strong> block${generatedCount !== 1 ? 's' : ''}`;
    if (uniquePositions.length > 0) {
      genLine += ` targeting <strong>${uniquePositions.map(esc).join(', ')}</strong>`;
    }
    const models = [...new Set(generated.map((g) => g.model).filter(Boolean))];
    if (models.length > 0) {
      genLine += ` using ${models.map((m) => esc(m!)).join(', ')}`;
    }
    genLine += ` in <strong>${report.totalTimeMs}ms</strong>.`;
    lines.push(genLine);
  } else {
    lines.push('No blocks were generated.');
  }

  // 5. Issues (skipped/failed)
  if (skipped.length > 0 || failed.length > 0) {
    const issues: string[] = [];
    if (skipped.length > 0) {
      const reasons = skipped.map((s) => s.reason).filter(Boolean);
      const uniqueReasons = [...new Set(reasons)].slice(0, 3);
      issues.push(`${skipped.length} skipped` + (uniqueReasons.length > 0 ? ` (${uniqueReasons.map(esc).join('; ')})` : ''));
    }
    if (failed.length > 0) {
      issues.push(`${failed.length} failed`);
    }
    lines.push(`Issues: ${issues.join(', ')}.`);
  }

  return lines.map((l) => `<p class="gr-summary-line">${l}</p>`).join('');
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
