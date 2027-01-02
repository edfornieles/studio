// Serves the Margin/Jabber static files from Workers KV (binding: FILES).
// Supports HTTP Range requests, which iOS Safari needs for <audio>.
const TYPES = { gs: 'text/plain; charset=utf-8', sh: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', py: 'text/plain; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', webmanifest: 'application/manifest+json', mp3: 'audio/mpeg',
  png: 'image/png', jpg: 'image/jpeg', pdf: 'application/pdf', md: 'text/markdown; charset=utf-8', svg: 'image/svg+xml',
  m4a: 'audio/mp4', webm: 'audio/webm', ogg: 'audio/ogg', wav: 'audio/wav',
};

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const MAX_PDF = 24 * 1024 * 1024; // KV values are limited to 25 MB

// Inbox: links and PDFs waiting to be turned into books. Items live in KV as
// library/_inbox/<id>.json (+ <id>.pdf). generator/process-inbox.py picks them
// up, updates their status, and publishes the finished book to the library.
async function inbox(req, env, url) {
  const prefix = 'library/_inbox/';
  const id = url.pathname.split('/')[3];
  if (req.method === 'GET') {
    const list = await env.FILES.list({ prefix });
    const items = await Promise.all(list.keys.filter(k => k.name.endsWith('.json')).map(k => env.FILES.get(k.name, 'json')));
    return json({ items: items.filter(Boolean).sort((a, b) => b.created - a.created), narrator: await env.FILES.get(SEEN, 'json') });
  }
  if (req.method === 'DELETE' && id) {
    await env.FILES.delete(prefix + id + '.json');
    await Promise.all(['.pdf', '.txt', '.book'].map(x => env.FILES.delete(prefix + id + x)));
    return json({ ok: true });
  }
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const type = req.headers.get('content-type') || '';
  let item;
  if (type.startsWith('application/pdf')) {
    const body = await req.arrayBuffer();
    if (body.byteLength > MAX_PDF) return json({ error: 'That PDF is over 24 MB, too big for now.' }, 413);
    if (new TextDecoder().decode(body.slice(0, 5)) !== '%PDF-') return json({ error: 'That file is not a PDF.' }, 400);
    await env.FILES.put(prefix + newId + '.pdf', body);
    item = { id: newId, kind: 'pdf', name: (url.searchParams.get('name') || 'Untitled.pdf').slice(0, 200), size: body.byteLength };
  } else {
    const body = await req.json().catch(() => ({}));
    if (typeof body.text === 'string') { // pasted text (for sites that block downloads, paywalls, notes)
      const text = body.text.trim();
      if (text.length < 200) return json({ error: 'Paste a bit more text (at least a paragraph).' }, 400);
      if (text.length > 2000000) return json({ error: 'That text is too long.' }, 413);
      await env.FILES.put(prefix + newId + '.txt', text);
      const title = (body.title || '').trim() || text.split('\n').find(l => l.trim()).trim().slice(0, 90);
      item = { id: newId, kind: 'text', name: title.slice(0, 200), title: title.slice(0, 200), size: text.length };
      Object.assign(item, { status: 'queued', detail: 'Waiting for the narrator', created: Date.now() });
      await env.FILES.put(prefix + newId + '.json', JSON.stringify(item));
      await env.FILES.put(BELL, newId);
      return json(item, 201);
    }
    let found = null;
    if (typeof body.find === 'string') { // "find me X": Claude searches the web for a readable copy, then it's added like a link
      const ask = body.find.trim().slice(0, 600);
      if (ask.length < 3) return json({ error: 'Say what to look for.' }, 400);
      found = await findText(env, ask);
      if (!found.found || !found.url) return json({ error: found.note || 'Couldn’t find a readable copy of that.', note: found.note }, 404);
      body.url = found.url;
    }
    const link = body.url;
    let u;
    try { u = new URL(link); } catch { return json({ error: 'That doesn’t look like a link.' }, 400); }
    if (!/^https?:$/.test(u.protocol)) return json({ error: 'Only http(s) links work.' }, 400);
    item = { id: newId, kind: 'url', name: u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/$/, ''), url: u.href };
    if (found) Object.assign(item, { name: (found.title + (found.author ? ' · ' + found.author : '')).slice(0, 200) || item.name, found: { ask: body.find.slice(0, 600), title: found.title, author: found.author, site: u.hostname.replace(/^www\./, ''), note: found.note } });
  }
  Object.assign(item, { status: 'queued', detail: 'Waiting for the narrator', created: Date.now() });
  await env.FILES.put(prefix + newId + '.json', JSON.stringify(item));
  await env.FILES.put(BELL, newId);
  return json(item, 201);
}

// The narrator: a program on the owner's Mac (generator/install.sh) that turns inbox items into
// audiobooks. It has its own key, which opens the inbox and the audiobooks and nothing else: no
// diary, notes or settings. It asks for the bell (one cheap read) and looks in the inbox when it changes.
const BELL = 'library/_narrator/bell', SEEN = 'library/_narrator/seen.json', NKEYS = 'library/_narrator/keys.json';
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
async function narrator(req, env, path, url) {
  const given = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const keys = (await env.FILES.get(NKEYS, 'json')) || [];
  const rest = path.slice('/library/_narrator/'.length);
  if (rest === 'join' && req.method === 'POST') { // installing: the owner's key gets the machine a key of its own
    if (!env.ACCESS_KEY || given !== env.ACCESS_KEY) return json({ error: 'That key isn’t right.' }, 401);
    const key = 'n_' + [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.FILES.put(NKEYS, JSON.stringify([...keys, await sha(key)].slice(-3)));
    return json({ key });
  }
  if (!given || !keys.includes(await sha(given))) return json({ success: false, errors: ['key'] }, 401);
  if (rest === 'bell') {
    const seen = await env.FILES.get(SEEN, 'json'), machine = (url.searchParams.get('machine') || '').slice(0, 60);
    if (!seen || seen.machine !== machine || Date.now() - seen.at > 15 * 60000) await env.FILES.put(SEEN, JSON.stringify({ at: Date.now(), machine }));
    return json({ bell: await env.FILES.get(BELL) });
  }
  // The same shape as Cloudflare's storage API, so the generator's scripts work either way.
  const m = rest.match(/^storage\/kv\/namespaces\/jabber\/(keys|values\/(.+))$/);
  const ok = k => /^library\/(index\.json$|_inbox\/|[a-z0-9][a-z0-9-]*\/)/.test(k) && !k.includes('..');
  const key = m?.[2] || url.searchParams.get('prefix') || '';
  if (!m || !ok(key)) return json({ success: false, errors: ['not allowed'] }, 403);
  if (m[1] === 'keys') return json({ success: true, result: (await env.FILES.list({ prefix: key })).keys.map(k => ({ name: k.name })) });
  if (req.method === 'GET') { const b = await env.FILES.get(key, 'stream'); return b ? new Response(b, { headers: { 'cache-control': 'no-store' } }) : json({ success: false }, 404); }
  if (req.method === 'PUT') { await env.FILES.put(key, await req.arrayBuffer()); return json({ success: true }); }
  if (req.method === 'DELETE') { await env.FILES.delete(key); return json({ success: true }); }
  return json({ success: false }, 405);
}

// Search the web for the text someone describes ("Solnit's essay on walking"), and pick
// a page with the whole text freely readable, so the narrator can fetch it.
const FIND_SCHEMA = { type: 'object', additionalProperties: false, required: ['found', 'url', 'title', 'author', 'note'], properties: {
  found: { type: 'boolean', description: 'True only if you found a page with the full text, readable without a login or paywall.' },
  url: { type: 'string', description: 'The page with the full text (the article itself, not a search page, review or summary). Empty if not found.' },
  title: { type: 'string' }, author: { type: 'string', description: 'Empty if unknown.' },
  note: { type: 'string', description: 'One short sentence for them: what you found and where (e.g. "The 2014 essay from Harper\'s, full text on the magazine\'s site."), or, if not found, why (paywalled, only in a book, not online) and what they could do instead.' },
} };
async function findText(env, ask) {
  const messages = [{ role: 'user', content: `Find this text online so it can be turned into an audiobook: "${ask}"\n\nSearch the web, then check the best candidate with web fetch to make sure the full text is on the page and readable without a login or paywall. Prefer the original publisher; otherwise an official or author's copy. Do not use pirated copies of books. If it is a whole book that isn't legitimately free online, say so.` }];
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 6 }, { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 4, max_content_tokens: 20000 }];
  for (let turn = 0; turn < 4; turn++) {
    const data = await claude(env, { max_tokens: 6000, output_config: { effort: 'low', ...jsonOut(FIND_SCHEMA) }, tools, messages });
    if (data.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: data.content }); continue; }
    const t = textOf(data), m = t.match(/\{[\s\S]*\}\s*$/);
    try { return JSON.parse(m ? m[0] : t); } catch { return { found: false, note: 'The search didn’t come back clearly. Try describing it differently.' }; }
  }
  return { found: false, note: 'The search took too long. Try being more specific.' };
}

let keysCache = null, keysAt = 0;
async function listenerFor(env, key) {
  if (!key) return null;
  if (env.ACCESS_KEY && key === env.ACCESS_KEY) return 'owner';
  if (!keysCache || Date.now() - keysAt > 60000) { keysCache = (await env.FILES.get('library/_keys.json', 'json')) || {}; keysAt = Date.now(); }
  const name = keysCache[key];
  return name ? String(name).replace(/[^a-z0-9-]/gi, '').toLowerCase() || null : null;
}

// Listening progress, one JSON document per listener and book:
// library/_progress/<listener>/<book>.json. The app merges it with what the
// device has, so phone, Home Screen app and laptop resume at the same place.
async function progress(req, env, path, listener) {
  const book = path.split('/')[3]?.replace(/\.json$/, '');
  if (!book || !/^[a-z0-9-]+$/i.test(book)) return json({ error: 'book' }, 400);
  const key = `library/_progress/${listener}/${book}.json`;
  if (req.method === 'GET') return json((await env.FILES.get(key, 'json')) || {});
  if (req.method === 'PUT') {
    const body = await req.text();
    if (body.length > 400000) return json({ error: 'too large' }, 413);
    try { JSON.parse(body); } catch { return json({ error: 'json' }, 400); }
    await env.FILES.put(key, body);
    return json({ ok: true });
  }
  return json({ error: 'method' }, 405);
}

// Backup (owner only, read only): the list of everything kept, or one file from it. Used by
// journal/backup.gs. Access keys, the Anthropic key and the inbox are left out.
async function backup(env, path, listener) {
  if (listener !== 'owner') return json({ error: 'Only the library owner can make backups.' }, 403);
  const ok = k => k.startsWith('library/') && !/^library\/_(secrets|keys|inbox|backup|narrator)/.test(k);
  const name = path.slice('/library/_backup/'.length);
  if (name) {
    const body = ok(name) && await env.FILES.get(name, 'stream');
    return body ? new Response(body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } }) : new Response('Not found', { status: 404 });
  }
  const files = [];
  for (let cursor; ;) {
    const r = await env.FILES.list({ prefix: 'library/', cursor });
    files.push(...r.keys.map(k => k.name).filter(ok));
    if (r.list_complete) return json({ files });
    cursor = r.cursor;
  }
}

// Settings (owner only). The Anthropic API key is write-only: it is checked
// against Anthropic, stored in KV under library/_secrets/ (never served), and
// only "set / last 4 characters" is ever returned. A Worker secret named
// ANTHROPIC_API_KEY, if present, takes precedence.
const SECRET_KEY = 'library/_secrets/anthropic_api_key';
async function anthropicKey(env) {
  return env.ANTHROPIC_API_KEY || (await env.FILES.get(SECRET_KEY)) || null;
}
async function settings(req, env, listener) {
  if (listener !== 'owner') return json({ error: 'Only the library owner can change settings.' }, 403);
  if (req.method === 'GET') {
    const k = await anthropicKey(env);
    return json({ anthropic: k ? { set: true, last4: k.slice(-4), source: env.ANTHROPIC_API_KEY ? 'worker secret' : 'settings' } : { set: false } });
  }
  if (req.method === 'DELETE') { await env.FILES.delete(SECRET_KEY); return json({ ok: true }); }
  if (req.method !== 'PUT') return json({ error: 'method' }, 405);
  const { anthropicKey: k } = await req.json().catch(() => ({}));
  if (!k || !/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k.trim())) return json({ error: 'That doesn’t look like an Anthropic API key (it starts with sk-ant-).' }, 400);
  const check = await fetch('https://api.anthropic.com/v1/models?limit=1', { headers: { 'x-api-key': k.trim(), 'anthropic-version': '2026-10-21' } });
  if (check.status === 401 || check.status === 403) return json({ error: 'Anthropic rejected that key. Check it was copied in full and is active.' }, 400);
  if (!check.ok) return json({ error: `Couldn’t verify the key right now (Anthropic returned ${check.status}). Try again in a minute.` }, 502);
  await env.FILES.put(SECRET_KEY, k.trim());
  return json({ ok: true, last4: k.trim().slice(-4) });
}

// ---------- AI: chapter summaries, book overview, Reflect conversations, notes ----------
// Claude is called from here with the owner's key, so it works from any device.
// Chapter text comes from library/<book>/text/<sid>.txt (small, so it stays
// cheap to read); summaries are cached in library/_summaries/<book>/.
const MODEL = 'claude-opus-5-5';

const FAST_MODEL = 'claude-sonnet-5-6';
const plain = t => String(t).replace(/[*_#`]+/g, '').replace(/\s+/g, ' ').trim(); // spoken text: no markdown marks
async function claude(env, body) {
  const key = await anthropicKey(env);
  if (!key) throw Object.assign(new Error('No Anthropic API key yet. Add one in Settings.'), { status: 412 });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01', // if a safety classifier declines, retry on a fallback model
    },
    body: JSON.stringify({ model: MODEL, fallbacks: 'default', ...body }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.error?.message || `Claude returned ${r.status}`), { status: r.status === 429 ? 429 : 502 });
  if (data.stop_reason === 'refusal') throw Object.assign(new Error('Claude declined this request.'), { status: 422 });
  return data;
}
const textOf = data => (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
const jsonOut = schema => ({ format: { type: 'json_schema', schema } });

async function chapterText(env, book, sid) {
  return env.FILES.get(`library/${book}/text/${sid}.txt`);
}
async function bookInfo(env, book) {
  const idx = (await env.FILES.get('library/index.json', 'json')) || { books: [] };
  return idx.books.find(b => b.id === book) || { title: book, author: '' };
}

const SUMMARY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['line', 'summary', 'ideas'],
  properties: {
    line: { type: 'string', description: 'One sentence, at most 22 words, saying what this chapter is.' },
    summary: { type: 'string', description: '3-4 plain sentences: what the chapter argues, describes or proposes.' },
    ideas: { type: 'array', items: { type: 'string' }, description: '3 key ideas, one short sentence each.' },
  },
};

async function summary(env, book, sid, force) {
  const cacheKey = `library/_summaries/${book}/${sid}.json`;
  if (!force) { const hit = await env.FILES.get(cacheKey, 'json'); if (hit) return hit; }
  const text = await chapterText(env, book, sid);
  if (!text) throw Object.assign(new Error('No text for this chapter yet.'), { status: 404 });
  const info = await bookInfo(env, book);
  const data = await claude(env, {
    max_tokens: 4000,
    output_config: { effort: 'low', ...jsonOut(SUMMARY_SCHEMA) },
    system: 'You write short, accurate summaries of book chapters for someone who is listening to the audiobook. Describe what the text itself says, in plain language, without praise or padding. If the chapter is mostly a score, instructions, a list or a letter, say so plainly.',
    messages: [{ role: 'user', content: `Book: ${info.title}${info.author ? ' (' + info.author + ')' : ''}\n\nChapter text:\n<chapter>\n${text.slice(0, 180000)}\n</chapter>` }],
  });
  const out = { ...JSON.parse(textOf(data)), sid, made: Date.now() };
  await env.FILES.put(cacheKey, JSON.stringify(out));
  return out;
}

const OVERVIEW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['overview', 'themes', 'map'],
  properties: {
    overview: { type: 'string', description: 'One paragraph (5-7 sentences) on what the book is and does.' },
    themes: { type: 'array', items: { type: 'string' }, description: '4-6 recurring themes, a short phrase each.' },
    map: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['part', 'line'], properties: { part: { type: 'string' }, line: { type: 'string' } } }, description: 'The book in 3-8 parts: which chapters, and one line on each part.' },
  },
};

