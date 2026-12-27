const { callSignal } = require('./call-scope.js');
const axios = require('axios');
const dns = require('node:dns');
const timers = require('node:timers/promises');

const ESEF_API_BASE = 'https://filings.xbrl.org/api';
const GLEIF_API_BASE = 'https://api.gleif.org/api/v1';

const transientErrors = new Set([
  'EAI_AGAIN',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EPIPE',
]);

// Leave enough time for a slow TLS handshake. All attempts and waits share
// the same deadline, even if the socket continues to receive data.
const filingLookup = {
  maxAttempts: 3,
  requestTimeoutMs: 55000,
  lookupBudgetMs: 55000,
};
// Allow one other read to start during a slow connection. The shared budget
// covers all attempts and backoff, leaving five seconds for MCP delivery.
const standaloneLookup = {
  ...filingLookup,
  lookupBudgetMs: 115000,
  overlapAfterMs: 25000,
  finalRetryAfterMs: 35000,
};
const supplementaryLookup = { maxAttempts: 1, requestTimeoutMs: 30000 };

function isRetryableESEFError(error) {
  return error.response
    ? !error.response.headers?.['retry-after'] && [502, 503, 504].includes(error.response.status)
    : transientErrors.has(error.code);
}

// Prefer a different address for a second connection, even if DNS shuffles
// its answers. Keep the hostname for TLS and all addresses for fallback.
function lookupForRead() {
  let previous;
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error || !addresses.length) return callback(error, addresses);
      const first = addresses[0];
      if (first.address === previous) {
        const next = addresses.findIndex(a => a.family === first.family && a.address !== previous);
        if (next > 0) [addresses[0], addresses[next]] = [addresses[next], first];
      }
      previous = addresses[0].address;
      if (options.all) callback(null, addresses);
      else callback(null, previous, addresses[0].family);
    });
  };
}

async function readESEF(url, policy, signal, id, lookup, overlapping) {
  const { requestTimeoutMs, lookupBudgetMs } = policy;
  // Keep the backup alive while the first connection times out and the
  // last one starts. All reads still stop at the original lookup deadline.
  const useRemaining = lookup && (overlapping || id === policy.maxAttempts);
  const deadline = !useRemaining && lookupBudgetMs > requestTimeoutMs
    ? AbortSignal.timeout(requestTimeoutMs)
    : undefined;
  try {
    const response = await axios.get(url, {
      signal: deadline ? AbortSignal.any([signal, deadline]) : signal,
      timeout: useRemaining ? lookupBudgetMs : requestTimeoutMs,
      lookup,
      // A pooled socket would skip the DNS address selection on a retry.
      httpsAgent: lookup && id > 1 ? (axios.defaults.httpsAgent ?? false) : undefined,
      headers: {
        Accept: 'application/vnd.api+json',
        'User-Agent': 'EU-Filings-MCP-Server/0.0.1',
      },
    });
    return { id, response };
  } catch (error) {
    const stalled = deadline?.aborted && error.code === 'ERR_CANCELED';
    return { id, error, stalled };
  }
}

