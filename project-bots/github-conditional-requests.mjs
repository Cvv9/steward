export function installConditionalRequests(octokit, { maxEntries = 2000, log = () => {} } = {}) {
  const cache = new Map();
  const counters = { hits: 0, misses: 0, notModified: 0 };

  octokit.hook.wrap('request', async (request, options) => {
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'GET') return request(options);
    // The hook continuation has no endpoint property; use the public request parser.
    const endpoint = octokit.request.endpoint.parse(options);

    // Accept separates representations; authorization is deliberately not part of the key.
    const accept = Object.entries(endpoint.headers || {})
      .find(([name]) => name.toLowerCase() === 'accept')?.[1] || '';
    const key = JSON.stringify([method, endpoint.url, accept]);
    const entry = cache.get(key);
    if (entry) {
      counters.hits += 1;
      cache.delete(key);
      cache.set(key, entry);
      options.headers = { ...options.headers };
      if (entry.etag) options.headers['if-none-match'] = entry.etag;
      else options.headers['if-modified-since'] = entry.lastModified;
    } else {
      counters.misses += 1;
    }

    try {
      const response = await request(options);
      const etag = response.headers.etag;
      const lastModified = response.headers['last-modified'];
      if (response.status === 200 && (etag || lastModified) && maxEntries > 0) {
        cache.delete(key);
        cache.set(key, {
          etag,
          lastModified,
          response: {
            data: response.data,
            headers: { ...response.headers },
            status: response.status,
            url: response.url,
          },
        });
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
      }
      return response;
    } catch (error) {
      if (error.status !== 304 || !entry) throw error;
      counters.notModified += 1;
      return structuredClone(entry.response);
    }
  });

  log('GitHub conditional requests enabled');
  return { stats: () => ({ ...counters }) };
}
