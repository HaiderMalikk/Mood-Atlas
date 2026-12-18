import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import axios from 'axios';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { fetchPlaces } from '../app/places_fetch.js';
import handler from '../pages/api/fetchPlaces.js';
import browserKeyHandler from '../pages/api/fetchgcpapi.js';

function mockRateLimiter(t, limitResult = { success: true }) {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousVercel = process.env.VERCEL;
  process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  delete process.env.VERCEL;
  t.after(() => {
    for (const [key, value] of Object.entries({ UPSTASH_REDIS_REST_URL: previousUrl, UPSTASH_REDIS_REST_TOKEN: previousToken, VERCEL: previousVercel })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.method(Redis, 'fromEnv', () => ({}));
  const checks = [];
  const fixedWindow = t.mock.method(Ratelimit, 'fixedWindow', (limit, window) => () => ({
    limit: async (context, key) => {
      checks.push({ limit, window, key });
      if (limitResult instanceof Error) throw limitResult;
      const result = typeof limitResult === 'function' ? limitResult({ limit, window, key }) : limitResult;
      return { reset: Date.now() + 60000, pending: Promise.resolve(), ...result };
    },
  }));
  return { checks, fixedWindow };
}

function apiRequest() {
  return { query: { lat: '43.65', lng: '-79.38', radius: '5000' }, socket: { remoteAddress: '127.0.0.1' } };
}

function apiResponse() {
  return {
    status: mock.fn(function () { return this; }),
    json: mock.fn(),
    setHeader: mock.fn(),
  };
}

const places = [
  { id: 'open', displayName: { text: 'Open' }, currentOpeningHours: { openNow: true } },
  { id: 'closed', displayName: { text: 'Closed' }, currentOpeningHours: { openNow: false } },
  { id: 'unknown', displayName: { text: 'Unknown' } },
  { id: 'no-flag', displayName: { text: 'No open flag' }, currentOpeningHours: {} },
  { id: 'null-hours', displayName: { text: 'Null hours' }, currentOpeningHours: null },
];

test('go now excludes closed places but retains unknown hours after deduplication', async (t) => {
  const get = t.mock.method(axios, 'get', async () => ({ data: { places } }));
  const results = await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, true);

  assert.deepEqual(results, [places[0], ...places.slice(2)]);
  assert.equal(get.mock.callCount(), 9);
  assert.ok(get.mock.calls.every(call => call.arguments[1].params.gonow === true));
});

test('without go now, closed and unknown-hours places remain', async (t) => {
  const get = t.mock.method(axios, 'get', async () => ({ data: { places } }));
  const results = await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, false);

  assert.deepEqual(results, places);
  assert.ok(get.mock.calls.every(call => call.arguments[1].params.gonow === false));
});

test('go now handles an empty search result', async (t) => {
  t.mock.method(axios, 'get', async () => ({ data: { places: [] } }));

  assert.deepEqual(
    await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, true),
    []
  );
});

test('same-name branches remain distinct and repeated IDs are deduplicated', async (t) => {
  const branches = [
    { id: 'branch-1', displayName: { text: 'Cafe' }, currentOpeningHours: { openNow: false } },
    { id: 'branch-2', displayName: { text: 'Cafe' }, currentOpeningHours: { openNow: true } },
    { id: 'branch-3', displayName: { text: 'Cafe' }, currentOpeningHours: { openNow: true } },
  ];
  const duplicate = { ...branches[1], displayName: { ...branches[1].displayName } };
  const get = t.mock.method(axios, 'get', async () => ({ data: { places: [...branches, duplicate] } }));

  assert.deepEqual(await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, true), [branches[1], branches[2]]);
  assert.deepEqual(await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, false), branches);
  assert.equal(get.mock.callCount(), 18);
});

test('a later confirmed-open result is not suppressed by an unknown or closed result', async (t) => {
  const unknown = { id: 'branch-1', displayName: { text: 'Cafe' } };
  const closed = { id: 'branch-1', displayName: { text: 'Cafe' }, currentOpeningHours: { openNow: false } };
  const open = { id: 'branch-1', displayName: { text: 'Cafe' }, currentOpeningHours: { openNow: true } };
  t.mock.method(axios, 'get', async () => ({ data: { places: [unknown, closed, open] } }));

  assert.deepEqual(await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, true), [open]);
});

test('missing names do not crash and missing IDs do not merge unrelated places', async (t) => {
  const unnamed = { id: 'unnamed' };
  const missingIds = [
    { displayName: { text: 'Cafe' } },
    { displayName: { text: 'Cafe' } },
  ];
  t.mock.method(axios, 'get', async () => ({ data: { places: [unnamed, ...missingIds] } }));

  const results = await fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, false);
  assert.ok(results.every(place => place.displayName?.text));
  assert.equal(results.length, 18);
});

