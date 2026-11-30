import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { renderCard, validateCard } from '../src/card.js';
import { chatCard, cancellationsByChannel, cancellationCard, occupancyCard, leadTimeCard, questionCard, caseCard, buildSource, buildPrompt, guardJob, privateProblem, fmt, lastFullMonth } from '../src/linkedin.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };

// Real shape of Elev8 get_cancellation_analysis (October 2026, mixed currencies, owner blocks, tiny channels)
const CANCEL = [
  { channel: 'BOOKING_COM', cancellations: '23', total_bookings: 111, currency: 'CHF', lost_revenue: 29105.31 },
  { channel: 'BOOKING_COM', cancellations: '9', total_bookings: 48, currency: 'IDR', lost_revenue: 119924604 },
  { channel: 'DIRECT', cancellations: '7', total_bookings: 21, currency: 'CHF', lost_revenue: 3016.8 },
  { channel: 'OWNER', cancellations: '3', total_bookings: 3, currency: '', lost_revenue: 0 },
  { channel: 'AIRBNB', cancellations: '2', total_bookings: 55, currency: 'CHF', lost_revenue: 230.1 },
  { channel: 'AIRBNB', cancellations: '1', total_bookings: 1, currency: 'USD', lost_revenue: 0 },
  { channel: 'AGODA', cancellations: '0', total_bookings: 4, currency: 'IDR', lost_revenue: 0 }
];
const OCT = { year: 2026, month: 10 };

await t('number format is German', () => {
  assert.equal(fmt(20.125), '20,1');
  assert.equal(fmt(33), '33');
  assert.equal(fmt(3.64), '3,6');
});

await t('last full month, also around New Year', () => {
  assert.deepEqual(lastFullMonth(Date.UTC(2026, 10, 29)), { year: 2026, month: 10 });
  assert.deepEqual(lastFullMonth(Date.UTC(2027, 0, 5)), { year: 2026, month: 12 });
});

await t('cancellations are grouped by channel across currencies, owner and tiny channels dropped', () => {
  const list = cancellationsByChannel(CANCEL);
  assert.deepEqual(list.map((c) => c.channel), ['BOOKING_COM', 'AIRBNB', 'DIRECT']);
  const b = list[0];
  assert.equal(b.cancellations, 32);
  assert.equal(b.total, 159);
  assert.equal(fmt(b.pct), '20,1');
  assert.equal(fmt(list[1].pct), '5,4');
  assert.equal(fmt(list[2].pct), '33,3');
});

await t('cancellation card: highlight on the highest rate with a solid sample, small sample flagged', () => {
  const { card, facts } = cancellationCard(CANCEL, OCT);
  validateCard(card);
  assert.equal(card.rows.find((r) => r.highlight).label, 'Booking.com');
  assert.match(card.rows.find((r) => r.label === 'Direkt').note, /kleine Stichprobe/);
  assert.equal(card.tag, 'Elev8 Suite · Oktober 2026');
  assert.equal(facts.channels[0].total, 159);
});

await t('occupancy and lead time cards', () => {
  const o = occupancyCard({ occupancy_pct: '78.2', total_booked_nights: '1309', total_available_nights: 1674, total_listings: 54 }, OCT);
  assert.equal(o.card.value, '78,2 %');
  validateCard(o.card);
  const l = leadTimeCard([
    { channel: 'BOOKING_COM', avg_lead_days: '20.6', reservations: 107 },
    { channel: 'AIRBNB', avg_lead_days: '14.4', reservations: 49 },
    { channel: 'DIRECT', avg_lead_days: '10.5', reservations: 10 },
    { channel: 'AGODA', avg_lead_days: '2.0', reservations: 4 }
  ], OCT);
  assert.equal(l.card.rows.length, 3);
  assert.equal(l.card.rows.find((r) => r.highlight).label, 'Direkt');
  validateCard(l.card);
});

await t('buildSource calls the right Elev8 tool', async () => {
  const calls = [];
  const tool = async (name, args) => { calls.push([name, args]); return { results: CANCEL }; };
  const r = await buildSource({ source: 'cancellations', year: 2026, month: 10 }, { tool });
  assert.equal(calls[0][0], 'get_cancellation_analysis');
  assert.deepEqual(calls[0][1], { year: 2026, month: 10 });
  assert.equal(r.card.type, 'bars');
  const lt = [];
  await buildSource({ source: 'leadtime', year: 2026, month: 2 }, { tool: async (name, args) => { lt.push(args); return { results: [{ channel: 'AIRBNB', avg_lead_days: '10', reservations: 20 }] }; } });
  assert.deepEqual(lt[0], { from_date: '2026-02-01', to_date: '2026-02-28' });
  await assert.rejects(() => buildSource({ source: 'nope' }, { tool }), /source must be/);
});

await t('question and case cards validate', () => {
  const q = questionCard({ question: 'Wie läuft die Kurtaxe automatisch?', points: ['Hängt an Gästezahl und Aufenthalt', 'Regeln unterscheiden sich je Gemeinde'] });
  validateCard(q.card);
  const c = caseCard({ customerLabel: 'Betreiber mit 40 Einheiten', metric: 'Zeit für Gästenachrichten', before: { value: '14 h', label: 'pro Woche' }, after: { value: '3 h', label: 'pro Woche' }, delta: '-79 %', caption: 'nach 8 Wochen mit ElevAI' });
  validateCard(c.card);
});

