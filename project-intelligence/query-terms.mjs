const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'in', 'into',
  'is', 'it', 'its', 'may', 'of', 'on', 'or', 'our', 'should', 'that', 'the',
  'their', 'these', 'this', 'those', 'to', 'was', 'were', 'what', 'when', 'where',
  'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

function stem(term) {
  if (term.length > 5 && term.endsWith('ing')) return term.slice(0, -3);
  if (term.length > 4 && term.endsWith('ed')) return term.slice(0, -2);
  return term;
}

export function queryTerms(value) {
  const raw = String(value || '').toLowerCase().match(/[a-z0-9_$.-]{2,}/g) || [];
  return [...new Set(raw.filter((term) => !STOP_WORDS.has(term)).map(stem).filter((term) => term.length > 1))];
}
