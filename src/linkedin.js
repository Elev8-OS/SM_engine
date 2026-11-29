import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './util.js';
import { renderCard, validateCard, CARD_FORMATS } from './card.js';
import { storageEnabled, uploadFile } from './storage.js';
import { elev8Tool } from './agent/clients.js';
import { createPlatformDraft } from './ghl.js';

// LinkedIn lane: data cards + post text prompt + GHL draft for the Elev8 founder profile.
// Numbers come from Elev8 (read-only) or from facts the caller supplies (Fireflies themes, customer cases, Hostbuddy questions).
// Nothing is published: the result is always a GHL draft, a human approves it.

const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const CHANNELS = { BOOKING_COM: 'Booking.com', AIRBNB: 'Airbnb', DIRECT: 'Direkt', WEBSITE: 'Website', AGODA: 'Agoda', VRBO: 'Vrbo', EXPEDIA: 'Expedia' };
const SMALL_SAMPLE = 30; // below this many bookings a rate is flagged as a small sample
const MIN_BOOKINGS = 10; // channels with fewer bookings are left out

/** German number: comma as the decimal sign, no trailing ",0". */
export const fmt = (n, digits = 1) => Number(n).toFixed(digits).replace(/\.0+$/, '').replace('.', ',');

/** The month before today (Bali time), as { year, month }. */
export function lastFullMonth(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth(); // 0-based = previous month in 1-based terms
  if (month === 0) {
    month = 12;
    year -= 1;
  }
  return { year, month };
}

export const periodLabel = ({ year, month }) => `${MONTHS[month - 1]} ${year}`;

// ---- privacy guard -------------------------------------------------------------------------------------------------------------
// Nothing personal goes onto a card or into a LinkedIn draft. Names of customers only with an explicit approval flag.

const PRIVATE_PATTERNS = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/, 'an email address'],
  [/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,}\b/, 'an IBAN'],
  [/(?:\+|00)\d[\d\s().-]{7,}\d/, 'a phone number'],
  [/https?:\/\//i, 'a link']
];

/** Returns a message when the text contains something that must not be published, otherwise null. */
export function privateProblem(...parts) {
  const all = parts.flat(Infinity).filter((p) => typeof p === 'string').join('\n');
  for (const [re, what] of PRIVATE_PATTERNS) if (re.test(all)) return `contains ${what}`;
  return null;
}

function cardTexts(card) {
  const t = [card.title, card.tag, card.sub, card.footer, card.value, card.caption, card.question, card.delta, card.points];
  for (const r of card.rows || []) t.push(r.label, r.value, r.note);
  for (const m of card.messages || []) t.push(m.name, m.text);
  for (const side of ['before', 'after']) if (card[side]) t.push(card[side].value, card[side].label);
  return t;
}

/** Customer names need referenceApproved: true. Without it the request is refused, never silently cleaned. */
export function guardJob({ card, copy, customer }) {
  if (customer?.name && customer.referenceApproved !== true) {
    throw new HttpError(400, 'A customer name needs referenceApproved: true. Use an anonymous label like "Betreiber mit 40 Einheiten".');
  }
  const bad = privateProblem(card ? cardTexts(card) : [], copy || '');
  if (bad) throw new HttpError(400, `Not publishable: the text ${bad}`);
}

// ---- data adapters -------------------------------------------------------------------------------------------------------------

/** Group Elev8 cancellation rows by channel. Counts add up across currencies, money does not, so only counts are used. */
export function cancellationsByChannel(rows, { minTotal = MIN_BOOKINGS } = {}) {
  const by = new Map();
  for (const r of rows || []) {
    const key = String(r.channel || '').toUpperCase();
    if (!key || key === 'OWNER') continue;
    const cur = by.get(key) || { channel: key, label: CHANNELS[key] || key, cancellations: 0, total: 0 };
    cur.cancellations += Number(r.cancellations) || 0;
    cur.total += Number(r.total_bookings) || 0;
    by.set(key, cur);
  }
  return [...by.values()]
    .filter((c) => c.total >= minTotal)
    .map((c) => ({ ...c, pct: (c.cancellations / c.total) * 100 }))
    .sort((a, b) => b.total - a.total);
}

