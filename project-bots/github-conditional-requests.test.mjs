import assert from 'node:assert/strict';
import test from 'node:test';
import { Octokit } from '@octokit/rest';
import { installConditionalRequests } from './github-conditional-requests.mjs';

function json(data, headers = {}, status = 200) {
  return new Response(status === 304 ? null : JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function setup(fetch, options) {
  const calls = [];
  const octokit = new Octokit({
    request: {
      fetch: async (url, init) => {
        const call = { url: String(url), method: init.method, headers: new Headers(init.headers) };
        calls.push(call);
        return fetch(call, calls.length);
      },
    },
  });
  const conditional = installConditionalRequests(octokit, options);
  return { octokit, calls, conditional };
}

const route = 'GET /repos/owner/repo/issues';

test('GET revalidates with ETag and returns a clone-safe cached response on 304', async () => {
  const { octokit, calls, conditional } = setup((call, count) => count === 1
    ? json([{ id: 1 }], { etag: '"issues-v1"' })
    : json(null, {}, 304));
  const headers = { accept: 'application/vnd.github+json' };
  const first = await octokit.request(route, { headers });
  const second = await octokit.request(route, { headers });
  assert.equal(calls[0].headers.has('if-none-match'), false);
  assert.equal(calls[1].headers.get('if-none-match'), '"issues-v1"');
  assert.deepEqual(headers, { accept: 'application/vnd.github+json' });
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, first.data);
  assert.deepEqual(structuredClone(second), second);
  assert.deepEqual(conditional.stats(), { hits: 1, misses: 1, notModified: 1 });
  conditional.stats().hits = 99;
  assert.equal(conditional.stats().hits, 1);
});

test('POST passes through without conditional headers or caching', async () => {
  const { octokit, calls, conditional } = setup(() => json({ id: 1 }, { etag: '"created"' }));
  await octokit.request(route);
  for (let i = 0; i < 2; i += 1) {
    await octokit.request('POST /repos/owner/repo/issues', { title: 'Issue' });
  }
  assert.ok(calls.slice(1).every((call) => !call.headers.has('if-none-match')));
  assert.deepEqual(conditional.stats(), { hits: 0, misses: 1, notModified: 0 });
});

test('resolved query parameters produce distinct cache keys', async () => {
  const { octokit, calls, conditional } = setup((call) => call.headers.has('if-none-match')
    ? json(null, {}, 304)
    : json([{ url: call.url }], { etag: '"query"' }));
  const open = await octokit.request(route, { state: 'open' });
  const closed = await octokit.request(route, { state: 'closed' });
  assert.notEqual(calls[0].url, calls[1].url);
  assert.equal(calls[1].headers.has('if-none-match'), false);
  assert.deepEqual((await octokit.request(route, { state: 'open' })).data, open.data);
  assert.deepEqual((await octokit.request(route, { state: 'closed' })).data, closed.data);
  assert.deepEqual(conditional.stats(), { hits: 2, misses: 2, notModified: 2 });
});

test('304 without a cached response is rethrown', async () => {
  const { octokit, conditional } = setup(() => json(null, {}, 304));
  await assert.rejects(octokit.request(route), { status: 304 });
  assert.deepEqual(conditional.stats(), { hits: 0, misses: 1, notModified: 0 });
});

test('LRU evicts the least recently used entry beyond maxEntries', async () => {
  const { octokit, calls } = setup((call) => call.headers.has('if-none-match')
    ? json(null, {}, 304)
    : json([], { etag: '"page"' }), { maxEntries: 2 });
  for (const page of [1, 2, 1, 3, 1, 2]) await octokit.request(route, { page });
  assert.deepEqual(calls.map((call) => call.headers.has('if-none-match')), [false, false, true, false, true, false]);
});

test('paginate follows cached Link headers and revalidates both pages', async () => {
  const next = 'https://api.github.com/repos/owner/repo/issues?per_page=1&page=2';
  const { octokit, calls, conditional } = setup((call) => {
    if (call.headers.has('if-none-match')) return json(null, {}, 304);
    const page = new URL(call.url).searchParams.get('page') || '1';
    return json([{ id: Number(page) }], {
      etag: `"page-${page}"`,
      ...(page === '1' ? { link: `<${next}>; rel="next"` } : {}),
    });
  });
  assert.deepEqual(await octokit.paginate(route, { per_page: 1 }), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(await octokit.paginate(route, { per_page: 1 }), [{ id: 1 }, { id: 2 }]);
  assert.equal(calls[2].headers.get('if-none-match'), '"page-1"');
  assert.equal(calls[3].headers.get('if-none-match'), '"page-2"');
  assert.deepEqual(conditional.stats(), { hits: 2, misses: 2, notModified: 2 });
});

test('Last-Modified is used when no ETag exists', async () => {
  const modified = 'Mon, 19 Oct 2026 12:00:00 GMT';
  const { octokit, calls } = setup((call, count) => count === 1
    ? json([], { 'last-modified': modified })
    : json(null, {}, 304));
  await octokit.request(route);
  await octokit.request(route);
  assert.equal(calls[1].headers.get('if-modified-since'), modified);
  assert.equal(calls[1].headers.has('if-none-match'), false);
});

test('Accept separates representations but authorization does not change the key', async () => {
  const { octokit, calls } = setup((call) => call.headers.has('if-none-match')
    ? json(null, {}, 304)
    : json([], { etag: '"representation"' }));
  await octokit.request(route, { headers: { accept: 'application/vnd.github+json', authorization: 'token first' } });
  await octokit.request(route, { headers: { accept: 'application/vnd.github.raw+json' } });
  await octokit.request(route, { headers: { accept: 'application/vnd.github+json', authorization: 'token second' } });
  assert.deepEqual(calls.map((call) => call.headers.has('if-none-match')), [false, false, true]);
});

test('mutating data returned from a 304 does not change the next cached response', async () => {
  const { octokit, conditional } = setup((call, count) => count === 1
    ? json([{ id: 2 }, { id: 1 }], { etag: '"issues-v1"' })
    : json(null, {}, 304));
  await octokit.request(route);
  const second = await octokit.request(route);
  second.data.sort((a, b) => a.id - b.id);
  second.data[0].id = 99;
  second.data.push({ id: 3 });
  const third = await octokit.request(route);
  assert.deepEqual(third.data, [{ id: 2 }, { id: 1 }]);
  assert.deepEqual(conditional.stats(), { hits: 2, misses: 1, notModified: 2 });
});