async function fetchESEF(url, policy, signal) {
  const { maxAttempts, overlapAfterMs, finalRetryAfterMs } = policy;
  const started = performance.now();
  const lookup = overlapAfterMs ? lookupForRead() : undefined;
  const stop = overlapAfterMs && new AbortController();
  const requestSignal = stop ? AbortSignal.any([signal, stop.signal]) : signal;
  const pending = new Map();
  let attempts = 0;
  let nextStart;
  function start() {
    signal?.throwIfAborted();
    attempts++;
    // Measure from launch. Losing one connection must not restart the other
    // connection's wait and leave too little time for the final attempt.
    if (overlapAfterMs) nextStart = performance.now() + overlapAfterMs;
    const overlapping = pending.size > 0;
    pending.set(attempts, readESEF(url, policy, requestSignal, attempts, lookup, overlapping));
  }

  let timer;
  try {
    start();
    while (pending.size) {
      const events = [...pending.values()];
      if (overlapAfterMs && pending.size === 1 && attempts < maxAttempts) {
        events.push(new Promise(resolve => {
          timer = setTimeout(resolve, Math.max(0, nextStart - performance.now()));
        }));
      }
      const result = await Promise.race(events);
      clearTimeout(timer);
      signal?.throwIfAborted();
      if (!result) {
        start();
        continue;
      }
      pending.delete(result.id);
      if (result.response) return result.response;
      const { error, stalled } = result;
      if (!stalled && !isRetryableESEFError(error)) throw error;
      if (pending.size) continue;
      if (attempts >= maxAttempts) {
        if (stalled) throw new Error('Request timed out');
        throw error;
      }
      // Two fast TLS resets can otherwise exhaust the whole lookup in seconds.
      // Count time already spent waiting, including overlapping reads.
      const recovery = finalRetryAfterMs && attempts === maxAttempts - 1
        ? started + finalRetryAfterMs - performance.now()
        : 0;
      const backoff = 500 * 2 ** (attempts - 1);
      await timers.setTimeout(Math.max(backoff, recovery), undefined, { signal });
      start();
    }
  } finally {
    clearTimeout(timer);
    if (pending.size) stop?.abort();
  }
}

async function makeESEFRequest(url, policy = filingLookup) {
  const signal = callSignal(policy.lookupBudgetMs
    ? AbortSignal.timeout(policy.lookupBudgetMs)
    : undefined);
  try {
    const response = await fetchESEF(url, policy, signal);

    if (!response.data?.data || typeof response.data.data !== 'object')
      throw new Error('Invalid ESEF response');
    return response.data;
  } catch (error) {
    callSignal();
    if (signal?.aborted)
      throw new Error('ESEF API request failed: Request deadline exceeded');
    if (error.response?.status === 404) {
      throw new Error('Resource not found in ESEF database');
    }
    if (error.response?.status === 429) {
      throw new Error('Rate limit exceeded. Please try again later.');
    }
    throw new Error(`ESEF API request failed: ${error.message}`);
  }
}

/**
 * Search for companies by name using GLEIF database
 * Searches across 1.6M+ European companies with LEIs
 * @param {string} query - Company name to search for
 * @param {Object} options - Search options
 * @param {string} [options.country] - Filter by country code (FR, DE, IT, ES, NL, etc.)
 * @param {number} [options.limit] - Maximum number of results (default: 20)
 * @returns {Promise<Object>} Search results with company entities
 */
async function searchCompanies(query, options = {}) {
  const { country, limit = 20 } = options;

  try {
    // Build GLEIF API URL with name filter
    let url = `${GLEIF_API_BASE}/lei-records?filter[entity.legalName]=${encodeURIComponent(query)}&page[size]=${limit}`;

    // Add country filter if specified
    if (country) {
      url += `&filter[entity.legalAddress.country]=${country.toUpperCase()}`;
    }

    const response = await axios.get(url, {
      signal: callSignal(),
      timeout: 15000,
      headers: {
        Accept: 'application/vnd.api+json',
        'User-Agent': 'EU-Filings-MCP-Server/0.0.1',
      },
    });

    if (!Array.isArray(response.data?.data) ||
        (!response.data.data.length && response.data.meta?.pagination?.total > 0)) {
      throw new Error('Missing or incomplete GLEIF result page');
    }
    const companies = [];

    if (response.data?.data && Array.isArray(response.data.data)) {
      for (const record of response.data.data) {
        const attrs = record.attributes || {};
        const entity = attrs.entity || {};
        const legalAddress = entity.legalAddress || {};

        companies.push({
          lei: attrs.lei,
          name: entity.legalName?.name || '',
          country: legalAddress.country || '',
          city: legalAddress.city || '',
          postal_code: legalAddress.postalCode || '',
          legal_form: entity.legalForm?.id || '',
          status: entity.status || '',
          registered_as: entity.registeredAs || '',
          source: 'GLEIF',
        });
      }
    }

    const totalInGleif =
      response.data?.meta?.pagination?.total || companies.length;

    return {
      query,
      companies,
      total_found: companies.length,
      total_available: totalInGleif,
      country_filter: country || 'all',
      source: 'GLEIF (Global LEI Foundation)',
      note:
        totalInGleif > limit
          ? `Showing ${companies.length} of ${totalInGleif} matches. Use LEI for detailed company info.`
          : null,
    };
  } catch (error) {
    callSignal();
    if (error.response?.status === 400) {
      throw new Error(`Invalid search query: ${query}`);
    }
    throw new Error(`Company search failed: ${error.message}`);
  }
}

