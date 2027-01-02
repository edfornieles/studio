// Jabber essays ⇄ Google Drive
//
// Lives next to diary-sync in the Diary's script project and uses the same JABBER_KEY.
// Every 15 minutes, in a Drive folder called "Jabber essays", it:
//   1. keeps one document per essay, with two tabs: "Notes" and "Writing";
//   2. adds the essay's idea, quotes, thoughts and what you've said about it to Notes;
//   3. sends Writing, and anything you typed yourself in Notes, to Jabber, so Claude has read your draft.
// It never writes in the Writing tab. In Notes it only moves or removes what it put there itself,
// and only while you haven't changed it.
//
// Setup, once:
//   - Services (+ in the left column) → Google Docs API → Add. (It is what creates the tabs.)
//   - Choose "setupEssays" in the toolbar and press Run; allow access when Google asks.

const ESSAYS_AT = 'https://jabber.edfornieles.com/library/_journal/essays';
const ESSAY_IDEA = 'The idea', ESSAY_SAID = 'What you’ve said so far';

function setupEssays() {
  if (typeof Docs === 'undefined') throw new Error('First add the Google Docs API: press + next to Services on the left, choose Google Docs API, then Add.');
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncEssays').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncEssays').timeBased().everyMinutes(15).create();
  syncEssays();
}

function syncEssays() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const failed = [];
    for (const essay of JSON.parse(askEssays_('', { method: 'get' }))) {
      try { syncEssay_(essay, props); } catch (e) { failed.push(`${essay.title}: ${e.message}`); } // one bad document doesn't stop the rest
    }
    if (failed.length) throw new Error(failed.join('\n'));
  } finally { lock.releaseLock(); }
}

function askEssays_(path, options) {
  const key = PropertiesService.getScriptProperties().getProperty('JABBER_KEY');
  if (!key) throw new Error('Add JABBER_KEY under Project Settings → Script properties first.');
  const res = UrlFetchApp.fetch(`${ESSAYS_AT}${path}?key=${encodeURIComponent(key)}`, { ...options, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Jabber said: ' + res.getContentText().slice(0, 200));
  return res.getContentText();
}

function syncEssay_(essay, props) {
  const name = 'essay-' + essay.id;
  let at = JSON.parse(props.getProperty(name) || 'null');
  if (!at) { at = newEssay_(essay, props); props.setProperty(name, JSON.stringify(at)); }
  if (DriveApp.getFileById(at.doc).isTrashed()) return; // you threw the document away: leave it there
  const doc = DocumentApp.openById(at.doc), notes = doc.getTab(at.notes), writing = doc.getTab(at.writing);
  if (!notes || !writing) throw new Error('its Notes or Writing tab is missing');
  const blocks = essayBlocks_(essay), tab = notes.asDocumentTab();
  const draft = writing.asDocumentTab().getBody().getText();
  const before = JSON.stringify(at.put);
  try { putNotes_(tab, blocks, at); } finally { if (JSON.stringify(at.put) !== before) props.setProperty(name, JSON.stringify(at)); }

  const ours = new Set(blocks.flatMap(b => [b.title, ...b.items.flatMap(x => x.paras.map(p => p.text))]));
  const own = bodyParas_(tab.getBody()).map(p => p.getText().trim()).filter(t => t && !ours.has(t)).join('\n');
  const body = JSON.stringify({ text: draft, notes: own, url: doc.getUrl() }), h = essayHash_(body);
  if (at.sent !== h) {
    askEssays_('/' + essay.id, { method: 'put', contentType: 'application/json', payload: body });
    at.sent = h; props.setProperty(name, JSON.stringify(at));
  }
}

function newEssay_(essay, props) {
  const doc = DocumentApp.create(essay.title), id = doc.getId(), file = DriveApp.getFileById(id);
  try {
    const notes = doc.getTabs()[0].getId();
    doc.saveAndClose();
    const made = Docs.Documents.batchUpdate({ requests: [
      { updateDocumentTabProperties: { tabProperties: { tabId: notes, title: 'Notes' }, fields: 'title' } },
      { addDocumentTab: { tabProperties: { title: 'Writing' } } },
    ] }, id);
    file.moveTo(essayFolder_(props));
    return { doc: id, notes, writing: made.replies[1].addDocumentTab.tabProperties.tabId, put: {} };
  } catch (e) { file.setTrashed(true); throw e; } // don't leave a half-made one behind (it is empty)
}

function essayFolder_(props) {
  const id = props.getProperty('ESSAY_FOLDER');
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) { /* gone: start a new one */ } }
  const f = DriveApp.createFolder('Jabber essays');
  props.setProperty('ESSAY_FOLDER', f.getId());
  return f;
}

