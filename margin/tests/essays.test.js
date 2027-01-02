// journal/essays.gs against a small stand-in for Google Docs: what goes in Notes, and that your own typing is left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

function world(essays) {
  const files = {}, folders = {}, props = {}, sent = {}; let n = 0;
  const P = { NORMAL: 'n', HEADING2: 'h2' };
  const para = (body, text) => {
    const p = { text, h: P.NORMAL, getType: () => 'PARAGRAPH', asParagraph: () => p, getText: () => p.text, getHeading: () => p.h, setHeading: h => (p.h = h, p), setSpacingAfter: () => p, editAsText: () => t,
      removeFromParent: () => { if (body.kids.length === 1 || body.kids.at(-1) === p) throw new Error('last paragraph'); body.kids.splice(body.kids.indexOf(p), 1); } };
    const t = new Proxy({}, { get: () => () => t }); return p;
  };
  const tab = title => {
    const body = { kids: [], getNumChildren: () => body.kids.length, getChild: i => { if (!body.kids[i]) throw new Error('index'); return body.kids[i]; }, getText: () => body.kids.map(k => k.text).join('\n'), insertParagraph: (i, t) => { if (i < 0 || i > body.kids.length) throw new Error('index'); const p = para(body, t); body.kids.splice(i, 0, p); return p; } };
    body.kids.push(para(body, ''));
    const t = { id: 't' + ++n, title, ranges: [], getId: () => t.id, asDocumentTab: () => t, getBody: () => body, newRange: () => { const els = []; return { addElement: e => els.push(e), build: () => els }; },
      addNamedRange: (name, els) => t.ranges.push({ name, els, getRange: () => ({ getRangeElements: () => els.filter(e => body.kids.includes(e)).map(e => ({ getElement: () => e })) }), remove() { t.ranges.splice(t.ranges.indexOf(this), 1); } }), getNamedRanges: name => t.ranges.filter(r => r.name === name) };
    return t;
  };
  const doc = title => { const d = { id: 'doc' + ++n, title, tabs: [tab('Tab 1')], trashed: false, getId: () => d.id, getUrl: () => 'https://docs.google.com/document/d/' + d.id, getTabs: () => d.tabs, getTab: id => d.tabs.find(t => t.id === id) || null, saveAndClose() {}, isTrashed: () => d.trashed, setTrashed: v => { d.trashed = v; }, moveTo: f => { d.folder = f.name; } }; return files[d.id] = d; };
  const g = {
    console, DocumentApp: { create: doc, openById: id => files[id], ParagraphHeading: P, ElementType: { PARAGRAPH: 'PARAGRAPH', LIST_ITEM: 'LIST_ITEM' } },
    DriveApp: { getFileById: id => files[id], getFolderById: id => folders[id], createFolder: name => { const f = { name, getId: () => 'f', isTrashed: () => false }; return folders.f = f; } },
    Docs: { Documents: { batchUpdate: ({ requests }, id) => ({ replies: requests.map(r => { if (r.updateDocumentTabProperties) { const x = r.updateDocumentTabProperties.tabProperties; files[id].getTab(x.tabId).title = x.title; return {}; } const t = tab(r.addDocumentTab.tabProperties.title); files[id].tabs.push(t); return { addDocumentTab: { tabProperties: { tabId: t.id } } }; }) }) } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { base64Encode: b => b.toString('base64'), computeDigest: (a, t) => createHash('sha256').update(t).digest(), DigestAlgorithm: {}, Charset: {} },
    UrlFetchApp: { fetch: (url, o) => { let out = '{}'; if (o.method === 'get') out = JSON.stringify(essays); else { const id = new URL(url).pathname.split('/').pop(); (sent[id] ||= []).push(JSON.parse(o.payload)); } return { getResponseCode: () => 200, getContentText: () => out }; } },
  };
  props.JABBER_KEY = 'k'; vm.createContext(g); vm.runInContext(readFileSync(new URL('../journal/essays.gs', import.meta.url), 'utf8'), g);
  return { run: () => g.syncEssays(), files, sent };
}
const essay = () => ({ id: 'e1', title: 'On Fences', idea: 'A fence is a tool.', said: [{ id: 'n1-0', text: 'First thought.' }], sections: [
  { title: '1. Limits', note: 'Why choose them?', pieces: [{ id: 'a', text: 'Good fences', from: 'Frost', why: 'Too easy' }] },
  { title: '2. Gates', pieces: [{ id: 'c', text: 'A gate opens.', from: 'X' }] },
  { title: 'To place', pieces: [{ id: 'b', text: 'A door is a fence.', from: 'on a book', mine: true }] }] });
const lines = t => t.getBody().kids.map(k => k.text);

test('essays: one document, two tabs, notes in order; nothing repeated on the next run', () => {
  const es = [essay()], w = world(es); w.run();
  const d = Object.values(w.files)[0]; assert.equal(d.folder, 'Jabber essays'); assert.deepEqual(d.tabs.map(t => t.title), ['Notes', 'Writing']);
  const want = ['The idea', 'A fence is a tool.', '1. Limits', 'Why choose them?', '“Good fences”', 'Frost', 'Too easy', '2. Gates', '“A gate opens.”', 'X', 'To place', 'A door is a fence.', 'You · on a book', 'What you’ve said so far', 'First thought.', ''];
  assert.deepEqual(lines(d.tabs[0]), want); assert.deepEqual(lines(d.tabs[1]), ['']);
  w.run(); assert.deepEqual(lines(d.tabs[0]), want); assert.equal(w.sent.e1.length, 1); assert.equal(Object.keys(w.files).length, 1);
});
test('essays: a piece moves to its section; your own typing and edits stay; your draft is sent', () => {
  const es = [essay()], w = world(es); w.run();
  const d = Object.values(w.files)[0], [notes, writing] = d.tabs, nb = notes.getBody();
  nb.insertParagraph(2, 'Typed by me'); nb.kids.find(k => k.text === '“A gate opens.”').text = '“A gate opens.” I doubt it'; writing.getBody().kids[0].text = 'My first line.';
  const [b] = es[0].sections[2].pieces.splice(0); es[0].sections[0].pieces.push(b); es[0].sections[1].pieces = [];
  w.run();
  const got = lines(notes);
  assert.ok(got.indexOf('A door is a fence.') > got.indexOf('1. Limits') && got.indexOf('A door is a fence.') < got.indexOf('2. Gates')); assert.equal(got.filter(x => x === 'A door is a fence.').length, 1);
  assert.ok(got.includes('Typed by me')); assert.ok(got.includes('“A gate opens.” I doubt it'));
  assert.equal(w.sent.e1.at(-1).text, 'My first line.'); assert.match(w.sent.e1.at(-1).notes, /Typed by me[\s\S]*I doubt it/); assert.doesNotMatch(w.sent.e1.at(-1).notes, /Good fences|First thought/);
  assert.deepEqual(lines(writing), ['My first line.']);
  const kept = lines(notes); d.trashed = true; es[0].idea = 'Changed'; w.run(); assert.deepEqual(lines(notes), kept); assert.equal(Object.keys(w.files).length, 1);
});