/**
 * Get company information by LEI (Legal Entity Identifier)
 * Uses GLEIF as primary source, checks ESEF for filings availability
 * @param {string} lei - Legal Entity Identifier
 * @returns {Promise<Object>} Company information
 */
async function getCompanyByLEI(lei) {
  try {
    // Primary: Get company info from GLEIF
    const gleifUrl = `${GLEIF_API_BASE}/lei-records/${lei}`;
    const gleifResponse = await axios.get(gleifUrl, {
      signal: callSignal(),
      timeout: 10000,
      headers: {
        Accept: 'application/vnd.api+json',
        'User-Agent': 'EU-Filings-MCP-Server/0.0.1',
      },
    });

    if (!gleifResponse.data?.data?.attributes) {
      throw new Error(`LEI not found: ${lei}`);
    }

    const attrs = gleifResponse.data.data.attributes;
    const entity = attrs.entity || {};
    const legalAddress = entity.legalAddress || {};

    const companyInfo = {
      lei: lei,
      name: entity.legalName?.name || '',
      country: legalAddress.country || '',
      city: legalAddress.city || '',
      postal_code: legalAddress.postalCode || '',
      address: [
        legalAddress.addressLines?.join(', '),
        legalAddress.postalCode,
        legalAddress.city,
        legalAddress.country,
      ]
        .filter(Boolean)
        .join(', '),
      legal_form: entity.legalForm?.id || '',
      status: entity.status || '',
      registered_as: entity.registeredAs || '',
      registration_date: attrs.registration?.initialRegistrationDate || '',
      last_update: attrs.registration?.lastUpdateDate || '',
      source: 'GLEIF',
    };

    // Secondary: Check if company has ESEF filings
    try {
      const query = new URLSearchParams({
        filter: JSON.stringify([{ name: 'identifier', op: 'eq', val: lei }]),
        'page[size]': '1',
      });
      const esefUrl = `${ESEF_API_BASE}/entities?${query}`;
      const esefData = await makeESEFRequest(esefUrl, supplementaryLookup);

      if (esefData.data?.[0]?.attributes?.identifier === lei) {
        companyInfo.entity_id = esefData.data[0].id;
        companyInfo.has_esef_filings = true;
      } else {
        companyInfo.has_esef_filings = false;
      }
    } catch {
      companyInfo.has_esef_filings = null;
    }

    return companyInfo;
  } catch (error) {
    callSignal();
    if (error.response?.status === 404) {
      throw new Error(`LEI not found in GLEIF database: ${lei}`);
    }
    throw new Error(`Failed to lookup LEI: ${error.message}`);
  }
}

/**
 * Get company filings from ESEF database
 * @param {string} leiOrEntityId - LEI or entity ID from filings.xbrl.org
 * @param {Object} options - Filter options
 * @param {string} [options.startDate] - Start date (YYYY-MM-DD)
 * @param {string} [options.endDate] - End date (YYYY-MM-DD)
 * @param {string} [options.country] - Country code filter
 * @param {number} [options.limit] - Maximum results (default: 100)
 * @returns {Promise<Object>} Company filings
 */
