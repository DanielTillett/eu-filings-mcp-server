const assert = require('node:assert/strict');
const { test } = require('node:test');
const timers = require('node:timers/promises');
const axios = require('axios');
const {
  getCompanyByLEI,
  getCompanyFilings,
  getCountryCompanies,
  getFilingValidation,
  getFilingFacts,
  getEntityDetails,
} = require('../build/esef-api.js');

const filing = {
  id: '7',
  attributes: { country: 'FR', period_end: '2024-12-31' },
  relationships: { entity: { data: { id: '42' } } },
};

function simulate(t, failures, data = [filing]) {
  const wait = t.mock.method(timers, 'setTimeout', async () => {});
  const get = t.mock.method(axios, 'get', async () => {
    const failure = failures.shift();
    if (failure) throw Object.assign(new Error('Request failed'), failure);
    return { data: { data } };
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
    assert.equal(config.timeout, 55000);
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

test('deadline expiry during backoff reports the same error as an expired request', async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const get = t.mock.method(axios, 'get', async () => {
    setImmediate(() => controller.abort());
    throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
  });
  await assert.rejects(getFilingValidation('7'), {
    message: 'ESEF API request failed: Request deadline exceeded',
  });
  assert.equal(get.mock.callCount(), 1);
});

test('the supplementary LEI check makes one 30-second request', async (t) => {
  const get = t.mock.method(axios, 'get', async (url) => {
    if (url.startsWith('https://api.gleif.org/'))
      return { data: { data: { attributes: { entity: {} } } } };
    throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
  });
  const company = await getCompanyByLEI('example');
  assert.equal(company.has_esef_filings, null);
  assert.equal(get.mock.callCount(), 2);
  assert.equal(get.mock.calls[1].arguments[1].timeout, 30000);
});

for (const [label, failure, message] of [
  ['rate limits', { response: { status: 429 } }, /Rate limit/],
  ['missing resources', { response: { status: 404 } }, /Resource not found/],
  ['unrelated cancellations', { code: 'ERR_CANCELED' }, /Request failed/],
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

test('filing validation retries a timeout within the request deadline', async (t) => {
  const { get, wait } = simulate(t, [{ code: 'ECONNABORTED' }], filing);
  const result = await getFilingValidation('7');
  assert.equal(result.country, 'FR');
  assert.equal(get.mock.callCount(), 2);
  assert.equal(wait.mock.callCount(), 1);
});

test('entity details retry a transient gateway failure', async (t) => {
  const { get } = simulate(t, [{ response: { status: 504 } }], [
    { id: '2047', attributes: { name: 'Example' } },
  ]);
  const result = await getEntityDetails('2047');
  assert.equal(result.name, 'Example');
  assert.equal(get.mock.callCount(), 2);
});

test('filing facts recover from a transient metadata failure', async (t) => {
  const { get } = simulate(t, [{ code: 'ECONNRESET' }], {
    ...filing, attributes: { ...filing.attributes, json_url: '/example.json' },
  });
  const result = await getFilingFacts('7');
  assert.equal(result.country, 'FR');
  assert.equal(get.mock.callCount(), 3);
  assert.ok(get.mock.calls[2].arguments[1].signal instanceof AbortSignal);
});

test('validation uses the full 55-second budget for the socket and shared deadline', async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 55000);
    return deadline.signal;
  });
  const get = t.mock.method(axios, 'get', async (url, { signal, timeout }) => {
    assert.match(url, /filings\/7\?include=validation_messages$/);
    assert.equal(signal, deadline.signal);
    assert.equal(timeout, 55000);
    return {
      data: {
        data: filing,
        included: [
          { id: '1', type: 'validation_message', attributes: { text: 'Example' } },
        ],
      },
    };
  });
  t.mock.method(timers, 'setTimeout', async () => {});
  const result = await getFilingValidation('7');
  assert.equal(get.mock.callCount(), 1);
  assert.equal(result.validation_messages[0].text, 'Example');
});
