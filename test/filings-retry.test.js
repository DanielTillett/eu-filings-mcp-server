const assert = require('node:assert/strict');
const { test } = require('node:test');
const timers = require('node:timers/promises');
const axios = require('axios');
const {
  getCompanyFilings,
  getCountryCompanies,
} = require('../build/esef-api.js');

const filing = {
  id: '7',
  attributes: { country: 'FR', period_end: '2024-12-31' },
  relationships: { entity: { data: { id: '42' } } },
};

function simulate(t, failures) {
  const wait = t.mock.method(timers, 'setTimeout', async () => {});
  const get = t.mock.method(axios, 'get', async () => {
    const failure = failures.shift();
    if (failure) throw Object.assign(new Error('Request failed'), failure);
    return { data: { data: [filing] } };
  });
  return { get, wait };
}

test('company lookup recovers from DNS and TLS connection resets without changing the query', async (t) => {
  const { get, wait } = simulate(t, [
    { code: 'EAI_AGAIN' },
    { code: 'ECONNRESET' },
  ]);
  const result = await getCompanyFilings('42', { limit: 1 });
  assert.equal(result.filings[0].filing_id, '7');
  assert.deepEqual(
    wait.mock.calls.map((c) => c.arguments[0]),
    [500, 1000],
  );
  const calls = get.mock.calls.map((c) => c.arguments);
  assert.equal(calls.length, 3);
  const [url, { signal }] = calls[0];
  assert.ok(signal instanceof AbortSignal);
  for (const [request, config] of calls) {
    assert.equal(request, url);
    assert.equal(config.signal, signal);
  }
});

test('country lookup retries timeouts and unavailable gateways', async (t) => {
  const { get } = simulate(t, [
    { code: 'ECONNABORTED' },
    { response: { status: 503 } },
  ]);
  const result = await getCountryCompanies('FR', { limit: 1 });
  assert.equal(result.companies[0].entity_id, '42');
  assert.equal(get.mock.callCount(), 3);
});

test('persistent connection failures stop after three attempts', async (t) => {
  const { get, wait } = simulate(t, Array(4).fill({ code: 'ETIMEDOUT' }));
  await assert.rejects(getCompanyFilings('42'), /ESEF API request failed/);
  assert.equal(get.mock.callCount(), 3);
  assert.equal(wait.mock.callCount(), 2);
});

test('an expired shared deadline prevents retries', async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 55000);
    return controller.signal;
  });
  const get = t.mock.method(axios, 'get', async () => {
    controller.abort();
    throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  });
  await assert.rejects(getCountryCompanies('FR'), /deadline exceeded/);
  assert.equal(get.mock.callCount(), 1);
});

for (const [label, failure, message] of [
  ['rate limits', { response: { status: 429 } }, /Rate limit/],
  ['missing resources', { response: { status: 404 } }, /Resource not found/],
  ['certificate errors', { code: 'CERT_HAS_EXPIRED' }, /Request failed/],
]) {
  test(`does not retry ${label}`, async (t) => {
    const { get } = simulate(t, [failure]);
    await assert.rejects(getCountryCompanies('FR'), message);
    assert.equal(get.mock.callCount(), 1);
  });
}

test('invalid data is not treated as a transport failure', async (t) => {
  const get = t.mock.method(axios, 'get', async () => ({ data: '<html>' }));
  await assert.rejects(getCompanyFilings('42'), /Invalid ESEF response/);
  assert.equal(get.mock.callCount(), 1);
});