async function getCompanyFilings(leiOrEntityId, options = {}) {
  const { startDate, endDate, country, limit = 100 } = options;

  const isLei = /^[A-Z0-9]{20}$/i.test(leiOrEntityId);
  const companyInfo = isLei
    ? await getCompanyByLEI(leiOrEntityId.toUpperCase())
    : null;
  const entityId = isLei ? companyInfo.entity_id : leiOrEntityId;
  if (!entityId) throw new Error('No ESEF entity resolved for this identifier');
  const filters = [{ name: 'entity.id', op: 'eq', val: entityId }];
  if (country)
    filters.push({ name: 'country', op: 'eq', val: country.toUpperCase() });
  if (startDate) filters.push({ name: 'period_end', op: 'ge', val: startDate });
  if (endDate) filters.push({ name: 'period_end', op: 'le', val: endDate });
  const query = new URLSearchParams({
    'page[size]': String(limit),
    sort: '-period_end,-processed',
    filter: JSON.stringify(filters),
    include: 'entity',
  });
  const data = await makeESEFRequest(
    `${ESEF_API_BASE}/filings?${query}`,
    options.standalone && !isLei ? standaloneLookup : filingLookup,
  );
  if (!Array.isArray(data.data)) throw new Error('Invalid filings response');
  // Parse filings
  const filings = [];

  if (data.data && Array.isArray(data.data)) {
    for (const filing of data.data) {
      const attrs = filing.attributes || {};

      // Extract entity ID from relationship link
      const entityLink = filing.relationships?.entity?.links?.related;
      const filingEntityId =
        filing.relationships?.entity?.data?.id ??
        entityLink?.split('/').filter(Boolean).at(-1);
      if (String(filingEntityId) !== String(entityId))
        throw new Error('Filing does not match requested entity');

      filings.push({
        filing_id: filing.id,
        entity_id: filingEntityId || '',
        country: attrs.country || '',
        period_end: attrs.period_end || '',
        processed: attrs.processed || '',
        added: attrs.added || '',
        error_count: attrs.error_count ?? null,
        warning_count: attrs.warning_count ?? null,
        inconsistency_count: attrs.inconsistency_count ?? null,
        package_url: attrs.package_url || '',
        json_url: attrs.json_url || '',
        xhtml_url: attrs.xhtml_url || '',
        viewer_url: attrs.viewer_url || '',
        fxo_id: attrs.fxo_id || '',
        sha256: attrs.sha256 || '',
      });
    }
  }

  return {
    lei: companyInfo?.lei ?? null,
    entity_id: entityId,
    company_name: companyInfo?.name || 'Unknown',
    filings: filings,
    total_filings: filings.length,
    filters: {
      start_date: startDate,
      end_date: endDate,
      country: country,
    },
    source: 'ESEF filings.xbrl.org',
  };
}

/**
 * Get all companies from a specific country
 * @param {string} countryCode - ISO 3166-1 alpha-2 country code (FR, DE, IT, etc.)
 * @param {Object} options - Options
 * @param {number} [options.limit] - Maximum results (default: 100)
 * @returns {Promise<Object>} Companies from the country
 */
