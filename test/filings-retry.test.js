const assert = require("node:assert/strict");
const { test } = require("node:test");
const timers = require("node:timers/promises");
const axios = require("axios");
const {
  getCompanyByLEI,
  getCompanyFilings,
  getCountryCompanies,
  getFilingValidation,
  getFilingFacts,
  getEntityDetails,
} = require("../build/esef-api.js");

const filing = {
  id: "7",
  attributes: { country: "FR", period_end: "2024-12-31" },
  relationships: { entity: { data: { id: "42" } } },
};

function simulate(t, failures, data = [filing]) {
  const wait = t.mock.method(timers, "setTimeout", async () => {});
  const get = t.mock.method(axios, "get", async () => {
    const failure = failures.shift();
    if (failure) throw Object.assign(new Error("Request failed"), failure);
    return { data: { data } };
  });
  return { get, wait };
}

test("company lookup recovers from DNS and TLS connection resets without changing the query", async (t) => {
  const { get, wait } = simulate(t, [
    { code: "EAI_AGAIN" },
    { code: "ECONNRESET" },
  ]);
  const result = await getCompanyFilings("42", { limit: 1 });
  assert.equal(result.filings[0].filing_id, "7");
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

test("country lookup retries timeouts and unavailable gateways", async (t) => {
  const { get } = simulate(t, [
    { code: "ECONNABORTED" },
    { response: { status: 503 } },
  ]);
  const result = await getCountryCompanies("FR", { limit: 1 });
  assert.equal(result.companies[0].entity_id, "42");
  assert.equal(get.mock.callCount(), 3);
});

test("persistent connection failures stop after three attempts", async (t) => {
  const { get, wait } = simulate(t, Array(4).fill({ code: "ETIMEDOUT" }));
  await assert.rejects(getCompanyFilings("42"), /ESEF API request failed/);
  assert.equal(get.mock.callCount(), 3);
  assert.equal(wait.mock.callCount(), 2);
});

test("an expired shared deadline prevents retries", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 55000);
    return controller.signal;
  });
  const get = t.mock.method(axios, "get", async () => {
    controller.abort();
    throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
  });
  await assert.rejects(getCompanyFilings("42"), /deadline exceeded/);
  assert.equal(get.mock.callCount(), 1);
});

test("deadline expiry during backoff reports the same error as an expired request", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const get = t.mock.method(axios, "get", async () => {
    setImmediate(() => controller.abort());
    throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
  });
  await assert.rejects(getFilingValidation("7"), {
    message: "ESEF API request failed: Request deadline exceeded",
  });
  assert.equal(get.mock.callCount(), 1);
});

test("the supplementary LEI check makes one 30-second request", async (t) => {
  const get = t.mock.method(axios, "get", async (url) => {
    if (url.startsWith("https://api.gleif.org/"))
      return { data: { data: { attributes: { entity: {} } } } };
    throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
  });
  const company = await getCompanyByLEI("example");
  assert.equal(company.has_esef_filings, null);
  assert.equal(get.mock.callCount(), 2);
  assert.equal(get.mock.calls[1].arguments[1].timeout, 30000);
});

for (const [label, failure, message] of [
  ["rate limits", { response: { status: 429 } }, /Rate limit/],
  ["missing resources", { response: { status: 404 } }, /Resource not found/],
  ["unrelated cancellations", { code: "ERR_CANCELED" }, /Request failed/],
  ["certificate errors", { code: "CERT_HAS_EXPIRED" }, /Request failed/],
]) {
  test(`does not retry ${label}`, async (t) => {
    const { get } = simulate(t, [failure]);
    await assert.rejects(getCountryCompanies("FR"), message);
    assert.equal(get.mock.callCount(), 1);
  });
}

test("invalid data is not treated as a transport failure", async (t) => {
  const get = t.mock.method(axios, "get", async () => ({ data: "<html>" }));
  await assert.rejects(getCompanyFilings("42"), /Invalid ESEF response/);
  assert.equal(get.mock.callCount(), 1);
});

test("filing validation retries a timeout within the request deadline", async (t) => {
  const { get, wait } = simulate(t, [{ code: "ECONNABORTED" }], filing);
  const result = await getFilingValidation("7");
  assert.equal(result.country, "FR");
  assert.equal(get.mock.callCount(), 2);
  assert.equal(wait.mock.callCount(), 1);
});

