// Reading a text on the page: highlight a passage, or write or record a note on it. Loaded after the
// main script in index.html and uses its helpers. The server keeps the highlights (/marks) and lays the
// text out in paragraphs (/read); notes go in with your other notes on the same text or chapter.
const R = { t: null, d: null, sel: null, rec: null, ticket: 0 };
const readId = t => t.own?.chars ? t.own.id : t.book && sectionsOf(t).length ? 'book:' + t.book.id : '';
const jcall = async (path, opts = {}) => {
  const r = await fetch(JAPI + path + (path.includes('?') ? q.replace('?', '&') : q), { cache: 'no-store', ...opts }), d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Couldn’t reach Jabber. Try again.');
  return d;
};
const postJSON = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const params0 = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();

// ---------- opening ----------
// where: a chapter's title (or nothing, to pick up where you left off); line: a sentence to open at
function openReader(t, where, line) {
  const id = readId(t); if (!id) return;
  const kept = store.get('jabber-read', {})[t.key];
  R.t = t; R.id = id; R.sel = null;
  raise($('reader')); $('reader').classList.add('open'); document.body.style.overflow = 'hidden';
  loadPage(where ? { part: where } : { i: kept?.i || 0 }, { line, at: where && !(kept && tkey(kept.part) === tkey(where)) ? 0 : kept?.at || 0 });
}
function closeReader() {
  if (R.rec) { say('Finish or cancel the recording first.'); return; }
  keepPlace(); R.ticket++;
  $('reader').classList.remove('open'); const i = layers.indexOf($('reader')); if (i >= 0) layers.splice(i, 1);
  document.body.style.overflow = tabNow === 'journal' || textOpen ? 'hidden' : '';
}
async function loadPage(which, { line, at = 0 } = {}) {
  const ticket = ++R.ticket, el = $('rtext');
  R.d = null; R.sel = null; bar(); el.innerHTML = '<p class="secnote">Opening the page…</p>'; $('rscroll').scrollTop = 0; $('rwhere').textContent = '';
  try {
    const d = await jcall('/read?' + params0({ source: R.id, ...which }));
    if (ticket !== R.ticket) return;
    R.d = d; R.part = d.chapters.length > 1 ? d.chapters[d.i] : '';
    R.text = d.paras.join(' '); R.marks = d.marks.filter(m => tkey(m.part) === tkey(R.part)).map(settle).filter(Boolean);
    drawPage();
    const from = line ? R.text.indexOf(line) : at;
    if (from > 0) { const r = rangeAt(from); if (r) $('rscroll').scrollTop += r.getBoundingClientRect().top - $('rscroll').getBoundingClientRect().top - 24; }
    bar();
  } catch (e) {
    if (ticket !== R.ticket) return;
    el.innerHTML = '<p class="err"></p><button class="more">Try again</button>'; el.firstChild.textContent = e.message;
    el.lastChild.onclick = () => loadPage(which, { line, at });
  }
}
// A highlight is found by its place, or by its words if the text has shifted since.
function settle(m) {
  if (R.text.slice(m.start, m.end) === m.text) return m;
  const i = R.text.indexOf(m.text); return i < 0 ? null : { ...m, start: i, end: i + m.text.length };
}
function drawPage() {
  const d = R.d, el = $('rtext'); el.replaceChildren();
  $('rwhere').textContent = d.chapters.length > 1 ? `${d.i + 1} of ${d.chapters.length}` : '';
  addText(el, 'h1', '', R.part || shortTitle(R.t.title));
  addText(el, 'div', 'by', R.part ? shortTitle(R.t.title) : R.t.author);
  if (!d.paras.length) addText(el, 'p', 'secnote', 'This chapter’s words arrive once it has been narrated.');
  // Each picture goes after the paragraph that ends nearest its place; one at the very start leads.
  const ends = []; d.paras.reduce((a, p) => (ends.push(a + p.length), a + p.length + 1), 0);
  const after = (d.pics || []).map(p => p.at < 20 ? -1 : ends.reduce((b, e, i) => Math.abs(e - p.at) < Math.abs(ends[b] - p.at) ? i : b, 0));
  const pics = i => (d.pics || []).forEach((p, n) => {
    if (after[n] !== i) return;
    const f = addText(el, 'figure', '', ''), im = new Image(p.w, p.h); im.loading = 'lazy'; im.alt = p.caption || 'Picture from the original'; im.src = p.src + q;
    im.onclick = () => { const b = $('rbig'); b.replaceChildren(im.cloneNode()); b.hidden = false; }; f.append(im); if (p.caption) addText(f, 'figcaption', '', p.caption);
  });
  pics(-1);
  let at = 0, i = 0;
  for (const p of d.paras) { const e = addText(el, 'p', 'para', ''); e.dataset.at = at; e.dataset.len = p.length; fillPara(e); at += p.length + 1; pics(i++); }
  if (d.i < d.chapters.length - 1) { const b = addText(el, 'button', 'more', 'Next: ' + d.chapters[d.i + 1]); b.id = 'rnext'; b.onclick = () => { keepPlace(); loadPage({ i: d.i + 1 }); }; }
}
function fillPara(e) {
  const a = +e.dataset.at, z = a + +e.dataset.len, here = R.marks.filter(m => m.start < z && m.end > a);
  const cuts = [...new Set([a, z, ...here.flatMap(m => [Math.max(a, m.start), Math.min(z, m.end)])])].sort((x, y) => x - y);
  e.replaceChildren();
  cuts.slice(0, -1).forEach((c, i) => {
    const s = R.text.slice(c, cuts[i + 1]), m = here.find(m => m.start <= c && m.end >= cuts[i + 1]);
    if (m) { const k = addText(e, 'mark', '', s); k.dataset.id = m.id; } else e.append(s);
  });
}
const repaint = () => $('rtext').querySelectorAll('.para').forEach(fillPara);

