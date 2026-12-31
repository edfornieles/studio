import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../deploy/worker.js';

// No actual book search, download, provider key, or private library.
function fixture(result) {
  const writes = [], requests = [];
  const env = {
    ACCESS_KEY: 'test-placeholder',
    ANTHROPIC_API_KEY: 'test-placeholder',
    FILES: { async get() { return null; }, async put(key, value) { writes.push({ key, value }); } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(result) }], stop_reason: 'end_turn' }));
  };
  const find = () => worker.fetch(new Request('https://example.invalid/library/_inbox', {
    method: 'POST', headers: { cookie: 'jk=test-placeholder', 'content-type': 'application/json' },
    body: JSON.stringify({ find: 'A made-up title by A. Author' }),
  }), env, {});
  return { find, writes, requests, restore: () => { globalThis.fetch = originalFetch; } };
}

test('book discovery instructs catalogue lookup and keeps bibliographic details when no authorized copy is found', async () => {
  const f = fixture({ found: false, url: '', title: 'A made-up title', author: 'A. Author', note: 'Identified, but no authorized full text found.' });
  try {
    const r = await f.find(), body = await r.json();
    assert.equal(r.status, 404);
    assert.equal(body.title, 'A made-up title');
    assert.equal(body.author, 'A. Author');
    assert.equal(f.writes.length, 0);
    assert.match(f.requests[0].system, /site:libgen\.vg/);
    assert.match(f.requests[0].system, /Open Library, Crossref/);
    assert.deepEqual(f.requests[0].tools.find(t => t.name === 'web_fetch').blocked_domains, ['libgen.vg']);
    assert.equal(f.requests[0].messages[0].content, 'A made-up title by A. Author');
  } finally { f.restore(); }
});

test('a catalogue URL is not queued as a readable text even if the model marks it found', async () => {
  const f = fixture({ found: true, url: 'https://libgen.vg/index.php', title: 'A made-up title', author: 'A. Author', note: 'Catalogue match.' });
  try {
    const r = await f.find(), body = await r.json();
    assert.equal(r.status, 404);
    assert.equal(body.title, 'A made-up title');
    assert.equal(f.writes.length, 0);
  } finally { f.restore(); }
});

test('verified readable publisher URL still enters the existing narrator queue', async () => {
  const f = fixture({ found: true, url: 'https://publisher.example.invalid/open-text', title: 'A made-up title', author: 'A. Author', note: 'Authorized full text.' });
  try {
    const r = await f.find(), body = await r.json();
    assert.equal(r.status, 201);
    assert.equal(body.url, 'https://publisher.example.invalid/open-text');
    assert.equal(body.status, 'queued');
    assert.equal(f.writes.length, 1);
    assert.match(f.writes[0].key, /library\/_inbox\/.*\.json$/);
  } finally { f.restore(); }
});
