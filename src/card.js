import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { esc, wrap } from './text.js';
import { HttpError } from './util.js';

// Data cards for LinkedIn: white background, black text, Elev8 yellow as the accent. Official logo, Inter as the only font.
// Drawn as SVG and rasterised with sharp, the same way the photo slides are, so no extra dependency is needed.

const W = 1080;
const PAD = 80;
const FONT = "Inter, 'DejaVu Sans', sans-serif";
const INK = '#000000';
const YELLOW = '#F6BB12';
const GREY = '#555555';
const TRACK = '#F1F1F1';
const LOGO = new URL('../assets/brand/elev8-logo.svg', import.meta.url);

/** portrait = 4:5 (default), square = 1:1 */
export const CARD_FORMATS = { portrait: { height: 1350, scale: 1 }, square: { height: 1080, scale: 0.8 } };
export const CARD_TYPES = ['bars', 'stat', 'question', 'compare', 'chat', 'steps'];

const text = (x, y, str, { fs, weight = 500, fill = INK, anchor = 'start' }) =>
  `<text x="${Math.round(x)}" y="${Math.round(y)}" font-family="${FONT}" font-size="${Math.round(fs)}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(str)}</text>`;

/** Several lines of text. Returns the svg and the y of the line after the last one. */
function lines(list, x, y, { fs, weight, fill, lineHeight = 1.14, anchor }) {
  let svg = '';
  list.forEach((l, i) => {
    svg += text(x, y + i * fs * lineHeight, l, { fs, weight, fill, anchor });
  });
  return { svg, next: y + list.length * fs * lineHeight };
}

const trimDot = (s) => String(s).replace(/\.$/, '');

export function validateCard(card) {
  if (!card || typeof card !== 'object') throw new HttpError(400, 'card is required');
  if (!CARD_TYPES.includes(card.type)) throw new HttpError(400, `card.type must be one of ${CARD_TYPES.join(', ')}`);
  const str = (v, name, max, required = false) => {
    if (v == null || v === '') {
      if (required) throw new HttpError(400, `card.${name} is required`);
      return;
    }
    if (typeof v !== 'string') throw new HttpError(400, `card.${name} must be text`);
    if (v.length > max) throw new HttpError(400, `card.${name} must be ${max} characters or less`);
  };
  str(card.title, 'title', 70, !['question', 'chat'].includes(card.type));
  str(card.tag, 'tag', 40);
  str(card.sub, 'sub', 120);
  str(card.footer, 'footer', 140);
  if (card.type === 'bars') {
    if (!Array.isArray(card.rows) || card.rows.length < 1 || card.rows.length > 5) throw new HttpError(400, 'bars needs 1 to 5 rows');
    for (const r of card.rows) {
      str(r.label, 'rows.label', 40, true);
      str(r.value, 'rows.value', 16, true);
      str(r.note, 'rows.note', 70);
      if (!Number.isFinite(Number(r.pct)) || Number(r.pct) < 0) throw new HttpError(400, 'rows.pct must be a number of 0 or more');
    }
  }
  if (card.type === 'stat') {
    str(card.value, 'value', 14, true);
    str(card.caption, 'caption', 90, true);
    if (card.points && (!Array.isArray(card.points) || card.points.length > 3)) throw new HttpError(400, 'stat points: at most 3');
  }
  if (card.type === 'question') {
    str(card.question, 'question', 140, true);
    if (!Array.isArray(card.points) || card.points.length < 1 || card.points.length > 4) throw new HttpError(400, 'question needs 1 to 4 points');
    card.points.forEach((p) => str(p, 'points', 90, true));
  }
  if (card.type === 'chat') {
    if (!Array.isArray(card.messages) || card.messages.length < 1 || card.messages.length > 4) throw new HttpError(400, 'chat needs 1 to 4 messages');
    for (const m of card.messages) {
      if (!m || !['guest', 'host'].includes(m.who)) throw new HttpError(400, 'chat message.who must be guest or host');
      str(m.name, 'messages.name', 24, true);
      if (!(m.name.endsWith('*') || (m.who === 'host' && ['Eva', 'Elev8 AI'].includes(m.name)))) throw new HttpError(400, 'chat names must be invented and marked with a * at the end');
      str(m.text, 'messages.text', 230, true);
    }
  }
  if (card.type === 'steps') {
    if (!Array.isArray(card.steps) || card.steps.length < 1 || card.steps.length > 4) throw new HttpError(400, 'steps needs 1 to 4 steps');
    for (const st of card.steps) {
      str(st.title, 'steps.title', 36, true);
      str(st.text, 'steps.text', 110);
    }
  }
  if (card.type === 'compare') {
    for (const side of ['before', 'after']) {
      const s = card[side];
      if (!s) throw new HttpError(400, `compare needs ${side}`);
      str(s.value, `${side}.value`, 12, true);
      str(s.label, `${side}.label`, 40, true);
    }
    str(card.delta, 'delta', 30);
    str(card.caption, 'caption', 90);
  }
}