// ---------- places in the text ----------
function rangeAt(at) {
  for (const p of $('rtext').querySelectorAll('.para')) {
    let n = at - p.dataset.at; if (n > +p.dataset.len) continue;
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT); let x;
    while ((x = w.nextNode())) { if (n < x.length) { const r = document.createRange(); r.setStart(x, Math.max(0, n)); r.setEnd(x, Math.max(0, n) + 1); return r; } n -= x.length; }
  }
}
function keepPlace() {
  if (!R.d) return;
  const top = $('rscroll').getBoundingClientRect().top + 10, p = [...$('rtext').querySelectorAll('.para')].find(p => p.getBoundingClientRect().bottom > top);
  if (!p) return;
  let lo = 0, hi = +p.dataset.len - 1; // the first character on the screen
  while (lo < hi) { const mid = (lo + hi) >> 1, r = rangeAt(+p.dataset.at + mid); if (r && r.getBoundingClientRect().bottom <= top) lo = mid + 1; else hi = mid; }
  store.set('jabber-read', { ...store.get('jabber-read', {}), [R.t.key]: { i: R.d.i, part: R.part, at: $('rscroll').scrollTop < 20 ? 0 : +p.dataset.at + lo } });
}
function selected() { // the selection, as whole words
  const s = getSelection(); if (!R.d || !s.rangeCount || s.isCollapsed) return null;
  const r = s.getRangeAt(0); let a = null, z = null;
  for (const p of $('rtext').querySelectorAll('.para')) {
    if (!r.intersectsNode(p)) continue;
    const off = (node, o) => { const k = document.createRange(); k.selectNodeContents(p); k.setEnd(node, o); return k.toString().length; };
    const base = +p.dataset.at, from = p.contains(r.startContainer) ? off(r.startContainer, r.startOffset) : 0, to = p.contains(r.endContainer) ? off(r.endContainer, r.endOffset) : +p.dataset.len;
    if (to <= from) continue;
    a ??= base + from; z = base + to;
  }
  if (a === null) return null;
  const T = R.text, word = c => c !== undefined && /[\p{L}\p{N}’'-]/u.test(c);
  while (a < z && /\s/.test(T[a])) a++; while (z > a && /\s/.test(T[z - 1])) z--;
  if (z <= a) return null;
  while (a > 0 && word(T[a]) && word(T[a - 1])) a--; while (z < T.length && word(T[z - 1]) && word(T[z])) z++;
  return { start: a, end: z, text: T.slice(a, z) };
}
let selTimer = 0;
document.addEventListener('selectionchange', () => {
  if (!$('reader').classList.contains('open') || R.rec) return;
  clearTimeout(selTimer);
  const s = selected();
  if (s) { R.sel = s; bar(); } else selTimer = setTimeout(() => { if (!$('sheet').classList.contains('open') && !selected()) { R.sel = null; bar(); } }, 350); // a tap on the bar can clear it first
});

// ---------- the bar ----------
let sayTimer = 0;
function say(text, act, fn) {
  clearTimeout(sayTimer); const el = $('rsay'); el.hidden = false; el.textContent = text;
  if (act) addText(el, 'button', '', act).onclick = () => { el.hidden = true; fn(); };
  if (!act || act !== 'Try again') sayTimer = setTimeout(() => { el.hidden = true; }, 6000);
}
function bar() {
  const el = $('rbar'), b = (text, id, fn) => { const x = addText(el, 'button', '', text); x.id = id; x.onpointerdown = e => e.preventDefault(); x.onclick = fn; return x; };
  el.replaceChildren(); el.hidden = !R.d?.paras.length && !R.rec;
  if (R.rec) {
    addText(el, 'span', 'time', R.rec.label()); b('Cancel', 'rcancel', () => endRec(false)); b('Done', 'rdone', () => endRec(true)).className = 'on';
    return;
  }
  const s = R.sel;
  if (s) b('Highlight', 'rhl', () => { mark(s); clearSel(); });
  b('Write a note', 'rnote', () => writeNote(s)); b('Record', 'rrec', () => record(s));
  if (s && shelf.own.some(x => x.writing)) b('Essay', 'ressay', () => sendToEssay(s.text));
  if (!s) b('Notes', 'rnotes', () => { keepPlace(); openNotesOn(textBy(x => x.key === R.t.key) || R.t, R.part); });
}
function clearSel() { getSelection().removeAllRanges(); R.sel = null; bar(); }

// ---------- highlights ----------
async function mark(s) {
  const m = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), part: R.part, start: s.start, end: s.end, text: s.text }, at = { id: R.id, part: R.part };
  if (R.marks.some(x => x.start <= m.start && x.end >= m.end)) return;
  const before = R.marks;
  R.marks = [...before.filter(x => !(x.start >= m.start && x.end <= m.end)), m]; repaint();
  try { await jcall('/marks?' + params0({ source: at.id }), postJSON(m)); }
  catch (e) { if (R.id === at.id && R.part === at.part) { R.marks = before; repaint(); } say('The highlight wasn’t saved.', 'Try again', () => mark(s)); }
}
async function unmark(m) {
  closeSheet(); const before = R.marks; R.marks = before.filter(x => x.id !== m.id); repaint();
  try { await jcall('/marks?' + params0({ source: R.id, id: m.id }), { method: 'DELETE' }); } catch (e) { R.marks = before; repaint(); say(e.message); }
}
$('rtext').onclick = e => {
  const k = e.target.closest('mark'); if (!k || R.rec || !getSelection().isCollapsed) return;
  const m = R.marks.find(x => x.id === k.dataset.id); if (!m) return;
  openSheet(el => {
    addText(el, 'h2', '', 'Highlighted'); addText(el, 'p', 'rquote', m.text);
    const ul = addText(el, 'ul', 'rows', ''), line = (t, fn) => { const b = addText(addText(ul, 'li', '', ''), 'button', '', t); b.onclick = fn; };
    line('Write a note on it', () => writeNote(m)); line('Record a note on it', () => { closeSheet(); record(m); });
    if (shelf.own.some(x => x.writing)) line('Use in an essay', () => sendToEssay(m.text));
    line('Remove the highlight', () => unmark(m));
  });
};

