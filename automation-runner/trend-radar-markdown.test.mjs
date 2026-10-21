import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTrendRadarMarkdown } from './trend-radar-markdown.mjs';

const report = {
  report_id: 'radar-123', title: 'Weekly briefing', published_at: '2026-10-19T04:00:00Z',
  executive_snapshot: ['First signal', 'Second signal'],
  developments: [{ headline: 'A launch', why_it_matters: 'Saves time', source_url: 'https://example.com/news' }],
  recommended_actions: ['Monitor adoption', 'Try a pilot'],
};

test('renders the structure, date, bullets, and source links without changing input', () => {
  const before = structuredClone(report);
  assert.equal(formatTrendRadarMarkdown(report), [
    '**Weekly briefing**', '_Trend Radar · 2026-10-19_', '', '**Snapshot**',
    '- First signal', '- Second signal', '', '**Developments**',
    '- **A launch** — Saves time ([source](https://example.com/news))',
    '', '**Monitor**', '- Monitor adoption', '- Try a pilot',
  ].join('\n'));
  assert.deepEqual(report, before);
});

test('maximum bounded report stays within the signed route limit', () => {
  const maximum = {
    ...report, title: 't'.repeat(160), executive_snapshot: ['s'.repeat(280), 's'.repeat(280)],
    developments: Array.from({ length: 3 }, (_, i) => ({
      headline: 'h'.repeat(180), why_it_matters: 'w'.repeat(500), source_url: `https://example.com/${i}?q=${'x'.repeat(2000)}`,
    })), recommended_actions: ['a'.repeat(280), 'a'.repeat(280)],
  };
  assert.ok(formatTrendRadarMarkdown(maximum).length <= 10000);
});

test('clips only why_it_matters when needed and leaves the payload unchanged', () => {
  const large = { ...report, developments: [{ ...report.developments[0], why_it_matters: 'w'.repeat(12000) }] };
  const markdown = formatTrendRadarMarkdown(large);
  assert.equal(markdown.length, 10000);
  assert.ok(markdown.includes('… ([source](https://example.com/news))'));
  assert.ok(markdown.endsWith('- Try a pilot'));
  assert.equal(large.developments[0].why_it_matters.length, 12000);
});

test('asserts when non-clippable fields exceed the route limit', () => {
  assert.throws(() => formatTrendRadarMarkdown({ ...report, title: 't'.repeat(11000) }), /exceeds 10000/);
});


test('model fields cannot inject links while evidence links remain', () => {
  const injection = '[source](https://attacker.example)';
  const markdown = formatTrendRadarMarkdown({
    ...report, title: injection, executive_snapshot: [injection], recommended_actions: [injection],
    developments: [{ ...report.developments[0], headline: injection, why_it_matters: injection }],
  });
  assert.ok(!markdown.includes('attacker.example'));
  assert.ok(markdown.includes('\\[source\\]'));
  assert.ok(markdown.includes('([source](https://example.com/news))'));
});