async function overview(env, book, force) {
  const cacheKey = `library/_summaries/${book}/_overview.json`;
  if (!force) { const hit = await env.FILES.get(cacheKey, 'json'); if (hit) return hit; }
  const man = await env.FILES.get(`library/${book}/manifest.json`, 'json');
  if (!man) throw Object.assign(new Error('Unknown book'), { status: 404 });
  const lines = [];
  for (const s of man.sections) {
    const sm = await env.FILES.get(`library/_summaries/${book}/${s.id}.json`, 'json');
    lines.push(`${s.id} · ${s.title}${sm ? ': ' + sm.summary : ''}`);
  }
  const data = await claude(env, {
    max_tokens: 6000,
    output_config: { effort: 'low', ...jsonOut(OVERVIEW_SCHEMA) },
    system: 'You write a clear overview of a book for someone listening to it as an audiobook, from its chapter list and chapter summaries. Plain language, no praise.',
    messages: [{ role: 'user', content: `Book: ${man.title}${man.author ? ' (' + man.author + ')' : ''}\n\nChapters and summaries:\n${lines.join('\n')}` }],
  });
  const out = { ...JSON.parse(textOf(data)), made: Date.now() };
  await env.FILES.put(cacheKey, JSON.stringify(out));
  return out;
}

async function ai(req, env, path, listener, url) {
  const parts = path.split('/').slice(3); // ['summary', book, sid] etc.
  try {
    if (parts[0] === 'summary' && req.method === 'GET') return json(await summary(env, parts[1], parts[2], url.searchParams.get('force') && listener === 'owner'));
    if (parts[0] === 'overview' && req.method === 'GET') return json(await overview(env, parts[1], url.searchParams.get('force') && listener === 'owner'));
    if (parts[0] === 'summaries' && req.method === 'GET') { // all cached chapter summaries for a book (for the chapter list)
      const list = await env.FILES.list({ prefix: `library/_summaries/${parts[1]}/` });
      const out = {};
      await Promise.all(list.keys.filter(k => !k.name.endsWith('_overview.json')).map(async k => { const v = await env.FILES.get(k.name, 'json'); if (v) out[v.sid] = { line: v.line }; }));
      return json(out);
    }
    return json({ error: 'unknown' }, 404);
  } catch (e) {
    return json({ error: e.message }, e.status || 500);
  }
}

// ---------- Journal: speak, Claude listens, keepers ----------
// Per listener, under library/_journal/<listener>/:
//   index.json       [{id, date, title, preview, kept, updated}]  newest first
//   e/<id>.json      {id, date, title, turns:[{role:'me'|'claude', text, audio:[file]}], keepers:[...]}
//   a/<file>         the recordings (kept, so you can hear yourself back)
//   cards.json       accepted keepers, with a review schedule (used by part 2)
const MAX_AUDIO = 24 * 1024 * 1024;
const AUDIO_EXT = { 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const err = (message, status) => Object.assign(new Error(message), { status });

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function transcribe(env, buf, names = '') {
  if (!env.AI) throw err('Transcription is not switched on.', 503);
  const r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
    audio: b64(buf), task: 'transcribe', language: 'en', vad_filter: true,
    initial_prompt: 'A spoken journal entry. Names that may come up: Jabber, Claude, Mother, Rachel Cusk, Coventry, Piaget, Kegan' + (names ? ', ' + names : '') + '.',
  });
  return (r?.text || '').trim();
}

function entryPreview(e) {
  if (e.kind === 'notes' && e.parts?.length) return e.parts.map(p => p.title).join(' · ').slice(0, 220);
  const s = (e.turns.find(t => t.role === 'me' && t.text)?.text || '').trim();
  return s.length <= 140 ? s : s.slice(0, 140).replace(/\s+\S*$/, '') + '…';
}

async function saveEntry(env, L, e) {
  e.updated = Date.now();
  await env.FILES.put(`library/_journal/${L}/e/${e.id}.json`, JSON.stringify(e));
  const key = `library/_journal/${L}/index.json`;
  const idx = ((await env.FILES.get(key, 'json')) || []).filter(x => x.id !== e.id);
  idx.unshift({ id: e.id, kind: e.kind || 'journal', source: e.source ? { id: e.source.id, title: e.source.title, author: e.source.author || "", part: e.source.part || "" } : null, date: e.date, title: e.title || '', preview: entryPreview(e),
    kept: e.keepers.filter(k => k.status === 'kept').length, parts: (e.parts || []).length, partsKept: !!e.partsKept, updated: e.updated });
  idx.sort((a, b) => b.date.localeCompare(a.date) || b.updated - a.updated);
  await env.FILES.put(key, JSON.stringify(idx));
}

async function loadEntry(env, L, id, create) {
  if (id === 'new' && create) {
    const kind = ['journal', 'notes', 'talk'].includes(create.kind) ? create.kind : 'journal';
    const source = create.source ? await resolveSource(env, L, create.source) : null;
    if (create.source && !source) throw err('Unknown source.', 400);
    if (source && create.part) source.part = String(create.part).slice(0, 200);
    const about = !source && create.about === 'journal' ? { about: 'journal', title: 'Your journal' } : {};
    return { id: newId(), kind, source, date: new Date().toISOString(), title: '', turns: [], keepers: [], ...about };
  }
  if (!/^[a-z0-9]+$/.test(id || '')) throw err('bad entry', 400);
  const e = await env.FILES.get(`library/_journal/${L}/e/${id}.json`, 'json');
  if (!e) throw err('No such entry.', 404);
  return e;
}

const REPLY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply', 'title', 'keepers', 'about'],
  properties: {
    about: {
      type: 'object', additionalProperties: false, required: ['source', 'chapter'],
      description: 'If this entry is mainly notes on one book, essay or text (retelling or analysing it, chapter by chapter), which one. Leave both empty for a diary entry, even one that mentions a book in passing.',
      properties: {
        source: { type: 'string', description: 'The title of the text, exactly as in the list of their texts if it is there; otherwise as they say it. Empty if not notes.' },
        chapter: { type: 'string', description: 'The chapter or essay, exactly as in the list if it is there. Empty if unclear.' },
      },
    },
    reply: { type: 'string', description: 'What you say back. Usually 1-3 sentences, ending with at most one question. Under 70 words.' },
    title: { type: 'string', description: 'A title of 1-4 words for the entry so far, plain and specific (no date, no quotes, no colon).' },
    keepers: {
      type: 'array', description: 'New things worth remembering from what they said (0-3). Leave empty if nothing is worth keeping yet.',
      items: {
        type: 'object', additionalProperties: false, required: ['text', 'cue'],
        properties: {
          text: { type: 'string', description: 'The point, in their own voice (first person), as close to their words as possible. One or two sentences.' },
          cue: { type: 'string', description: 'A question that prompts them to rebuild the point from memory without giving it away.' },
        },
      },
    },
  },
};

// ---------- the Google Doc diary ----------
// A script inside their Google Doc diary sends its whole text here (PUT /archive) and collects new
// Jabber diary entries (GET /export). The text is split into dated entries so a journal reply can
// draw on the older ones. Jabber never holds Google credentials.
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const JABBER_MARK = 'From Jabber Journal';
function dateHead(line) {
  const t = line.replace(/[*_]/g, '').trim();
  if (!t || t.length > 60) return null;
  let m = t.match(/^(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th|t)?\b(?:\s*(?:of\s+)?[\s/.-]*([a-z]{3,9}|\d{1,2})\b)?(?:[\s/.,-]*(\d{4}|\d{2})\b)?/i);
  if (m && (m[1] || m[3])) {
    const mo = m[3] ? (/^\d+$/.test(m[3]) ? +m[3] : MONTHS[m[3].slice(0, 3).toLowerCase()]) : 0;
    if (m[3] && !(mo >= 1 && mo <= 12)) return null;
    if (+m[2] < 1 || +m[2] > 31) return null;
    return { day: +m[2], month: mo || 0, year: m[4] ? (m[4].length === 2 ? 2000 + +m[4] : +m[4]) : 0, label: t };
  }
  m = t.match(/^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?\b/i);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()] && +m[2] <= 31) return { day: +m[2], month: MONTHS[m[1].slice(0, 3).toLowerCase()], year: m[3] ? +m[3] : 0, label: t };
  return null;
}
function parseArchive(text) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const out = []; let cur = null, year = 0, prevMonth = 0;
  const firstYear = lines.map(dateHead).find(h => h?.year)?.year || new Date().getFullYear();
  year = firstYear;
  const close = () => { if (cur) { cur.text = cur.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(); delete cur.lines; if (cur.text.length > 40 && !cur.text.includes(JABBER_MARK)) out.push(cur); } };
  for (const line of lines) {
    const h = dateHead(line);
    if (h) {
      close();
      if (h.year) year = h.year;
      else if (h.month && prevMonth && h.month > prevMonth) year -= 1; // newest first: a later month further down is the year before
      const month = h.month || prevMonth;
      if (month) prevMonth = month;
      cur = { label: h.label, date: month ? `${year}-${String(month).padStart(2, '0')}-${String(h.day).padStart(2, '0')}` : `${year}`, lines: [] };
    } else if (cur) cur.lines.push(line);
  }
  close();
  return out;
}
const STOP = new Set('the a an and or but if then so to of in on at for with from by as is was were be been am are i me my we our you your it its this that these those there here have has had do did does not no just like really very about what which who when where how why can could would should will one some more much also get got feel felt think thought know thing things way day today yesterday going go'.split(' '));
const words = t => String(t).toLowerCase().match(/[a-z][a-z']{2,}/g)?.filter(w => !STOP.has(w)) || [];
// Meaning-based search: each diary entry is cut into ~1500-character pieces and embedded once, on import.
const EMBED = '@cf/baai/bge-base-en-v1.5';
async function embed(env, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const r = await env.AI.run(EMBED, { text: texts.slice(i, i + 50) });
    out.push(...r.data);
  }
  return out;
}
const f32 = v => { const a = new Float32Array(v), b = new Uint8Array(a.buffer); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const unf32 = s => { const b = Uint8Array.from(atob(s), c => c.charCodeAt(0)); return new Float32Array(b.buffer); };
async function indexArchive(env, L, entries) {
  const pieces = [];
  entries.forEach((e, i) => { for (let k = 0; k < e.text.length; k += 1500) pieces.push({ e: i, t: e.text.slice(k, k + 1500) }); });
  const vecs = await embed(env, pieces.map(p => `${entries[p.e].label}\n${p.t}`));
  await env.FILES.put(`library/_journal/${L}/archive-vec.json`, JSON.stringify(pieces.map((p, i) => [p.e, f32(vecs[i])])));
  return pieces.length;
}
const archCache = {};
async function loadArchive(env, L) {
  const arch = await env.FILES.get(`library/_journal/${L}/archive.json`, 'json');
  if (!arch?.entries?.length) return null;
  if (archCache[L]?.at !== arch.at) {
    const vec = (await env.FILES.get(`library/_journal/${L}/archive-vec.json`, 'json')) || [];
    archCache[L] = { at: arch.at, arch, vec: vec.map(([ei, s]) => [ei, unf32(s)]) };
  }
  return archCache[L];
}
// The newest entries at the top of the Diary (it is written newest first), whatever they're about.
async function diaryRecent(env, L, n = 3) {
  const a = await loadArchive(env, L);
  return a ? a.arch.entries.slice(0, n).map(e => `[${e.date} · ${e.label}]\n${e.text.slice(0, 2500)}`).join('\n\n') : '';
}
// keep: entries already brought into this conversation stay in it, so what was quoted can still be seen
async function diaryRefs(env, L, text, n = 4, min = 0.55, skip = 0, keep = null) {
  const a = await loadArchive(env, L);
  if (!a?.vec.length || (!String(text).trim() && !keep?.length)) return '';
  const { arch, vec } = a;
  const keyOf = e => e.date + '|' + e.label, at = new Map(arch.entries.map((e, i) => [keyOf(e), i]));
  const kept = (keep || []).map(k => at.get(k)).filter(i => i !== undefined);
  if (!String(text).trim()) return kept.map(i => arch.entries[i]).map(e => `[${e.date} · ${e.label}]\n${e.text.slice(0, 1800)}`).join('\n\n');
  const [q] = await embed(env, [String(text).slice(0, 2000)]);
  const best = new Map();
  for (const [ei, v] of vec) { if (ei < skip) continue; let d = 0; for (let i = 0; i < v.length; i++) d += v[i] * q[i]; if (d > (best.get(ei) || 0)) best.set(ei, d); }
  let ids = [...best].sort((a, b) => b[1] - a[1]).slice(0, n).filter(([, d]) => d > min).map(([ei]) => ei);
  if (keep) { ids = [...new Set([...kept, ...ids])].slice(-12); keep.splice(0, keep.length, ...ids.map(i => keyOf(arch.entries[i]))); }
  return ids.map(ei => arch.entries[ei]).map(e => `[${e.date} · ${e.label}]\n${e.text.slice(0, 1800)}`).join('\n\n');
}
// ---------- threads, experiments, people ----------
// One small record of their life as the journal sees it, updated from each diary entry (in Jabber or
// written by hand in the Diary) and from conversations about the journal.
//  threads: unresolved matters that keep coming back (the Mother text, a decision, a worry)
//  experiments: small concrete changes they chose to try, with check-ins and a review
//  people: people, projects and places, with what has been said about them
const LIFE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['threads', 'experiments', 'people'],
  properties: {
    threads: { type: 'array', description: 'Unresolved matters in this text: new ones, or ones already open that it moves on. Only things that matter beyond today. Use an existing title exactly when it is the same thread.', items: { type: 'object', additionalProperties: false, required: ['title', 'status', 'note'], properties: {
      title: { type: 'string', description: '2-6 words, e.g. "Writing the Mother text".' },
      status: { type: 'string', enum: ['open', 'moved', 'stalled', 'resolved'] },
      note: { type: 'string', description: 'One sentence on where it stands now, in plain words.' } } } },
    experiments: { type: 'array', description: 'Small experiments: one they clearly agreed to try (start), or what this text says about one already running (checkin), or their decision after trying it (keep/adjust/drop). Never invent one they did not choose.', items: { type: 'object', additionalProperties: false, required: ['title', 'action', 'plan', 'did', 'note'], properties: {
      title: { type: 'string', description: 'Short name; an existing title exactly when it is the same experiment.' },
      action: { type: 'string', enum: ['start', 'checkin', 'keep', 'adjust', 'drop'] },
      plan: { type: 'string', description: 'For start or adjust: the concrete thing, e.g. "First hour of the day on the Mother text, before any coding". Otherwise empty.' },
      did: { type: 'string', enum: ['yes', 'partly', 'no', ''], description: 'For a checkin: did it happen.' },
      note: { type: 'string', description: 'One sentence.' } } } },
    people: { type: 'array', description: 'People, projects and places that matter in this text (not passing mentions), with one line on what is said about them.', items: { type: 'object', additionalProperties: false, required: ['name', 'kind', 'note'], properties: {
      name: { type: 'string', description: 'As they would write it; an existing name exactly when it is the same.' },
      kind: { type: 'string', enum: ['person', 'project', 'place'] },
      note: { type: 'string' } } } },
  },
};
const lifeKey = L => `library/_journal/${L}/life.json`;
async function getLife(env, L) { return (await env.FILES.get(lifeKey(L), 'json')) || { threads: [], experiments: [], people: [] }; }
function lifeSummary(life, full = false) {
  const open = life.threads.filter(t => t.status !== 'resolved');
  const exp = life.experiments.filter(x => x.status === 'active' || full);
  const lines = [];
  if (open.length) lines.push('Open threads:\n' + open.map(t => `- ${t.title} (${t.status}, since ${t.opened}): ${t.history.at(-1)?.note || ''}${full ? '\n  ' + t.history.slice(-5).map(h => `${h.date}: ${h.note}`).join('\n  ') : ''}`).join('\n'));
  if (full) { const done = life.threads.filter(t => t.status === 'resolved').slice(-10); if (done.length) lines.push('Resolved threads:\n' + done.map(t => `- ${t.title} (resolved ${t.history.at(-1)?.date})`).join('\n')); }
  if (exp.length) lines.push('Experiments:\n' + exp.map(x => `- ${x.title} [${x.status}, since ${x.started}]: ${x.plan}${x.checkins.length ? ' · check-ins: ' + x.checkins.slice(-6).map(c => `${c.date} ${c.did || '?'}${c.note ? ' (' + c.note + ')' : ''}`).join('; ') : ' · no check-ins yet'}${x.review ? ' · review: ' + x.review : ''}`).join('\n'));
  const ppl = life.people.slice().sort((a, b) => b.notes.length - a.notes.length).slice(0, full ? 40 : 15);
  if (ppl.length) lines.push('People and projects:\n' + ppl.map(p => `- ${p.name} (${p.kind}): ${p.notes.slice(full ? -3 : -1).map(n => `${n.date}: ${n.note}`).join(' / ')}`).join('\n'));
  return lines.join('\n\n');
}
async function updateLife(env, L, text, date, where) {
  if (!String(text).trim()) return null;
  const life = await getLife(env, L);
  const data = await claude(env, { model: FAST_MODEL, max_tokens: 2500, output_config: { effort: 'low', ...jsonOut(LIFE_SCHEMA) },
    system: 'You keep a small record from someone\'s diary: open threads, the small experiments they are trying, and the people and projects in their life. Read the text and report only what it adds or changes. Be sparing: most entries add 0-2 threads and a few people. Use existing titles and names exactly when the same thing comes up again. Write every note to them in the second person ("You want to…", "Your father…"), never "the writer" or "they". Plain, neutral wording; no judgement, no therapy-speak. Only record an experiment as started when they clearly commit to trying something specific from now on.',
    messages: [{ role: 'user', content: `What is recorded so far:\n${lifeSummary(life) || '(nothing yet)'}\n\nNew text (${where}, ${date}):\n${String(text).slice(0, 30000)}` }] });
  const out = JSON.parse(textOf(data));
  const same = (a, b) => a.toLowerCase().trim() === b.toLowerCase().trim();
  for (const t of out.threads || []) {
    let th = life.threads.find(x => same(x.title, t.title));
    if (!th) { if (t.status === 'resolved') continue; th = { id: newId(), title: t.title, opened: date, status: 'open', history: [] }; life.threads.push(th); }
    th.status = t.status === 'moved' ? 'open' : t.status; th.history.push({ date, note: t.note, where });
    th.history = th.history.slice(-30);
  }
  for (const x of out.experiments || []) {
    let ex = life.experiments.find(e => same(e.title, x.title));
    if (!ex) { if (x.action !== 'start') continue; ex = { id: newId(), title: x.title, plan: x.plan, started: date, status: 'active', checkins: [], review: '' }; life.experiments.push(ex); continue; }
    if (x.action === 'checkin') ex.checkins.push({ date, did: x.did, note: x.note, where });
    if (x.action === 'adjust') { ex.plan = x.plan || ex.plan; ex.review = x.note; ex.checkins.push({ date, did: '', note: 'Adjusted: ' + x.note, where }); }
    if (x.action === 'keep' || x.action === 'drop') { ex.status = x.action === 'keep' ? 'kept' : 'dropped'; ex.review = x.note; ex.ended = date; }
    ex.checkins = ex.checkins.slice(-40);
  }
  for (const p of out.people || []) {
    let pp = life.people.find(x => same(x.name, p.name));
    if (!pp) { pp = { name: p.name, kind: p.kind, notes: [] }; life.people.push(pp); }
    pp.notes.push({ date, note: p.note, where }); pp.notes = pp.notes.slice(-40);
  }
  life.updated = Date.now();
  await env.FILES.put(lifeKey(L), JSON.stringify(life));
  return life;
}

// ---------- the Sunday letter ----------
// Written once a week (Sunday) from the week's journal, diary, notes, recall and the record above.
const lastSunday = (d = new Date()) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); x.setUTCDate(x.getUTCDate() - x.getUTCDay()); return x.toISOString().slice(0, 10); };
async function writeLetter(env, L, week) {
  const base = `library/_journal/${L}/`;
  const end = Date.parse(week + 'T23:59:59Z'), start = end - 7 * 86400000;
  const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
  const inWeek = idx.filter(x => { const t = Date.parse(x.date); return t > start && t <= end || (x.updated > start && x.updated <= end); });
  const parts = [];
  for (const x of inWeek.slice(0, 20)) {
    const e = await env.FILES.get(base + 'e/' + x.id + '.json', 'json'); if (!e) continue;
    const said = e.turns.filter(t => t.role === 'me').map(t => t.text).join(' ').slice(0, 6000);
    parts.push(`[${x.date.slice(0, 10)} · ${x.kind || 'journal'}${x.source ? ' on ' + x.source.title + (x.source.part ? ', ' + x.source.part : '') : ''} · ${x.title}]\n${said}`);
  }
  const a = await loadArchive(env, L);
  const diary = (a?.arch.entries || []).filter(e => e.date.length === 10 && Date.parse(e.date) > start && Date.parse(e.date) <= end).map(e => `[${e.date} · Diary, by hand]\n${e.text.slice(0, 5000)}`);
  const cards = (await env.FILES.get(base + 'cards.json', 'json')) || [];
  const recall = cards.flatMap(c => (c.history || []).filter(h => h.at > start && h.at <= end).map(h => `${c.source ? c.source + ': ' : ''}${c.title || c.cue} — ${['not yet', 'a fragment', 'nearly', 'got it'][h.score]}`));
  const life = await getLife(env, L);
  if (!parts.length && !diary.length && !recall.length) return null;
  const data = await claude(env, { max_tokens: 3000, output_config: { effort: 'medium' },
    system: `You write a short weekly letter to someone about their own week, from their journal, their handwritten diary, their reading notes and their memory practice. It is read aloud on a Sunday walk, so write flowing prose, no headings or lists, 350-550 words, addressed to them as "you", warm but never gushing, honest, specific, with dates. Cover: what the week was about in their own words; which threads moved and which stalled; how any experiment went (plainly: what happened, what seemed to help); what they read and what stayed with them in recall; and one or two connections between their life and their reading that they may not have made themselves. End with one gentle question or suggestion for the week ahead, which may be a small experiment if one suggests itself. No therapy-speak, no praise inflation. Plain text.`,
    messages: [{ role: 'user', content: `The week ending Sunday ${week}.\n\nThe record (threads, experiments, people):\n${lifeSummary(life, true) || '(empty)'}\n\nJabber entries this week:\n${parts.join('\n\n') || '(none)'}\n\nDiary entries written by hand this week:\n${diary.join('\n\n') || '(none)'}\n\nRecall practice this week:\n${recall.join('\n') || '(none)'}` }] });
  const letter = { week, at: Date.now(), text: textOf(data).trim() };
  const all = (await env.FILES.get(base + 'letters.json', 'json')) || [];
  await env.FILES.put(base + 'letters.json', JSON.stringify([letter, ...all.filter(x => x.week !== week)].slice(0, 104)));
  return letter;
}