// ---------- notes ----------
// Notes join the ones you already have on this text or chapter. One at a time, so the first one of a
// new set has been made before the next is added to it.
let noteQueue = Promise.resolve();
function addNote(at, send) {
  return noteQueue = noteQueue.catch(() => {}).then(async () => {
    const t = textBy(x => x.key === at.key), n = t && noteOn(t, at.part);
    const e = await send(n?.id || 'new'); await loadShelf();
    if (at.sel) { if (R.t?.key === at.key && R.part === at.part) mark(at.sel); else jcall('/marks?' + params0({ source: at.source }), postJSON({ ...at.sel, id: undefined, part: at.part })).catch(() => {}); }
    return e;
  });
}
const spot = sel => ({ key: R.t.key, source: R.id, part: R.part, sel: sel ? { start: sel.start, end: sel.end, text: sel.text } : null });
function writeNote(sel) {
  const at = spot(sel);
  openSheet(el => {
    addText(el, 'h2', '', 'Your note'); if (sel) addText(el, 'p', 'rquote', sel.text);
    const t = addText(el, 'textarea', 'note-in', ''); t.id = 'rnIn'; t.rows = 5; t.setAttribute('aria-label', 'Your note');
    const err = addText(el, 'p', 'err', ''), b = addText(el, 'button', 'primary', 'Save');
    b.onclick = async () => {
      const text = t.value.trim(); if (!text) return;
      b.disabled = true; err.textContent = '';
      try {
        await addNote(at, id => jcall(`/e/${id}/text`, postJSON({ text, kind: 'notes', source: at.source, part: at.part, quote: at.sel?.text })));
        closeSheet(); clearSel(); say('Saved with your notes.');
      } catch (e) { b.disabled = false; err.textContent = e.message; }
    };
    setTimeout(() => t.focus(), 250);
  });
}
async function record(sel) {
  if (R.rec || R.asking) return;
  const at = spot(sel); R.asking = true; pause();
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { say('Jabber needs the microphone. Allow it in your browser’s settings, then try again.'); return; }
  finally { R.asking = false; }
  if (!$('reader').classList.contains('open')) { stream.getTracks().forEach(t => t.stop()); return; }
  const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(t => window.MediaRecorder?.isTypeSupported?.(t)) || '';
  const r = R.rec = { at, stream, blobs: [], started: Date.now(), label: () => { const s = Math.floor((Date.now() - r.started) / 1000); return `Recording ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; } };
  // Pieces of five minutes, so a long note still fits what the server can transcribe.
  const piece = () => {
    const m = r.m = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32000 }), bits = [];
    m.ondataavailable = e => e.data.size && bits.push(e.data);
    m.onstop = () => { r.blobs.push(new Blob(bits, { type: (m.mimeType || type || 'audio/mp4').split(';')[0] })); if (r.ended) { stream.getTracks().forEach(t => t.stop()); r.finish(); } else piece(); };
    m.start(1000); clearTimeout(r.cut); r.cut = setTimeout(() => m.state === 'recording' && m.stop(), 5 * 60e3);
  };
  r.done = new Promise(ok => { r.finish = ok; });
  piece(); getSelection().removeAllRanges(); R.sel = null; bar();
  stream.getTracks()[0].onended = () => { if (R.rec === r) endRec(true); }; // the phone took the microphone: keep what there is
  r.tick = setInterval(() => { const s = $('rbar').querySelector('.time'); if (s) s.textContent = r.label(); }, 500);
  r.wake = await navigator.wakeLock?.request('screen').catch(() => null);
  if (r.ended) r.wake?.release();
}
async function endRec(keep) {
  const r = R.rec; if (!r) return;
  r.ended = true; clearInterval(r.tick); clearTimeout(r.cut); r.wake?.release?.(); R.rec = null; bar();
  if (r.m.state !== 'inactive') r.m.stop(); else { r.stream.getTracks().forEach(t => t.stop()); r.finish(); }
  if (!keep) return;
  say('Writing down what you said…', ''); clearTimeout(sayTimer);
  await r.done; sendRec(r, r.blobs.filter(b => b.size > 1500));
}
async function sendRec(r, blobs) {
  if (!blobs.length) return say('Nothing was recorded. Try again.');
  const { at } = r;
  try {
    const e = await addNote(at, async id => {
      let e; id = r.entry || id;
      while (blobs.length) {
        const qs = r.entry ? 'cont=1' : params0({ kind: 'notes', source: at.source, part: at.part, quote: at.sel?.text.slice(0, 1500) });
        e = await jcall(`/e/${id}/audio?${qs}`, { method: 'POST', headers: { 'content-type': blobs[0].type }, body: blobs[0] });
        id = r.entry = e.id; blobs.shift();
      }
      return e;
    });
    const said = e.turns.at(-1)?.text || '';
    say(said ? `Saved: “${said.length > 90 ? said.slice(0, 90).trim() + '…' : said}”` : 'Saved the recording, but no words were heard in it.');
  } catch (e) { say('Your recording hasn’t been saved yet.', 'Try again', () => { say('Saving…'); sendRec(r, blobs); }); }
}
function sendToEssay(text) {
  const from = [R.t.author, shortTitle(R.t.title), R.part].filter(Boolean).join(', ');
  openSheet(el => {
    addText(el, 'h2', '', 'Use in an essay'); addText(el, 'p', 'rquote', text);
    const ul = addText(el, 'ul', 'rows', ''), err = addText(el, 'p', 'err', '');
    for (const s of shelf.own.filter(x => x.writing)) {
      const b = addText(addText(ul, 'li', '', ''), 'button', '', s.title);
      b.onclick = async () => {
        b.disabled = true;
        try { plans[s.id] = await jcall('/plans/' + s.id, postJSON({ text, from, mine: false })); closeSheet(); clearSel(); say(`It’s in “${s.title}”, under “To place”.`); }
        catch (e) { b.disabled = false; err.textContent = e.message; }
      };
    }
  });
}

// ---------- the top of the page ----------
$('rbig').onclick = () => { $('rbig').hidden = true; };
$('rclose').innerHTML = I.down; $('rclose').onclick = closeReader;
$('rwhere').onclick = () => { if (R.d?.chapters.length > 1 && !R.rec) openSheet(el => { addText(el, 'h2', '', 'Chapters'); const ul = addText(el, 'ul', 'rows', ''); R.d.chapters.forEach((c, i) => row(ul, { n: i + 1, text: c, cls: i === R.d.i ? 'on' : '', onclick: () => { closeSheet(); keepPlace(); loadPage({ i }); } })); }); };
const sizes = [16, 18, 20, 23, 26];
const setSize = n => { $('rtext').style.fontSize = n + 'px'; };
setSize(store.get('jabber-read-size', 18));
$('rsize').onclick = () => { keepPlace(); const at = store.get('jabber-read', {})[R.t.key]?.at, n = sizes[(sizes.indexOf(store.get('jabber-read-size', 18)) + 1) % sizes.length]; store.set('jabber-read-size', n); setSize(n); const r = at && rangeAt(at); if (r) $('rscroll').scrollTop += r.getBoundingClientRect().top - $('rscroll').getBoundingClientRect().top - 10; };
let placeTimer = 0;
$('rscroll').addEventListener('scroll', () => { clearTimeout(placeTimer); placeTimer = setTimeout(() => { if ($('reader').classList.contains('open')) keepPlace(); }, 600); }, { passive: true });
// From the player: the chapter and sentence you're listening to.
$('readBtn').onclick = () => {
  const t = book && textBy(x => x.ids.includes('book:' + book.id)); if (!t) return;
  const s = m.sections[idx], own = t.own?.chars, at = audio.currentTime;
  const line = at > 5 && at < (audio.duration || s.duration) - 5 && sentences.find(x => at < x.end + 0.3); // once finished, it opens where you left the page
  pause(); openReader(t, own || sectionsOf(t).length > 1 ? s.title : '', line?.text);
};