test('API fails closed without rate limit configuration', async (t) => {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  t.after(() => {
    if (previousUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  });
  const post = t.mock.method(axios, 'post', async () => ({ data: {} }));
  const res = {
    status: mock.fn(function () { return this; }),
    json: mock.fn(),
  };

  await handler({ query: { lat: '43.65', lng: '-79.38', radius: '5000' } }, res);

  assert.equal(res.status.mock.calls[0].arguments[0], 503);
  assert.equal(post.mock.callCount(), 0);
});

test('API requests current opening hours and passes them to the client', async (t) => {
  const { checks } = mockRateLimiter(t);
  const data = { places };
  const post = t.mock.method(axios, 'post', async () => ({ data }));
  const res = apiResponse();

  const req = apiRequest();
  req.query.gonow = 'true';
  await handler(req, res);

  assert.deepEqual(checks.map(({ limit, window }) => [limit, window]), [[45, '1 m'], [900, '1 h']]);
  assert.equal(post.mock.callCount(), 1);
  const [url, , config] = post.mock.calls[0].arguments;
  assert.equal(url, 'https://places.googleapis.com/v1/places:searchNearby');
  const fields = config.headers['X-Goog-FieldMask'].split(',');
  assert.ok(fields.includes('places.currentOpeningHours'));
  assert.ok(fields.includes('places.id'));
  assert.ok(fields.every(Boolean));
  assert.equal(res.status.mock.calls[0].arguments[0], 200);
  assert.deepEqual(res.json.mock.calls[0].arguments[0], data);
});

for (const gonow of [undefined, 'false', 'invalid', ['true', 'false']]) {
  test('API omits opening hours unless go now is explicitly true', async (t) => {
    mockRateLimiter(t);
    const post = t.mock.method(axios, 'post', async () => ({ data: {} }));
    const req = apiRequest();
    req.query.gonow = gonow;

    await handler(req, apiResponse());

    const fields = post.mock.calls[0].arguments[2].headers['X-Goog-FieldMask'].split(',');
    assert.ok(!fields.includes('places.currentOpeningHours'));
    assert.ok(fields.includes('places.id'));
    assert.ok(fields.every(Boolean));
  });
}

test('rate limited calls never reach Google and return a retry time', async (t) => {
  mockRateLimiter(t, { success: false });
  const post = t.mock.method(axios, 'post', async () => ({ data: {} }));
  const res = apiResponse();

  await handler(apiRequest(), res);

  assert.equal(res.status.mock.calls[0].arguments[0], 429);
  assert.equal(res.setHeader.mock.calls[0].arguments[0], 'Retry-After');
  assert.equal(post.mock.callCount(), 0);
});

test('the shared global limit blocks requests from otherwise allowed clients', async (t) => {
  const { checks } = mockRateLimiter(t, ({ key }) => ({ success: !key.startsWith('places:global:') }));
  const post = t.mock.method(axios, 'post', async () => ({ data: {} }));
  const res = apiResponse();

  await handler(apiRequest(), res);

  assert.equal(checks.length, 2);
  assert.equal(res.status.mock.calls[0].arguments[0], 429);
  assert.equal(post.mock.callCount(), 0);
});

test('a normal nine-request search fits within the per-client limit', async (t) => {
  const counts = new Map();
  mockRateLimiter(t, ({ key, limit }) => {
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    return { success: count <= limit };
  });
  const post = t.mock.method(axios, 'post', async () => ({ data: {} }));

  for (let index = 0; index < 46; index++) {
    const res = apiResponse();
    await handler(apiRequest(), res);
    assert.equal(res.status.mock.calls[0].arguments[0], index < 45 ? 200 : 429);
  }
  assert.equal(post.mock.callCount(), 45);
});

for (const limitResult of [new Error('Redis unavailable'), { success: true, reason: 'timeout' }]) {
  test('rate limiter failure or timeout blocks Google requests', async (t) => {
    mockRateLimiter(t, limitResult);
    const post = t.mock.method(axios, 'post', async () => ({ data: {} }));
    const res = apiResponse();

    await handler(apiRequest(), res);

    assert.equal(res.status.mock.calls[0].arguments[0], 503);
    assert.equal(post.mock.callCount(), 0);
  });
}

test('local requests cannot spoof a client IP with forwarded headers', async (t) => {
  const { checks } = mockRateLimiter(t);
  t.mock.method(axios, 'post', async () => ({ data: {} }));
  const req = apiRequest();
  req.headers = { 'x-real-ip': '203.0.113.1', 'x-forwarded-for': '203.0.113.1' };

  await handler(req, apiResponse());

  assert.ok(checks[0].key.endsWith(':127.0.0.1'));
});

test('browser configuration never exposes the server Places API key', async (t) => {
  const previousServer = process.env.MY_SECRET_GOOGLE_MAPS_API_KEY;
  const previousBrowser = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  process.env.MY_SECRET_GOOGLE_MAPS_API_KEY = 'server-secret';
  process.env.GOOGLE_MAPS_BROWSER_API_KEY = 'browser-key';
  t.after(() => {
    if (previousServer === undefined) delete process.env.MY_SECRET_GOOGLE_MAPS_API_KEY;
    else process.env.MY_SECRET_GOOGLE_MAPS_API_KEY = previousServer;
    if (previousBrowser === undefined) delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
    else process.env.GOOGLE_MAPS_BROWSER_API_KEY = previousBrowser;
  });
  const res = apiResponse();

  await browserKeyHandler({}, res);

  assert.equal(res.json.mock.calls[0].arguments[0].key, 'browser-key');
});

test('a rate-limited search stops instead of making more requests', async (t) => {
  const error = new Error('Too many requests');
  error.response = { status: 429 };
  const get = t.mock.method(axios, 'get', async () => { throw error; });

  await assert.rejects(fetchPlaces({ lat: 43.65, lng: -79.38 }, 10, true), error);
  assert.equal(get.mock.callCount(), 1);
});