// ---------- paragraphs for the Diary ----------
// A spoken entry arrives as one long run. Split it into paragraphs WITHOUT changing a word: only the
// places between sentences are chosen (by Claude if available, otherwise by a simple rule), and the
// result is checked to be the same text.
function sentencesOf(text) {
  const t = String(text).replace(/\s+/g, ' ').trim(), out = [];
  let last = 0; const re = /[.!?…]+["”’)]*\s+(?=["“‘(]?[A-Z0-9])/g; let m;
  while ((m = re.exec(t))) { out.push(t.slice(last, m.index + m[0].length).trim()); last = m.index + m[0].length; }
  if (last < t.length) out.push(t.slice(last).trim());
  return out.filter(Boolean);
}
const TURNS = /^(so|and then|but|it'?s funny|i guess|anyway|although|okay|ok|well|also|now|then|maybe|i think|i don'?t know|actually|still|meanwhile|on the other hand|in a way|what i|the other|another|yesterday|today|tomorrow|this morning|last night)\b/i;
function ruleBreaks(ss) {
  const b = [0]; let len = 0, n = 0;
  ss.forEach((x, i) => {
    if (i && ((n >= 3 && len >= 350 && TURNS.test(x)) || len >= 750)) { b.push(i); len = 0; n = 0; }
    len += x.length; n++;
  });
  return b;
}
const PARA_SCHEMA = { type: 'object', additionalProperties: false, required: ['starts'], properties: { starts: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the sentences that begin a new paragraph (0 is always first).' } } };
async function paragraphs(env, text) {
  const ss = sentencesOf(text);
  if (ss.length < 4) return { paras: [ss.join(' ')], byClaude: true };
  let starts = null;
  try {
    const data = await claude(env, { model: FAST_MODEL, max_tokens: 600, output_config: { effort: 'low', ...jsonOut(PARA_SCHEMA) },
      system: 'You divide a spoken diary entry (a speech transcript) into paragraphs, the way a careful editor would for a diary: a new paragraph where the subject or train of thought turns, usually every 3 to 8 sentences. You only choose where paragraphs start; you never change, add or remove words.',
      messages: [{ role: 'user', content: ss.map((x, i) => `[${i}] ${x}`).join('\n') }] });
    starts = JSON.parse(textOf(data)).starts;
  } catch { /* no Claude: use the rule */ }
  starts = [...new Set([0, ...(starts || ruleBreaks(ss))].filter(i => Number.isInteger(i) && i >= 0 && i < ss.length))].sort((a, b) => a - b);
  const paras = starts.map((st, k) => ss.slice(st, starts[k + 1] ?? ss.length).join(' '));
  const same = paras.join(' ').replace(/\s+/g, ' ') === String(text).replace(/\s+/g, ' ').trim();
  return { paras: same ? paras : [String(text).replace(/\s+/g, ' ').trim()], byClaude: !!starts };
}

// ---------- reading a text on the page ----------
// Narrated text is kept as one long run, so its paragraphs are chosen once per chapter, between sentences
// (the words never change), and kept in library/_read/. Highlights are {id, part, start, end, text}, counted
// in characters from the start of the chapter, with one space between paragraphs.
async function layOut(env, text) {
  const ss = sentencesOf(text), CHUNK = 90, parts = [];
  for (let i = 0; i < ss.length; i += CHUNK) parts.push(ss.slice(i, i + CHUNK));
  let sure = true;
  const starts = (await Promise.all(parts.map(async (p, n) => {
    let s;
    try {
      const data = await claude(env, { model: FAST_MODEL, max_tokens: 4000, output_config: { effort: 'low', ...jsonOut(PARA_SCHEMA) },
        system: 'A published text has lost its paragraph breaks. Say where its paragraphs most likely began, the way its author or editor would have set it: where the subject, scene, speaker or step of the argument changes, usually every 3 to 7 sentences, and on each new speaker in dialogue. You only choose where paragraphs start; you never change, add or remove words.',
        messages: [{ role: 'user', content: p.map((x, i) => `[${i}] ${x}`).join('\n') }] });
      s = JSON.parse(textOf(data)).starts;
    } catch { sure = false; s = ruleBreaks(p); }
    return s.filter(i => Number.isInteger(i) && i >= 0 && i < p.length && (i || !n)).map(i => i + n * CHUNK);
  }))).flat();
  const at = [...new Set([0, ...starts])].sort((a, b) => a - b);
  return { paras: at.map((st, k) => ss.slice(st, at[k + 1] ?? ss.length).join(' ')), sure };
}
const flat = x => String(x || '').replace(/\s+/g, ' ').trim();
const plainKey = x => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// The chapter's own title, when the text opens with it (it is the heading on the page).
const dropTitle = (text, title) => { const t = flat(text), n = flat(title).length; for (const end of [n + 1, n]) if (n && plainKey(t.slice(0, end)) === plainKey(title)) return t.slice(end).trim(); return t; };
async function readable(env, L, id, want) {
  const pick = names => Math.min(Math.max(0, typeof want === 'string' ? names.findIndex(t => plainKey(t) === plainKey(want)) : want), Math.max(0, names.length - 1));
  const src = await resolveSource(env, L, id);
  if (!src || src.writing) throw err('No such text.', 404);
  const clean = x => String(x || '').replace(/[\x00-\x1f]+/g, ' ').trim();
  if (src.book) {
    const man = await env.FILES.get(`library/${src.book}/manifest.json`, 'json'), secs = (man?.sections || []).filter(s => s.kind !== 'notes');
    const i = pick(secs.map(s => s.title)), sec = secs[i];
    const raw = sec && await env.FILES.get(`library/${src.book}/text/${sec.id}.txt`);
    const head = { title: src.title, author: src.author, chapters: secs.map(s => clean(s.title)), i, pics: [] };
    if (!raw) return { ...head, paras: [], waiting: true };
    const text = dropTitle(raw, clean(sec.title)), cut = flat(raw).length - text.length;
    // Pictures from the original (generator/pictures.py), each with its place in the text.
    head.pics = ((await env.FILES.get(`library/${src.book}/pictures.json`, 'json')) || []).filter(p => p.sec === sec.id)
      .map(p => ({ src: `/library/${src.book}/${p.file}`, w: p.w, h: p.h, caption: p.caption || '', at: Math.max(0, p.at - cut) }));
    const k = `library/_read/${src.book}/${sec.id}.json`, old = await env.FILES.get(k, 'json');
    if (old && old.paras.join(' ') === text) return { ...head, paras: old.paras };
    const { paras, sure } = await layOut(env, text);
    if (paras.join(' ') !== text) return { ...head, paras: [text] };
    if (sure) await env.FILES.put(k, JSON.stringify({ paras }));
    return { ...head, paras };
  }
  const text = (await env.FILES.get(`library/_journal/${L}/src/${src.id}.txt`)) || '', chs = (await ownSources(env, L)).find(x => x.id === src.id)?.chapters || [];
  const i = pick(chs.map(c => c.title)), ch = chs[i];
  const paras = [];
  for (const p of (ch ? text.slice(ch.start, ch.end) : text).split(/\n\s*\n/).map(flat).filter(Boolean)) {
    // a page break in the middle of a sentence isn't a paragraph
    if (paras.length && /[\p{Ll},;–—-]$/u.test(paras.at(-1)) && /^\p{Ll}/u.test(p)) paras[paras.length - 1] += ' ' + p; else paras.push(p);
  }
  if (paras.length > 1 && plainKey(paras[0]) === plainKey(ch?.title || src.title)) paras.shift();
  return { title: src.title, author: src.author, chapters: chs.length ? chs.map(c => clean(c.title)) : [src.title], i, paras, ...(paras.length ? {} : { waiting: true }) };
}
// Kept by title, as an audiobook and an uploaded text of the same title are one text in the Library.
const marksKey = (L, src) => `library/_journal/${L}/marks/${encodeURIComponent(plainKey(src.title)).slice(0, 300)}.json`;
const getMarks = async (env, L, id) => { const src = await resolveSource(env, L, id); return (src && await env.FILES.get(marksKey(L, src), 'json')) || []; };
// What they said, with the passage they were pointing at.
const saidOf = t => (t.quote ? `[On the passage “${t.quote}”] ` : '') + (t.text || '');

// Long spoken turns get paragraph breaks for reading (the words themselves never change).
async function paraTurns(env, e) {
  for (const t of e.turns) {
    if (t.role !== 'me' || !t.text || t.text.length < 600) continue;
    const h = [...t.text].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
    if (t.paras?.h === h) continue;
    const p = await paragraphs(env, t.text).catch(() => null);
    if (p && p.paras.length > 1) t.paras = { h, list: p.paras }; else delete t.paras;
  }
}
// The end of a spoken diary conversation: refresh the title and keepers, and the record of threads.
const WRAP_SCHEMA = { type: 'object', additionalProperties: false, required: ['title', 'keepers'], properties: { title: REPLY_SCHEMA_TITLE(), keepers: REPLY_SCHEMA_KEEPERS() } };
function REPLY_SCHEMA_TITLE() { return REPLY_SCHEMA.properties.title; }
function REPLY_SCHEMA_KEEPERS() { return REPLY_SCHEMA.properties.keepers; }
async function journalWrap(env, L, e) {
  const known = e.keepers.filter(k => k.status !== 'suggested').map(k => `- ${k.text}`).join('\n');
  const data = await claude(env, { model: FAST_MODEL, max_tokens: 1500, output_config: { effort: 'low', ...jsonOut(WRAP_SCHEMA) },
    system: 'A spoken diary conversation has just ended. Give the entry a plain, specific title of 1-4 words, and suggest 0-3 new "keepers": things from what THEY said (not the listener) worth carrying for months, such as an insight, a decision or a connection. Do not repeat keepers they already have. Each keeper is written in their voice ("I…"), with a recall question.',
    messages: [{ role: 'user', content: `Keepers already kept:\n${known || '(none)'}\n\nThe conversation:\n${e.turns.map(t => (t.role === 'claude' ? 'Listener: ' : 'Them: ') + t.text).join('\n')}` }] });
  const out = JSON.parse(textOf(data));
  if (out.title) e.title = out.title;
  e.keepers = e.keepers.filter(k => k.status !== 'suggested').concat((out.keepers || []).slice(0, 3).map(k => ({ id: newId(), text: k.text, cue: k.cue, status: 'kept' })));
  return e;
}

async function journalReply(env, L, e) {
  const idx = (await env.FILES.get(`library/_journal/${L}/index.json`, 'json')) || [];
  const recent = idx.filter(x => x.id !== e.id).slice(0, 8).map(x => `${x.date.slice(0, 10)}: ${x.title || x.preview}`).join('\n');
  const own = await ownSources(env, L), lib = ((await env.FILES.get('library/index.json', 'json')) || { books: [] }).books;
  const texts = [...own.map(x => `- ${x.title}${x.author ? ' by ' + x.author : ''}${x.chapters?.length ? ': ' + x.chapters.map(c => c.title).join('; ') : ''}`), ...lib.map(b => `- ${b.title}${b.author ? ' by ' + b.author : ''} (audiobook)`)].join('\n');
  const known = e.keepers.filter(k => k.status !== 'suggested').map(k => `- (${k.status}) ${k.text}`).join('\n');
  const isJ = (e.kind || 'journal') === 'journal';
  const lifeTxt = isJ ? lifeSummary(await getLife(env, L).catch(() => ({ threads: [], experiments: [], people: [] }))) : '';
  const [recentDiary, refs] = isJ ? await Promise.all([diaryRecent(env, L).catch(() => ''), diaryRefs(env, L, e.turns.filter(t => t.role === 'me').map(t => t.text).join(' '), 4, 0.55, 3).catch(() => '')]) : ['', ''];
  const convo = e.turns.map(t => ({ role: t.role === 'claude' ? 'assistant' : 'user', content: saidOf(t) || '(silence)' }));
  // The API needs alternating turns starting with the user; merge any runs.
  const msgs = [];
  for (const m of convo) { if (msgs.length && msgs.at(-1).role === m.role) msgs.at(-1).content += '\n\n' + m.content; else msgs.push({ ...m }); }
  if (!msgs.length || msgs[0].role !== 'user') msgs.unshift({ role: 'user', content: '(starting an entry)' });
  if (msgs.at(-1).role !== 'user') { if (e.turns.length) return e; throw err('Say something first.', 400); } // already answered (a repeated request)
  const data = await claude(env, {
    max_tokens: 2500,
    output_config: { effort: 'low', ...jsonOut(REPLY_SCHEMA) },
    system: [
      { type: 'text', text: `You are the listener in Jabber Journal, a spoken journal. The person talks (their words reach you as a speech transcript, so forgive transcription slips) and you answer briefly, like a good friend who is paying attention: notice the thing that seems to matter and say something about it, in one to three sentences. Ask a question only when there is one you want answered; often there is not, and a remark is better company. No advice unless asked, no therapy-speak, no praise, no summaries of what they just said. Plain text, no markdown.

The journal also exists to help them remember. They believe it is better to remember slowly than not at all, and they read and listen to books (in the Jabber app) and want to keep the ideas. So also suggest "keepers": the one to three things from what they said that are worth carrying for months, such as an insight, an idea from a book and what they made of it, a decision, or a connection. Ordinary news about their day is not a keeper unless it carries meaning. Do not repeat keepers they already have or have dropped. It is fine to suggest none.

Today is ${new Date().toISOString().slice(0, 10)}.${e.kind === 'notes' ? `

These are NOT journal entries: they are notes on a text${e.source ? ` (${e.source.title}${e.source.author ? ' by ' + e.source.author : ''}${e.source.part ? ', ' + e.source.part : ''})` : ''}. Reply in one or two sentences: point to something that seems unclear, thin or missing from their account, or ask what they made of one part. Return no keepers (they will chunk the notes into parts instead). The title should name the section of the text (1-4 words).` : ''}` },
      { type: 'text', text: `Their texts (for "about"):\n${texts || '(none)'}\n\nRecent entries:\n${recent || '(none yet)'}\n\nKeepers already decided in this entry:\n${known || '(none)'}` },
      ...(lifeTxt ? [{ type: 'text', text: `What you know of their life from their journal and diary (threads they are carrying, experiments they are trying, people and projects). Use it like a friend's memory: you know who people are; if an experiment or open thread bears on today, you may ask about it.\n\n${lifeTxt}` }] : []),
      ...(recentDiary ? [{ type: 'text', text: `Their latest entries in their diary (a Google Doc they also write in by hand; these may be from the last few days, and they will assume you know them). Use them as you would a friend's memory of recent conversations: pick up threads where relevant, but don't recap them.\n\n${recentDiary}` }] : []),
      ...(refs ? [{ type: 'text', text: `Older entries from their diary (their Google Doc, kept since 2015), chosen because they share words with today's entry. For reference only: if one genuinely connects (the same pattern, person or worry returning), you may mention it briefly with its date, e.g. "In March 2019 you wrote something close to this". Never quote private details they did not raise today, and do not force a link.\n\n${refs}` }] : []),
    ],
    messages: msgs,
  });
  const out = JSON.parse(textOf(data));
  e.turns.push({ role: 'claude', text: out.reply });
  if (out.title) e.title = out.title;
  if (e.kind === 'notes') out.keepers = [];
  // A "journal" entry that is really notes on a book: offer to move it.
  if ((e.kind || 'journal') === 'journal' && !e.noMove && out.about?.source) {
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const t = norm(String(out.about.source).replace(/\s+by\s+.*$/i, '')), same = x => { const a = norm(x.title); return a === t || (a.length > 3 && t.startsWith(a)); };
    // match by title, or failing that by a chapter name that only one of their texts has
    const o = own.find(same) || own.find(x => x.chapters?.some(c => norm(c.title) === norm(out.about.chapter))), b = !o && lib.find(same);
    const ch = o?.chapters?.find(c => norm(c.title) === norm(out.about.chapter));
    e.suggestMove = { source: o ? o.id : b ? 'book:' + b.id : '', title: o?.title || b?.title || out.about.source, part: ch?.title || out.about.chapter || '' };
  }
  e.keepers = e.keepers.filter(k => k.status !== 'suggested').concat((out.keepers || []).slice(0, 3).map(k => ({ id: newId(), text: k.text, cue: k.cue, status: isJ ? 'kept' : 'suggested' })));
  return e;
}

// Cards are what you get tested on: accepted keepers, and the parts of
// notes once you keep them (plus one "route" card that walks all the parts).
function cardsFor(e) {
  const src = e.source?.title || '';
  const out = e.keepers.filter(k => k.status === 'kept').map(k => ({ id: k.id, kind: 'keeper', text: k.text, cue: k.cue }));
  if (e.partsKept && (e.parts || []).length) {
    e.parts.forEach((p, n) => out.push({ id: p.id, kind: 'part', n: n + 1, title: p.title, idea: p.idea, image: p.image, points: p.points, mine: p.mine, text: `${p.title}: ${p.idea || ''}`, cue: p.cue }));
    if (e.parts.length > 2) out.push({ id: e.id + 'route', kind: 'route', title: 'The whole route', text: `${e.route || ''}\n` + e.parts.map((p, n) => `${n + 1}. ${p.title} (${p.image})`).join('\n'),
      cue: `Walk through ${src ? src + (e.source.part ? ', ' + e.source.part : '') : 'these notes'} from start to finish: name each part in order, and what happens there.` });
  }
  return out.map(c => ({ ...c, entry: e.id, source: src }));
}

async function syncCards(env, L, e, removed) {
  const key = `library/_journal/${L}/cards.json`;
  const cards = (await env.FILES.get(key, 'json')) || [];
  const fresh = removed ? [] : cardsFor(e);
  const keep = cards.filter(c => c.entry !== e.id);
  for (const f of fresh) {
    const old = cards.find(c => c.id === f.id);
    keep.push(old ? { ...old, ...f } : { ...f, created: Date.now(), due: Date.now() + 86400000, step: 0, reps: 0, history: [] });
  }
  await env.FILES.put(key, JSON.stringify(keep));
}

const srcName2 = s => s ? s.title + (s.author ? ' by ' + s.author : '') + (s.part ? ', ' + s.part : '') : 'unknown';

// ---------- sources: what notes are about ----------
// Your own sources (title, author, optional uploaded text) live in
// sources.json + src/<id>.txt; Jabber books are sources too ("book:<id>").
async function ownSources(env, L) { return (await env.FILES.get(`library/_journal/${L}/sources.json`, 'json')) || []; }
async function resolveSource(env, L, id) {
  if (String(id).startsWith('book:')) {
    const b = (await bookInfo(env, id.slice(5)));
    return b && b.id ? { id, title: b.title, author: b.author || '', book: b.id } : null;
  }
  const s = (await ownSources(env, L)).find(x => x.id === id);
  return s ? { id: s.id, title: s.title, author: s.author || '', ...(s.writing ? { writing: true } : {}) } : null;
}
// Something they are writing: plan/<id>.json holds the idea and the pieces collected for it, in sections.
const planKey = (L, id) => `library/_journal/${L}/plan/${String(id).replace(/[^a-z0-9]/gi, '')}.json`;
// Its Google document, sent here by journal/essays.gs: {url, text (the Writing tab), notes (typed by hand in Notes), at}.
const draftKey = (L, id) => `library/_journal/${L}/draft/${String(id).replace(/[^a-z0-9]/gi, '')}.json`;
const getDraft = async (env, L, id) => { const d = await env.FILES.get(draftKey(L, id), 'json'); return d && { url: d.url, at: d.at, words: (d.text.match(/\S+/g) || []).length }; };
const UNPLACED = 'To place';
const cleanPlan = p => ({ idea: String(p?.idea || '').slice(0, 6000), sections: (Array.isArray(p?.sections) ? p.sections : []).slice(0, 30).map(s => ({ title: String(s.title || '').trim().slice(0, 200), ...(s.note ? { note: String(s.note).slice(0, 2000) } : {}),
  pieces: (s.pieces || []).slice(0, 200).map(x => ({ id: /^[a-z0-9]+$/.test(x.id || '') ? x.id : newId(), text: String(x.text || '').trim().slice(0, 6000), from: String(x.from || '').slice(0, 300), ...(x.why ? { why: String(x.why).slice(0, 1000) } : {}), ...(x.mine ? { mine: true } : {}) })).filter(x => x.text) })).filter(s => s.title) });
const planText = p => `The idea, as they put it:\n${p.idea || '(not written down yet)'}\n\n` + p.sections.map(s => `## ${s.title}${s.note ? '\n' + s.note : ''}\n` + s.pieces.map(x => `- ${x.mine ? 'THEIR OWN WORDS' : 'QUOTE'}${x.from ? ` (${x.from})` : ''}: ${x.text}${x.why ? `\n  Why it is here: ${x.why}` : ''}`).join('\n')).join('\n\n');
async function addPiece(env, L, id, x) { // one more piece, to be placed later
  const k = planKey(L, id), p = cleanPlan(await env.FILES.get(k, 'json'));
  let s = p.sections.find(s => s.title === UNPLACED); if (!s) p.sections.push(s = { title: UNPLACED, pieces: [] });
  s.pieces.push({ text: x.text, from: x.from, mine: !!x.mine });
  const out = cleanPlan(p); await env.FILES.put(k, JSON.stringify(out)); return out;
}
// "Add that to my essay", said in any conversation. Returns what Claude should know about it before replying.
const SEND_SCHEMA = { type: 'object', additionalProperties: false, required: ['send', 'essay', 'whose', 'text'], properties: {
  send: { type: 'boolean', description: 'true only if their last turn asks for an idea to be saved to, added to or used in an essay they are writing. A short "save that" or "keep that" counts, even without the word essay. Merely mentioning an essay, or discussing one they read, is false.' },
  essay: { type: 'string', description: 'The id of the essay meant. If several exist and it is unclear which, empty.' },
  whose: { type: 'string', enum: ['them', 'ai'], description: 'Who said the idea they want kept. Usually them.' },
  text: { type: 'string', description: 'The idea, copied word for word from the conversation: one continuous passage, whole sentences, enough to make sense alone, without the request to save it. Never reworded.' } } };
async function toEssay(env, L, e) {
  const said = e.turns.at(-1)?.text || '', own = (await ownSources(env, L)).filter(s => s.writing);
  if (!own.length) return /\bessay/i.test(said) ? 'They have not started an essay in Jabber yet, so nothing can be saved to one. If they ask, they start one in the Library with + and "Start an essay".' : '';
  const names = own.map(s => `"${s.title}"`).join(', ');
  const how = `They are writing: ${names}. An idea is saved to an essay only when this note says it has been. Nothing has been saved this turn, so never say or imply that it has. If they want something saved, they can say "save that" or "add that to my essay". Don't bring this up unless they ask.`;
  const named = /\bessays?\b|\bmy (writing|piece)\b/i.test(said) || own.some(s => said.toLowerCase().includes(s.title.toLowerCase()));
  const bare = said.split(/\s+/).length <= 14 && /\b(save|keep|add|note|store|record|write) (that|this|it)\b/i.test(said); // "can you save that?"
  if (!bare && (!named || !/\b(add|save|send|put|use|keep|note|include|stick|pop|goes?|belongs?|remember|store|record|for (my|the|that))\b/i.test(said))) return how;
  try {
    const recent = e.turns.slice(-7);
    const g = JSON.parse(textOf(await claude(env, { model: FAST_MODEL, max_tokens: 1500, output_config: { effort: 'low', ...jsonOut(SEND_SCHEMA) },
      system: 'Someone is talking out loud (a speech transcript, so forgive slips) and may be asking for an idea to be kept for an essay they are writing. Work out whether they are, and which words to keep.',
      messages: [{ role: 'user', content: `Essays they are writing:\n${own.map(s => `${s.id}: ${s.title}`).join('\n')}\n\nThe conversation:\n${recent.map(t => (t.role === 'claude' ? 'AI: ' : 'Them: ') + t.text).join('\n\n')}` }] })));
    if (!g.send) return how;
    const to = own.find(s => s.id === g.essay) || (own.length === 1 ? own[0] : null);
    if (!to) return `They want an idea kept for an essay, but it isn't clear which. Nothing is saved yet. Ask which one: ${names}.`;
    // Only words that were really said are kept.
    const flat = x => x.replace(/\s+/g, ' ').trim(), want = flat(g.text), mine = g.whose !== 'ai';
    if (!want || !recent.some(t => (t.role === 'claude') !== mine && flat(t.text).includes(want))) return 'They asked for an idea to be kept for an essay, but it was not clear which words. Nothing is saved. Ask them to say the idea again in a sentence, and add "put that in my essay".';
    const about = e.source ? 'talking about ' + [e.source.title, e.source.part].filter(Boolean).join(', ') : (e.kind || 'journal') === 'journal' ? 'Journal, ' + e.date.slice(0, 10) : 'a conversation, ' + new Date().toISOString().slice(0, 10);
    await addPiece(env, L, to.id, { text: want, from: mine ? about : 'Claude, ' + about, mine });
    return `You have this moment added an idea to their essay "${to.title}", because they just asked. It was not there before. The idea: "${want}". Confirm it in one short sentence that makes clear which idea it was ("That's in now: ..."), then carry on with the conversation if there is something to add.`;
  } catch { return 'They asked for an idea to be kept for an essay, but saving it failed. Tell them it is not saved and to try again.'; }
}
async function sourceContext(env, L, source, limit = 150000) {
  if (!source) return '';
  if (source.writing) {
    const [p, d] = await Promise.all([env.FILES.get(planKey(L, source.id), 'json'), env.FILES.get(draftKey(L, source.id), 'json')]);
    return [d?.text?.trim() && `Their draft so far, as it stands in their document:\n<draft>\n${d.text.slice(0, 60000)}\n</draft>`, p && `The plan and the pieces collected for it:\n${planText(p)}`, d?.notes?.trim() && `Notes they typed by hand in the document:\n${d.notes.slice(0, 20000)}`].filter(Boolean).join('\n\n');
  }
  if (source.book) {
    const man = await env.FILES.get(`library/${source.book}/manifest.json`, 'json');
    const secs = man?.sections || [];
    // The narrated text itself: the whole thing when it fits (an essay), otherwise the part they mean.
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const texts = secs.length <= 12 ? await Promise.all(secs.map(sec => env.FILES.get(`library/${source.book}/text/${sec.id}.txt`).catch(() => null))) : [];
    if (texts.length && texts.every(Boolean) && texts.reduce((n, t) => n + t.length, 0) <= limit)
      return `The full text${secs.length > 1 ? ' (in parts)' : ''}:\n<source>\n${secs.map((sec, i) => (secs.length > 1 ? `## ${sec.title}\n` : '') + texts[i]).join('\n\n')}\n</source>`;
    const sec = source.part && secs.find(x => norm(x.title) === norm(source.part));
    const one = sec && await env.FILES.get(`library/${source.book}/text/${sec.id}.txt`).catch(() => null);
    const lines = [];
    for (const sec of (man?.sections || []).slice(0, 120)) {
      const sm = await env.FILES.get(`library/_summaries/${source.book}/${sec.id}.json`, 'json');
      lines.push(`${sec.title}${sm ? ': ' + sm.summary : ''}`);
    }
    const list = lines.length ? `Chapters of the book (with summaries where available):\n${lines.join('\n')}`.slice(0, 30000) : '';
    return one ? `${list}\n\nText of "${sec.title}":\n<source>\n${one.slice(0, limit)}\n</source>` : list;
  }
  const text = await env.FILES.get(`library/_journal/${L}/src/${source.id}.txt`);
  if (!text) return '';
  // A whole book is stored with its chapters; notes on one chapter or essay get that chapter's text.
  const meta = (await ownSources(env, L)).find(x => x.id === source.id);
  const chs = meta?.chapters || [];
  if (chs.length) {
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const want = norm(source.part);
    const ch = want && (chs.find(c => norm(c.title) === want) || chs.find(c => norm(c.title).includes(want) || want.includes(norm(c.title))));
    const contents = `Contents of the book: ${chs.map(c => c.title).join('; ')}`;
    if (ch) return `${contents}\n\nText of "${ch.title}":\n<source>\n${text.slice(ch.start, ch.end).slice(0, limit)}\n</source>`;
    return `${contents}\n\nText of the book (from the start):\n<source>\n${text.slice(0, limit)}\n</source>`;
  }
  return `Text of the source:\n<source>\n${text.slice(0, limit)}\n</source>`;
}
async function notesOn(env, L, sourceId, except, part) {
  const idx = (await env.FILES.get(`library/_journal/${L}/index.json`, 'json')) || [];
  const same = x => (x.source?.part || '').toLowerCase() === String(part || '').toLowerCase();
  const marks = (await getMarks(env, L, sourceId)).filter(m => !part || plainKey(m.part) === plainKey(part)).slice(-60);
  const ids = idx.filter(x => x.source?.id === sourceId && x.id !== except && x.kind !== 'talk').sort((a, b) => same(b) - same(a)).slice(0, 12).map(x => x.id);
  const es = await Promise.all(ids.map(id => env.FILES.get(`library/_journal/${L}/e/${id}.json`, 'json')));
  return [marks.length ? `--- Passages they highlighted while reading ---\n${marks.map(m => `- “${m.text}”${m.part && !part ? ` (${m.part})` : ''}`).join('\n')}` : '', ...es.filter(Boolean).map(e => `--- Notes, ${e.date.slice(0, 10)}${e.title ? ' (' + e.title + ')' : ''} ---\n` + e.turns.filter(t => t.role === 'me').map(saidOf).join('\n')
    + ((e.parts || []).length ? '\nParts:\n' + e.parts.map((p, n) => `${n + 1}. ${p.title}: ${p.points.join(' ')}${p.mine.length ? ' (his link: ' + p.mine.join(' ') + ')' : ''}`).join('\n') : ''))].filter(Boolean).join('\n\n');
}

const PARTS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['route', 'parts'],
  properties: {
    route: { type: 'string', description: 'One sentence describing the route through the parts (the order they come in and why), so the whole can be recalled as a journey.' },
    parts: {
      type: 'array', description: '4-8 themes, in the order of the route.',
      items: {
        type: 'object', additionalProperties: false, required: ['continues', 'title', 'idea', 'image', 'instances', 'fromText', 'check', 'mine', 'cue'],
        properties: {
          continues: { type: 'integer', description: 'If this part carries on one of the existing parts (same idea, perhaps extended), that part\'s number; otherwise 0.' },
          title: { type: 'string', description: 'A short memorable name for the part (2-5 words).' },
          idea: { type: 'string', description: 'The theme in one plain sentence: the general point the source makes here.' },
          image: { type: 'string', description: 'One vivid, concrete image that stands for this theme, taken from the source where possible (a scene, an object, a person). Under 14 words.' },
          instances: { type: 'array', items: { type: 'string' }, description: 'Every concrete instance of this theme that THEIR NOTES mention: examples, scenes, people, numbers, phrases, arguments, with names and misheard words corrected from the text. One short line each (under 20 words). Usually 3-8. Nothing they did not mention.' },
          fromText: { type: 'array', items: { type: 'string' }, description: 'Up to 3 important things in this stretch of the text that their notes leave out, one short line each. Empty if the notes cover it or there is no text.' },
          check: { type: 'string', description: 'Only for a misreading that changes the meaning (two people or places run together, a view given to the wrong person, the argument turned around): one plain friendly sentence on what the text has. Ignore small details such as materials, numbers, exact objects or relationship labels; just use the right version in the instances. Usually empty.' },
          mine: { type: 'array', items: { type: 'string' }, description: 'The listener\'s own connections or reactions for this theme, close to their words. Empty if they made none.' },
          cue: { type: 'string', description: 'A short, open recall question about the core idea of this theme (what is the point, and why), without giving it away. Not a request to list examples.' },
        },
      },
    },
  },
};

async function makeParts(env, L, e, instruction) {
  const old = e.parts || [];
  const notes = e.turns.filter(t => t.role === 'me').map(saidOf).join('\n\n');
  if (notes.length < 200) throw err('Add a bit more to these notes first.', 400);
  const ctx = await sourceContext(env, L, e.source, 120000);
  const src = e.source ? `${e.source.title}${e.source.author ? ' by ' + e.source.author : ''}${e.source.part ? ' — ' + e.source.part : ''}` : 'unknown source';
  const data = await claude(env, {
    max_tokens: 12000,
    output_config: { effort: 'medium', ...jsonOut(PARTS_SCHEMA) },
    system: [
      { type: 'text', text: `You help someone remember what they read. They have made spoken notes on a text (a speech transcript, so forgive transcription slips, and ignore any passage that is garbled nonsense). Chunk the material into 5-7 thematic parts that will be easy to recall weeks later.

How to chunk:
- Each part is a THEME: one general idea of the text (stated in one sentence, in terms of their own reading where they offered one), followed by the list of concrete INSTANCES of it from their notes. Instances are what make a theme memorable: the examples, scenes, people, numbers, phrases and arguments. Be generous and specific with instances.
- Coverage matters most: every concrete instance in the notes must appear in exactly one theme. Do not drop details to keep things tidy. Something mentioned twice belongs in one place.
- Order the parts as a route that follows the text's own movement, so the whole can be recalled as a walk (or a drive) through stops. If the text has a natural setting or journey, use it.
- Give each part a vivid concrete image as its handle, ideally a scene or object from the text itself.
- Keep what the source says (points) separate from the listener's own links and reactions (mine). Never put their ideas in the author's mouth.
- These are THEIR notes: the themes and instances come from what they said, in the order they said it where that follows the text. ${ctx ? 'You have read the text too: use it to correct names and misheard words, to place their points accurately, to flag (in "check") anything they got wrong or ran together, and to add a few missing essentials (in "fromText", kept apart from what they said). If they name an overarching thread (for example a tension they keep returning to), let the route and the theme ideas carry it.' : 'Do not add claims that are not in the notes.'}
- The cue should prompt recall of the whole part without giving away the answer.` },
      ...(ctx ? [{ type: 'text', text: ctx, cache_control: { type: 'ephemeral' } }] : []),
    ],
    messages: [{ role: 'user', content: `Source: ${src}\n\nMy notes:\n<notes>\n${notes.slice(0, 80000)}\n</notes>${old.length ? `\n\nExisting parts (from earlier notes; keep them stable where they still fit, so their recall history carries over, and fold new material into them or add new parts):\n${old.map((p, n) => `${n + 1}. ${p.title}: ${p.idea || ''} ${p.points.join(' ')}`).join('\n')}` : ''}${instruction ? '\n\nAlso: ' + instruction : ''}` }],
  });
  const out = JSON.parse(textOf(data));
  e.route = out.route;
  const used = new Set();
  e.parts = (out.parts || []).slice(0, 10).map(p => {
    const prev = old[(p.continues | 0) - 1];
    const id = prev && !used.has(prev.id) ? prev.id : newId(); // same id = same card = schedule kept
    used.add(id);
    // "points" = the instances (older parts used points for everything)
    return { id, title: p.title, idea: p.idea || '', image: p.image, points: p.instances || [], fromText: p.fromText || [], check: p.check || '', mine: p.mine || [], cue: p.cue };
  });
  e.partsKept = true; // automatic: parts go straight into recall
  e.partsAt = e.turns.filter(t => t.role === 'me').length;
  return e;
}

// ---------- talking it over (voice) and being tested ----------
async function talkReply(env, L, e, mode) {
  const data = await claude(env, await talkRequest(env, L, e, mode));
  const say = textOf(data).trim();
  e.turns.push({ role: 'claude', text: say });
  if (!e.title) e.title = e.source ? e.source.title : 'Conversation';
  return say;
}
// Streams the reply, calling onText with each text delta; returns the whole reply.
async function claudeStream(env, body, onText) {
  const key = await anthropicKey(env);
  if (!key) throw Object.assign(new Error('No Anthropic API key yet. Add one in Settings.'), { status: 412 });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    body: JSON.stringify({ model: MODEL, fallbacks: 'default', ...body, stream: true }),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw Object.assign(new Error(d?.error?.message || `Claude returned ${r.status}`), { status: 502 }); }
  const rd = r.body.getReader(), dec = new TextDecoder();
  let buf = '', all = '';
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { all += ev.delta.text; await onText(ev.delta.text); }
      if (ev.type === 'error') throw Object.assign(new Error(ev.error?.message || 'Claude stream failed'), { status: 502 });
    }
  }
  if (!all.trim()) throw err('Claude had no answer to that. Try saying it another way.', 502);
  return all;
}
// How to take a turn. The content was always good; what made it stiff was the turn-taking: long speeches in
// answer to "yeah, exactly", restating what was said, and a question at the end of nearly every turn.
const TURN_TAKING = `How to take your turn. This is a conversation, heard not read: about 25 words is ten seconds of listening.
- One point per turn, the most interesting one, with room to unfold: the thought, then what makes you think so, an example, a detail from the text or from what they have said before, or where it leads. Do not add a second point to fill space; they can ask, or it can come up later.
- Match them. A few words from them ("yeah, exactly", "hmm, not sure", "maybe") gets two or three sentences back. A developed thought gets 70 to 120 words, about half a minute. Go longer, up to 180, only when they ask you to explain or remind them of something.
- Start with your own thought. Do not open by restating, praising or grading what they said ("So you...", "That's a sharp point", "You're close", "Fair").
- Do not make a habit of questions. Most turns end on something they can pick up or push against. Ask only when you want to know the answer, one at a time, and not if your last turn ended with one.
- When they hesitate, do not answer with a new argument: say the same thing more simply, offer one concrete detail, or leave room. When they agree, add a small turn of your own or let it rest. When they disagree, say where you stand and why, and change your mind if they are right.
- Vary how you begin and how long you go on. Earlier turns of yours in this conversation may be shorter or longer than this; do not copy their length.`;
async function talkRequest(env, L, e, mode) {
  let ctx = '';
  const aboutJournal = e.about === 'journal', diaryEntry = (e.kind || 'journal') === 'journal';
  if (diaryEntry) {
    const life = await getLife(env, L).catch(() => null);
    ctx = `This is a diary entry they are making today (${e.date.slice(0, 10)}), continued out loud.\n\nWhat you know of their life (threads, experiments, people):\n${life ? lifeSummary(life) : '(nothing yet)'}\n\nTheir latest handwritten diary entries:\n${await diaryRecent(env, L, 3).catch(() => '') || '(none)'}`;
  } else if (aboutJournal) {
    const base = `library/_journal/${L}/`;
    const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
    const js = idx.filter(x => (x.kind || 'journal') === 'journal').slice(0, 12), texts = [];
    for (const x of js) { const j = await env.FILES.get(base + 'e/' + x.id + '.json', 'json'); if (j) texts.push(`[${x.date.slice(0, 10)} · ${x.title}]\n${j.turns.filter(t => t.role === 'me').map(t => t.text).join(' ').slice(0, 6000)}`); }
    const life = await getLife(env, L);
    const notes = idx.filter(x => x.kind === 'notes').slice(0, 15).map(x => `${x.date.slice(0, 10)}: ${x.source?.title || ''}${x.source?.part ? ' — ' + x.source.part : ''}`).join('\n');
    ctx = `The record kept from their journal and diary:\n${lifeSummary(life, true) || '(nothing recorded yet)'}\n\nTheir recent Jabber journal entries:\n${texts.join('\n\n') || '(none)'}\n\nTheir latest handwritten diary entries:\n${await diaryRecent(env, L, 6).catch(() => '') || '(none)'}\n\nWhat they have been reading (notes):\n${notes || '(none)'}`;
  } else if (e.source) {
    ctx = e.source.writing ? `They are writing this themselves. Working title: ${e.source.title}.\n\nWhat they have said about it so far:\n${(await notesOn(env, L, e.source.id, e.id, e.source.part)) || '(nothing yet)'}\n\n${await sourceContext(env, L, e.source, 100000)}` : `They want to talk about ${e.source.title}${e.source.author ? ' by ' + e.source.author : ''}.\n\n${e.source.part ? 'In particular: ' + e.source.part + '.\n' : ''}Their notes on it:\n${(await notesOn(env, L, e.source.id, e.id, e.source.part)) || '(no notes yet)'}\n\n${await sourceContext(env, L, e.source, 100000)}`;
  } else {
    const idx = (await env.FILES.get(`library/_journal/${L}/index.json`, 'json')) || [];
    const cards = (await env.FILES.get(`library/_journal/${L}/cards.json`, 'json')) || [];
    ctx = `Recent journal entries and notes:\n${idx.filter(x => x.id !== e.id).slice(0, 15).map(x => `${x.date.slice(0, 10)} [${x.kind || 'journal'}${x.source ? ': ' + x.source.title : ''}] ${x.title}: ${x.preview}`).join('\n') || '(none)'}\n\nThings they have chosen to remember:\n${cards.slice(0, 40).map(c => `- ${c.source ? c.source + ': ' : ''}${c.text}`).join('\n') || '(none)'}`;
  }
  const lastSaid = e.turns.filter(t => t.role === 'me').slice(-2).map(t => t.text).join(' ');
  let diary = '';
  if (mode !== 'test') {
    const [rec, refs] = await Promise.all([e.source || aboutJournal || diaryEntry ? '' : diaryRecent(env, L).catch(() => ''), diaryRefs(env, L, lastSaid, aboutJournal ? 6 : e.source ? 2 : 3, aboutJournal ? 0.5 : e.source ? 0.62 : 0.55, aboutJournal ? 6 : e.source ? 0 : 3, (e.diaryKeep ||= [])).catch(() => '')]);
    diary = [rec && `Their latest diary entries (a Google Doc they also write in by hand):\n${rec}`, refs && `Older diary entries that relate to what they just said:\n${refs}`].filter(Boolean).join('\n\n');
  }
  const essays = mode === 'test' ? '' : await toEssay(env, L, e).catch(() => '');
  const msgs = [];
  for (const t of e.turns) { const role = t.role === 'claude' ? 'assistant' : 'user'; if (msgs.length && msgs.at(-1).role === role) msgs.at(-1).content += '\n\n' + (t.text || ''); else msgs.push({ role, content: t.text || '(silence)' }); }
  if (!msgs.length || msgs[0].role !== 'user') msgs.unshift({ role: 'user', content: '(starts talking)' });
  return {
    model: mode === 'test' ? FAST_MODEL : MODEL, // discussion gets the stronger model; the reply is streamed so it starts quickly anyway
    max_tokens: 1500,
    output_config: { effort: 'low' },
    system: [
      { type: 'text', text: `You are a spoken conversation partner in Jabber Journal. Everything you write is read aloud, so write the way people talk: no lists, no markdown, no headings, no parenthetical asides. Their words reach you through speech recognition, so forgive slips.

${diaryEntry ? `You are the listener in their spoken diary, now talking with them out loud about today's entry, like a good friend who is paying attention and knows their life (you know the people they mention from the record below). Say what you notice, make a link to their open threads or experiments when it is real, and be willing to just keep them company. When they are tired or winding down, let them stop. No advice unless asked, no therapy-speak, no praise.` : aboutJournal ? `They want to talk about their own journal: the patterns, themes and habits across their entries (in Jabber and in the diary they write by hand, kept since 2015), and how to build better ones. Talk like a perceptive friend who has read all of it closely and remembers. Ground what you say in their own words with dates ("On the 29th you said…", "Back in March 2019 you wrote…"), so it stays honest; notice what recurs, what has changed over time, and what they might not see themselves. They have asked for help here, so you may suggest things, but never lecture and never use therapy-speak. When a pattern is clear and they want to change it, help them design one small, concrete experiment (one thing, a specific when, easy to check, e.g. "the first hour of the day on the Mother text, before any coding"), agree on it in their words, and say you'll check in on it. If an experiment is running, ask how it is going and help them review it honestly after a week or two: keep it, adjust it or drop it. Private material: use what bears on what they are asking, and don't bring up painful details they haven't raised.` : e.source?.writing ? 'They are writing an essay of their own and want to think it through out loud. You are a sharp editor and friend who has read everything they have collected. It is their essay: help them find what THEY think. Press on the claim where it is vague or too easy, name the strongest objection, bring in a piece they have collected when it helps or cuts against them (say whose it is), and notice when they have just said a good sentence. Do not draft it for them or hand them a finished argument unless they ask. Never invent quotes, artists, works or dates; if something would need checking, say so.' : mode === 'test' ? 'They asked you to test them. Ask one open question at a time about a core idea in the material below. Keep test turns under 50 words.' : 'You are two people who have both read the same text, talking over a long dinner. You have read it closely and have your own views. When they raise a point, engage with it: what the text actually does there (paraphrase, or quote a few words), what you make of it, where it is strong or slippery, or a link to another part of it, to their notes, or to another writer. Pick one of those, not all. Disagree when you do. Attribute carefully: if they misremember something, just say what is there. If they ask you to test them, switch to one open question at a time about a core idea.'}

${mode === 'test' ? '' : TURN_TAKING + '\n\n'}When they answer a recall question, this is not an exam and nobody is being marked. What matters is the core idea, in their own words. If they have the gist, say so plainly ("Yes, that's it") and move on or go deeper; do not say "close", do not correct their wording, and do not swap their phrasing for the notes' phrasing. Only if they miss the core idea, give it back in one plain sentence. Details they remember from the book that are not in the notes are welcome: take them as theirs, don't flag them as unverified.

Keep clear what you think versus what the source says, but don't police their memory.` },
      { type: 'text', text: ctx.slice(0, 200000), cache_control: { type: 'ephemeral' } },
      ...(essays ? [{ type: 'text', text: essays }] : []),
      ...(diary ? [{ type: 'text', text: `From their own diary, for context. It is private: bring something up only when it genuinely bears on the conversation (for example a book idea that touches their life), mention when they wrote it, and never raise sensitive details they haven't brought up themselves.\n\n${diary.slice(0, 20000)}` }] : []),
    ],
    messages: msgs,
  };
}

