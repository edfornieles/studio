// Jabber Journal ⇄ Diary (Google Doc)
//
// Lives inside the Diary (Extensions → Apps Script). Every hour it:
//   1. adds new Jabber Journal diary entries at the top of the Diary, in its own style
//      (bold date and title, then your words), and updates them if you add to them;
//   2. sends the Diary's text to Jabber, so Claude can refer back to older entries.
// Jabber never gets access to your Google account; it only receives the text sent here.
//
// Setup, once:
//   - Project Settings (gear icon) → Script properties → add JABBER_KEY with your Jabber key.
//   - Choose the function "setup" in the toolbar and press Run; allow access when Google asks.

const JABBER = 'https://jabber.edfornieles.com/library/_journal';
const MARK = 'From Jabber Journal'; // Jabber skips blocks with this line, so entries aren't counted twice
const SETTLE_MIN = 30;              // wait this long after an entry's last change before copying it

function setup() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sync').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sync').timeBased().everyHours(1).create();
  sync();
}

function sync() {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('JABBER_KEY');
  if (!key) throw new Error('Add JABBER_KEY under Project Settings → Script properties first.');
  const doc = DocumentApp.getActiveDocument();
  pull(doc, key, props);
  push(doc.getBody().getText(), key, props);
}

// ---- Jabber → Diary ----
function pull(doc, key, props) {
  const res = UrlFetchApp.fetch(`${JABBER}/export?key=${encodeURIComponent(key)}`, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Jabber said: ' + res.getContentText().slice(0, 200));
  const rows = JSON.parse(res.getContentText()); // oldest first
  const done = JSON.parse(props.getProperty('done') || '{}');
  const body = doc.getBody();
  for (const r of rows) {
    if (done[r.id] === r.updated) continue;
    if (Date.now() - r.updated < SETTLE_MIN * 60000) continue;
    const at = removeEntry(doc, body, r.id);
    insertEntry(doc, body, at >= 0 ? at : topIndex(body), r);
    done[r.id] = r.updated;
  }
  props.setProperty('done', JSON.stringify(done));
}

// Where new entries go: just above the newest existing entry (the first dated line).
function topIndex(body) {
  const date = /^\s*((mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?\d{1,2}(st|nd|rd|th)?\b|^\s*\d{1,2}\/\w+\/\d{2,4}/i;
  for (let i = 0; i < body.getNumChildren(); i++) {
    const el = body.getChild(i);
    if (el.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    const t = el.asParagraph().getText();
    if (t.length < 60 && date.test(t)) return i;
  }
  return Math.min(1, body.getNumChildren());
}

function insertEntry(doc, body, at, r) {
  const tz = Session.getScriptTimeZone(), d = new Date(r.date);
  const day = +Utilities.formatDate(d, tz, 'd');
  const suffix = (day % 10 === 1 && day !== 11) ? 'st' : (day % 10 === 2 && day !== 12) ? 'nd' : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
  const head = `${day}${suffix} ${Utilities.formatDate(d, tz, 'MMM yyyy')}${r.title ? ' · ' + r.title : ''}`;
  const els = [];
  const add = (text, style) => {
    const p = body.insertParagraph(at + els.length, text);
    p.setHeading(DocumentApp.ParagraphHeading.NORMAL);
    const t = p.editAsText();
    t.setBold(!!style.bold).setItalic(!!style.italic).setForegroundColor(style.grey ? '#888888' : '#000000');
    if (style.size) t.setFontSize(style.size);
    els.push(p);
  };
  add(head, { bold: true });
  for (const para of r.paragraphs) add(para, {});
  if (r.keepers && r.keepers.length) for (const k of r.keepers) add('— ' + k, { italic: true });
  add(MARK, { italic: true, grey: true, size: 9 });
  add('', {});
  const rb = doc.newRange();
  els.forEach(e => rb.addElement(e));
  doc.addNamedRange('jabber-' + r.id, rb.build());
}

// If the entry was copied before (and has changed since), take the old copy out; returns where it was.
function removeEntry(doc, body, id) {
  const named = doc.getNamedRanges('jabber-' + id);
  if (!named.length) return -1;
  let at = -1;
  for (const nr of named) {
    const els = nr.getRange().getRangeElements().map(x => x.getElement());
    if (els.length && at < 0) at = body.getChildIndex(els[0]);
    nr.remove();
    els.forEach(e => { try { e.removeFromParent(); } catch (x) { /* the last paragraph can't be removed */ } });
  }
  return at;
}

// ---- Diary → Jabber ----
function push(text, key, props) {
  const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8));
  if (props.getProperty('pushed') === hash) return;
  const res = UrlFetchApp.fetch(`${JABBER}/archive?key=${encodeURIComponent(key)}`, {
    method: 'put', contentType: 'text/plain; charset=utf-8', payload: text, muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('Jabber said: ' + res.getContentText().slice(0, 200));
  props.setProperty('pushed', hash);
}