async function getCountryCompanies(countryCode, options = {}) {
  const { limit = 100 } = options;

  const country = countryCode.toUpperCase();
  const query = new URLSearchParams({
    filter: JSON.stringify([{ name: 'country', op: 'eq', val: country }]),
    'page[size]': String(limit),
    sort: '-processed',
    include: 'entity',
  });
  const data = await makeESEFRequest(
    `${ESEF_API_BASE}/filings?${query}`,
    standaloneLookup,
  );
  if (!Array.isArray(data.data)) throw new Error('Invalid filings response');

  // Extract unique entities
  const entities = new Map();

  if (data.data && Array.isArray(data.data)) {
    for (const filing of data.data) {
      if (filing.attributes?.country !== country) continue;
      // Entity is in relationships.entity.links.related
      const entityLink = filing.relationships?.entity?.links?.related;
      if (!entityLink && !filing.relationships?.entity?.data?.id) continue;

      // Extract entity ID from the link (format: /api/entities/123456)
      const entityId =
        filing.relationships.entity.data?.id ??
        entityLink.split('/').filter(Boolean).at(-1);

      const attrs = filing.attributes || {};

      if (!entities.has(entityId)) {
        entities.set(entityId, {
          entity_id: entityId,
          country: attrs.country,
          latest_filing: {
            filing_id: filing.id,
            period_end: attrs.period_end,
            processed: attrs.processed,
          },
        });
      }
    }
  }

  return {
    country: countryCode.toUpperCase(),
    companies: Array.from(entities.values()),
    total_found: entities.size,
    filings_checked: data.data.length,
    partial: Boolean(data.links?.next) || data.data.length >= limit,
    source: 'ESEF filings.xbrl.org',
    note: 'Distinct issuers in one page of filings, ordered by processing date. The limit applies to filings, not companies.',
  };
}

/**
 * Get detailed entity information
 * @param {string} entityId - Entity ID from filings.xbrl.org
 * @returns {Promise<Object>} Entity details
 */
async function getEntityDetails(entityId) {
  // Resource URLs use an LEI, while filings reference a numeric JSON:API id.
  const id = String(entityId);
  const numeric = /^\d+$/.test(id) && id.length < 20;
  const query = new URLSearchParams({
    filter: JSON.stringify([{ name: 'id', op: 'eq', val: Number(id) }]),
    'page[size]': '1',
  });
  const url = numeric
    ? `${ESEF_API_BASE}/entities?${query}`
    : `${ESEF_API_BASE}/entities/${encodeURIComponent(id)}`;
  const { data } = await makeESEFRequest(url, standaloneLookup);
  const record = numeric ? data[0] : data;
  if (!record || (numeric && String(record.id) !== id)) {
    throw new Error(`Entity not found: ${entityId}`);
  }
  const attrs = record.attributes || {};

  return {
    entity_id: entityId,
    lei: attrs.identifier || '',
    name: attrs.name || '',
    api_id: attrs.api_id || '',
    source: 'ESEF filings.xbrl.org',
  };
}

/**
 * Get XBRL facts from a filing
 * @param {string} filingId - Filing ID from filings.xbrl.org
 * @returns {Promise<Object>} XBRL facts data
 */
async function getFilingFacts(filingId) {
  // Get filing details first
  const filingUrl = `${ESEF_API_BASE}/filings/${filingId}`;
  // Leave time for the JSON download within the caller's request budget.
  const deadline = callSignal(AbortSignal.timeout(70000));
  const filingData = await makeESEFRequest(filingUrl);

  if (!filingData.data) {
    throw new Error(`Filing not found: ${filingId}`);
  }

  const attrs = filingData.data.attributes || {};

  const FILINGS_BASE = 'https://filings.xbrl.org';

  // Download JSON representation if available
  if (attrs.json_url) {
    try {
      const fullJsonUrl = new URL(attrs.json_url, FILINGS_BASE).href;
      const jsonResponse = await axios.get(fullJsonUrl, {
        signal: deadline,
        timeout: 60000,
        headers: {
          Accept: 'application/json',
        },
      });

      return {
        filing_id: filingId,
        period_end: attrs.period_end,
        country: attrs.country,
        json_url: fullJsonUrl,
        facts: jsonResponse.data,
        format: 'xbrl-json',
        source: 'ESEF filings.xbrl.org',
      };
    } catch (error) {
      callSignal();
      throw new Error(`Failed to download filing JSON: ${error.message}`);
    }
  }

  // Fallback to package download and parsing
  if (attrs.package_url) {
    return {
      filing_id: filingId,
      period_end: attrs.period_end,
      country: attrs.country,
      package_url: FILINGS_BASE + attrs.package_url,
      xhtml_url: attrs.xhtml_url ? FILINGS_BASE + attrs.xhtml_url : null,
      viewer_url: attrs.viewer_url ? FILINGS_BASE + attrs.viewer_url : null,
      note: 'JSON facts not available. Use package_url or viewer_url for detailed data.',
      source: 'ESEF filings.xbrl.org',
    };
  }

  throw new Error('No downloadable data available for this filing');
}