export function cancellationCard(rows, period) {
  const list = cancellationsByChannel(rows);
  if (!list.length) throw new HttpError(404, 'No channel has enough bookings for a card');
  const solid = list.filter((c) => c.total >= SMALL_SAMPLE);
  const top = (solid.length ? solid : list).reduce((a, b) => (b.pct > a.pct ? b : a));
  const card = {
    type: 'bars',
    tag: `Elev8 Suite · ${periodLabel(period)}`,
    title: 'Stornoquote nach Kanal',
    sub: `Check-ins im ${MONTHS[period.month - 1]}, alle Properties`,
    rows: list.map((c) => ({
      label: c.label,
      value: `${fmt(c.pct)} %`,
      pct: c.pct,
      note: `${c.cancellations} von ${c.total} Buchungen storniert${c.total < SMALL_SAMPLE ? ', kleine Stichprobe' : ''}`,
      highlight: c === top
    })),
    footer: 'Quelle: Elev8 Suite, eigene Daten. Stornos pro Kanal tracken, nicht nur insgesamt.'
  };
  return { card, facts: { kind: 'cancellations', period: periodLabel(period), channels: list.map(({ label, cancellations, total, pct }) => ({ label, cancellations, total, pct: Number(fmt(pct)) })) } };
}

export function occupancyCard(data, period) {
  const pct = Number(data?.occupancy_pct);
  if (!Number.isFinite(pct)) throw new HttpError(404, 'No occupancy data');
  const booked = Number(data.total_booked_nights);
  const avail = Number(data.total_available_nights);
  const listings = Number(data.total_listings);
  const card = {
    type: 'stat',
    tag: `Elev8 Suite · ${periodLabel(period)}`,
    title: 'Auslastung',
    value: `${fmt(pct)} %`,
    caption: `der verfügbaren Nächte waren im ${MONTHS[period.month - 1]} gebucht`,
    points: [`${booked} von ${avail} Nächten`, `${listings} Properties`],
    footer: 'Quelle: Elev8 Suite, eigene Daten.'
  };
  return { card, facts: { kind: 'occupancy', period: periodLabel(period), occupancyPct: Number(fmt(pct)), bookedNights: booked, availableNights: avail, properties: listings } };
}

export function leadTimeCard(rows, period) {
  const list = (rows || [])
    .map((r) => ({ label: CHANNELS[String(r.channel || '').toUpperCase()] || r.channel, avg: Number(r.avg_lead_days), n: Number(r.reservations) }))
    .filter((r) => Number.isFinite(r.avg) && r.n >= MIN_BOOKINGS)
    .sort((a, b) => b.n - a.n);
  if (!list.length) throw new HttpError(404, 'No channel has enough bookings for a card');
  const shortest = list.reduce((a, b) => (b.avg < a.avg ? b : a));
  const card = {
    type: 'bars',
    tag: `Elev8 Suite · ${periodLabel(period)}`,
    title: 'Vorlaufzeit nach Kanal',
    sub: 'Durchschnittliche Tage zwischen Buchung und Anreise',
    rows: list.map((r) => ({ label: r.label, value: `${fmt(r.avg)} Tage`, pct: r.avg, note: `${r.n} Buchungen`, highlight: r === shortest })),
    footer: 'Quelle: Elev8 Suite, eigene Daten.'
  };
  return { card, facts: { kind: 'leadtime', period: periodLabel(period), channels: list.map((r) => ({ label: r.label, avgDays: Number(fmt(r.avg)), bookings: r.n })) } };
}

export function questionCard({ question, points, period }) {
  const card = { type: 'question', tag: 'Frage der Woche', question, points, footer: period ? `Aus Kundengesprächen, ${period}. Anonymisiert.` : 'Aus Kundengesprächen. Anonymisiert.' };
  return { card, facts: { kind: 'question', question, points } };
}

export function caseCard({ customerLabel, metric, before, after, delta, caption }) {
  const card = {
    type: 'compare',
    tag: customerLabel || 'Kundenfall',
    title: metric,
    before,
    after,
    delta,
    caption,
    footer: 'Quelle: Kundendaten aus der Elev8 Suite, anonymisiert.'
  };
  return { card, facts: { kind: 'case', customerLabel, metric, before, after, delta, caption } };
}

/**
 * A short excerpt of a real conversation. The caller (Make + Claude) rewrites it first: invented first names marked with a *, no personal details.
 * messages: [{ who: 'guest'|'host', name: 'Mara*', text }] or strings "guest::Mara*::text".
 */