const INTERVALS = [1, 3, 7, 16, 35, 90, 180]; // days
const GRADE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['intent', 'score', 'say', 'ask'],
  properties: {
    intent: { type: 'string', enum: ['answer', 'other', 'next_chapter', 'stop', 'talk'], description: 'answer = an attempt to answer the question, however partial or wandering. other = not an attempt: asking to start, asking what the question means, asking to repeat, small talk. next_chapter = they want to move on to the next chapter or essay. stop = they want to finish. talk = they want to discuss rather than be tested.' },
    score: { type: 'integer', description: '0 = nothing yet, 1 = a fragment, 2 = close to the core idea, 3 = has the core idea (details not needed).' },
    say: { type: 'string', description: 'For an answer: 20-55 words of spoken feedback, one point, no lists, no praise. For "other": a short helpful reply (if they asked what the question means, rephrase it more plainly; if they asked to start, say "Here it is"); the question is then asked again. For next_chapter, stop or talk: a brief acknowledgement. Score is ignored unless intent is answer.' },
    ask: { type: 'string', description: 'Only for an answer that offers their own interpretation, link or question worth pursuing: one short, genuinely curious follow-up question to them (they get one turn to reply before the next question). Otherwise empty. Use it on roughly half of good answers, not every one.' },
  },
};
async function followUp(env, L, cardId, answer, audio = []) {
  const cards = (await env.FILES.get(`library/_journal/${L}/cards.json`, 'json')) || [];
  const c = cards.find(x => x.id === cardId);
  if (!c) throw err('No such card.', 404);
  const notes = c.entry ? await env.FILES.get(`library/_journal/${L}/e/${c.entry}.json`, 'json') : null;
  const ctx = notes?.source ? await sourceContext(env, L, notes.source, 60000) : '';
  const idx = (await env.FILES.get(`library/_journal/${L}/index.json`, 'json')) || [];
  const tid = notes?.source && idx.find(x => x.kind === 'talk' && x.source?.id === notes.source.id && (x.source?.part || '') === (notes.source.part || ''))?.id;
  const conv = tid ? await env.FILES.get(`library/_journal/${L}/e/${tid}.json`, 'json') : null;
  const recent = (conv?.turns || []).slice(-4).map(t => (t.role === 'claude' ? 'You: ' : 'Them: ') + t.text).join('\n');
  const data = await claude(env, { model: FAST_MODEL, max_tokens: 800, output_config: { effort: 'low' },
    system: [{ type: 'text', text: 'You are a fellow reader of the book, in the middle of a spoken recall session. They have just answered your follow-up. Reply in 25-55 words of flowing speech, one point: engage with what they said as one thoughtful reader to another, using the text where it helps (paraphrase or briefly quote). Do not ask another question; the session moves on to the next question after this. No lists, no markdown.' }, ...(ctx ? [{ type: 'text', text: ctx, cache_control: { type: 'ephemeral' } }] : [])],
    messages: [{ role: 'user', content: `The theme: ${c.text}\n\nThe exchange so far:\n${recent}\n\nWhat they just said:\n${answer}` }] });
  const say = textOf(data).trim();
  if (conv) {
    conv.turns.push({ role: 'me', text: answer, audio: (audio || []).filter(f => /^[a-z0-9-]+\.[a-z0-9]+$/.test(f)).slice(0, 60), at: Date.now(), test: true, card: c.id, intent: 'discuss' });
    conv.turns.push({ role: 'claude', text: say, test: true });
    await saveEntry(env, L, conv);
  }
  return { say, entry: conv && { id: conv.id } };
}
// ---------- the walk: a memory palace laid along a real route ----------
// walks.json: {<source id>: {stops: [{place, mood, part}], mix: {<card id>: {right, wrong}}}}. Each chapter lives at one place.
const walksKey = L => `library/_journal/${L}/walks.json`;
const getWalks = async (env, L) => (await env.FILES.get(walksKey(L), 'json')) || {};
const SORT_SCHEMA = { type: 'object', additionalProperties: false, required: ['intent', 'right', 'say'], properties: {
  intent: { type: 'string', enum: ['answer', 'other', 'stop', 'talk'], description: 'answer = any attempt, including "I don\'t know". other = not an attempt (asking to repeat or what is meant). stop = they want to finish. talk = they want to discuss instead.' },
  right: { type: 'boolean', description: 'They named the right chapter, or its place on the walk (either is enough).' },
  say: { type: 'string', description: 'Spoken, 12-40 words. Right: confirm in a word, then one detail that ties the image to its place. Wrong: say where it lives, and the one thing that tells it apart from the chapter they chose. For other: a few words only ("Here it is again."), because the image is then read out again. No praise, no lists.' } } };
