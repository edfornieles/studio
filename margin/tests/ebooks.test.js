import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../deploy/worker.js';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

function fixture() {
  const writes = [], deletes = [];
  const env = { ACCESS_KEY: 'test-only', FILES: {
    async get() { return null; }, async put(key, data) { writes.push({ key, data }); },
    async delete(key) { deletes.push(key); },
  } };
  const upload = (name, type, body) => worker.fetch(new Request('https://example.invalid/library/_inbox?name=' + encodeURIComponent(name), {
    method: 'POST', headers: { cookie: 'jk=test-only', 'content-type': type }, body,
  }), env, {});
  const remove = id => worker.fetch(new Request('https://example.invalid/library/_inbox/' + id, {
    method: 'DELETE', headers: { cookie: 'jk=test-only' },
  }), env, {});
  return { writes, deletes, upload, remove };
}

// Synthetic Palm database header, no book or protected material.
function kindle(encryption = 0) {
  const bytes = new Uint8Array(160), view = new DataView(bytes.buffer);
  const enc = new TextEncoder();
  bytes.set(enc.encode('BOOKMOBI'), 60);
  view.setUint16(76, 1); view.setUint32(78, 88);
  view.setUint16(88 + 12, encryption);
  bytes.set(enc.encode('MOBI'), 88 + 16);
  return bytes;
}

test('DRM-free AZW3 upload enters the narrator queue and removal clears its payload', async () => {
  const f = fixture();
  const r = await f.upload('sample.azw3', 'application/vnd.amazon.ebook', kindle());
  const d = await r.json();
  assert.equal(r.status, 201);
  assert.equal(d.kind, 'azw3'); assert.equal(d.status, 'queued');
  assert.ok(f.writes[0].key.endsWith('.azw3'));
  assert.ok(f.writes[1].key.endsWith('.json'));
  await f.remove(d.id);
  assert.ok(f.deletes.includes('library/_inbox/' + d.id + '.azw3'));
});

test('invalid or DRM-protected AZW3 files are rejected without writes', async () => {
  const f = fixture();
  const protectedFile = await f.upload('sample.azw3', 'application/vnd.amazon.ebook', kindle(2));
  assert.equal(protectedFile.status, 400);
  assert.match((await protectedFile.json()).error, /DRM-protected/);
  assert.equal((await f.upload('bad.azw3', 'application/vnd.amazon.ebook', new Uint8Array(10))).status, 400);
  assert.equal(f.writes.length, 0);
});

test('EPUB upload is accepted with its own file kind and invalid signatures are rejected', async () => {
  const f = fixture();
  const r = await f.upload('sample.epub', 'application/epub+zip', new Uint8Array([80,75,3,4,0,0,0,0]));
  assert.equal(r.status, 201);
  const d = await r.json();
  assert.equal(d.kind, 'epub');
  assert.ok(f.writes[0].key.endsWith('.epub'));
  assert.equal((await f.upload('bad.epub', 'application/epub+zip', new Uint8Array([1,2,3,4]))).status, 400);
  await f.remove(d.id);
  assert.ok(f.deletes.includes('library/_inbox/' + d.id + '.epub'));
});

test('microphone waveform is driven by real samples and stops on release', () => {
  const html = readFileSync(new URL('../journal/index.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function micWave('), html.indexOf('function recordingWave('));
  const heights = [], canvas = { hidden: true, width: 192, height: 64,
    getContext: () => ({ clearRect() { heights.length = 0; }, fillRect(_x, _y, _w, h) { heights.push(h); } }),
  };
  let level = 0, callback, cancelled = false;
  const context = vm.createContext({
    canvas, analyser: { fftSize: 1024, getFloatTimeDomainData(buf) { buf.fill(level); } },
    requestAnimationFrame(cb) { callback = cb; return 1; },
    cancelAnimationFrame() { cancelled = true; },
    getComputedStyle() { return { color: 'red' }; },
  });
  const stop = vm.runInContext(code + '\nmicWave(canvas, analyser)', context);
  assert.equal(canvas.hidden, false);
  callback(0);
  assert.equal(heights.length, 15);
  assert.ok(heights.every(h => h === 3), 'silence is a flat baseline');
  level = .12;
  callback(50);
  assert.ok(heights.some(h => h > 20), 'mic input creates actual visible movement');
  stop();
  assert.equal(canvas.hidden, true);
  assert.equal(cancelled, true);
  assert.ok(html.includes("recordingWave(ctx, stream, $('rwave'))"));
  assert.ok(html.includes("micWave($('vwave'), an)"));
});
