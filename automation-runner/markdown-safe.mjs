export function safeInline(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
    .replace(/\bhttps?:\/\/\S+/gi, '(link removed)')
    .replace(/\bwww\.\S+/gi, '(link removed)')
    .replace(/[\\`*_{}\[\]()<>#+!|~]/g, '\\$&')
    .replace(/^-/, '\\-')
    .replace(/^(\d+)\./, '$1\\.');
}