async function sortCard(env, L, cardId, sourceId, answer) {
  const cards = (await env.FILES.get(`library/_journal/${L}/cards.json`, 'json')) || [], c = cards.find(x => x.id === cardId);
  const notes = c && await env.FILES.get(`library/_journal/${L}/e/${c.entry}.json`, 'json');
  if (!notes?.source) throw err('No such card.', 404);
  const w = (await getWalks(env, L))[sourceId] || { stops: [] }, part = notes.source.part;
  const data = await claude(env, { model: FAST_MODEL, max_tokens: 800, output_config: { effort: 'low', ...jsonOut(SORT_SCHEMA) },
    system: 'You run a spoken sorting game for someone whose memories of the chapters of one book are running together. They hear an image and say which chapter it is from, or where it lives on their memory walk. Forgive speech-recognition slips and loose titles ("the driving one").',
    messages: [{ role: 'user', content: `Book: ${notes.source.title}\nTheir walk:\n${w.stops.map(s => `- ${s.place}${s.mood ? ` (${s.mood})` : ''}: ${s.part}`).join('\n')}\n\nThe image: ${c.image}\nIt belongs to: ${part}\nWhat it stands for: ${c.text}\n\nWhat they said:\n${answer || '(nothing)'}` }] });
  const g = JSON.parse(textOf(data));
  if (g.intent === 'answer') {
    const all = await getWalks(env, L); // as it is now: it may have been edited meanwhile
    if (all[sourceId]) { const m = ((all[sourceId].mix ||= {})[cardId] ||= { right: 0, wrong: 0 }); m[g.right ? 'right' : 'wrong']++; m.at = Date.now(); m.last = g.right; await env.FILES.put(walksKey(L), JSON.stringify(all)); }
  }
  return { intent: g.intent, score: g.right ? 3 : 0, say: g.say };
}

