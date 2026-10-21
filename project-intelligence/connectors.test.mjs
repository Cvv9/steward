import assert from "node:assert/strict";
import test from "node:test";

import { BookStackConnector } from "./connectors.mjs";

test('BookStack collection and page reads share a paced request budget', async () => {
  const originalFetch = globalThis.fetch;
  let clock = 0; const starts = []; let ingested;
  globalThis.fetch = async url => {
    starts.push(clock);
    const path = new URL(url).pathname;
    if (path === '/api/shelves') return Response.json({data: [], total: 0});
    if (path === '/api/books') return Response.json({data: [{id: 1, slug: 'one'}], total: 1});
    if (path === '/api/pages') return Response.json({data: [{id: 1}, {id: 2}, {id: 3}], total: 3});
    return Response.json({id: Number(path.split('/').at(-1)), book_id: 1, markdown: 'Verified'});
  };
  try {
    await new BookStackConnector({service: {ingestSource: async (_id, snapshot) => {ingested = snapshot;}}, baseUrl: 'https://wiki.example', tokenId: 'id', tokenSecret: 'secret', now: () => clock, sleep: async ms => {clock += ms;}}).collect();
    assert.equal(starts.length, 6);
    assert.ok(starts.slice(1).every((time, i) => time - starts[i] >= 500));
    assert.equal(ingested.documents.length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('BookStack honors Retry-After and publishes only after a complete successful read', async () => {
  const originalFetch = globalThis.fetch;
  let clock = 0; let attempts = 0; let first429; let retried; let publications = 0;
  globalThis.fetch = async url => {
    const path = new URL(url).pathname;
    if (path === '/api/shelves' && attempts++ === 0) { first429 = clock; return new Response('', {status: 429, headers: {'retry-after': '2'}}); }
    if (path === '/api/shelves') retried = clock;
    return Response.json({data: [], total: 0});
  };
  try {
    await new BookStackConnector({service: {ingestSource: async () => {publications++;}}, baseUrl: 'https://wiki.example', tokenId: 'id', tokenSecret: 'secret', now: () => clock, sleep: async ms => {clock += ms;}}).collect();
    assert.ok(retried - first429 >= 2000);
    assert.equal(publications, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('persistent BookStack throttling is bounded and never publishes a partial snapshot', async () => {
  const originalFetch = globalThis.fetch;
  let clock = 0; let requests = 0; let publications = 0;
  globalThis.fetch = async (_url, options) => {
    requests++;
    assert.equal(options.redirect, 'error');
    return new Response('', {status: 429, headers: {'retry-after': '1'}});
  };
  try {
    const connector = new BookStackConnector({service: {ingestSource: async () => {publications++;}}, baseUrl: 'https://wiki.example', tokenId: 'id', tokenSecret: 'secret', now: () => clock, sleep: async ms => {clock += ms;}});
    await assert.rejects(connector.collect(), /HTTP 429/);
    assert.equal(requests, 3);
    assert.equal(publications, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('BookStack follows a capped page size until the declared total is complete', async () => {
  const originalFetch = globalThis.fetch;
  let clock = 0; let ingested; const offsets = [];
  globalThis.fetch = async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/pages') {
      const offset = Number(parsed.searchParams.get('offset')); offsets.push(offset);
      return Response.json({data: [1, 2, 3].slice(offset, offset + 2).map(id => ({id})), total: 3});
    }
    if (parsed.pathname.startsWith('/api/pages/')) return Response.json({id: Number(parsed.pathname.split('/').at(-1)), markdown: 'Complete'});
    return Response.json({data: [], total: 0});
  };
  try {
    await new BookStackConnector({service: {ingestSource: async (_id, snapshot) => {ingested = snapshot;}}, baseUrl: 'https://wiki.example', tokenId: 'id', tokenSecret: 'secret', now: () => clock, sleep: async ms => {clock += ms;}}).collect();
    assert.deepEqual(offsets, [0, 2]);
    assert.equal(ingested.documents.length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('a malformed successful BookStack collection cannot become an empty fresh snapshot', async () => {
  const originalFetch = globalThis.fetch; let publications = 0;
  globalThis.fetch = async () => Response.json({message: 'unexpected response'});
  try {
    const connector = new BookStackConnector({service: {ingestSource: async () => {publications++;}}, baseUrl: 'https://wiki.example', tokenId: 'id', tokenSecret: 'secret'});
    await assert.rejects(connector.collect(), /BookStack collection/);
    assert.equal(publications, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("BookStack page citations use the slug from their parent book", async () => {
  const originalFetch = globalThis.fetch;
  let ingested;
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/api/shelves") return Response.json({ data: [], total: 0 });
    if (path === "/api/books") return Response.json({ data: [{ id: 22, name: "Example API", slug: "exampleapi", description: "Legal operations", updated_at: "2026-08-30T00:00:00Z" }], total: 1 });
    if (path === "/api/pages") return Response.json({ data: [{ id: 23 }], total: 1 });
    if (path === "/api/pages/23") return Response.json({ id: 23, name: "Overview", slug: "overview", book_id: 22, chapter_id: null, markdown: "# Example API", updated_at: "2026-08-30T00:00:00Z" });
    throw new Error(`unexpected request: ${url}`);
  };
  const service = {
    ingestSource: async (_sourceId, snapshot) => {
      ingested = snapshot;
      return snapshot;
    },
  };

  try {
    await new BookStackConnector({ service, baseUrl: "https://wiki.example.com", tokenId: "id", tokenSecret: "secret" }).collect();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(ingested.documents[0].url, "https://wiki.example.com/books/exampleapi/page/overview");
  assert.equal(ingested.facts.at(-1).sourceRef, "https://wiki.example.com/books/exampleapi/page/overview");
  assert.deepEqual(ingested.documents[0].attributes, {
    bookId: 22,
    bookName: "Example API",
    bookSlug: "exampleapi",
    chapterId: null,
  });
});
