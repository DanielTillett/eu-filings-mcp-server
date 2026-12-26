const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StdioClientTransport,
} = require('@modelcontextprotocol/sdk/client/stdio.js');
const tool = 'eu-filings';
const client = new Client({ name: 'test', version: '1' });
before(async () => {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', './fixtures/api.js', 'build/index.js'],
    }),
  );
  const { tools } = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, tool);
  assert.equal(tools[0].inputSchema.properties.method.enum.length, 21);
});
after(() => client.close());
async function call(method, args = {}) {
  const result = await client.callTool({
    name: tool,
    arguments: { method, ...args },
  });
  const text = result.content[0].text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}
test('rejects unknown operations and fields', async () => {
  await assert.rejects(call('unknown'));
  await assert.rejects(call('filter_filings', { unsupported: true }));
});

const {
  findDimensionalFacts,
  parseFactValue,
} = require('../build/xbrl-parser.js');
test('zero tolerance is exact and preserves the source unit', async () => {
  const { table } = await call('build_fact_table', {
    entity_id: '42',
    filing_id: '7',
    target_value: 100,
    tolerance: 0,
  });
  assert.equal(table.length, 1);
  assert.equal(table[0].unit, 'iso4217:USD');
  assert.doesNotMatch(table[0].valueFormatted, /€/);
});
test('dimensions require both axis and member', () => {
  const facts = [{ value: 101, dimensions: { Region: 'France' } }];
  assert.deepEqual(findDimensionalFacts({ facts }, { value: 100 }), []);
  assert.deepEqual(
    findDimensionalFacts({ facts }, { dimensions: { Region: 'Spain' } }),
    [],
  );
  assert.equal(parseFactValue('2024-12-31'), '2024-12-31');
});
test('missing validation counts cannot pass a zero-error filter', async () => {
  const response = await call('filter_filings', {
    filings: [{ error_count: 0 }, {}, { error_count: 2 }],
    max_errors: 0,
  });
  assert.equal(response.filteredCount, 1);
});
test('time series excludes comparative periods', async () => {
  const result = await call('time_series_analysis', {
    entity_id: '42',
    options: { concept: 'Revenue', periods: 1 },
  });
  assert.equal(result.timeSeries.length, 1);
  assert.equal(result.timeSeries[0].value, 100);
});

test('growth uses earlier totals as the base and keeps segments separate', async () => {
  const result = await call('time_series_analysis', {
    entity_id: '42',
    options: { periods: 2 },
  });
  assert.equal(result.timeSeries.length, 3);
  assert.equal(result.timeSeries.find((r) => r.value === 25).segment, 'Retail');
  assert.equal(result.trends.direction, 'increasing');
  assert.equal(result.growthAnalysis.rates[0].growthRate, 100);
  assert.equal(result.trends.firstPeriod.period, '2023-12-31');
  assert.equal(result.trends.lastPeriod.value, 100);
});
test('quarterly and annual observations cannot be compared', () => {
  const { comparablePeriods } = require('../build/time-series-analyzer.js');
  const base = {
    periodType: 'duration',
    dimensions: {},
    periodEnd: '2025-01-01',
  };
  assert.equal(
    comparablePeriods([
      { ...base, periodStart: '2024-01-01' },
      { ...base, periodStart: '2024-10-01' },
    ]),
    false,
  );
});

test('country queries request entity linkage and match the country', async () => {
  const data = await call('get_country_companies', { country: 'fr', limit: 2 });
  assert.equal(data.total_found, 1);
  assert.equal(data.companies[0].entity_id, '42');
  assert.equal(data.companies[0].country, 'FR');
});

test('numeric filing IDs resolve through the entity collection', async () => {
  const result = await call('get_entity_details', { entity_id: '42' });
  assert.equal(result.lei, 'example');
  await assert.rejects(call('get_entity_details', { entity_id: '43' }));
});
