// Moving around Jabber: Library <-> Journal, player -> Notes -> player, the conversation page.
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
const sec = (id, title) => ({ id, title, file: id + '.mp3', duration: 1800, sentences: [{ text: 'It begins here.', start: 0, end: 4 }] });
const manifests = { essay: { ...essay, sections: [sec('s1', 'On Lanterns')] }, book: { ...other, sections: [sec('s1', 'One'), sec('s2', 'Two')] } };
const src = { id: 'book:essay', title: essay.title, author: essay.author, book: 'essay' };
const makeEntries = () => ({
  n1: { id: 'n1', kind: 'notes', source: src, date: iso(1), updated: now - 2e8, title: 'On Lanterns', keepers: [], partsAt: 1, partsKept: true, turns: [{ role: 'me', text: 'The boys hide the lantern on purpose. '.repeat(8), audio: [] }],
    parts: [{ id: 'p1', title: 'Hidden light', idea: 'Joy is private', image: 'A buttoned coat', points: ['The coat'], mine: [], cue: 'What do they hide?' }] },
  t1: { id: 't1', kind: 'talk', source: src, date: iso(1), updated: now - 9e7, title: 'On Lanterns', keepers: [], turns: Array.from({ length: 12 }, (_, i) => i % 2 ? { role: 'claude', text: `Reply ${i}. ` + 'It is a secret kept in company. '.repeat(3) } : { role: 'me', text: `Thought ${i} about the lantern` }) },
  ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => ['j' + i, { id: 'j' + i, kind: 'journal', date: iso(i), updated: now - i * 864e5, title: 'Day ' + i, keepers: [], turns: [{ role: 'me', text: 'A long day of marking.', audio: [] }] }])),
});
const states = {}; // one journal per run, by access key

const index = entries => Object.values(entries).map(e => ({ id: e.id, kind: e.kind, source: e.source || null, date: e.date, title: e.title, preview: e.turns[0].text.slice(0, 90), parts: (e.parts || []).length, updated: e.updated }));
function api(key, path, body) {
  const { entries, sent } = states[key] ||= { entries: makeEntries(), sent: [] };
  if (path === '/library/index.json') return { books: [essay, other] };
  let m = path.match(/^\/library\/(essay|book)\/manifest\.json$/); if (m) return manifests[m[1]];
  if (path === '/library/_inbox') return { items: [] };
  if (path.startsWith('/library/_progress')) return {};
  if (path.startsWith('/library/_ai/summaries')) return {};
  if (path === '/library/_journal') return index(entries);
  if (path === '/library/_journal/cards') return [{ id: 'p1', entry: 'n1', source: 'On Lanterns', cue: 'What do they hide?', due: now - 1 }];
  if (path === '/library/_journal/life') return { threads: [{ title: 'The paper', status: 'open', history: [{ note: 'Not started' }] }], experiments: [], people: [] };
  if (path === '/library/_journal/letter') return { latest: { week: '2026-12-27', text: 'Dear you.\n\nA week.' }, due: '2026-12-27' };
  m = path.match(/^\/library\/_journal\/e\/(\w+)(?:\/(\w+))?$/);
  if (m && !m[2]) return entries[m[1]];
  if (m?.[2] === 'greet') return { text: 'You left the coat out of it.', at: now };
  if (m?.[2] === 'say') { sent.push(body); const e = entries.t1; if (body.greeting) e.turns.push({ role: 'claude', text: body.greeting }); e.turns.push({ role: 'me', text: body.text }, { role: 'claude', text: 'The coat is the whole point.' }); e.updated = Date.now(); return { say: '', entry: e }; }
}
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), path = decodeURIComponent(url.pathname);
  let body = ''; for await (const c of req) body += c;
  const data = api(url.searchParams.get('key'), path, body && JSON.parse(body));
  if (data) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(data)); }
  try { const f = path.endsWith('/') ? path + 'index.html' : path; const b = await readFile(new URL('.' + f, root)); res.setHeader('content-type', types[f.split('.').pop()] || 'application/octet-stream'); res.end(b); }
  catch { res.statusCode = 404; res.end(); }
}).listen(0);
await new Promise(r => server.once('listening', r));
const base = `http://localhost:${server.address().port}`;

const browser = await chromium.launch();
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
    const lib = await pos(page); await page.click('#journalTab');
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
  await step('Diary and Notes', async () => { await j.click('[data-view=notes]'); assert.ok(await j.isVisible('#recall')); await settle(); await shot('3-notes'); await j.click('[data-view=journal]'); });
  await step('player > Notes opens on the newest part of the conversation', async () => {
    await j.evaluate(() => document.getElementById('libTab').click());
    await page.click('.title-card:has-text("On Lanterns")'); await settle(); await shot('4-player');
    await page.click('#noteBtn'); await j.waitForSelector('#tAloud'); await j.waitForSelector('text=You left the coat out of it.'); await settle();
    assert.ok(await j.evaluate(() => { const s = document.getElementById('scroller'); return s.scrollHeight - s.scrollTop - s.clientHeight < 4; }));
    assert.equal(await page.isVisible('#mini'), false); await shot('5-talk');
  });
  await step('answering the opening line sends it along, once', async () => {
    const { sent } = states[name];
    await j.fill('#input', 'The coat matters.'); await j.click('#send'); await j.waitForSelector('text=The coat is the whole point.');
    assert.equal(sent[0].greeting, 'You left the coat out of it.');
    assert.equal(await j.locator('text=You left the coat out of it.').count(), 1);
    await j.fill('#input', 'Yes.'); await j.click('#send'); await page.waitForTimeout(300); assert.equal(sent[1].greeting, undefined); await shot('6-said');
  });
  await step('closing Notes goes back to the player, over the Library', async () => {
    await j.click('#close'); await page.waitForTimeout(800); assert.equal(await playerOpen(), true); assert.equal(await journalOpen(), false);
  });
  await step('Listen, from notes opened in the Journal, comes back to the notes', async () => {
    await page.click('#close'); await settle(); await page.click('#journalTab'); await j.click('[data-view=notes]'); await settle(); assert.ok(await page.isVisible('#mini')); await shot('7-notes-playing');
    await j.click('.rows [data-id=n1]'); await j.click('#listen'); await settle(); assert.equal(await playerOpen(), true);
    await page.click('#close'); await settle(); assert.equal(await journalOpen(), true); assert.ok(await j.isVisible('#tAloud'));
    await j.click('#close'); await settle(); assert.equal(await playerOpen(), false); assert.ok(await page.isVisible('#mini'));
  });
  await step('voice screen opens and closes; entry page', async () => {
    await j.click('[data-view=journal]'); await j.click('.rows [data-id=j0]'); await settle(); await shot('8-entry'); await j.click('#close'); await settle();
    await j.evaluate(() => openVoice('talk', 'book:essay', 'On Lanterns', { greeting: 'You left the coat out of it.' })); await settle(); await shot('9-voice'); await j.click('#vend'); await settle(); assert.ok(await page.isVisible('#mini'));
  });
  await step('no script errors', async () => assert.deepEqual(errors, []));
  await page.close();
}
await Promise.all([run('phone', { width: 390, height: 844 }, 'light'), run('desktop', { width: 1280, height: 800 }, 'dark')]);
await browser.close(); server.close();
