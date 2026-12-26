const axios = require('axios');
axios.defaults.adapter = async (config) => {
  const url = new URL(config.url);
  let data;
  if (url.pathname === '/api/entities') {
    const [filter] = JSON.parse(url.searchParams.get('filter'));
    if (filter.name !== 'id' || filter.op !== 'eq' || typeof filter.val !== 'number')
      throw new Error('Invalid entity lookup');
    data = { data: [{ id: '42', attributes: { identifier: 'example', name: 'Fixture' } }] };
  } else if (url.pathname === '/api/filings') {
    const filters = JSON.parse(url.searchParams.get('filter'));
    if (
      !filters.some((f) => f.name === 'entity.id' && f.val === '42') &&
      !(filters.some((f) => f.name === 'country' && f.op === 'eq' && f.val === 'FR') &&
        url.searchParams.get('include') === 'entity')
    )
      throw new Error('Missing entity filter');
    data = {
      data: [
        {
          id: '7',
          attributes: { country: 'FR', period_end: '2024-12-31' },
          relationships: { entity: { data: { id: '42' } } },
        },
        {
          id: '6',
          attributes: { period_end: '2023-12-31' },
          relationships: { entity: { data: { id: '42' } } },
        },
      ],
      filters,
    };
  } else if (url.pathname === '/api/filings/6')
    data = { data: { attributes: { json_url: '/older.json' } } };
  else if (url.pathname === '/older.json') {
    const dimensions = {
      concept: 'ifrs-full:Revenue',
      unit: 'iso4217:USD',
      period: '2023-01-01T00:00:00/2024-01-01T00:00:00',
    };
    data = {
      facts: {
        a: { value: '50', dimensions },
        duplicate: { value: '50', dimensions },
        part: {
          value: '25',
          dimensions: {
            ...dimensions,
            'ifrs-full:SegmentsAxis': 'ex:RetailMember',
          },
        },
      },
    };
  } else if (url.pathname === '/api/filings/7')
    data = {
      data: {
        attributes: { json_url: 'https://filings.xbrl.org/sample.json' },
      },
    };
  else if (url.pathname === '/sample.json') {
    const dimensions = {
      concept: 'ifrs-full:Revenue',
      unit: 'iso4217:USD',
      period: '2024-01-01T00:00:00/2025-01-01T00:00:00',
    };
    data = {
      facts: {
        a: { value: '100', dimensions },
        b: {
          value: '101',
          dimensions: { ...dimensions, period: '2023-12-31' },
        },
        c: { value: '100abc', dimensions },
      },
    };
  } else throw new Error('Unexpected URL ' + url);
  return { data, status: 200, config };
};