test("entity details retry a transient gateway failure", async (t) => {
  const { get } = simulate(
    t,
    [{ response: { status: 504 } }],
    [{ id: "2047", attributes: { name: "Example" } }],
  );
  const result = await getEntityDetails("2047");
  assert.equal(result.name, "Example");
  assert.equal(get.mock.callCount(), 2);
});

test("filing facts recover from a transient metadata failure", async (t) => {
  const { get } = simulate(t, [{ code: "ECONNRESET" }], {
    ...filing,
    attributes: { ...filing.attributes, json_url: "/example.json" },
  });
  const result = await getFilingFacts("7");
  assert.equal(result.country, "FR");
  assert.equal(get.mock.callCount(), 3);
  assert.ok(get.mock.calls[2].arguments[1].signal instanceof AbortSignal);
});

test("validation recovers after a stalled first attempt uses all 55 seconds", async (t) => {
  const deadline = new AbortController();
  const attempts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms === 115000) return deadline.signal;
    assert.equal(ms, 55000);
    const controller = new AbortController();
    attempts.push(controller);
    return controller.signal;
  });
  const get = t.mock.method(axios, "get", async (url, { signal, timeout }) => {
    assert.match(url, /filings\/7\?include=validation_messages$/);
    assert.equal(timeout, 55000);
    assert.equal(signal.aborted, false);
    if (attempts.length === 1) {
      attempts[0].abort();
      assert.equal(signal.aborted, true);
      throw new axios.CanceledError();
    }
    return {
      data: {
        data: filing,
        included: [
          {
            id: "1",
            type: "validation_message",
            attributes: { text: "Example" },
          },
        ],
      },
    };
  });
  const wait = t.mock.method(timers, "setTimeout", async () => {});
  const result = await getFilingValidation("7");
  assert.equal(get.mock.callCount(), 2);
  assert.equal(wait.mock.callCount(), 1);
  assert.equal(wait.mock.calls[0].arguments[0], 500);
  assert.equal(wait.mock.calls[0].arguments[2].signal, deadline.signal);
  assert.equal(result.validation_messages[0].text, "Example");
});

test("the overall validation deadline cancels a retry in progress", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms) =>
    ms === 115000 ? deadline.signal : new AbortController().signal,
  );
  t.mock.method(timers, "setTimeout", async () => {});
  let requests = 0;
  t.mock.method(axios, "get", async (url, { signal }) => {
    if (++requests === 1) throw Object.assign(new Error(), { code: "EPIPE" });
    deadline.abort();
    assert.equal(signal.aborted, true);
    throw new axios.CanceledError();
  });
  await assert.rejects(getFilingValidation("7"), /deadline exceeded/);
  assert.equal(requests, 2);
});

test("dimensional metadata retries resets within the parent deadline", async (t) => {
  const { calls } = require("../build/call-scope.js");
  const { getDimensionalFacts } = require("../build/esef-api.js");
  const { get } = simulate(t, [{ code: "ECONNRESET" }], filing);
  const caller = new AbortController();
  await assert.rejects(
    calls.run(caller.signal, () => getDimensionalFacts("42", "7", {})),
    /No XBRL JSON/,
  );
  assert.equal(get.mock.calls.length, 2);
  caller.abort();
  for (const {
    arguments: [, config],
  } of get.mock.calls) {
    assert.equal(config.timeout, 55000);
    assert.equal(config.signal.aborted, true);
  }
});

test("direct company filing lookup permits a second full attempt", async (t) => {
  const { get } = simulate(t, [{ code: "ETIMEDOUT" }]);
  await getCompanyFilings("42", { standalone: true });
  assert.equal(get.mock.calls.length, 2);
  assert.notEqual(
    get.mock.calls[0].arguments[1].signal,
    get.mock.calls[1].arguments[1].signal,
  );
});

function pendingReads(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  t.mock.method(axios, "get", (url, { signal }) => {
    const request = Promise.withResolvers();
    signal.addEventListener("abort", () => request.reject(new axios.CanceledError()), { once: true });
    reads.push({ ...request, url, signal });
    return request.promise;
  });
  return reads;
}

test("a stalled entity request can finish first and closes its backup", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const reads = pendingReads(t);
  const result = getEntityDetails("2047");
  t.mock.timers.tick(24999);
  await timers.setImmediate();
  assert.equal(reads.length, 1);
  t.mock.timers.tick(1);
  await timers.setImmediate();
  assert.equal(reads.length, 2);
  assert.equal(reads[0].url, reads[1].url);
  reads[0].resolve({
    data: { data: [{ id: "2047", attributes: { name: "Example" } }] },
  });
  assert.equal((await result).name, "Example");
  assert.equal(reads[1].signal.aborted, true);
});

