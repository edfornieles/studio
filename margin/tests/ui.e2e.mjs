// Moving around Jabber: Library, a text's page, notes and tests over them, the player, the Journal.
// Serves the app locally with a made-up library and journal, so it needs no key and touches no real data.
// Run: npm run test:ui
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');
const root = new URL('..', import.meta.url);
const shots = process.env.SHOTS;

const now = Date.now(), iso = d => new Date(now - d * 864e5).toISOString();
const essay = { id: 'essay', title: 'On Lanterns', author: 'A. Writer', sections: 1, ready: 1 };
const other = { id: 'book', title: 'A Longer Book', author: 'B. Author', sections: 2, ready: 2 };
const twin = { ...essay, id: 'twin' }; // the same text, added twice
const sec = (id, title) => ({ id, title, file: id + '.mp3', duration: 1800, sentences: [{ text: 'It begins here.', start: 0, end: 4 }] });
const manifests = { twin: { ...twin, sections: [sec('s1', 'On Lanterns')] }, essay: { ...essay, sections: [sec('s1', 'On Lanterns')] }, book: { ...other, sections: [sec('s1', 'One'), sec('s2', 'Two')] } };
const src = { id: 'book:essay', title: essay.title, author: essay.author, book: 'essay' };
const long = { id: 'own1', title: 'A Longer Book', author: 'B. Author' };
const own = [{ ...long, chars: 9000, created: now - 9e8, chapters: [{ title: 'One', section: 'I' }, { title: 'Two', section: 'I' }, { title: 'Three', section: 'II' }] }, { id: 'own2', title: 'On Paper', author: 'C. Reader', chars: 0, created: now - 8e8 }];
const makeEntries = () => ({
  n2: { id: 'n2', kind: 'notes', source: { ...long, part: 'One' }, date: iso(2), updated: now - 3e8, title: 'One', keepers: [], partsAt: 1, partsKept: true, turns: [{ role: 'me', text: 'The first chapter sets it all out. '.repeat(8), audio: [] }],
    parts: [{ id: 'p2', title: 'Setting out', idea: 'It begins', image: 'A door', points: ['The door'], mine: [], cue: 'How does it begin?' }] },
  n1: { id: 'n1', kind: 'notes', source: src, date: iso(1), updated: now - 2e8, title: 'On Lanterns', keepers: [], partsAt: 1, partsKept: true, turns: [{ role: 'me', text: 'The boys hide the lantern on purpose. '.repeat(8), audio: [] }],
    parts: [{ id: 'p1', title: 'Hidden light', idea: 'Joy is private', image: 'A buttoned coat', points: ['The coat'], mine: [], cue: 'What do they hide?' }] },
  t1: { id: 't1', kind: 'talk', source: src, date: iso(1), updated: now - 9e7, title: 'On Lanterns', keepers: [], turns: Array.from({ length: 12 }, (_, i) => i % 2 ? { role: 'claude', text: `Reply ${i}. ` + 'It is a secret kept in company. '.repeat(3) } : { role: 'me', text: `Thought ${i} about the lantern` }) },
  ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => ['j' + i, { id: 'j' + i, kind: 'journal', date: iso(i), updated: now - i * 864e5, title: 'Day ' + i, keepers: [], turns: [{ role: 'me', text: 'A long day of marking.', audio: [] }] }])),
});
const states = {}; // one journal per run, by access key

