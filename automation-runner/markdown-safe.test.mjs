import assert from 'node:assert/strict';
import test from 'node:test';
import { safeInline } from './markdown-safe.mjs';

test('removes injected markdown links and bare URLs', () => {
  const text = safeInline('[source](https://attacker.example) https://evil.example www.evil.example');
  assert.ok(!text.includes('[source]('));
  assert.ok(!text.includes('attacker.example'));
  assert.ok(!text.includes('evil.example'));
  assert.ok(text.includes('\\(link removed\\)'));
});

test('escapes Markdown metacharacters and leading list markers', () => {
  for (const character of '\\`*_{}[]()<>#+!|~') assert.equal(safeInline(character), `\\${character}`);
  assert.equal(safeInline('- item'), '\\- item');
  assert.equal(safeInline('12. item'), '12\\. item');
});

test('collapses whitespace and returns a string', () => {
  assert.equal(safeInline('  hello\n\t world  '), 'hello world');
  assert.equal(safeInline(42), '42');
});
