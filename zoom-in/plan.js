// Pure edit-planning logic: words with timings in, captions / camera moves / important text out.

export const fmtTime = t => {
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

const endsSentence = w => /[.!?]["')\]]?$/.test(w);
const endsClause = w => /[,;:]["')\]]?$/.test(w);

// Whisper describes sounds as [Music] or (applause), sometimes across several words.
export function cleanWords(words) {
  const out = [];
  let closing = null;
  for (const w of words) {
    const text = w.text.trim();
    if (closing) { if (text.includes(closing)) closing = null; continue; }
    if (/^[[(♪*]/.test(text)) {
      const close = { '[': ']', '(': ')', '♪': '♪', '*': '*' }[text[0]];
      if (!text.slice(1).includes(close)) closing = close;
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const prev = out[out.length - 1];
    // Large numbers arrive in pieces: "2" then ",224".
    if (prev && /\d$/.test(prev.text) && /^[.,]\d/.test(text)) {
      prev.text += text;
      prev.end = Math.max(prev.end, w.end);
      continue;
    }
    const start = Math.max(w.start, prev ? prev.start : 0);
    // The model gives some words zero length; keep them long enough to be highlighted.
    out.push({ text, start, end: Math.max(w.end, start + 0.08) });
  }
  return out;
}

export function buildCaptions(words, maxWords = 6) {
  const groups = [];
  let cur = [];
  const flush = () => { if (cur.length) groups.push(cur); cur = []; };
  words.forEach((w, i) => {
    cur.push(w);
    const next = words[i + 1];
    // Let one extra word in rather than leave a sentence's last word alone.
    if (next && cur.length === maxWords && endsSentence(next.text) && next.start - w.end <= 0.6) return;
    const chars = cur.reduce((n, x) => n + x.text.length + 1, 0);
    if (!next || endsSentence(w.text) || next.start - w.end > 0.6 || cur.length >= maxWords ||
        chars > 34 || (endsClause(w.text) && cur.length >= 3)) flush();
  });
  return groups.map((g, i) => {
    const next = groups[i + 1];
    const end = g[g.length - 1].end + 0.35;
    return { start: g[0].start, end: next ? Math.min(end, next[0].start) : end, words: g };
  });
}

// Replace a caption's text. Timings survive when the word count does; otherwise they are spread by length.
export function setCaptionText(cap, text) {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length === cap.words.length) {
    cap.words = cap.words.map((w, i) => ({ ...w, text: parts[i] }));
    return;
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  let t = cap.start;
  cap.words = parts.map(p => {
    const d = (cap.end - cap.start) * p.length / total;
    const w = { text: p, start: t, end: t + d };
    t += d;
    return w;
  });
}

// Shots cover the whole video. They change at sentence ends where possible.
export function buildShots(words, duration, min = 4, max = 9) {
  const cuts = [];
  words.forEach((w, i) => {
    const next = words[i + 1];
    if (next && (endsSentence(w.text) || next.start - w.end > 0.6)) cuts.push(next.start);
  });
  const bounds = [0];
  let c = 0;
  while (duration - bounds[bounds.length - 1] > max) {
    const from = bounds[bounds.length - 1];
    while (c < cuts.length && cuts[c] < from + min) c++;
    bounds.push(c < cuts.length && cuts[c] <= from + max ? cuts[c] : from + (min + max) / 2);
  }
  bounds.push(duration);
  return bounds.slice(1).map((end, i) => ({ start: bounds[i], end }));
}

// Camera moves the user can pick for each shot, and the automatic patterns.
export const MOVES = { in: 'Zoom in', out: 'Zoom out', left: 'Pan left', right: 'Pan right', still: 'No movement' };
export const PATTERNS = {
  both: ['in', 'right', 'out', 'in', 'left', 'out'],
  zoom: ['in', 'out'],
  pan: ['right', 'left'],
};
export const applyPattern = (shots, name) =>
  shots.forEach((s, i) => { s.move = PATTERNS[name][i % PATTERNS[name].length]; });

// Work out where each shot starts and ends: k is extra zoom, x is pan (-1 left, 1 right).
// A shot carries on from the one before it, unless its own move would then not be visible.
export function planCamera(shots, strength) {
  let prev = { k: 0, x: 0 };
  for (const s of shots) {
    const k = s.strength ?? strength, zoomed = prev.k > 0.02;
    if (s.move === 'in') { s.from = zoomed ? { k: 0, x: 0 } : prev; s.to = { k, x: 0 }; }
    else if (s.move === 'out') { s.from = zoomed ? prev : { k, x: 0 }; s.to = { k: 0, x: 0 }; }
    else if (s.move === 'left') { s.from = zoomed && prev.x > -0.5 ? prev : { k, x: 1 }; s.to = { k, x: -1 }; }
    else if (s.move === 'right') { s.from = zoomed && prev.x < 0.5 ? prev : { k, x: -1 }; s.to = { k, x: 1 }; }
    else { s.from = s.to = { k: 0, x: 0 }; }
    prev = s.to;
  }
}

const indexAt = (list, t) => {
  let lo = 0, hi = list.length - 1, r = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (list[m].start <= t) { r = m; lo = m + 1; } else hi = m - 1;
  }
  return r;
};

export const itemAt = (list, t) => {
  const item = list[indexAt(list, t)];
  return item && t < item.end ? item : null;
};

export function cameraAt(shots, t) {
  const s = shots[Math.max(0, indexAt(shots, t))];
  if (!s) return { scale: 1, x: 0 };
  const p = Math.min(1, Math.max(0, (t - s.start) / Math.max(0.01, s.end - s.start)));
  const e = p * p * (3 - 2 * p);
  return { scale: 1 + s.from.k + (s.to.k - s.from.k) * e, x: s.from.x + (s.to.x - s.from.x) * e };
}

// "1:05.5", "65.5" or "1:02:03" to seconds; null when it is not a time.
export function parseTime(text) {
  const parts = text.trim().split(':');
  if (parts.length > 3 || !parts.every(p => /^\d+(\.\d*)?$/.test(p))) return null;
  return parts.reduce((total, p) => total * 60 + +p, 0);
}
export const fmtExact = t => {
  const tenths = Math.round(t * 10);
  return `${fmtTime(Math.floor(tenths / 10))}.${tenths % 10}`;
};

// Move a caption in time, keeping its words spread the same way.
export function setCaptionTime(cap, start, end) {
  const k = (end - start) / (cap.end - cap.start), from = cap.start;
  for (const w of cap.words) { w.start = start + (w.start - from) * k; w.end = start + (w.end - from) * k; }
  cap.start = start;
  cap.end = end;
}

const STOP = new Set(`a about above across after against almost along among below between near toward towards without after again all also always am an and any are aren't around as at back be because been before being
but by can can't come could did didn't do does doesn't doing don't down each else even ever every few for from get gets getting go goes going
gonna good got had has have he he's her here here's him his how i i'd i'll i'm i've if in into is isn't it it's its just kind know
let let's like little look lot make makes many may maybe me mean might more most much must my need never new no not now of off oh ok okay on
one only or other our out over put really right said same say says see she should so some something still such take than that that's the their
them then there there's these they they're thing things think this those through time to today too two under until up us use used very want wants was
wasn't way we we'll we're we've well went were what what's when where which while who why will with won't would yeah yes you you'll you're you've your
video thank thanks welcome hello hi hey guys`.split(/\s+/));
const EMPHASIS = new Set(`secret mistake warning danger dangerous free money million billion trillion thousand hundred percent best worst first biggest
largest fastest greatest never nobody impossible important critical truth proven shocking incredible death war discovered destroyed record problem
solution success failure rich poor forever suddenly finally`.split(/\s+/));
const bare = w => w.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}$€£]+|[^\p{L}\p{N}%]+$/gu, '');
const isNumber = w => /\d/.test(w);

// Pick at most one short phrase per `spacing` seconds, preferring numbers, strong words and the video's own topics.
export function buildImportant(words, spacing = 9, hold = 2.4) {
  const freq = new Map();
  for (const w of words) { const b = bare(w.text); if (!STOP.has(b)) freq.set(b, (freq.get(b) || 0) + 1); }
  const candidates = [];
  let sentence = 0;
  words.forEach((w, i) => {
    const b = bare(w.text);
    let score = 0;
    if (isNumber(b)) score = b.length > 1 ? 6 : 3;
    else if (EMPHASIS.has(b)) score = 5;
    else if (!STOP.has(b) && b.length > 4) {
      score = 1 + Math.min(b.length, 10) / 10 + Math.min(freq.get(b) - 1, 4) / 2;
      if (/^\p{Lu}/u.test(w.text) && i > sentence) score += 1.5;
    }
    if (score > 2) {
      // Grow to at most three words, staying inside the clause and ending on a meaningful word.
      let from = i, to = i;
      while (to - from < 2 && words[to + 1] && !endsSentence(words[to].text) && !endsClause(words[to].text) &&
             !STOP.has(bare(words[to + 1].text)) && words[to + 1].start - words[to].end < 0.5) to++;
      while (!isNumber(b) && to - from < 2 && from > sentence && !endsClause(words[from - 1].text) && !STOP.has(bare(words[from - 1].text))) from--;
      const text = words.slice(from, to + 1).map(x => x.text).join(' ').replace(/^[^\p{L}\p{N}$€£]+|[^\p{L}\p{N}%]+$/gu, '');
      candidates.push({ score: score + (to - from) * 0.3, start: words[from].start, end: words[to].end, text });
    }
    if (endsSentence(w.text)) sentence = i + 1;
  });
  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const picked = [];
  for (const c of candidates)
    if (picked.every(p => Math.abs(p.start - c.start) >= spacing && p.text.toLowerCase() !== c.text.toLowerCase())) picked.push(c);
  return picked.sort((a, b) => a.start - b.start)
    .map(p => ({ start: p.start, end: Math.max(p.start + hold, p.end + 0.6), text: p.text }));
}

// Cut 16 kHz audio into pieces under 30 s (the model's limit) at the quietest moment, so no word is split.
export function splitAudio(audio, rate = 16000) {
  const pieces = [], win = Math.round(rate * 0.1);
  let from = 0;
  while (audio.length - from > 29 * rate) {
    let best = Infinity, cut = from + 29 * rate;
    for (let p = from + 20 * rate; p + win <= from + 29 * rate; p += win) {
      let e = 0;
      for (let i = p; i < p + win; i++) e += audio[i] * audio[i];
      if (e < best) { best = e; cut = p + (win >> 1); }
    }
    pieces.push([from, cut]);
    from = cut;
  }
  if (audio.length > from) pieces.push([from, audio.length]);
  return pieces;
}