test("a backup validation read can finish before the original", async (t) => {
  const reads = pendingReads(t);
  const result = getFilingValidation("7");
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  assert.equal(reads.length, 2);
  assert.equal(reads[0].url, reads[1].url);
  reads[1].resolve({ data: { data: filing } });
  assert.equal((await result).filing_id, "7");
  assert.equal(reads[0].signal.aborted, true);
});

test("a TLS reset leaves the other connection available", async (t) => {
  const reads = pendingReads(t);
  const result = getFilingValidation("7");
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  reads[0].reject(Object.assign(new Error("TLS reset"), { code: "ECONNRESET" }));
  await timers.setImmediate();
  assert.equal(reads[1].signal.aborted, false);
  reads[1].resolve({ data: { data: filing } });
  assert.equal((await result).country, "FR");
  t.mock.timers.tick(120000);
  await timers.setImmediate();
  assert.equal(reads.length, 2);
});

test("the caller can cancel both reads without starting a third one", async (t) => {
  const { calls } = require("../build/call-scope.js");
  const caller = new AbortController();
  const reads = pendingReads(t);
  const result = calls.run(caller.signal, () => getEntityDetails("2047"));
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  caller.abort(new Error("Stop lookup"));
  await assert.rejects(result, /Stop lookup/);
  t.mock.timers.tick(120000);
  assert.equal(reads.length, 2);
  assert.ok(reads.every((read) => read.signal.aborted));
});

test("a rate limit cancels any other read and stops retries", async (t) => {
  const reads = pendingReads(t);
  const result = getFilingValidation("7");
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  reads[1].reject(Object.assign(new Error("Busy"), { response: { status: 429 } }));
  await assert.rejects(result, /Rate limit/);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads.length, 2);
});

test("the third read has time to finish without exceeding two concurrent reads", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const reads = pendingReads(t);
  const result = getFilingValidation("7");
  now = 25000;
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  now = 55000;
  t.mock.timers.tick(30000);
  await timers.setImmediate();
  assert.equal(reads.length, 2);
  reads[0].reject(Object.assign(new Error("Stalled"), { code: "ETIMEDOUT" }));
  await timers.setImmediate();
  t.mock.timers.tick(1);
  await timers.setImmediate();
  assert.equal(reads.length, 3);
  reads[1].reject(Object.assign(new Error("Stalled"), { code: "ETIMEDOUT" }));
  await timers.setImmediate();
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  assert.equal(reads.length, 3);
  reads[2].resolve({ data: { data: filing } });
  assert.equal((await result).country, "FR");
});

for (const [name, lookup] of [
  ["company filings by entity ID", () => getCompanyFilings("42", { standalone: true })],
  ["country companies", () => getCountryCompanies("FR")],
]) {
  test(name + " can use a second connection after a stall", async (t) => {
    const reads = pendingReads(t);
    const result = lookup();
    t.mock.timers.tick(25000);
    await timers.setImmediate();
    assert.equal(reads.length, 2);
    assert.equal(reads[0].url, reads[1].url);
    reads[1].resolve({ data: { data: [filing] } });
    await result;
    assert.equal(reads[0].signal.aborted, true);
  });
}

test("a filing lookup inside a larger analysis keeps a single pending request", async (t) => {
  const reads = pendingReads(t);
  const result = getCompanyFilings("42");
  t.mock.timers.tick(30000);
  await timers.setImmediate();
  assert.equal(reads.length, 1);
  reads[0].resolve({ data: { data: [filing] } });
  await result;
});

test("filing validation prefers another address without changing the TLS hostname", async (t) => {
  const dns = require("node:dns");
  const answers = [
    { address: "192.0.2.1", family: 4 },
    { address: "2001:db8::1", family: 6 },
    { address: "192.0.2.2", family: 4 },
  ];
  t.mock.method(dns, "lookup", (host, options, cb) => {
    assert.equal(host, "filings.xbrl.org");
    assert.equal(options.all, true);
    cb(null, [...answers]);
  });
  const { get } = simulate(t, [{ code: "ECONNRESET" }], filing);
  await getFilingValidation("7");
  const configs = get.mock.calls.map(({ arguments: [url, config] }) => {
    assert.equal(new URL(url).hostname, "filings.xbrl.org");
    return config;
  });
  const resolve = config => new Promise((resolve, reject) => {
    config.lookup("filings.xbrl.org", { all: true }, (error, rows) =>
      error ? reject(error) : resolve(rows));
  });
  assert.deepEqual(await resolve(configs[0]), answers);
  assert.deepEqual(await resolve(configs[1]), [answers[2], answers[1], answers[0]]);
});