export function chatCard({ messages, topic, points, tag, footer }) {
  const list = (Array.isArray(messages) ? messages : messages ? [messages] : []).map((m) => {
    if (typeof m !== 'string') return m;
    const [who, name, ...rest] = m.split('::');
    return { who: (who || '').trim(), name: (name || '').trim(), text: rest.join('::').trim() };
  });
  const pts = (Array.isArray(points) ? points : points ? [points] : []).filter(Boolean);
  const card = { type: 'chat', tag: tag || 'Aus dem Alltag', title: undefined, messages: list, footer: footer ? String(footer).slice(0, 120) : '*Name geändert. Echter Gesprächsausschnitt, anonymisiert.' };
  return { card, facts: { kind: 'chat', topic: topic || null, points: pts, messages: list.map((m) => ({ name: m.name, who: m.who, text: m.text })) } };
}

/** Build { card, facts } for a source. `tool` is injectable for tests. */
export async function buildSource(body, { tool = elev8Tool } = {}) {
  const source = String(body?.source || '');
  const period = { year: Number(body?.year) || lastFullMonth().year, month: Number(body?.month) || lastFullMonth().month };
  if (period.month < 1 || period.month > 12) throw new HttpError(400, 'month must be 1 to 12');
  if (source === 'cancellations') {
    const r = await tool('get_cancellation_analysis', period);
    return { ...cancellationCard(r?.results, period), period };
  }
  if (source === 'occupancy') {
    const r = await tool('get_occupancy_rate', period);
    return { ...occupancyCard(r, period), period };
  }
  if (source === 'leadtime') {
    const mm = String(period.month).padStart(2, '0');
    const last = new Date(Date.UTC(period.year, period.month, 0)).getUTCDate();
    const r = await tool('get_booking_lead_time', { from_date: `${period.year}-${mm}-01`, to_date: `${period.year}-${mm}-${String(last).padStart(2, '0')}` });
    return { ...leadTimeCard(r?.results, period), period };
  }
  if (source === 'question') return { ...questionCard(body), period };
  if (source === 'chat') return { ...chatCard(body), period };
  if (source === 'case') return { ...caseCard(body), period, customer: body.customer };
  throw new HttpError(400, 'source must be cancellations, occupancy, leadtime, question, chat or case');
}

// ---- prompt for the post text --------------------------------------------------------------------------------------------------

const VOICE = [
  'Ton: direkt, praktisch, selbstbewusst, wie ein erfahrener Kollege. Beginne mit dem Ergebnis, nicht mit dem Feature.',
  'Kurze Sätze, aktive Verben. "Ohne"-Formulierungen sind erwünscht (z. B. "ohne mehr Admin").',
  'Verboten: leverage, Synergien, Ökosystem, World-Class, Best-in-Class, "einfach zu bedienen", leere Superlative.',
  'Produktnamen exakt: ElevAI, Elev8 Bridge, Elev8 Go, Guest Guide, Eva, Core OS, Operations Engine.'
];

export function buildPrompt(facts, { language = 'de', cta = false } = {}) {
  const lang = language === 'en' ? 'Englisch' : 'Deutsch';
  return [
    `Schreibe einen LinkedIn-Post auf ${lang} für den Gründer von Elev8 (Software für Ferienvermietung, Property Management und Boutique-Hotels).`,
    'Format: 200 bis 300 Wörter. Zeile 1 ist eine klare Aussage, Erkenntnis, Definition oder konkrete Frage und muss für sich allein funktionieren.',
    'Danach kurze Absätze und Aufzählungen. Ein zitierfähiger Kernsatz. Schluss mit genau einer Frage an die Leser.',
    'Die wichtigsten Zahlen stehen im Text, nicht nur im Bild. Verwende ausschließlich die Zahlen aus FACTS. Erfinde nichts, runde nicht um.',
    'Informieren statt nur meinen: ein konkreter Beleg aus FACTS, eine Einordnung, ein Fazit für Gastgeber.',
    cta ? 'Am Ende ein sanfter Hinweis auf eine Demo ("Book a demo" sinngemäß).' : 'Kein Verkaufs-CTA, kein Link.',
    'Datenschutz: keine Namen von Kunden, Gästen oder Mitarbeitenden, keine Firmennamen von Interessenten, keine Angebotspreise, keine Namen von Mitbewerbern. Nutze anonyme Umschreibungen ("ein Betreiber mit 40 Einheiten").',
    ...(facts?.kind === 'chat' ? [
      'Der Post beginnt mit dem kurzen Gesprächsausschnitt aus FACTS.messages, so wie er dort steht, die Namen mit *. Das sind erfundene Namen, verwende genau diese und keine anderen.',
      'Direkt unter dem Ausschnitt steht die Zeile "*Name geändert." Danach die Einordnung für Gastgeber mit den Punkten aus FACTS.points.'
    ] : []),
    'Höchstens 3 Hashtags am Ende, keine Emojis im Fließtext.',
    ...VOICE,
    'Gib nur den fertigen Posttext zurück, ohne Erklärung.',
    `FACTS: ${JSON.stringify(facts)}`
  ].join('\n');
}