async function reviewCard(env, L, cardId, answer, audio = [], at = null) {
  const key = `library/_journal/${L}/cards.json`;
  const cards = (await env.FILES.get(key, 'json')) || [];
  const own = cards.find(x => x.id === cardId);
  if (!own) throw err('No such card.', 404);
  const c = at?.cue ? { ...own, cue: String(at.cue).slice(0, 600) } : own; // asked from its place on the walk
  const truth = [at?.part ? `The chapter that lives at this place is "${String(at.part).slice(0, 200)}". Naming it and saying what it is about is the core idea; the parts below are its detail.` : '', c.text, c.points?.length ? 'Instances:\n- ' + c.points.join('\n- ') : '', c.mine?.length ? 'Their own link: ' + c.mine.join(' ') : '', c.image ? 'Image: ' + c.image : ''].filter(Boolean).join('\n');
  const data = await claude(env, { model: FAST_MODEL,
    max_tokens: 1200,
    output_config: { effort: 'low', ...jsonOut(GRADE_SCHEMA) },
    system: 'You are a fellow reader of the book in a memory practice app, not an examiner. The aim is to keep the core idea alive, not to recall everything perfectly. Compare what the person said (a speech transcript, forgive slips) with what they were trying to remember, judging meaning, never wording. Scoring: 3 = they have the core idea in their own words (examples are a bonus); 2 = close to it or partly; 1 = only a fragment or a single example; 0 = nothing yet. Your spoken reply (say) is 20-55 words of flowing speech that makes one point. If they have it, a word is enough ("Yes."), then respond to what they made of it: extend it, connect it, or push back where the text complicates it. If they do not have it, do not say "close" or "not quite": give the idea back through one vivid detail from the text, as a reminder. If you ask a follow-up (ask), do not also put a question in say. Never list what they forgot.',
    messages: [{ role: 'user', content: `${c.source ? 'Source: ' + c.source + '\n' : ''}Question: ${c.cue}\n\nWhat they wanted to remember:\n${truth}\n\nWhat they said:\n${answer || '(nothing)'}` }],
  });
  const g = JSON.parse(textOf(data));
  const intent = answer.trim() ? (g.intent || 'answer') : 'other';
  const log = await recordCatchUp(env, L, c, answer, audio, g.say, intent, intent === 'answer' ? g.ask : '');
  if (intent !== 'answer') return { intent, say: g.say, card: c, entry: log && { id: log.id } }; // not an answer: no score, schedule unchanged
  const score = Math.max(0, Math.min(3, g.score | 0));
  const step = score === 0 ? 0 : score === 1 ? Math.max(0, (c.step || 0) - 1) : Math.min(INTERVALS.length - 1, (c.step || 0) + (score === 3 ? 2 : 1));
  Object.assign(own, { step, reps: (c.reps || 0) + 1, last: Date.now(), due: Date.now() + INTERVALS[step] * 86400000 - 3600000, history: [...(c.history || []), { at: Date.now(), score, said: String(answer || '').slice(0, 2000) }].slice(-20) });
  await env.FILES.put(key, JSON.stringify(cards));
  if (log) { const t = log.turns.findLast(t => t.role === 'me'); if (t) t.score = score; await env.FILES.put(`library/_journal/${L}/e/${log.id}.json`, JSON.stringify(log)); }
  return { intent, score, say: g.say, ask: g.ask || '', card: c, entry: log && { id: log.id } };
}
// Every catch-up is kept: the question, what they said (with the recording) and the feedback go into
// that essay's conversation, so progress can be read back later.
async function recordCatchUp(env, L, c, answer, audio, say, intent, ask = '') {
  try {
    const notes = c.entry ? await env.FILES.get(`library/_journal/${L}/e/${c.entry}.json`, 'json') : null;
    if (!notes?.source) return null;
    const idx = (await env.FILES.get(`library/_journal/${L}/index.json`, 'json')) || [];
    const part = notes.source.part || '';
    const tid = idx.find(x => x.kind === 'talk' && x.source?.id === notes.source.id && (x.source?.part || '') === part)?.id;
    const e = tid ? await loadEntry(env, L, tid) : await loadEntry(env, L, 'new', { kind: 'talk', source: notes.source.id, part });
    const last = e.turns.at(-1);
    if (!(last?.role === 'claude' && last.text.endsWith(c.cue))) e.turns.push({ role: 'claude', text: c.cue, test: true, card: c.id });
    e.turns.push({ role: 'me', text: answer, audio: (audio || []).filter(f => /^[a-z0-9-]+\.[a-z0-9]+$/.test(f)).slice(0, 60), at: Date.now(), test: true, card: c.id, intent });
    if (say) e.turns.push({ role: 'claude', text: say + (ask ? ' ' + ask : ''), test: true });
    if (!e.title) e.title = notes.source.title;
    await saveEntry(env, L, e);
    return e;
  } catch { return null; }
}

// Speech for replies. Jabber's narrator voice ("alba", Kyutai Pocket TTS) is
// used when a voice server is connected (library/_voice.json: {url, token});
// otherwise Cloudflare's Aura voice. The app falls back to the phone's own voice.
async function speak(env, text) {
  const cfg = (await env.FILES.get('library/_voice.json', 'json')) || {};
  if (cfg.url) {
    try {
      const r = await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', ...(cfg.token ? { authorization: 'Bearer ' + cfg.token } : {}) }, body: JSON.stringify({ text, voice: cfg.voice || 'alba' }), signal: AbortSignal.timeout(20000) });
      if (r.ok) return new Response(r.body, { headers: { 'content-type': r.headers.get('content-type') || 'audio/mpeg', 'x-voice': cfg.voice || 'alba', 'cache-control': 'no-store' } });
    } catch { /* fall through */ }
  }
  if (!env.AI) throw err('No voice available.', 503);
  const out = await env.AI.run('@cf/deepgram/aura-2-en', { text: text.slice(0, 1900), speaker: cfg.aura || 'pandora', encoding: 'mp3' }, { returnRawResponse: true });
  if (!out.ok) throw err('Voice failed (' + out.status + ')', 502);
  return new Response(out.body, { headers: { 'content-type': 'audio/mpeg', 'x-voice': 'aura:' + (cfg.aura || 'pandora'), 'cache-control': 'no-store' } });
}

async function audioIn(req) {
  const type = (req.headers.get('content-type') || '').split(';')[0].trim();
  const ext = AUDIO_EXT[type];
  if (!ext) throw err(`Unsupported audio type ${type}`, 415);
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_AUDIO) throw err('That recording piece is too large.', 413);
  return { buf, ext };
}