function tagPill(tag, y, s) {
  const fs = 26 * s;
  const w = Math.round(tag.length * fs * 0.56 + 48 * s);
  const h = Math.round(52 * s);
  return {
    svg: `<rect x="${PAD}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${YELLOW}"/>` + text(PAD + 24 * s, y + h * 0.68, tag, { fs, weight: 600 }),
    next: y + h
  };
}

function barsBody(card, y0, y1, s) {
  const n = card.rows.length;
  const rowH = Math.min(Math.round(200 * s), Math.floor((y1 - y0) / n));
  const trackW = W - PAD * 2;
  const max = Number(card.scaleMax) || Math.max(...card.rows.map((r) => Number(r.pct))) * 1.15 || 1;
  let svg = '';
  card.rows.forEach((r, i) => {
    const top = y0 + i * rowH;
    const th = Math.round(40 * s);
    svg += text(PAD, top + 30 * s, r.label, { fs: 32 * s, weight: 600 });
    svg += text(W - PAD, top + 36 * s, r.value, { fs: 44 * s, weight: 800, anchor: 'end' });
    const ty = Math.round(top + 52 * s);
    svg += `<rect x="${PAD}" y="${ty}" width="${trackW}" height="${th}" rx="10" fill="${TRACK}"/>`;
    const w = Math.max(20, Math.round((Number(r.pct) / max) * trackW));
    svg += `<rect x="${PAD}" y="${ty}" width="${Math.min(w, trackW)}" height="${th}" rx="10" fill="${r.highlight ? YELLOW : INK}"/>`;
    if (r.note) svg += text(PAD, ty + th + 32 * s, r.note, { fs: 24 * s, weight: 500, fill: GREY });
  });
  return svg;
}

function statBody(card, y0, y1, s) {
  const fs = Math.min(250 * s, Math.floor((W - PAD * 2) / (String(card.value).length * 0.62)));
  let svg = text(PAD, y0 + fs * 0.82, card.value, { fs, weight: 800 });
  let y = y0 + fs * 0.82 + fs * 0.2 + 64 * s;
  const cap = lines(wrap(card.caption, 44 * s, W - PAD * 2), PAD, y, { fs: 44 * s, weight: 700 });
  svg += cap.svg;
  y = cap.next + 24 * s;
  for (const p of card.points || []) {
    svg += `<rect x="${PAD}" y="${Math.round(y - 22 * s)}" width="${Math.round(20 * s)}" height="${Math.round(20 * s)}" rx="4" fill="${YELLOW}"/>`;
    svg += text(PAD + 38 * s, y, p, { fs: 32 * s, weight: 500 });
    y += 52 * s;
  }
  return svg;
}

function questionBody(card, y0, y1, s) {
  const q = lines(wrap(`„${trimDot(card.question)}“`, 72 * s, W - PAD * 2), PAD, y0 + 72 * s * 0.9, { fs: 72 * s, weight: 800, lineHeight: 1.12 });
  let svg = q.svg;
  let y = q.next + 44 * s;
  svg += `<rect x="${PAD}" y="${Math.round(y)}" width="${W - PAD * 2}" height="3" fill="${INK}"/>`;
  y += 72 * s;
  svg += text(PAD, y, 'Kurz beantwortet', { fs: 28 * s, weight: 700, fill: GREY });
  y += 58 * s;
  for (const p of card.points) {
    const wrapped = wrap(p, 38 * s, W - PAD * 2 - 44 * s);
    svg += `<rect x="${PAD}" y="${Math.round(y - 24 * s)}" width="${Math.round(22 * s)}" height="${Math.round(22 * s)}" rx="4" fill="${YELLOW}"/>`;
    const l = lines(wrapped, PAD + 44 * s, y, { fs: 38 * s, weight: 500, lineHeight: 1.2 });
    svg += l.svg;
    y = l.next + 30 * s;
  }
  return svg;
}

function compareBody(card, y0, y1, s) {
  const colW = 420;
  const xL = PAD;
  const xR = W - PAD - colW;
  const bigFs = (v) => Math.min(150 * s, Math.floor((colW - 56) / (String(v).length * 0.62)));
  const boxH = Math.round(360 * s);
  let svg = '';
  svg += `<rect x="${xL}" y="${y0}" width="${colW}" height="${boxH}" rx="20" fill="${TRACK}"/>`;
  svg += `<rect x="${xR}" y="${y0}" width="${colW}" height="${boxH}" rx="20" fill="${YELLOW}"/>`;
  for (const [x, side, title] of [[xL, card.before, 'Vorher'], [xR, card.after, 'Nachher']]) {
    svg += text(x + 28, y0 + 52 * s, title, { fs: 28 * s, weight: 700, fill: x === xL ? GREY : INK });
    const fs = bigFs(side.value);
    svg += text(x + 28, y0 + 52 * s + fs * 1.05 + 14 * s, side.value, { fs, weight: 800 });
    const l = lines(wrap(side.label, 28 * s, colW - 56), x + 28, y0 + boxH - 58 * s, { fs: 28 * s, weight: 500, lineHeight: 1.15 });
    svg += l.svg;
  }
  svg += text(W / 2, y0 + boxH / 2 + 14 * s, '→', { fs: 56 * s, weight: 700, anchor: 'middle' });
  let y = y0 + boxH + 90 * s;
  if (card.delta) {
    svg += text(PAD, y, card.delta, { fs: 84 * s, weight: 800 });
    y += 64 * s;
  }
  if (card.caption) svg += lines(wrap(card.caption, 38 * s, W - PAD * 2), PAD, y, { fs: 38 * s, weight: 600 }).svg;
  return svg;
}