/**
 * Get validation messages for a filing
 * @param {string} filingId - Filing ID
 * @returns {Promise<Object>} Validation messages
 */
async function getFilingValidation(filingId) {
  const url = `${ESEF_API_BASE}/filings/${filingId}?include=validation_messages`;

  const data = await makeESEFRequest(url, standaloneLookup);

  if (!data.data) {
    throw new Error(`Filing not found: ${filingId}`);
  }

  const attrs = data.data.attributes || {};
  const included = data.included || [];

  // Extract validation messages from included resources
  const validationMessages = included
    .filter((item) => item.type === 'validation_message')
    .map((msg) => ({
      id: msg.id,
      severity: msg.attributes?.severity || '',
      code: msg.attributes?.code || '',
      text: msg.attributes?.text || '',
    }));

  return {
    filing_id: filingId,
    period_end: attrs.period_end,
    country: attrs.country,
    error_count: attrs.error_count ?? null,
    warning_count: attrs.warning_count ?? null,
    inconsistency_count: attrs.inconsistency_count ?? null,
    validation_messages: validationMessages,
    total_messages: validationMessages.length,
    source: 'ESEF filings.xbrl.org',
  };
}

/**
 * Filter filings by criteria
 * @param {Array} filings - Array of filing objects
 * @param {Object} filters - Filter criteria
 * @param {string} [filters.startDate] - Start date (YYYY-MM-DD)
 * @param {string} [filters.endDate] - End date (YYYY-MM-DD)
 * @param {string} [filters.country] - Country code
 * @param {number} [filters.maxErrors] - Maximum error count
 * @param {number} [filters.limit] - Maximum number of results
 * @returns {Array} Filtered filings
 */
function filterFilings(filings, filters = {}) {
  let filtered = [...filings];

  if (filters.startDate) {
    filtered = filtered.filter(
      (filing) => filing.period_end && filing.period_end >= filters.startDate,
    );
  }

  if (filters.endDate) {
    filtered = filtered.filter(
      (filing) => filing.period_end && filing.period_end <= filters.endDate,
    );
  }

  if (filters.country) {
    filtered = filtered.filter(
      (filing) =>
        filing.country &&
        filing.country.toUpperCase() === filters.country.toUpperCase(),
    );
  }

  if (filters.maxErrors !== undefined) {
    filtered = filtered.filter(
      (filing) =>
        filing.error_count != null &&
        Number(filing.error_count) <= filters.maxErrors,
    );
  }

  if (filters.limit && filters.limit > 0) {
    filtered = filtered.slice(0, filters.limit);
  }

  return filtered;
}

/**
 * Get dimensional facts from a specific filing with search criteria
 * @param {string} leiOrEntityId - LEI or entity ID
 * @param {string} filingId - Filing ID
 * @param {Object} searchCriteria - Search criteria for facts
 * @returns {Promise<Object>} Dimensional facts matching criteria
 */
async function getDimensionalFacts(leiOrEntityId, filingId, searchCriteria) {
  const {
    downloadAndParseXBRL,
    findDimensionalFacts,
  } = require('./xbrl-parser.js');

  try {
    // Get filing details
    const filingUrl = `${ESEF_API_BASE}/filings/${filingId}`;
    const filingAttrs = (await makeESEFRequest(filingUrl)).data.attributes;

    if (!filingAttrs.json_url) {
      throw new Error('No XBRL JSON data available for this filing');
    }

    // Download and parse XBRL
    const jsonUrl = new URL(filingAttrs.json_url, 'https://filings.xbrl.org')
      .href;
    const xbrlData = await downloadAndParseXBRL(jsonUrl, 'json');

    // Find matching facts
    const matchingFacts = findDimensionalFacts(xbrlData, searchCriteria);

    return {
      company: leiOrEntityId,
      filing_id: filingId,
      filing_period: filingAttrs.period_end,
      filing_country: filingAttrs.country,
      criteria: searchCriteria,
      facts: matchingFacts,
      totalFacts: matchingFacts.length,
      totalContexts: Object.keys(xbrlData.contexts).length,
      source: 'ESEF XBRL Dimensional Analysis',
    };
  } catch (error) {
    callSignal();
    throw new Error(`Failed to get dimensional facts: ${error.message}`);
  }
}