async function journal(req, env, path, L, url, ctx) {
  const later = p => { const q = Promise.resolve(p).catch(() => {}); ctx?.waitUntil ? ctx.waitUntil(q) : null; return q; };
  const parts = path.split('/').slice(3); // after /library/_journal/
  const base = `library/_journal/${L}/`;
  try {
    if (!parts.length || parts[0] === '') return json((await env.FILES.get(base + 'index.json', 'json')) || []);
    if (parts[0] === 'read' && req.method === 'GET') {
      const id = url.searchParams.get('source') || '', part = url.searchParams.get('part');
      let want = +url.searchParams.get('i') || 0;
      if (part) want = part; // by name
      const [r, marks] = await Promise.all([readable(env, L, id, want), getMarks(env, L, id)]);
      return json({ ...r, marks });
    }
    if (parts[0] === 'marks' && ['POST', 'DELETE'].includes(req.method)) {
      const id = url.searchParams.get('source') || '';
      const src = await resolveSource(env, L, id); if (!src) return json({ error: 'No such text.' }, 404);
      let all = await getMarks(env, L, id);
      if (req.method === 'DELETE') all = all.filter(m => m.id !== url.searchParams.get('id'));
      else {
        const b = await req.json().catch(() => ({})), m = { id: /^[a-z0-9]+$/.test(b.id || '') ? b.id : newId(), part: String(b.part || '').slice(0, 200), start: +b.start, end: +b.end, text: flat(b.text).slice(0, 4000), at: Date.now() };
        if (!(m.start >= 0 && m.end > m.start && m.text)) return json({ error: 'bad mark' }, 400);
        all = [...all.filter(x => x.id !== m.id && !(x.part === m.part && x.start >= m.start && x.end <= m.end)), m].slice(-2000); // a wider one replaces those inside it
      }
      await env.FILES.put(marksKey(L, src), JSON.stringify(all));
      return json(all);
    }
    if (parts[0] === 'essays') { // for journal/essays.gs, which keeps a Google document per essay
      const own = (await ownSources(env, L)).filter(s => s.writing);
      if (req.method === 'PUT' && parts[1]) {
        if (!own.some(s => s.id === parts[1])) return json({ error: 'Not found' }, 404);
        const b = await req.json().catch(() => null);
        if (typeof b?.text !== 'string') return json({ error: 'text' }, 400);
        await env.FILES.put(draftKey(L, parts[1]), JSON.stringify({ url: /^https:\/\/docs\.google\.com\//.test(b.url || '') ? b.url : '', text: b.text.slice(0, 500000), notes: String(b.notes || '').slice(0, 100000), at: Date.now() }));
        return json({ ok: true });
      }
      if (req.method !== 'GET') return json({ error: 'Not found' }, 404);
      const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
      return json(await Promise.all(own.map(async s => {
        const said = [];
        for (const x of idx.filter(x => x.kind === 'notes' && x.source?.id === s.id).reverse()) {
          const e = await env.FILES.get(base + 'e/' + x.id + '.json', 'json');
          (e?.turns || []).forEach((t, i) => { if (t.role === 'me' && t.text?.trim()) said.push({ id: `${x.id}-${i}`, text: t.text.trim() }); });
        }
        return { id: s.id, title: s.title, ...cleanPlan(await env.FILES.get(planKey(L, s.id), 'json')), said };
      })));
    }
    if (parts[0] === 'plans' && parts[1]) {
      if (!(await ownSources(env, L)).some(s => s.id === parts[1] && s.writing)) return json({ error: 'Not found' }, 404);
      const k = planKey(L, parts[1]);
      let p = cleanPlan(await env.FILES.get(k, 'json'));
      if (req.method === 'PUT') { const b = await req.json().catch(() => null); if (!Array.isArray(b?.sections)) return json({ error: 'sections' }, 400); p = cleanPlan(b); }
      else if (req.method === 'POST') { // one more piece, to be placed later
        const x = await req.json().catch(() => ({}));
        if (!String(x.text || '').trim()) return json({ error: 'Nothing to add.' }, 400);
        return json({ ...(await addPiece(env, L, parts[1], x)), doc: await getDraft(env, L, parts[1]) });
      }
      if (req.method === 'PUT') await env.FILES.put(k, JSON.stringify(p));
      return json({ ...p, doc: await getDraft(env, L, parts[1]) });
    }
    if (parts[0] === 'walks' && req.method === 'GET') return json(await getWalks(env, L));
    if (parts[0] === 'walks' && parts[1] && req.method === 'PUT') {
      const { stops } = await req.json().catch(() => ({}));
      if (!Array.isArray(stops)) return json({ error: 'stops' }, 400);
      const all = await getWalks(env, L), id = decodeURIComponent(parts[1]);
      const clean = stops.slice(0, 40).map(s => ({ place: String(s.place || '').trim().slice(0, 200), mood: String(s.mood || '').trim().slice(0, 300), part: String(s.part || '').trim().slice(0, 200) })).filter(s => s.place && s.part);
      if (clean.length) all[id] = { ...all[id], stops: clean }; else delete all[id];
      await env.FILES.put(walksKey(L), JSON.stringify(all));
      return json(all);
    }
    if (parts[0] === 'cards') return json((await env.FILES.get(base + 'cards.json', 'json')) || []);
    if (parts[0] === 'a' && parts[1] && /^[a-z0-9-]+\.[a-z0-9]+$/.test(parts[1])) {
      const body = await env.FILES.get(base + 'a/' + parts[1], 'arrayBuffer');
      if (!body) return new Response('Not found', { status: 404 });
      return serveBytes(req, body, TYPES[parts[1].split('.').pop()] || 'application/octet-stream', 'private, max-age=86400');
    }
    if (parts[0] === 'hear' && req.method === 'POST') {
      // One piece of a spoken turn, sent at a pause while they are still talking.
      const { buf, ext } = await audioIn(req);
      const want = url.searchParams.get('name') || ''; // the phone may name it, so it can refer to it before the upload finishes
      const file = `${/^[a-z0-9]{8,24}$/.test(want) ? want : newId()}.${ext}`;
      await env.FILES.put(base + 'a/' + file, buf);
      const names = url.searchParams.get('store') ? '' : (await getLife(env, L)).people.slice().sort((a, b) => b.notes.length - a.notes.length).slice(0, 25).map(p => p.name).join(', ');
      const text = url.searchParams.get('store') ? '' : buf.byteLength > 2000 ? await transcribe(env, buf, names) : '';
      return json({ file, text });
    }
    if (parts[0] === 'archive' && req.method === 'PUT') { // the whole Google Doc diary, as text
      const text = await req.text();
      if (text.length > 20e6) return json({ error: 'Too large.' }, 413);
      const entries = parseArchive(text);
      const prev = await env.FILES.get(base + 'archive.txt');
      const old = await env.FILES.get(base + 'archive.json', 'json');
      await env.FILES.put(base + 'archive.json', JSON.stringify({ at: Date.now(), chars: text.length, entries }));
      if (old?.entries) { // entries written by hand since the last sync (or changed): add to the record of threads etc.
        const seen = new Set(old.entries.map(e => e.label + '|' + e.text));
        const fresh = entries.filter(e => !seen.has(e.label + '|' + e.text)).slice(0, 5);
        if (fresh.length) later((async () => { for (const e of fresh.reverse()) await updateLife(env, L, e.text, e.date, 'Diary, written by hand'); })());
      }
      const pieces = prev === text && await env.FILES.get(base + 'archive-vec.json') ? 'unchanged' : await indexArchive(env, L, entries);
      await env.FILES.put(base + 'archive.txt', text);
      return json({ ok: true, pieces, entries: entries.length, newest: entries[0]?.date, oldest: entries.at(-1)?.date });
    }
    if (parts[0] === 'life' && req.method === 'GET') return json(await getLife(env, L));
    if (parts[0] === 'life' && parts[1] === 'seed' && req.method === 'POST') { // start the record from recent entries
      const n = Math.min(+url.searchParams.get('diary') || 8, 20), done = [];
      const a = await loadArchive(env, L);
      for (const e of (a?.arch.entries || []).slice(0, n).reverse()) { await updateLife(env, L, e.text, e.date, 'Diary, written by hand'); done.push(e.date); }
      const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
      for (const x of idx.filter(x => (x.kind || 'journal') === 'journal').reverse()) {
        const e = await loadEntry(env, L, x.id); const mine = e.turns.filter(t => t.role === 'me');
        await updateLife(env, L, mine.map(t => t.text).join('\n'), e.date.slice(0, 10), 'Jabber diary entry'); e.lifeAt = mine.length; await saveEntry(env, L, e); done.push(x.id);
      }
      return json({ done, life: await getLife(env, L) });
    }
    if (parts[0] === 'letter') {
      const all = (await env.FILES.get(base + 'letters.json', 'json')) || [];
      const due = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('week') || '') ? url.searchParams.get('week') : lastSunday();
      if (req.method === 'POST') {
        if (all[0]?.week === due && !url.searchParams.get('fresh')) return json(all[0]);
        return json((await writeLetter(env, L, due)) || { none: true, week: due });
      }
      return json({ latest: all[0] || null, due, weeks: all.map(x => x.week) });
    }
    if (parts[0] === 'archive' && req.method === 'GET') {
      const a = await env.FILES.get(base + 'archive.json', 'json');
      if (url.searchParams.get('q')) return json((await diaryRefs(env, L, url.searchParams.get('q'), 6)).split('\n\n[').map(x => x.split('\n')[0].replace(/^\[/, '')));
      return json(a ? { at: a.at, chars: a.chars, entries: a.entries.length, newest: a.entries[0]?.date, oldest: a.entries.at(-1)?.date, sample: a.entries.slice(0, 40).map(e => [e.date, e.label]) } : null);
    }
    if (parts[0] === 'export' && req.method === 'GET') { // diary entries for the Google Doc, with their words
      const since = +url.searchParams.get('since') || 0;
      const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
      const rows = idx.filter(x => (x.kind || 'journal') === 'journal' && (x.updated || 0) > since);
      const out = [];
      for (const x of rows) {
        const e = await env.FILES.get(base + 'e/' + x.id + '.json', 'json'); if (!e) continue;
        const turns = e.turns.filter(t => t.role === 'me' && t.text).map(t => t.text.trim());
        if (!turns.length) continue;
        // paragraphs are worked out once per version of the entry, and kept
        const h = [...turns.join('\n')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
        if (e.diaryParas?.h !== h || !e.diaryParas.byClaude) {
          const ps = []; let byClaude = true;
          for (const t of turns) { const p = await paragraphs(env, t); ps.push(...p.paras); byClaude &&= p.byClaude; }
          e.diaryParas = { h, byClaude, paras: ps };
          await env.FILES.put(base + 'e/' + e.id + '.json', JSON.stringify(e));
        }
        const said = e.diaryParas.paras;
        // the Diary script recopies an entry when "updated" changes, so fold the paragraphing into it
        const ver = [...said.join('|')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 997 + 1;
        out.push({ id: e.id, date: e.date, title: e.title || '', updated: x.updated + ver, paragraphs: said, keepers: (e.keepers || []).filter(k => k.status === 'kept').map(k => k.text) });
      }
      return json(out.sort((a, b) => a.date.localeCompare(b.date)));
    }
    if (parts[0] === 'listen' && (req.headers.get('upgrade') || '').toLowerCase() === 'websocket') {
      // Live speech recognition with end-of-turn detection: the phone streams 16 kHz PCM,
      // Flux sends back the words as they're said and says when a thought is finished.
      if (!env.AI) return json({ error: 'Transcription is not switched on.' }, 503);
      const q = url.searchParams;
      return env.AI.run('@cf/deepgram/flux', {
        encoding: 'linear16', sample_rate: '16000',
        eot_threshold: q.get('eot') || '0.9', eot_timeout_ms: q.get('timeout') || '7500', // patient: pauses for thought are common here
      }, { websocket: true });
    }
    if (parts[0] === 'tts' && req.method === 'GET') { // streamed, so an <audio> element can start playing as it arrives
      const text = (url.searchParams.get('text') || '').trim();
      if (!text) return json({ error: 'text' }, 400);
      return await speak(env, text.slice(0, 1900));
    }
    if (parts[0] === 'tts' && req.method === 'POST') {
      const { text = '' } = await req.json().catch(() => ({}));
      if (!text.trim()) return json({ error: 'text' }, 400);
      return await speak(env, text.trim());
    }
    if (parts[0] === 'sources' && !parts[1] && req.method === 'GET') {
      const idx = (await env.FILES.get('library/index.json', 'json')) || { books: [] };
      return json({ own: await ownSources(env, L), books: idx.books.map(b => ({ id: 'book:' + b.id, title: b.title, author: b.author || '', book: b.id })) });
    }
    if (parts[0] === 'sources' && !parts[1] && req.method === 'POST') {
      const { title = '', author = '', part = '', text = '', narrate = false, writing = false, idea = '' } = await req.json().catch(() => ({}));
      if (!title.trim()) return json({ error: 'Give it a title.' }, 400);
      if (text.length > 3000000) return json({ error: 'That text is too long.' }, 413);
      const src = { id: newId(), title: title.trim().slice(0, 200), author: author.trim().slice(0, 200), part: part.trim().slice(0, 200), chars: text.length, created: Date.now() };
      if (text.trim()) await env.FILES.put(base + 'src/' + src.id + '.txt', text);
      if (narrate && text.trim().length >= 200) { // also becomes a Jabber audiobook
        const iid = newId();
        await env.FILES.put('library/_inbox/' + iid + '.txt', text);
        await env.FILES.put('library/_inbox/' + iid + '.json', JSON.stringify({ id: iid, kind: 'text', name: src.title, title: src.title, author: src.author, size: text.length, status: 'queued', detail: 'Waiting for the narrator', created: Date.now() }));
        src.inbox = iid;
      }
      if (writing) { src.writing = true; await env.FILES.put(planKey(L, src.id), JSON.stringify(cleanPlan({ idea, sections: [] }))); }
      const all = await ownSources(env, L); all.unshift(src);
      await env.FILES.put(base + 'sources.json', JSON.stringify(all));
      return json(src, 201);
    }
    if (parts[0] === 'sources' && parts[1] && parts[2] === 'text' && req.method === 'GET') {
      return new Response((await env.FILES.get(base + 'src/' + parts[1] + '.txt')) || '', { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (parts[0] === 'review' && parts[1] && req.method === 'POST') {
      let answer = '', audio = [], at = null;
      if ((req.headers.get('content-type') || '').startsWith('application/json')) { const b = await req.json().catch(() => ({})); answer = String(b.text || ''); audio = Array.isArray(b.audio) ? b.audio : []; at = b.at || null; if (b.sort) return json(await sortCard(env, L, parts[1], String(b.sort), answer)); }
      else { const { buf } = await audioIn(req); answer = buf.byteLength > 2000 ? await transcribe(env, buf) : ''; }
      if (url.searchParams.get('follow')) return json({ heard: answer, ...(await followUp(env, L, parts[1], answer, audio)) });
      return json({ heard: answer, ...(await reviewCard(env, L, parts[1], answer, audio, at)) });
    }
    if (parts[0] !== 'e') return json({ error: 'unknown' }, 404);
    const [, id, action] = parts;
    if (!action && req.method === 'GET') return json(await loadEntry(env, L, id));
    if (!action && req.method === 'DELETE') {
      const e = await loadEntry(env, L, id);
      for (const t of e.turns) for (const f of t.audio || []) await env.FILES.delete(base + 'a/' + f);
      await env.FILES.delete(base + 'e/' + id + '.json');
      const idx = ((await env.FILES.get(base + 'index.json', 'json')) || []).filter(x => x.id !== id);
      await env.FILES.put(base + 'index.json', JSON.stringify(idx));
      await syncCards(env, L, e, true);
      return json({ ok: true });
    }
    if (action === 'audio' && req.method === 'POST') {
      // One recording segment. ?cont=1 appends it to the last thing they said
      // (long recordings are sent in ~5 minute pieces).
      const { buf, ext } = await audioIn(req);
      const e = await loadEntry(env, L, id, { kind: url.searchParams.get('kind'), source: url.searchParams.get('source'), part: url.searchParams.get('part') });
      const file = `${e.id}-${newId()}.${ext}`;
      await env.FILES.put(base + 'a/' + file, buf);
      let text = '';
      try { text = buf.byteLength > 2000 ? await transcribe(env, buf) : ''; }
      catch (x) { text = ''; e.lastError = 'Transcription failed: ' + x.message; }
      const last = e.turns.at(-1);
      if (url.searchParams.get('cont') && last && last.role === 'me') { last.text = [last.text, text].filter(Boolean).join(' '); last.audio.push(file); }
      else { const quote = flat(url.searchParams.get('quote')).slice(0, 2000); e.turns.push({ role: 'me', text, audio: [file], at: Date.now(), ...(quote ? { quote } : {}) }); }
      await saveEntry(env, L, e);
      return json(e);
    }
    if (action === 'text' && req.method === 'POST') {
      const { text = '', kind, source, part, quote } = await req.json().catch(() => ({}));
      if (!text.trim()) return json({ error: 'Nothing written.' }, 400);
      const e = await loadEntry(env, L, id, { kind, source, part });
      e.turns.push({ role: 'me', text: text.trim().slice(0, 50000), audio: [], at: Date.now(), ...(quote ? { quote: flat(quote).slice(0, 2000) } : {}) });
      await saveEntry(env, L, e);
      return json(e);
    }
    if (action === 'turn' && req.method === 'PUT') { // fix a transcript
      const { i, text = '' } = await req.json().catch(() => ({}));
      const e = await loadEntry(env, L, id);
      if (!e.turns[i] || e.turns[i].role !== 'me') return json({ error: 'bad turn' }, 400);
      e.turns[i].text = String(text).slice(0, 50000);
      await saveEntry(env, L, e);
      return json(e);
    }
    if (action === 'reply' && req.method === 'POST') {
      const e = await journalReply(env, L, await loadEntry(env, L, id));
      delete e.lastError;
      await paraTurns(env, e);
      const mine = e.turns.filter(t => t.role === 'me');
      if ((e.kind || 'journal') === 'journal' && mine.length > (e.lifeAt || 0)) {
        const fresh = mine.slice(e.lifeAt || 0).map(t => t.text).join('\n'); e.lifeAt = mine.length;
        later(updateLife(env, L, fresh, e.date.slice(0, 10), 'Jabber diary entry'));
      }
      await saveEntry(env, L, e);
      if ((e.kind || 'journal') === 'journal') await syncCards(env, L, e);
      return json(e);
    }
    if (action === 'greet' && req.method === 'POST') {
      // The welcome on a set of notes: a short, specific invitation to talk or be tested.
      const e = await loadEntry(env, L, id);
      const cards = ((await env.FILES.get(base + 'cards.json', 'json')) || []).filter(c => c.entry === e.id);
      const due = cards.filter(c => c.due <= Date.now()).length;
      const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
      const talkId = idx.find(x => x.kind === 'talk' && x.source?.id === e.source?.id && (x.source?.part || '') === (e.source?.part || ''))?.id;
      const talk = talkId ? await env.FILES.get(base + 'e/' + talkId + '.json', 'json') : null;
      if (e.greeting && Date.now() - e.greeting.at < 6 * 3600000 && e.greeting.at > (talk?.updated || 0) && e.greeting.at > (e.updated || 0)) return json(e.greeting);
      const data = await claude(env, {
        max_tokens: 800, output_config: { effort: 'low' },
        system: `You greet someone who has just opened their notes on a text in Jabber Journal, where they talk things over and get tested to remember what they read. Write one or two short spoken-style sentences (under 35 words), no lists or markdown. Pick one live thread from their notes or the last conversation and say something about it that they could pick up. There are buttons for talking and testing, so don't offer those. Don't say hello, don't summarise the notes, don't flatter.`,
        messages: [{ role: 'user', content: `Text: ${srcName2(e.source)}
Parts: ${(e.parts || []).map(p => p.title).join('; ') || '(not chunked yet)'}${e.parts?.length ? (e.partsKept ? ' (kept, being tested)' : ' (not kept yet)') : ''}
Due to recall today: ${due}
${talk ? 'Last conversation ended with:\n' + talk.turns.slice(-4).map(t => (t.role === 'claude' ? 'AI: ' : 'ME: ') + t.text).join('\n') + '\n' : ''}
Their notes:\n${e.turns.filter(t => t.role === 'me').map(t => t.text).join('\n').slice(0, 20000)}` }],
      });
      e.greeting = { at: Date.now(), text: textOf(data).trim(), due };
      await env.FILES.put(base + 'e/' + e.id + '.json', JSON.stringify(e));
      return json(e.greeting);
    }
    if (action === 'say' && req.method === 'POST') { // a typed turn in a conversation
      const { text = '', source, part, greeting, audio = [], mode, quick, about } = await req.json().catch(() => ({}));
      if (!text.trim()) return json({ error: 'Say something first.' }, 400);
      const e = await loadEntry(env, L, id, { kind: 'talk', source, part, about });
      if (greeting && !e.turns.some(t => t.text === greeting)) e.turns.push({ role: 'claude', text: String(greeting).slice(0, 2000) });
      e.turns.push({ role: 'me', text: text.trim().slice(0, 20000), audio: (Array.isArray(audio) ? audio : []).filter(f => /^[a-z0-9]+\.[a-z0-9]+$/.test(f)).slice(0, 60), at: Date.now() });
      if (url.searchParams.get('stream')) {
        // Newline-delimited JSON: {s: sentence} as each sentence is written, then {done, entry}.
        const { readable, writable } = new TransformStream();
        const w = writable.getWriter(), enc = new TextEncoder();
        const send = o => w.write(enc.encode(JSON.stringify(o) + '\n'));
        (async () => {
          try {
            let pend = '', sent = false;
            const rq = await talkRequest(env, L, e, mode === 'test' ? 'test' : 'talk');
            if (quick) rq.model = FAST_MODEL;
            const all = await claudeStream(env, rq, async d => {
              pend += d;
              const m = pend.match(/^([\s\S]*?[.!?]["”’)]*)\s+(?=\S)/);
              if (m && m[1].length >= 25) { await send({ s: plain(m[1]) }); pend = pend.slice(m[0].length); sent = true; }
              else if (!sent && pend.length > 70) { // a long opening sentence: start speaking at the first comma
                const c = pend.slice(30).search(/[,;:—–]\s/);
                if (c >= 0) { const cut = 30 + c + 1; await send({ s: plain(pend.slice(0, cut)) }); pend = pend.slice(cut).trimStart(); sent = true; }
              }
            });
            if (pend.trim()) await send({ s: plain(pend) });
            e.turns.push({ role: 'claude', text: plain(all) });
            if (!e.title) e.title = e.source ? e.source.title : 'Conversation';
            await saveEntry(env, L, e);
            await send({ done: true, entry: e });
          } catch (x) { await send({ error: x.message }); }
          await w.close();
        })();
        return new Response(readable, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } });
      }
      const say = await talkReply(env, L, e, 'talk');
      await saveEntry(env, L, e);
      return json({ say, entry: e });
    }
    if (action === 'wrap' && req.method === 'POST') { // a conversation about the journal ended: note what it settled
      const e = await loadEntry(env, L, id);
      if ((e.kind || 'journal') === 'journal') { // a diary entry talked through out loud
        const mine = e.turns.filter(t => t.role === 'me');
        if (mine.length <= (e.lifeAt || 0) && !url.searchParams.get('force')) return json(e);
        await journalWrap(env, L, e).catch(() => {});
        await paraTurns(env, e);
        const fresh = mine.slice(e.lifeAt || 0).map(t => t.text).join('\n'); e.lifeAt = mine.length;
        await saveEntry(env, L, e); await syncCards(env, L, e);
        later(updateLife(env, L, fresh, e.date.slice(0, 10), 'Jabber diary entry'));
        return json(e);
      }
      if (e.kind === 'talk' && e.source) { // talking about a text: what you said becomes notes on it, and the parts are redone
        const mine = e.turns.map((t, i) => ({ t, i })).filter(({ t, i }) => t.role === 'me' && !t.test && t.text && i >= (e.notedAt || 0));
        const said = mine.map(({ t }) => t.text.trim()).join('\n\n');
        const idx = (await env.FILES.get(base + 'index.json', 'json')) || [];
        const low = x => String(x || '').toLowerCase();
        const row = idx.find(x => x.kind === 'notes' && x.source?.id === e.source.id && low(x.source?.part) === low(e.source.part));
        if (said.length < 120) return json({ ok: true, notes: row?.id || null });
        const n = row ? await loadEntry(env, L, row.id) : await loadEntry(env, L, 'new', { kind: 'notes', source: e.source.id, part: e.source.part });
        if (!n.title) n.title = e.source.title.slice(0, 120);
        n.turns.push({ role: 'me', text: said, audio: [], fromTalk: e.id, at: new Date().toISOString() });
        e.notedAt = e.turns.length;
        await saveEntry(env, L, n); await saveEntry(env, L, e);
        // (if this fails, the notes page redoes the parts when opened)
        // parts made from a conversation go straight into recall (you can still stop them on the notes page)
        if (!e.source.writing) try { const m = await makeParts(env, L, await loadEntry(env, L, n.id), ''); if (!row) m.partsKept = true; await saveEntry(env, L, m); await syncCards(env, L, m); } catch {}
        return json({ ok: true, notes: n.id });
      }
      if (e.about !== 'journal' || e.turns.length <= (e.lifeAt || 0)) return json({ ok: true });
      const fresh = e.turns.slice(e.lifeAt || 0).map(t => (t.role === 'claude' ? 'AI: ' : 'Them: ') + t.text).join('\n');
      e.lifeAt = e.turns.length; await saveEntry(env, L, e);
      later(updateLife(env, L, fresh, new Date().toISOString().slice(0, 10), 'conversation about the journal'));
      return json({ ok: true });
    }
    if (action === 'vlog' && req.method === 'POST') { // what the voice screen did, for fixing problems on the phone
      const { events = [], ua = '' } = await req.json().catch(() => ({}));
      const e = await loadEntry(env, L, id);
      e.vlog = [...(e.vlog || []), { at: Date.now(), ua: String(ua).slice(0, 200), events: (Array.isArray(events) ? events : []).slice(0, 400) }].slice(-20);
      await env.FILES.put(base + 'e/' + e.id + '.json', JSON.stringify(e));
      return json({ ok: true });
    }
    if (action === 'meta' && req.method === 'PUT') { // move notes to a source / change kind
      const { kind, source, title, part, noMove, dropKeepers } = await req.json().catch(() => ({}));
      const e = await loadEntry(env, L, id);
      if (['journal', 'notes', 'talk'].includes(kind)) e.kind = kind;
      if (typeof title === 'string' && title.trim()) e.title = title.trim().slice(0, 80);
      if (noMove) { e.noMove = true; delete e.suggestMove; }
      if (e.kind === 'notes') { delete e.suggestMove; if (dropKeepers) e.keepers = e.keepers.map(k => ({ ...k, status: 'dropped' })); }
      if (source !== undefined) e.source = source ? await resolveSource(env, L, source) : null;
      if (e.source && typeof part === 'string') e.source.part = part.trim().slice(0, 200);
      await saveEntry(env, L, e); await syncCards(env, L, e);
      return json(e);
    }
    if (action === 'parts' && req.method === 'POST') {
      const { instruction = '' } = await req.json().catch(() => ({}));
      const was = await loadEntry(env, L, id);
      if (was.source?.writing) return json(was); // their own writing isn't something to be tested on
      const e = await makeParts(env, L, was, String(instruction).slice(0, 1000));
      // Sorting takes a while: keep anything a conversation added to the notes meanwhile.
      const now = await loadEntry(env, L, id);
      if ((now.partsAt || 0) > (e.partsAt || 0)) return json(now);
      if (now.turns.length > e.turns.length) e.turns = now.turns;
      await saveEntry(env, L, e); await syncCards(env, L, e);
      return json(e);
    }
    if (action === 'parts' && req.method === 'PUT') {
      const { parts: ps, kept } = await req.json().catch(() => ({}));
      const e = await loadEntry(env, L, id);
      if (Array.isArray(ps)) e.parts = ps.slice(0, 12).map(p => ({ id: /^[a-z0-9]+$/.test(p.id || '') ? p.id : newId(), title: String(p.title || '').slice(0, 200), idea: String(p.idea || '').slice(0, 600), fromText: (p.fromText || []).map(String).slice(0, 5), check: String(p.check || '').slice(0, 400), image: String(p.image || '').slice(0, 300),
        points: (p.points || []).map(String).slice(0, 14), mine: (p.mine || []).map(String).slice(0, 6), cue: String(p.cue || '').slice(0, 500) })).filter(p => p.title);
      if (typeof kept === 'boolean') e.partsKept = kept;
      await saveEntry(env, L, e); await syncCards(env, L, e);
      return json(e);
    }
    if (action === 'keepers' && req.method === 'PUT') {
      const { keepers } = await req.json().catch(() => ({}));
      if (!Array.isArray(keepers)) return json({ error: 'keepers' }, 400);
      const e = await loadEntry(env, L, id);
      e.keepers = keepers.slice(0, 50).map(k => ({ id: /^[a-z0-9]+$/.test(k.id || '') ? k.id : newId(), text: String(k.text || '').slice(0, 2000), cue: String(k.cue || '').slice(0, 500), status: ['kept', 'dropped', 'suggested'].includes(k.status) ? k.status : 'suggested' })).filter(k => k.text.trim());
      await saveEntry(env, L, e);
      await syncCards(env, L, e);
      return json(e);
    }
    return json({ error: 'unknown' }, 404);
  } catch (x) {
    return json({ error: x.message }, x.status || 500);
  }
}

function serveBytes(req, body, type, cache, setCookie) {
  const headers = new Headers({
    'content-type': type, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin', 'cache-control': cache, 'x-robots-tag': 'noindex',
  });
  if (setCookie) headers.set('set-cookie', setCookie);
  const size = body.byteLength;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    const start = m[1] ? +m[1] : Math.max(0, size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (start >= size || start > end) { headers.set('content-range', `bytes */${size}`); return new Response(null, { status: 416, headers }); }
    headers.set('content-range', `bytes ${start}-${end}/${size}`);
    headers.set('content-length', String(end - start + 1));
    return new Response(req.method === 'HEAD' ? null : body.slice(start, end + 1), { status: 206, headers });
  }
  headers.set('content-length', String(size));
  return new Response(req.method === 'HEAD' ? null : body, { status: 200, headers });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    let path = decodeURIComponent(url.pathname);
    if (path.startsWith('/library/_narrator/')) return narrator(req, env, path, url);
    const isInbox = path === '/library/_inbox' || path.startsWith('/library/_inbox/');
    const isProgress = path.startsWith('/library/_progress/');
    const isSettings = path === '/library/_settings';
    const isAI = path.startsWith('/library/_ai/');
    const isJournal = path === '/library/_journal' || path.startsWith('/library/_journal/');
    if (!isInbox && !isProgress && !isSettings && !isAI && !isJournal && req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });

    // Private library: books are copyrighted, so library/* needs an access
    // key, either as ?key= (kept in the Home Screen link) or a cookie.
    // ACCESS_KEY (Worker secret) is the owner; extra listeners can be added
    // in library/_keys.json ({"<key>": "<name>"}) with deploy.py --add-listener.
    let setCookie = null;
    if (path.startsWith('/library/')) {
      const given = url.searchParams.get('key') || (req.headers.get('cookie') || '').match(/(?:^|;\s*)jk=([^;]+)/)?.[1];
      const listener = await listenerFor(env, given);
      if (!listener) {
        return new Response('Private', { status: 401, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
      }
      if (url.searchParams.get('key')) setCookie = `jk=${given}; Path=/library/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`;
      if (isInbox) return inbox(req, env, url);
      if (isProgress) return progress(req, env, path, listener);
      if (isSettings) return settings(req, env, listener);
      if (isAI) return ai(req, env, path, listener, url);
      if (isJournal) return journal(req, env, path, listener, url, ctx);
      if (path === '/library/_backup' || path.startsWith('/library/_backup/')) return backup(env, path, listener);
      // Internal files (keys, inbox, progress) are never served directly.
      if (path.startsWith('/library/_')) return new Response('Not found', { status: 404 });
    }
    // journal.edfornieles.com opens Jabber on its Journal tab (one app, one key).
    if (url.hostname.startsWith('journal.') && !path.startsWith('/library/')) {
      const to = new URL('https://jabber.edfornieles.com/');
      to.searchParams.set('tab', 'journal');
      if (url.searchParams.get('key')) to.searchParams.set('key', url.searchParams.get('key'));
      return Response.redirect(to.href, 302);
    }
    if (path.endsWith('/')) path += 'index.html';
    // Keys are stored without the leading slash, e.g. "lab/index.html".
    const key = path.replace(/^\/+/, '');
    let body = await env.FILES.get(key, 'arrayBuffer');
    if (!body && !key.split('/').pop().includes('.')) {
      if (await env.FILES.get(key + '/index.html', 'arrayBuffer')) return Response.redirect(url.origin + url.pathname + '/', 301);
    }
    if (!body) return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });

    const ext = path.split('.').pop();
    const cache = path.startsWith('/library/') ? (ext === 'mp3' || ext === 'jpg' ? 'private, max-age=86400' : 'no-cache, private')
      : ext === 'mp3' || ext === 'png' ? 'public, max-age=86400' : 'no-cache';
    return serveBytes(req, body, TYPES[ext] || 'application/octet-stream', cache, setCookie);
  },
};
