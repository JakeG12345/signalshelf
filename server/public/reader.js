// Reading view helpers: split a transcript into paragraphs (display only) and find words in it.

/** Keeps the speaker's own paragraphs when there are some; otherwise breaks after a sentence, or by length. */
export function paragraphs(text) {
  const out = [];
  for (const block of String(text || '').split(/\n\s*\n/)) {
    let cur = '';
    for (const word of block.split(/\s+/)) {
      if (!word) continue;
      cur += (cur ? ' ' : '') + word;
      if ((cur.length > 380 && /[.!?…]["'”’)\]]*$/.test(word)) || cur.length > 800) { out.push(cur); cur = ''; }
    }
    if (cur) out.push(cur);
  }
  return out;
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Text is paragraphs joined by newlines, so a phrase never matches across two. Returns a pattern for the phrase; if the phrase isn't there, for any of its words. Null when nothing matches. */
export function matcher(query, text) {
  const q = String(query || '').trim();
  if (q.length < 2) return null;
  const phrase = escapeRe(q).replace(/\s+/g, ' '); // paragraphs() leaves single spaces
  if (new RegExp(phrase, 'i').test(text)) return new RegExp(phrase, 'gi');
  const words = q.split(/\s+/).filter(w => w.length > 2).map(escapeRe);
  const any = words.join('|');
  return words.length > 1 && new RegExp(any, 'i').test(text) ? new RegExp(any, 'gi') : null;
}