/**
 * Search for facts by value range across multiple filings
 * @param {string} lei - Company LEI
 * @param {number} targetValue - Target value
 * @param {number} tolerance - Tolerance range (±)
 * @param {Object} filters - Additional filters
 * @returns {Promise<Object>} Matching facts across filings
 */
async function searchFactsByValue(
  lei,
  targetValue,
  tolerance = 50000000,
  filters = {},
) {
  const {
    downloadAndParseXBRL,
    findDimensionalFacts,
  } = require('./xbrl-parser.js');

  try {
    const maxFilings = filters.maxFilings || 5;

    // Get recent filings
    const filings = await getCompanyFilings(lei, { limit: maxFilings });

    if (!filings.filings || filings.filings.length === 0) {
      throw new Error('No filings found for company');
    }

    const allMatches = [];
    const skippedFilings = [];
    let filingsSearched = 0;

    for (const filing of filings.filings) {
      try {
        // Get filing details
        const filingUrl = `${ESEF_API_BASE}/filings/${filing.filing_id}`;
        const filingAttrs = (await makeESEFRequest(filingUrl)).data.attributes;

        if (!filingAttrs.json_url) {
          skippedFilings.push(filing.filing_id);
          continue;
        }

        // Download and parse XBRL
        const jsonUrl = new URL(
          filingAttrs.json_url,
          'https://filings.xbrl.org',
        ).href;
        const xbrlData = await downloadAndParseXBRL(jsonUrl, 'json');

        // Build search criteria
        const searchCriteria = {
          valueRange: {
            min: targetValue - tolerance,
            max: targetValue + tolerance,
          },
          concept: filters.concept,
          dimensions: filters.dimensions,
        };

        const facts = findDimensionalFacts(xbrlData, searchCriteria);

        // Add filing context to each fact
        facts.forEach((fact) => {
          allMatches.push({
            ...fact,
            filing_id: filing.filing_id,
            filing_period: filing.period_end,
            filing_country: filing.country,
            processed_date: filing.processed,
          });
        });

        filingsSearched++;

        // Rate limiting
        await timers.setTimeout(200, undefined, { signal: callSignal() });
      } catch {
        callSignal();
        skippedFilings.push(filing.filing_id);
        continue;
      }
    }

    // Sort by deviation from target
    if (!filingsSearched) throw new Error('No filings could be searched');
    allMatches.sort((a, b) => {
      const devA = Math.abs(a.value - targetValue);
      const devB = Math.abs(b.value - targetValue);
      return devA - devB;
    });

    return {
      company: lei,
      targetValue,
      tolerance,
      searchRange: {
        min: targetValue - tolerance,
        max: targetValue + tolerance,
      },
      filters,
      matches: allMatches,
      totalMatches: allMatches.length,
      filingsSearched,
      skippedFilings,
      closestMatch: allMatches[0] || null,
      source: 'ESEF Cross-Filing Value Search',
    };
  } catch (error) {
    callSignal();
    throw new Error(`Value search failed: ${error.message}`);
  }
}

module.exports = {
  makeESEFRequest,
  searchCompanies,
  getCompanyByLEI,
  getCompanyFilings,
  getCountryCompanies,
  getEntityDetails,
  getFilingFacts,
  getFilingValidation,
  filterFilings,
  getDimensionalFacts,
  searchFactsByValue,
};