function chatBody(card, y0, y1, s) {
  const fs = 36 * s;
  const maxW = 800;
  let svg = '';
  let y = y0;
  for (const m of card.messages) {
    const left = m.who !== 'host';
    const x = left ? PAD : W - PAD - maxW;
    svg += text(x + 10, y + 22 * s, m.name, { fs: 26 * s, weight: 700, fill: GREY });
    y += 40 * s;
    const wrapped = wrap(m.text, fs, maxW - 56);
    const body = lines(wrapped, x + 28, y + 28 * s + fs * 0.8, { fs, weight: 500, lineHeight: 1.25 });
    const h = body.next - y + 20 * s;
    svg += `<rect x="${x}" y="${Math.round(y)}" width="${maxW}" height="${Math.round(h)}" rx="28" fill="${left ? TRACK : YELLOW}"/>` + body.svg;
    y += h + 30 * s;
  }
  return svg;
}

function stepsBody(card, y0, y1, s) {
  const n = card.steps.length;
  const rowH = Math.min(Math.round(230 * s), Math.floor((y1 - y0) / n));
  const r = Math.round(34 * s);
  let svg = '';
  if (n > 1) svg += `<rect x="${PAD + r - 2}" y="${Math.round(y0 + r)}" width="4" height="${Math.round((n - 1) * rowH)}" fill="${INK}"/>`;
  card.steps.forEach((st, i) => {
    const top = y0 + i * rowH;
    svg += `<circle cx="${PAD + r}" cy="${Math.round(top + r)}" r="${r}" fill="${YELLOW}"/>` + text(PAD + r, top + r + 14 * s, String(i + 1), { fs: 40 * s, weight: 800, anchor: 'middle' });
    const x = PAD + r * 2 + 36 * s;
    svg += text(x, top + r - 2 * s, st.title, { fs: 44 * s, weight: 800 });
    if (st.text) svg += lines(wrap(st.text, 32 * s, W - x - PAD).slice(0, 3), x, top + r + 44 * s, { fs: 32 * s, weight: 500, fill: GREY, lineHeight: 1.22 }).svg;
  });
  return svg;
}

const BODIES = { steps: stepsBody, bars: barsBody, stat: statBody, question: questionBody, compare: compareBody, chat: chatBody };

/** Render one card as a JPG buffer. format: "portrait" (1080x1350) or "square" (1080x1080). */
export async function renderCard(card, format = 'portrait') {
  validateCard(card);
  const f = CARD_FORMATS[format];
  if (!f) throw new HttpError(400, `format must be one of ${Object.keys(CARD_FORMATS).join(', ')}`);
  const H = f.height;
  const s = f.scale;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#FFFFFF"/>`;
  let y = Math.round(80 * s) + Math.round(52 * s) + Math.round(44 * s);
  if (card.tag) {
    const p = tagPill(card.tag, y, s);
    svg += p.svg;
    y = p.next + 40 * s;
  }
  if (card.title) {
    const fs = Math.round(80 * s);
    const t = lines(wrap(card.title, fs, W - PAD * 2).slice(0, 3), PAD, y + fs * 0.85, { fs, weight: 800, lineHeight: 1.04 });
    svg += t.svg;
    y = t.next + 10 * s;
  }
  if (card.sub) {
    const sub = lines(wrap(card.sub, 30 * s, W - PAD * 2).slice(0, 2), PAD, y + 30 * s, { fs: 30 * s, weight: 500, fill: GREY });
    svg += sub.svg;
    y = sub.next + 10 * s;
  }
  const footTop = H - Math.round(170 * s);
  const bodyTop = y + 46 * s;
  svg += BODIES[card.type](card, bodyTop, footTop - 30 * s, s);
  svg += `<rect x="${PAD}" y="${footTop}" width="${W - PAD * 2}" height="3" fill="${INK}"/>`;
  const foot = lines(wrap(card.footer || 'Quelle: Elev8 Suite, eigene Daten.', 24 * s, W - PAD * 2).slice(0, 2), PAD, footTop + 46 * s, { fs: 24 * s, weight: 500, fill: GREY, lineHeight: 1.35 });
  svg += foot.svg + '</svg>';
  const logo = await sharp(fileURLToPath(LOGO), { density: 300 }).resize({ height: Math.round(52 * s) }).png().toBuffer();
  return sharp(Buffer.from(svg))
    .composite([{ input: logo, left: PAD, top: Math.round(80 * s) }])
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();
}