// Everything Jabber has for the Notes tab, in order: headings, each with its items.
function essayBlocks_(essay) {
  const lines = t => String(t).split(/\n+/).map(x => x.trim()).filter(Boolean);
  const out = [{ title: ESSAY_IDEA, items: essay.idea ? [{ id: 'idea', paras: lines(essay.idea).map(text => ({ text })) }] : [] }];
  essay.sections.forEach(s => out.push({ title: s.title, items: [
    ...(s.note ? [{ id: 'n' + essayHash_(s.title).slice(0, 8), paras: lines(s.note).map(text => ({ text, style: 'note' })) }] : []),
    ...s.pieces.map(x => ({ id: x.id, paras: [
      ...lines(x.mine ? x.text : `“${x.text}”`).map(text => ({ text, style: x.mine ? 'mine' : '' })),
      ...[[x.mine ? 'You' : '', x.from].filter(Boolean).join(' · '), x.why || ''].filter(Boolean).map(text => ({ text, style: 'from' })),
    ] })),
  ] }));
  out.push({ title: ESSAY_SAID, items: essay.said.map(x => ({ id: x.id, paras: lines(x.text).map(text => ({ text })) })) });
  return out.filter(b => b.items.length);
}

function putNotes_(tab, blocks, at) {
  const body = tab.getBody(), now = new Set(blocks.flatMap(b => b.items.map(x => x.id)));
  for (const id of Object.keys(at.put)) if (!now.has(id)) { takeOut_(tab, id, at.put[id]); delete at.put[id]; }
  blocks.forEach((b, n) => {
    for (const item of b.items) {
      const was = at.put[item.id], text = item.paras.map(p => p.text).join('\n'), h = essayHash_(b.title + '\n' + text);
      if (was && was[0] === h) continue;
      if (was) takeOut_(tab, item.id, was);
      let i = headingAt_(body, b.title);
      if (i < 0) { // above the next heading that is there, otherwise at the end
        const next = blocks.slice(n + 1).map(x => headingAt_(body, x.title)).filter(x => x >= 0);
        i = next.length ? Math.min(...next) : body.getNumChildren() - 1;
        body.insertParagraph(i, b.title).setHeading(DocumentApp.ParagraphHeading.HEADING2);
      }
      let end = i + 1;
      while (end < body.getNumChildren() - 1 && !isHeading_(body.getChild(end))) end++;
      const range = tab.newRange();
      item.paras.forEach((p, k) => {
        const el = body.insertParagraph(end + k, p.text);
        el.setHeading(DocumentApp.ParagraphHeading.NORMAL);
        el.setSpacingAfter(k === item.paras.length - 1 ? 14 : 3);
        const t = el.editAsText();
        t.setBold(p.style === 'mine').setItalic(p.style === 'note').setForegroundColor(p.style === 'from' || p.style === 'note' ? '#777777' : '#000000').setFontSize(p.style === 'from' ? 9 : 11);
        range.addElement(el);
      });
      tab.addNamedRange('jabber-' + item.id, range.build());
      at.put[item.id] = [h, essayHash_(text), item.paras.length];
    }
  });
}

// Takes out something this script put in, but only if it still reads exactly as it did.
function takeOut_(tab, id, was) {
  for (const nr of tab.getNamedRanges('jabber-' + id)) {
    const els = nr.getRange().getRangeElements().map(x => x.getElement()).slice(0, was[2]); // never more than was put in
    const paras = els.map(e => e.getType() === DocumentApp.ElementType.PARAGRAPH ? e.asParagraph() : null);
    const same = paras.every(Boolean) && essayHash_(paras.map(p => p.getText()).join('\n')) === was[1];
    nr.remove();
    if (same) els.forEach(e => e.removeFromParent());
  }
}

function bodyParas_(body) {
  const out = [];
  for (let i = 0; i < body.getNumChildren(); i++) {
    const el = body.getChild(i), t = el.getType();
    if (t === DocumentApp.ElementType.PARAGRAPH) out.push(el.asParagraph());
    if (t === DocumentApp.ElementType.LIST_ITEM) out.push(el.asListItem());
  }
  return out;
}
function isHeading_(el) {
  return el.getType() === DocumentApp.ElementType.PARAGRAPH && el.asParagraph().getHeading() !== DocumentApp.ParagraphHeading.NORMAL;
}
function headingAt_(body, title) {
  for (let i = 0; i < body.getNumChildren(); i++) if (isHeading_(body.getChild(i)) && body.getChild(i).asParagraph().getText().trim() === title) return i;
  return -1;
}
function essayHash_(text) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)).slice(0, 12);
}