// ---- rendering and routes ------------------------------------------------------------------------------------------------------

async function renderFiles(card, formats, dir) {
  const out = [];
  for (const format of formats) {
    const buf = await renderCard(card, format);
    const name = `${format}.jpg`;
    const file = path.join(dir, name);
    await fs.writeFile(file, buf);
    out.push({ format, name, file });
  }
  return out;
}

async function renderAndStore(card, formats, { returnBase64 = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'smli-'));
  try {
    const files = await renderFiles(card, formats, dir);
    const batch = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const items = [];
    for (const f of files) {
      if (storageEnabled() && !returnBase64) items.push({ format: f.format, name: f.name, url: await uploadFile(f.file, `linkedin/${batch}/${f.name}`, 'image/jpeg') });
      else items.push({ format: f.format, name: f.name, base64: (await fs.readFile(f.file)).toString('base64') });
    }
    return items;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatsOf(body) {
  const list = Array.isArray(body?.formats) && body.formats.length ? body.formats : ['portrait', 'square'];
  for (const f of list) if (!CARD_FORMATS[f]) throw new HttpError(400, `Unknown format: ${f}`);
  return list;
}

async function resolveJob(body, tool) {
  if (body?.card) {
    validateCard(body.card);
    return { card: body.card, facts: body.facts || null, customer: body.customer };
  }
  return buildSource(body, { tool });
}

export function linkedinRoutes(app, ah, limit = (fn) => fn(), { tool = elev8Tool } = {}) {
  // Facts, card definition and the prompt for the post text. Nothing is rendered or stored. Make passes the prompt to Claude.
  app.post('/linkedin/plan', ah(async (req, res) => {
    const job = await resolveJob(req.body, tool);
    guardJob({ card: job.card, customer: job.customer });
    res.json({ card: job.card, facts: job.facts, prompt: buildPrompt(job.facts, { language: req.body?.language, cta: req.body?.cta === true }) });
  }));

  // Render the card in portrait (4:5) and square (1:1). ?return=base64 forces inline images.
  app.post('/linkedin/card', ah(async (req, res) => {
    const job = await resolveJob(req.body, tool);
    guardJob({ card: job.card, customer: job.customer });
    const cards = await limit(() => renderAndStore(job.card, formatsOf(req.body), { returnBase64: req.query.return === 'base64' }));
    res.json({ cards, card: job.card, facts: job.facts });
  }));

  // Render, store and create a LinkedIn draft in GHL. Without a LinkedIn account in GHL_ACCOUNT_IDS the card is still returned (for the approval mail).
  app.post('/linkedin/draft', ah(async (req, res) => {
    const copy = String(req.body?.copy || '').trim();
    if (!copy) throw new HttpError(400, 'copy (the post text) is required');
    if (copy.length > 3000) throw new HttpError(400, 'LinkedIn posts are limited to 3000 characters');
    const job = await resolveJob(req.body, tool);
    guardJob({ card: job.card, copy, customer: job.customer });
    const formats = formatsOf(req.body);
    const cards = await limit(() => renderAndStore(job.card, formats));
    const main = cards.find((c) => c.format === (req.body?.mainFormat || 'portrait')) || cards[0];
    let ghl;
    if (!main.url) ghl = { ok: false, skipped: 'No S3 storage, GHL needs a public image link' };
    else ghl = await createPlatformDraft({ platform: 'linkedin', summary: copy, mediaUrls: [main.url] });
    res.json({ cards, ghl, facts: job.facts });
  }));
}
