import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../deploy/worker.js';

// All data is synthetic and all provider calls are stubbed.
const base = 'library/_journal/owner/';
function fixture() {
  const data = new Map([
    [base + 'sources.json', JSON.stringify([{ id: 'sample', title: 'Example text' }])],
    [base + 'src/sample.txt', 'A short invented passage about how people remember things.'],
  ]);
  const reads = [], writes = [], calls = [], background = [];
  const env = {
    ACCESS_KEY: 'dummy-test-value',
    ANTHROPIC_API_KEY: 'dummy-test-value',
    FILES: {
      async get(k, type) { reads.push(k); return data.has(k) ? type === 'json' ? JSON.parse(data.get(k)) : data.get(k) : null; },
      async put(k, v) { writes.push(k); data.set(k, v); },
    },
    AI: { async run(model, params, options) { calls.push({ model, params, options }); return new Response('mock audio'); } },
  };
  const request = (path, body, headers = {}) => worker.fetch(new Request('https://example.invalid/library/_journal/' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie: 'jk=dummy-test-value', 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, { waitUntil: p => background.push(p) });
  return { data, reads, writes, calls, background, request };
}

test('Flux patient pace and eager events use conservative turn thresholds', async () => {
  const f = fixture();
  await f.request('listen?pace=patient', undefined, { upgrade: 'websocket' });
  assert.equal(f.calls[0].model, '@cf/deepgram/flux');
  assert.equal(f.calls[0].params.eot_threshold, '0.9');
  assert.equal(f.calls[0].params.eot_timeout_ms, '9000');
  assert.equal(f.calls[0].params.eager_eot_threshold, '0.55');
});

test('explicit Aura voice avoids a Pocket server, and uses the chosen speaker', async () => {
  const f = fixture();
  f.data.set('library/_voice.json', JSON.stringify({ url: 'https://example.invalid', aura: 'pandora' }));
  const r = await f.request('tts', { text: 'A short test.', voice: 'luna' });
  assert.equal(r.headers.get('x-voice'), 'aura:luna');
  assert.equal(f.calls[0].model, '@cf/deepgram/aura-2-en');
  assert.equal(f.calls[0].params.speaker, 'luna');
});

test('preparation warms source context without a model or writes; first turn is saved before reply', async () => {
  const f = fixture();
  const savedFetch = globalThis.fetch;
  let modelRequest;
  globalThis.fetch = async (_url, options) => {
    modelRequest = JSON.parse(options.body);
    assert.ok(f.writes.some(k => k.startsWith(base + 'e/')), 'user entry must already exist');
    const events = ['A useful distinction. ', 'Here is why.'].map(text => 'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) + '\n\n').join('');
    return new Response(events);
  };
  try {
    assert.equal((await f.request('prepare', { source: 'sample' })).status, 200);
    assert.equal(f.writes.length, 0);
    const n = f.reads.filter(k => k.endsWith('src/sample.txt')).length;
    const r = await f.request('e/new/say?stream=1', { text: 'What is the main idea?', source: 'sample', quick: true });
    const events = (await r.text()).trim().split('\n').map(JSON.parse);
    assert.ok(events[0].saved);
    assert.ok(events.find(e => e.stage === 'context-ready'));
    assert.ok(events.find(e => e.stage === 'first-token'));
    assert.equal(events.find(e => e.s).s, 'A useful distinction.');
    assert.ok(events.at(-1).done);
    assert.equal(events.at(-1).entry.turns.length, 2);
    assert.equal(modelRequest.max_tokens, 480);
    assert.equal(f.reads.filter(k => k.endsWith('src/sample.txt')).length, n, 'reuse prepared source');
    assert.equal(f.calls.length, 0, 'ordinary Quick book turn skips diary embeddings');
    await Promise.all(f.background);
  } finally { globalThis.fetch = savedFetch; }
});

test('End saves last words without Claude and existing wrap copies them into notes', async () => {
  const f = fixture();
  const text = 'An invented reflection about memory and the way that remembering a conversation is not the same as remembering a passage. I would like to keep that distinction.';
  const r = await f.request('e/new/say', { text, source: 'sample', part: 'Example chapter', saveOnly: true });
  const { entry } = await r.json();
  assert.ok(entry.id);
  assert.deepEqual(entry.turns.map(t => t.role), ['me']);
  assert.equal(entry.turns[0].text, text);
  assert.equal(f.calls.length, 0);
  // Wrapping stores notes before optional parts generation.
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('No providers in this test'); };
  try {
    const w = await f.request('e/' + entry.id + '/wrap', {});
    const result = await w.json();
    assert.ok(result.notes);
    const note = JSON.parse(f.data.get(base + 'e/' + result.notes + '.json'));
    assert.equal(note.turns[0].text, text);
    assert.equal(note.source.part, 'Example chapter');
  } finally { globalThis.fetch = oldFetch; }
});

test('audio queue prefetches only one piece and interruption prevents stale playback', async () => {
  const html = readFileSync(new URL('../journal/index.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function speakQueue()'), html.indexOf('async function fetchJSON', html.indexOf('function speakQueue()')));
  const postCalls = [], played = [];
  let resolveNext, after = 0;
  const V = { state: 'thinking', turnEndAt: Date.now() };
  const voiceOut = {
    src: '', play() { played.push(this.src); this.onplaying?.(); return Promise.resolve(); },
  };
  const context = vm.createContext({
    V, voiceOut, window: {}, navigator: {}, URL, Date, AbortController, API: '/mock', encodeURIComponent,
    vvoice: () => 'luna', vrate: () => 1, vlog() {}, renderVoice() {}, withKey: s => s,
    afterSpeech() { after++; }, stopSpeaking() { V.sayToken = null; V.cancelAudio?.(); },
    ttsBlob(text, voice, signal) { postCalls.push({ text, voice, signal }); return new Promise(res => { resolveNext = res; }); },
  });
  const q = vm.runInContext(code + '\nspeakQueue()', context);
  q.add('One.'); q.add('Two.'); q.add('Three.'); q.end();
  assert.equal(played.length, 1);
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].text, 'Two.');
  context.stopSpeaking();
  resolveNext(null);
  await new Promise(r => setImmediate(r));
  assert.equal(postCalls[0].signal.aborted, true);
  assert.equal(played.length, 1);
  assert.equal(after, 0);
});
