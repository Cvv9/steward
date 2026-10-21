import assert from 'node:assert/strict';
import { safeInline } from './markdown-safe.mjs';

export function formatTrendRadarMarkdown(report) {
  const reasons = report.developments.map(development => safeInline(development.why_it_matters));
  const render = () => [
    `**${safeInline(report.title)}**`,
    `_Trend Radar · ${report.published_at.slice(0, 10)}_`,
    '',
    '**Snapshot**',
    ...report.executive_snapshot.map(text => `- ${safeInline(text)}`),
    '',
    '**Developments**',
    ...report.developments.map((development, index) =>
      `- **${safeInline(development.headline)}** — ${reasons[index]} ([source](${development.source_url}))`),
    '',
    '**Monitor**',
    ...report.recommended_actions.map(text => `- ${safeInline(text)}`),
  ].join('\n');
  let markdown = render();
  // Preserve headlines, links, and section structure if the bounded payload grows.
  while (markdown.length > 10000 && reasons.some(reason => reason.length > 1)) {
    const index = reasons.reduce((longest, reason, i) => reason.length > reasons[longest].length ? i : longest, 0);
    const length = Math.max(1, reasons[index].length - (markdown.length - 10000));
    reasons[index] = `${reasons[index].slice(0, length - 1)}…`;
    markdown = render();
  }
  assert.ok(markdown.length <= 10000, 'Trend Radar markdown exceeds 10000 characters');
  return markdown;
}