await t('privacy guard', () => {
  assert.equal(privateProblem('Alles gut'), null);
  assert.match(privateProblem('Mail an max@example.com'), /email/);
  assert.match(privateProblem('Ruf an +41 79 123 45 67'), /phone/);
  assert.match(privateProblem('siehe https://x.ch'), /link/);
  assert.match(privateProblem('CH93 0076 2011 6238 5295 7'), /IBAN/);
  assert.throws(() => guardJob({ card: { title: 'x' }, customer: { name: 'Muster AG' } }), /referenceApproved/);
  assert.doesNotThrow(() => guardJob({ card: { title: 'x' }, customer: { name: 'Muster AG', referenceApproved: true } }));
  assert.throws(() => guardJob({ card: { title: 'x' }, copy: 'Schreib mir: a@b.ch' }), /Not publishable/);
});

await t('prompt carries the rules and the facts', () => {
  const p = buildPrompt({ kind: 'occupancy', occupancyPct: 78.2 });
  assert.match(p, /200 bis 300 Wörter/);
  assert.match(p, /keine Namen von Kunden/);
  assert.match(p, /"occupancyPct":78.2/);
  assert.match(buildPrompt({}, { cta: true }), /Demo/);
  assert.match(buildPrompt({}, { cta: false }), /Kein Verkaufs-CTA/);
});

await t('chat card: invented names with *, footer, prompt rules, privacy guard', () => {
  const { card, facts } = chatCard({
    topic: 'Check-in',
    points: ['Check-in-Zeit steht im Guest Guide', 'Spätanreise läuft über automatische Nachricht'],
    messages: ['guest::Mara*::Hallo, können wir schon um 13 Uhr einchecken? Wir kommen früher an als geplant.', 'host::Jonas*::Ab 15 Uhr ist das Zimmer bereit. Gepäck können Sie gern vorher abstellen.']
  });
  validateCard(card);
  assert.equal(card.messages.length, 2);
  assert.equal(card.messages[0].who, 'guest');
  assert.match(card.footer, /Name geändert/);
  assert.equal(facts.kind, 'chat');
  assert.match(buildPrompt(facts), /Name geändert/);
  assert.doesNotMatch(buildPrompt(questionCard({ question: 'x', points: ['y'] }).facts), /Gesprächsausschnitt/);
  assert.throws(() => validateCard(chatCard({ messages: ['guest::Mara::Hallo'] }).card), /marked with a \*/);
  assert.doesNotThrow(() => validateCard(chatCard({ messages: ['guest::Mara*::Hallo', 'host::Elev8 AI::Gern geschehen. Herzliche Grüße, Elev8 AI'] }).card));
  assert.doesNotThrow(() => validateCard(chatCard({ messages: ['guest::Mara*::Hallo', 'host::Eva::Herzliche Grüße, Eva'] }).card));
  assert.throws(() => validateCard(chatCard({ messages: ['guest::Elev8 AI::Hallo'] }).card), /marked with a \*/);
  assert.throws(() => guardJob({ card: chatCard({ messages: ['guest::Mara*::Schreib mir an mara@example.com'] }).card }), /email/);
  assert.throws(() => validateCard(chatCard({ messages: ['gast::Mara*::Hallo'] }).card), /guest or host/);
});

await t('cards render at the right size in both formats, for every type', async () => {
  const cards = [
    cancellationCard(CANCEL, OCT).card,
    occupancyCard({ occupancy_pct: '78.2', total_booked_nights: '1309', total_available_nights: 1674, total_listings: 54 }, OCT).card,
    questionCard({ question: 'Wie läuft die Kurtaxe automatisch?', points: ['Hängt an Gästezahl und Aufenthalt', 'Regeln unterscheiden sich je Gemeinde', 'Heute meist von Hand abgeglichen'] }).card,
    chatCard({ messages: ['guest::Mara*::Hallo, können wir schon um 13 Uhr einchecken? Wir kommen früher an als geplant.', 'host::Jonas*::Ab 15 Uhr ist das Zimmer bereit. Gepäck können Sie gern vorher abstellen, der Code steht im Guest Guide.'], topic: 'Check-in', points: ['a'] }).card,
    caseCard({ customerLabel: 'Betreiber mit 40 Einheiten', metric: 'Zeit für Gästenachrichten', before: { value: '14 h', label: 'pro Woche' }, after: { value: '3 h', label: 'pro Woche' }, delta: '-79 %', caption: 'nach 8 Wochen mit ElevAI' }).card
  ];
  const out = path.resolve('out/linkedin');
  await fs.mkdir(out, { recursive: true });
  for (const c of cards) {
    for (const [format, h] of [['portrait', 1350], ['square', 1080]]) {
      const buf = await renderCard(c, format);
      const m = await sharp(buf).metadata();
      assert.equal(m.width, 1080);
      assert.equal(m.height, h);
      assert.equal(m.format, 'jpeg');
      await fs.writeFile(path.join(out, `${c.type}-${format}.jpg`), buf);
    }
  }
});

await t('bad cards are refused', async () => {
  await assert.rejects(() => renderCard({ type: 'bars', title: 'x', rows: [] }), /1 to 5 rows/);
  await assert.rejects(() => renderCard({ type: 'nope', title: 'x' }), /card.type/);
  await assert.rejects(() => renderCard({ type: 'stat', title: 'x'.repeat(80), value: '1', caption: 'c' }), /70 characters/);
  await assert.rejects(() => renderCard({ type: 'stat', title: 'x', value: '1', caption: 'c' }, 'wide'), /format/);
});

{
  const card = { type: 'steps', tag: 'Guest Journey', title: 'Vor der Ankunft', steps: [{ title: 'Buchung', text: 'Infos gehen automatisch raus.' }, { title: 'Check-in' }] };
  validateCard(card);
  assert.throws(() => validateCard({ ...card, steps: [] }), /1 to 4 steps/);
  const buf = await renderCard(card, 'portrait');
  assert.ok(buf.length > 1000);
  n++;
}

console.log(`${n} linkedin tests passed`);