const index = entries => Object.values(entries).map(e => ({ id: e.id, kind: e.kind, source: e.source || null, date: e.date, title: e.title, preview: e.parts ? e.parts.map(p => p.title).join(' · ') : e.turns[0].text.slice(0, 90), parts: (e.parts || []).length, updated: e.updated }));
function api(key, path, body, query) {
  const { entries, sent } = states[key] ||= { entries: makeEntries(), sent: [] };
  if (path === '/library/index.json') return { books: [essay, other, twin] };
  let m = path.match(/^\/library\/(essay|twin|book)\/manifest\.json$/); if (m) return manifests[m[1]];
  if (path === '/library/_inbox') return { items: [] };
  if (path.startsWith('/library/_progress')) return {};
  if (path.startsWith('/library/_ai/summaries')) return {};
  if (path === '/library/_journal') return index(entries);
  if (path === '/library/_journal/cards') return [{ id: 'p1', entry: 'n1', source: 'On Lanterns', cue: 'What do they hide?', due: now - 1 }, { id: 'p2', entry: 'n2', source: 'A Longer Book', cue: 'How does it begin?', kind: 'part', title: 'Setting out', image: 'A door', due: now - 1 }, { id: 'p3', entry: 'n3', source: 'A Longer Book', cue: 'And then?', kind: 'part', title: 'The turn', image: 'A red kite', due: now + 1e9 }];
  if (path.startsWith('/library/_journal/plans/')) {
    const p = states[key].plan ||= { idea: '', sections: [] };
    if (body?.sections) return states[key].plan = body;
    if (body) { const s = p.sections.find(s => s.title === 'To place') || (p.sections.push({ title: 'To place', pieces: [] }), p.sections.at(-1)); s.pieces.push({ id: 'x' + s.pieces.length, ...body }); }
    return p;
  }
  if (path.startsWith('/library/_journal/read')) {
    const i = query.get('part') === 'Two' ? 1 : +query.get('i') || 0, st = states[key]; st.marks ||= [];
    return { title: long.title, chapters: ['One', 'Two', 'Three'], i, paras: i === 2 ? [] : Array.from({ length: 30 }, (_, n) => `Paragraph ${n} of chapter ${i + 1}. It begins here. A door is a fence that opens, and nobody minds it.`), marks: st.marks, pics: i ? [] : [{ src: '/lab/cover.png', w: 1400, h: 933, caption: 'The gate', at: 0 }, { src: '/lab/cover.png', w: 933, h: 1400, caption: 'The coat', at: 380 }] };
  }
  if (path.startsWith('/library/_journal/marks')) { const st = states[key]; if (body) st.marks.push(body); else st.marks = st.marks.filter(m => m.id !== query.get('id')); return st.marks; }
  if (path === '/library/_journal/walks') return states[key].walks || {};
  if (path.startsWith('/library/_journal/walks/')) return states[key].walks = { [path.split('/').pop()]: { stops: body.stops } };
  if (path.startsWith('/library/_journal/review/')) { sent.push({ path, ...body }); return { intent: 'answer', score: 3, say: 'Yes.' }; }
  if (path === '/library/_journal/sources' && !body) return { own: [...(states[key].added || []), ...own], books: [{ ...src }, { id: 'book:book', title: other.title, author: other.author, book: 'book' }] };
  if (path === '/library/_journal/sources') { const n = { id: 'own' + Date.now(), title: body.title, author: body.author, chars: 0, created: Date.now(), ...(body.writing ? { writing: true } : {}) }; if (body.writing) states[key].plan = { idea: body.idea, sections: [] }; (states[key].added ||= []).unshift(n); return n; }
  if (path === '/library/_journal/life') return { threads: [{ title: 'The paper', status: 'open', history: [{ note: 'Not started' }] }], experiments: [], people: [] };
  if (path === '/library/_journal/letter') return { latest: { week: '2026-12-27', text: 'Dear you.\n\nA week.' }, due: '2026-12-27' };
  m = path.match(/^\/library\/_journal\/e\/(\w+)(?:\/(\w+))?$/);
  if (m && !m[2]) return entries[m[1]];
  if (m?.[2] === 'audio') { sent.push({ audio: true, ...Object.fromEntries(query) }); entries[m[1]].turns.push({ role: 'me', text: 'Spoken over the page.', audio: ['a.webm'], quote: query.get('quote') }); return entries[m[1]]; }
  if (m?.[2] === 'text' && entries[m[1]]) { entries[m[1]].turns.push({ role: 'me', text: body.text, quote: body.quote, audio: [] }); return entries[m[1]]; }
  if (m?.[2] === 'text') return entries.n9 = { id: 'n9', kind: 'notes', source: { ...long, part: 'Two' }, date: iso(0), updated: Date.now(), title: 'Two', keepers: [], turns: [{ role: 'me', text: body.text, audio: [] }] };
  if (m?.[2] === 'reply') { entries.n9.turns.push({ role: 'claude', text: 'What did the second one change?' }); return entries.n9; }
  if (m?.[2] === 'parts') return new Promise(r => setTimeout(() => { entries.n9.parts = entries.n2.parts; entries.n9.partsAt = 1; r(entries.n9); }, 1500)); // sorting takes a while
  if (m?.[2] === 'greet') return { text: 'You left the coat out of it.', at: now };
  if (m?.[2] === 'say') { sent.push(body); const e = entries.t1; if (body.greeting) e.turns.push({ role: 'claude', text: body.greeting }); e.turns.push({ role: 'me', text: body.text }, { role: 'claude', text: 'The coat is the whole point.' }); e.updated = Date.now(); return { say: '', entry: e }; }
}
const spoken = {};
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), path = decodeURIComponent(url.pathname);
  let body = ''; for await (const c of req) body += c;
  if (path === '/library/_journal/tts') { // half a second of sound; the streamed one never ends, as can happen on the phone
    const n = 4000, w = Buffer.alloc(44 + n * 2); w.write('RIFF', 0); w.writeUInt32LE(36 + n * 2, 4); w.write('WAVEfmt ', 8); w.writeUInt32LE(16, 16); w.writeUInt16LE(1, 20); w.writeUInt16LE(1, 22); w.writeUInt32LE(8000, 24); w.writeUInt32LE(16000, 28); w.writeUInt16LE(2, 32); w.writeUInt16LE(16, 34); w.write('data', 36); w.writeUInt32LE(n * 2, 40);
    res.setHeader('content-type', 'audio/wav');
    if (req.method === 'POST') { (spoken[url.searchParams.get('key')] ||= []).push(JSON.parse(body).text); return res.end(w); }
    w.writeUInt32LE(8e6, 40); return void res.write(w);
  }
  const data = await api(url.searchParams.get('key'), path, /^[{[]/.test(body) ? JSON.parse(body) : '', url.searchParams);
  if (data) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(data)); }
  try { const f = path.endsWith('/') ? path + 'index.html' : path; const b = await readFile(new URL('.' + f, root)); res.setHeader('content-type', types[f.split('.').pop()] || 'application/octet-stream'); res.end(b); }
  catch { res.statusCode = 404; res.end(); }
}).listen(0);
await new Promise(r => server.once('listening', r));
const base = `http://localhost:${server.address().port}`;

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
async function run(name, viewport, colorScheme) {
  const page = await browser.newPage({ viewport, colorScheme }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const shot = n => shots && page.screenshot({ path: `${shots}/${name}-${n}.png` });
  const step = async (what, f) => { try { await f(); console.log('ok  ', name, what); } catch (e) { console.log('FAIL', name, what, '\n    ', e.message.split('\n').slice(0, 6).join('\n     ')); process.exitCode = 1; } };
  const settle = () => page.waitForTimeout(450);
  await page.goto(base + `/?key=${name}&tab=library`); await page.waitForSelector('.title-card');
  await page.waitForFunction(() => document.getElementById('journal').src); await page.waitForTimeout(400);
  const j = page.frames().find(f => f.url().includes('/journal/'));
  const playerOpen = () => page.evaluate(() => document.getElementById('player').classList.contains('open'));
  const journalOpen = () => page.evaluate(() => !document.getElementById('journal').hidden);
  // what's on top in the middle of the screen
  const top = () => page.evaluate(() => { const e = document.elementFromPoint(innerWidth / 2, 60); return (e.closest('#journal, #player, #reader, #tpage, #home') || document.getElementById('home')).id; });
  await step('light by default; Settings changes both pages', async () => {
    const looks = () => Promise.all([page, j].map(f => f.evaluate(() => getComputedStyle(document.body).backgroundColor)));
    const light = 'rgb(250, 250, 250)', dark = 'rgb(11, 11, 11)', other = colorScheme === 'dark' ? dark : light;
    assert.deepEqual(await looks(), [light, light]);
    await page.click('#openSettings'); await settle(); await shot('0-settings');
    for (const [t, want] of [['dark', dark], ['light', light], ['auto', other]]) { await page.click(`[data-theme-pick=${t}]`); await page.waitForTimeout(150); assert.deepEqual(await looks(), [want, want], t); }
    await page.mouse.click(5, 5); await settle();
  });
  await shot('1-library');

  await step('the Journal is ready before it is opened, with headings in the same place', async () => {
    const pos = f => f.evaluate(() => { const r = document.querySelector('.tabs').getBoundingClientRect(); return [r.x, r.y, r.height]; });
    await page.evaluate(() => scrollTo(0, 0)); const lib = await pos(page); await page.click('#journalTab');
    assert.ok(await j.isVisible('#talk')); assert.deepEqual(await pos(j), lib);
    await settle(); await shot('2-diary');
  });
  await step('coming back to the Journal keeps its place and redraws nothing', async () => {
    await j.evaluate(() => { scrollTo(0, 300); window.n = 0; new MutationObserver(m => { window.n += m.length; }).observe(document.getElementById('body'), { childList: true, subtree: true }); });
    await j.evaluate(() => document.getElementById('libTab').click()); assert.equal(await journalOpen(), false);
    await page.click('#journalTab'); await settle();
    assert.equal(await j.evaluate(() => window.n), 0); assert.equal(await j.evaluate(() => scrollY), 300);
    await j.evaluate(() => scrollTo(0, 0));
  });
  await step('the Journal is only the diary', async () => {
    assert.equal(await j.locator('[data-view], #recall').count(), 0); await j.evaluate(() => document.getElementById('libTab').click());
  });
  await step('the Library has what is due, notes under the texts, and texts without audio', async () => {
    await page.waitForSelector('#testAll'); assert.match(await page.textContent('#testAll'), /2 ready/);
    assert.equal(await page.locator('.title-card').count(), 3); assert.equal(await page.locator('.title-card.paper').count(), 1);
    assert.equal(await page.locator('.tnotes').count(), 2); await shot('3-library');
  });
  await step('player > Notes, single essay: opens on the newest part of the conversation', async () => {
    await page.click('.title-card:has-text("On Lanterns") .go'); await settle(); await shot('4-player');
    await page.click('#noteBtn'); await j.waitForSelector('#tAloud'); await j.waitForSelector('text=You left the coat out of it.'); await settle();
    assert.ok(await j.evaluate(() => { const s = document.getElementById('scroller'); return s.scrollHeight - s.scrollTop - s.clientHeight < 4; }));
    assert.equal(await top(), 'journal'); await shot('5-talk');
  });
  await step('answering the opening line sends it along, once', async () => {
    const { sent } = states[name];
    await j.fill('#input', 'The coat matters.'); await j.click('#send'); await j.waitForSelector('text=The coat is the whole point.');
    assert.equal(sent[0].greeting, 'You left the coat out of it.');
    assert.equal(await j.locator('text=You left the coat out of it.').count(), 1);
    await j.fill('#input', 'Yes.'); await j.click('#send'); await page.waitForTimeout(300); assert.equal(sent[1].greeting, undefined); await shot('6-said');
  });
  await step('closing Notes uncovers the player', async () => {
    await j.click('#close'); await page.waitForTimeout(800); assert.equal(await playerOpen(), true); assert.equal(await journalOpen(), false);
    await page.click('#close'); await settle(); assert.equal(await top(), 'home');
  });
  await step('a longer text: chapters with and without notes, then back', async () => {
    await page.click('.title-card:has-text("A Longer Book") .tnotes'); await settle(); await shot('7-text');
    assert.deepEqual(await page.locator('#tbody .rows .t').allTextContents(), ['One', 'Two', 'Three', 'Notes on all of it']);
    assert.match(await page.textContent('#tbody .rows li:first-child'), /Setting out.*1 part · 1 to recall/);
    assert.ok(await page.isVisible('#mini'));
    await page.click('#tbody .rows button:has-text("One")'); await j.waitForSelector('#tAloud'); await settle(); assert.equal(await j.textContent('#etitle'), 'One');
    assert.ok(await j.isVisible('#listen')); await j.click('#close'); await page.waitForTimeout(700); assert.equal(await top(), 'tpage');
    await page.click('#tbody .rows button:has-text("Three")'); await settle(); assert.equal(await j.textContent('#etitle'), 'Three'); assert.ok(await j.isVisible('#draftTalk')); assert.equal(await j.locator('#listen').count(), 0); await shot('8-newnotes');
    await j.click('#close'); await page.waitForTimeout(700);
  });
  await step('Listen from a chapter of notes plays that chapter; closing the player returns to the notes', async () => {
    await page.click('#tbody .rows button:has-text("Two")'); await settle(); await j.click('#listen'); await settle();
    assert.equal(await top(), 'player'); assert.equal(await page.textContent('#chap'), 'Two');
    await page.click('#close'); await settle(); assert.equal(await top(), 'journal'); await j.click('#close'); await page.waitForTimeout(700); assert.equal(await top(), 'tpage');
  });
  await step('player > Notes, longer text: its chapters, the current one first; closing returns to the player', async () => {
    await page.click('#tbody .jtalk:has-text("Listen")'); await settle(); assert.equal(await top(), 'player');
    await page.click('#noteBtn'); await settle(); assert.equal(await top(), 'tpage'); assert.match(await page.textContent('#nowNotes'), /Two/); await shot('9-from-player');
    await page.click('#tclose'); await page.waitForTimeout(700); assert.equal(await top(), 'player'); await page.click('#close'); await settle(); assert.equal(await top(), 'home');
  });
  await step('straight after making notes you can talk them over, even while they are being sorted', async () => {
    await page.click('.title-card:has-text("A Longer Book") .tnotes'); await settle(); await page.click('#tbody .rows button:has-text("Two")'); await settle();
    await j.fill('#input', 'The second chapter turns it all around. '.repeat(8)); await j.click('#send');
    await j.waitForSelector('text=Sorting your notes into parts'); assert.ok(await j.isVisible('#notesTalk')); await shot('15-fresh-notes');
    await j.evaluate(() => { window.listen0 = listen; listen = () => {}; }); // no microphone here
    await j.click('#notesTalk'); await settle(); assert.match(await j.textContent('#vlast'), /What did the second one change/);
    assert.deepEqual(await j.evaluate(() => [V.mode, V.source, V.part, V.from]), ['talk', 'own1', 'Two', 'n9']);
    await j.evaluate(() => { listen = listen0; }); await j.click('#vend'); await settle(); assert.ok(await j.isVisible('#notesTalk'));
    await j.evaluate(() => { talkLoaded = false; talk = null; greeting = null; }); await j.click('[data-etab=talk]'); await j.waitForSelector('#tAloud');
    await j.click('#close'); await page.waitForTimeout(700); await page.click('#tclose'); await settle();
  });
  await step('a paper book: add it, note a chapter by name', async () => {
    await page.click('#addBtn'); await settle(); await page.click('#paperGo'); await page.fill('#pTitle', 'Outline'); await page.fill('#pAuthor', 'D. Writer'); await page.click('#pGo'); await settle();
    assert.equal(await page.textContent('#tbody h1'), 'Outline'); await shot('10-paper');
    await page.click('#tbody .more'); await page.fill('#chIn', 'Chapter 2'); await page.click('#sheetBody .primary'); await settle(); assert.equal(await j.textContent('#etitle'), 'Chapter 2');
    await j.click('#close'); await page.waitForTimeout(700); await page.click('#tclose'); await settle();
  });
  await step('an essay of your own: start it, collect a quote and a note, talk it through', async () => {
    await page.click('#addBtn'); await settle(); await page.click('#essayGo'); await page.fill('#esTitle', 'On Fences'); await page.fill('#esIdea', 'A fence is a tool for thinking.'); await page.click('#sheetBody .primary'); await settle();
    assert.equal(await page.textContent('#tbody h1'), 'On Fences'); assert.match(await page.textContent('#tbody .idea'), /tool for thinking/);
    await page.click('#tbody .more:has-text("Add a piece")'); await page.fill('#pcText', 'Good fences make good neighbours'); await page.fill('#pcFrom', 'Robert Frost'); await page.fill('#pcSec', 'Limits'); await page.click('#sheetBody .primary'); await settle();
    assert.match(await page.textContent('#tbody .piece'), /Good fences.*Robert Frost/); await page.click('#tclose'); await settle();
    await page.click('.title-card:has-text("A Longer Book") .tnotes'); await settle(); await page.click('#tbody .rows button:has-text("One")'); await settle(); await j.click('[data-etab=notes]');
    await j.click('[data-essay]'); await j.fill('#esBit', 'The door is a fence that opens.'); await j.click('[data-to]'); await j.waitForSelector('text=It’s in there'); await j.evaluate(() => closeSheet());
    await j.click('#close'); await page.waitForTimeout(700); await page.click('#tclose'); await settle();
    assert.equal(await page.locator('.title-card:has-text("On Fences")').count(), 0); await page.click('.essay'); await settle();
    await page.waitForSelector('.piece.mine:has-text("fence that opens")'); await shot('18-essay');
    await page.click('.piece.mine'); await page.fill('#pcSec', 'Limits'); await page.click('#sheetBody .primary'); await settle(); assert.equal(await page.locator('#tbody .rows').nth(0).locator('.piece').count(), 2);
    await j.evaluate(() => { window.listen0 = listen; listen = () => {}; }); await page.click('#essayTalk'); await settle();
    assert.deepEqual(await j.evaluate(() => [V.mode, V.sourceTitle, V.toNotes]), ['talk', 'On Fences', true]); await j.evaluate(() => { listen = listen0; });
    await j.click('#vend'); await page.waitForTimeout(700); assert.equal(await top(), 'tpage'); await page.click('#tclose'); await settle();
  });
  await step('reading: highlight, write and record on a passage, and find your place again', async () => {
    const st = states[name], pick = (p, a, z) => page.evaluate(([p, a, z]) => { const t = document.querySelectorAll('#rtext .para')[p].firstChild, r = document.createRange(); r.setStart(t, a); r.setEnd(t, z); getSelection().removeAllRanges(); getSelection().addRange(r); }, [p, a, z]);
    await page.click('.title-card:has-text("A Longer Book") .tnotes'); await settle(); await page.click('#readIt'); await page.waitForSelector('#rtext .para'); await settle();
    assert.equal(await top(), 'reader'); assert.equal(await page.textContent('#rtext h1'), 'One'); await shot('20-read');
    assert.deepEqual(await page.evaluate(() => [...document.getElementById('rtext').children].slice(2, 8).map(e => e.tagName)), ['FIGURE', 'P', 'P', 'P', 'P', 'FIGURE']);
    await page.click('#rtext figure img'); await page.waitForTimeout(100); assert.ok(await page.isVisible('#rbig img')); await page.keyboard.press('Escape'); assert.ok(!await page.isVisible('#rbig')); assert.equal(await top(), 'reader');
    await pick(1, 34, 38); await page.waitForSelector('#rhl'); await shot('21-selected'); await page.click('#rhl'); // part of two words: whole words are kept
    assert.ok(st.marks.length === 1); assert.match(st.marks[0].text, /^\S.*\S$/); assert.equal(await page.textContent('#rtext mark'), st.marks[0].text);
    await pick(2, 42, 60); await page.click('#rnote'); await page.fill('#rnIn', 'Like the fence idea.'); await page.click('#sheetBody .primary'); await page.waitForSelector('text=Saved with your notes.'); await settle();
    assert.equal(st.entries.n2.turns.at(-1).text, 'Like the fence idea.'); assert.ok(st.entries.n2.turns.at(-1).quote.includes('fence')); await page.waitForFunction(() => document.querySelectorAll('#rtext mark').length === 2);
    await page.click('#rtext mark'); await settle(); await shot('22-mark'); await page.click('#sheetBody button:has-text("Record")'); await page.waitForSelector('#rdone'); await page.waitForTimeout(1300); await shot('23-recording');
    await page.click('#rdone'); await page.waitForSelector('text=Spoken over the page.'); assert.equal(st.sent.find(x => x.audio).quote, st.marks[0].text);
    await page.click('#rtext mark'); await settle(); await page.click('text=Remove the highlight'); await settle(); assert.equal(await page.locator('#rtext mark').count(), 1);
    await pick(3, 42, 60); await page.click('#ressay'); await settle(); await page.click('#sheetBody .rows button'); await page.waitForSelector('text=under “To place”');
    await page.click('#rnotes'); await settle(); assert.equal(await top(), 'journal'); await j.click('[data-etab=notes]'); await settle(); await shot('24-noted'); assert.ok(await j.locator('.onq').count() >= 2); await j.click('#close'); await page.waitForTimeout(700); assert.equal(await top(), 'reader');
    await page.click('#rwhere'); await settle(); await page.click('#sheetBody button:has-text("Two")'); await page.waitForSelector('#rtext h1:text("Two")'); await settle();
    await page.evaluate(() => { document.getElementById('rscroll').scrollTop = 700; }); await settle(); const was = await page.evaluate(() => { keepPlace(); return store.get('jabber-read')[R.t.key]; });
    await page.click('#rclose'); await settle(); assert.equal(await top(), 'tpage'); await page.click('#readIt'); await page.waitForSelector('#rtext h1:text("Two")'); await settle();
    assert.ok(Math.abs(await page.evaluate(() => document.getElementById('rscroll').scrollTop) - 700) < 60); assert.ok(was.at > 0);
    await page.click('#rsize'); await page.evaluate(() => loadPage({ i: 2 })); await page.waitForSelector('text=arrive once it has been narrated'); await page.keyboard.press('Escape'); await settle(); assert.equal(await top(), 'tpage');
    await page.click('#tclose'); await settle();
    await page.click('.title-card:has-text("On Lanterns") .go'); await settle(); await page.click('#readBtn'); await settle(); assert.equal(await top(), 'reader'); await page.click('#rclose'); await settle(); assert.equal(await top(), 'player'); await page.click('#close'); await settle();
  });
  await step('a text added twice: Read and Notes work from either copy', async () => {
    for (const id of ['essay', 'twin']) {
      await page.evaluate(x => openBook(x, { show: true }), id); await settle();
      await page.click('#readBtn'); await settle(); assert.equal(await top(), 'reader', id); await page.click('#rclose'); await settle();
      await page.click('#noteBtn'); await settle(); assert.equal(await top(), 'journal', id); await j.click('#close'); await page.waitForTimeout(700); await page.click('#close'); await settle();
    }
  });
  await step('Test me opens over the Library and closes back to it', async () => {
    await page.click('#testAll'); await j.waitForSelector('text=2 to recall today'); await settle(); await shot('11-test');
    await j.click('#vend'); await page.waitForTimeout(700); assert.equal(await top(), 'home');
  });
  await step('diary entry and look-back voice screen open in the Journal tab', async () => {
    await page.click('#journalTab'); await settle(); assert.ok(await j.isVisible('#talk')); await j.click('.rows [data-id=j0]'); await settle(); await shot('12-entry'); await j.click('[data-essay]'); await j.waitForSelector('[data-to]'); await j.click('[data-to]'); await j.waitForSelector('text=It’s in there'); await j.evaluate(() => closeSheet()); await settle(); assert.equal(await page.isVisible('#mini'), false); await j.click('#close'); await settle();
    assert.equal(await journalOpen(), true); assert.ok(await page.isVisible('#mini'));
    await j.evaluate(() => openVoice('talk', null, 'your journal', { about: 'journal', greeting: 'You left the coat out of it.' })); await settle(); await shot('13-voice'); await j.click('#vend'); await settle(); assert.ok(await page.isVisible('#mini'));
  });
  await step('voice screen: long words never push the circle into the controls or hide the reply', async () => {
    const size = page.viewportSize();
    for (const h of [size.height, 670, 560]) {
      await page.setViewportSize({ width: size.width, height: h });
      await j.evaluate(() => { openVoice('talk', null, 'your journal', { about: 'journal' }); Object.assign(V, { state: 'speaking', heard: 'I think it is something about people who give themselves up for others. '.repeat(8), said: 'That makes sense of why it is the boy who gets you. He is the person nobody came for, and then somebody did. What did it change, seeing it?' }); renderVoice(); });
      await settle(); if (h === 670) await shot('14-voice-long');
      const r = await j.evaluate(() => { const b = q => document.querySelector(q).getBoundingClientRect(); return { opts: b('.vopts').bottom, orb: b('#orb').top, orbEnd: b('#orb').bottom, state: b('#vstate').top, last: b('#vlast'), ai: b('#vlast .ai').top, end: b('#vend').top }; });
      assert.ok(r.orb - r.opts >= 14, `circle clears the controls at ${h}`); assert.ok(r.state >= r.orbEnd); assert.ok(r.end < r.opts, 'End is at the top'); assert.ok(r.last.bottom - r.ai > 50, `reply shows at ${h}`);
      await j.click('#vend'); await settle();
    }
    await page.setViewportSize(size);
  });
  await step('voice screen: when the browser bar covers the bottom, the last words can still be scrolled to', async () => {
    const size = page.viewportSize(), cover = 90; await page.setViewportSize({ width: size.width, height: 670 });
    await page.evaluate(c => { document.getElementById('journal').style.height = innerHeight + c + 'px'; }, cover);
    await j.evaluate(() => { openVoice('talk', null, 'your journal', { about: 'journal' }); Object.assign(V, { state: 'speaking', heard: 'Where were we?', said: 'We had drifted into the animals from the leash, and the lion that has only agreed to be tamed for now. '.repeat(5) }); renderVoice(); });
    await settle(); await shot('16-voice-covered');
    const b = await j.locator('#vlast').boundingBox(); await page.mouse.move(b.x + 50, b.y + 40); await page.mouse.wheel(0, 3000); await settle(); await shot('17-voice-scrolled');
    assert.ok(await j.evaluate(() => document.querySelector('#vlast .ai').getBoundingClientRect().bottom) <= 670); assert.ok((await j.locator('#vend').boundingBox()).y < 100);
    await j.click('#vend'); await page.evaluate(() => { document.getElementById('journal').style.height = ''; }); await page.setViewportSize(size); await settle();
  });
  await step('a walk: lay chapters along places, edit a stop, then walk it or sort images back', async () => {
    await page.evaluate(() => showTab('library')); await settle(); const st = states[name];
    st.entries.n3 = { ...st.entries.n2, id: 'n3', title: 'Three', source: { ...st.entries.n2.source, part: 'Three' } }; await page.evaluate(() => loadShelf()); await settle();
    await page.click('.title-card:has-text("A Longer Book") .tnotes'); await settle(); await page.click('text=+ Lay it out along a walk'); await settle();
    await page.fill('#wkPlaces', 'The blue gate\n\nThe canal\nThe clock'); await page.click('#sheetBody .primary'); await page.waitForSelector('#stops');
    assert.equal(await page.locator('#stops li').count(), 3);
    await page.click('#stops button:has-text("blue gate")'); await settle(); await page.fill('#stMood', 'Freezing'); await page.click('#sheetBody .primary'); await page.waitForSelector('#stops :text("Freezing")'); await shot('18-walk');
    const play = async id => { await j.evaluate(() => { window.say0 = say; say = async () => {}; }); await page.click(id); await j.waitForFunction(() => V.queue.length); await settle();
      const r = await j.evaluate(async () => { const cues = V.queue.map(c => c.cue), l = { pieces: [Promise.resolve({ text: 'The one that begins' })] }; for (const _ of cues) await onHeard(l); return { cues, said: V.said, i: V.i }; });
      await shot('19' + id.slice(1)); await j.evaluate(() => { say = say0; }); await j.click('#vend'); await page.waitForTimeout(700); return r; };
    const w = await play('#walkIt'); assert.equal(w.cues.length, 2); assert.match(w.cues[0], /You’re at The blue gate\. Freezing\. Which chapter/); assert.match(w.cues[1], /The clock/); assert.equal(w.i, 2);
    assert.ok(st.sent.find(x => x.at?.part === 'One'));
    const s = await play('#sortIt'); assert.equal(s.cues.length, 2); assert.match(s.said, /Every one in its place/); assert.ok(st.sent.find(x => x.sort));
    await page.click('#tclose'); await settle();
  });
  await step('the microphone is asked for once per conversation, and let go at the end', async () => {
    const r = await j.evaluate(async () => {
      const md = navigator.mediaDevices, g0 = md.getUserMedia.bind(md), heard0 = onHeard; let asked = 0, last; md.getUserMedia = async c => { asked++; return last = await g0(c); }; onHeard = () => {};
      const wait = ms => new Promise(r => setTimeout(r, ms)), rest = [];
      openVoice('talk', null, 'your journal', { about: 'journal' }); V.log = [];
      for (let i = 0; i < 3; i++) { await listen(); await wait(900); stopListening(false); await wait(200); rest.push(last.getTracks()[0].enabled); }
      const live = last.getTracks()[0].readyState; closeVoice(); onHeard = heard0; md.getUserMedia = g0;
      return { asked, rest, live, after: last.getTracks()[0].readyState, mic: !!mic };
    });
    assert.deepEqual(r, { asked: 1, rest: [false, false, false], live: 'live', after: 'ended', mic: false }); await settle();
  });
  await step('a dead level meter never ends your turn: the recording carries on', async () => {
    const r = await j.evaluate(async () => {
      const heard0 = onHeard; onHeard = () => {}; openVoice('talk', null, 'your journal', { about: 'journal' }); V.log = [];
      const dead = V.ctx = new AudioContext(); await dead.suspend(); dead.resume = () => Promise.resolve();
      await listen(); const l = L; await new Promise(r => setTimeout(r, 3600));
      const out = { same: L === l, recording: l.seg.rec.state, woken: V.ctx !== dead, deaf: V.log.filter(x => x[1] === 'deaf').length >= 2 }; closeVoice(); onHeard = heard0; return out;
    });
    assert.deepEqual(r, { same: true, recording: 'recording', woken: true, deaf: true }); await settle();
  });
  await step('a reply is spoken to the end, even when a sentence sticks or the phone pauses it', async () => {
    const out = await j.evaluate(async () => {
      const l0 = listen, open = $('voice').classList.contains('open'); let over = false, pauses = 0; listen = () => { over = true; };
      $('voice').classList.add('open'); V.log = []; V.unlocked = true;
      const played = []; voiceOut.addEventListener('play', () => { played.push(voiceOut.src.startsWith('blob:') ? 'made' : 'stream'); });
      const q = speakQueue(); ['One sentence that is streamed first.', 'Two.', 'Three is paused.', 'Four.'].forEach(t => q.add(t)); q.end();
      const t0 = Date.now(); while (!over && Date.now() - t0 < 20000) { await new Promise(r => setTimeout(r, 50)); if (!pauses && played.length >= 4 && voiceOut.currentTime > .1) { pauses++; voiceOut.pause(); } }
      const log = V.log.map(x => x[1] + ' ' + x[2]); listen = l0; stopSpeaking(); V.state = 'idle'; if (!open) $('voice').classList.remove('open');
      return { over, played, log, ms: Date.now() - t0 };
    });
    console.log('    ', JSON.stringify(out)); assert.ok(out.over); assert.ok(out.log.some(x => x.startsWith('voice-stuck'))); assert.ok(out.log.includes('voice-end ') || out.played.length >= 4);
    assert.deepEqual(spoken[name].filter(t => /^(Two|Three|Four)/.test(t)), ['Two.', 'Three is paused.', 'Four.']);
  });
  await step('no script errors', async () => assert.deepEqual(errors, []));
  await page.close();
}
await Promise.all([run('phone', { width: 390, height: 844 }, 'light'), run('desktop', { width: 1280, height: 800 }, 'dark')]);
await browser.close(); server.close();