test("the last validation read can use time saved by early resets", async (t) => {
  const { get } = simulate(t, [{ code: "ECONNRESET" }, { code: "ETIMEDOUT" }], filing);
  const caller = new AbortController();
  const { calls } = require("../build/call-scope.js");
  await calls.run(caller.signal, () => getFilingValidation("7"));
  const configs = get.mock.calls.map(c => c.arguments[1]);
  assert.deepEqual(configs.map(c => c.timeout), [55000, 55000, 115000]);
  caller.abort();
  assert.ok(configs[2].signal.aborted);
});

test("a slow country backup can finish after 55 seconds without extending the deadline", async (t) => {
  const deadline = new AbortController();
  const first = new AbortController();
  const durations = [];
  t.mock.method(AbortSignal, "timeout", ms => {
    durations.push(ms);
    return ms === 115000 ? deadline.signal : first.signal;
  });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const reads = pendingReads(t);
  const result = getCountryCompanies("FR", { limit: 1 });
  now = 25000;
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  assert.equal(reads.length, 2);
  now = 55000;
  t.mock.timers.tick(30000);
  first.abort();
  await timers.setImmediate();
  t.mock.timers.tick(1);
  await timers.setImmediate();
  assert.equal(reads.length, 3);
  now = 85000;
  t.mock.timers.tick(30000);
  assert.equal(reads[1].signal.aborted, false);
  assert.deepEqual(durations, [115000, 55000]);
  reads[1].resolve({ data: { data: [filing] } });
  assert.equal((await result).companies[0].entity_id, "42");
  assert.equal(reads[2].signal.aborted, true);
});

test("the shared country lookup deadline still cancels both pending reads", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", ms =>
    ms === 115000 ? deadline.signal : new AbortController().signal);
  const reads = pendingReads(t);
  const result = getCountryCompanies("FR");
  t.mock.timers.tick(25000);
  await timers.setImmediate();
  deadline.abort();
  await assert.rejects(result, /deadline exceeded/);
  assert.equal(reads.length, 2);
  assert.ok(reads.every(r => r.signal.aborted));
});

for (const [name, lookup, data, code] of [
  ["company filings", () => getCompanyFilings("42", { standalone: true }), [filing], "ECONNRESET"],
  ["country companies", () => getCountryCompanies("FR"), [filing], "ETIMEDOUT"],
  ["entity details", () => getEntityDetails("42"), [{ id: "42", attributes: {} }], "ECONNRESET"],
]) {
  test(name + " saves a fresh connection for recovery after two quick failures", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { get, wait } = simulate(t, [{ code }, { code }], data);
    wait.mock.mockImplementation(async delay => { now += delay; });
    await lookup();
    const requests = get.mock.calls.map(c => c.arguments);
    assert.equal(requests.length, 3);
    assert.deepEqual(wait.mock.calls.map(c => c.arguments[0]), [500, 34500]);
    for (const [url, config] of requests.slice(1)) {
      assert.equal(url, requests[0][0]);
      assert.equal(config.httpsAgent, false);
      assert.equal(config.lookup, requests[0][1].lookup);
    }
  });
}

test("slow requests count towards the final retry delay", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { get, wait } = simulate(t, [{ code: "ECONNRESET" }, { code: "ETIMEDOUT" }]);
  wait.mock.mockImplementationOnce(async () => { now = 42000; });
  await getCountryCompanies("FR");
  assert.equal(get.mock.callCount(), 3);
  assert.deepEqual(wait.mock.calls.map(c => c.arguments[0]), [500, 1000]);
});

test("an explicit retry window stops further gateway requests", async (t) => {
  const { get, wait } = simulate(t, [{ response: { status: 503, headers: { "retry-after": "90" } } }]);
  await assert.rejects(getCountryCompanies("FR"), /Request failed/);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(wait.mock.callCount(), 0);
});

test("cancelling the final wait prevents a third request", async (t) => {
  const { calls } = require("../build/call-scope.js");
  const caller = new AbortController();
  const { get, wait } = simulate(t, [{ code: "ECONNRESET" }, { code: "ECONNRESET" }]);
  wait.mock.mockImplementationOnce(async () => caller.abort(new Error("Stop lookup")), 1);
  await assert.rejects(calls.run(caller.signal, () => getCountryCompanies("FR")), /Stop lookup/);
  assert.equal(get.mock.callCount(), 2);
});
