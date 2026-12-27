# Unofficial EU Filings MCP server

Find companies by name or legal entity identifier and retrieve filing histories and XBRL facts.

Set the MCP client timeout to at least 120 seconds. Standalone country, entity, filing validation and company filing lookups by entity ID allow 115 seconds in total, including retry delays. The first attempt and sequential retries allow 55 seconds each. A backup read running alongside another request and the final attempt can use the remaining time.

If a read is still pending after 25 seconds, the server can start a second read. When DNS returns multiple addresses in the same address family, the next connection prefers a different one. TLS still verifies the original hostname. Each lookup allows at most two concurrent requests and three attempts in total. Once a request succeeds, the server cancels any other pending request. Rate limits, explicit retry instructions and permanent errors stop retries.

Retries use fresh connections by default so that DNS can select another address. If two attempts fail and no read remains active, the last attempt waits until at least 35 seconds from the start of the lookup. Slow requests count towards this wait.

Filing lists within multi-step calls, filing lists by LEI and filing metadata keep a 55-second total limit to leave time for other steps. The optional filings check during a company lookup by LEI makes one request with a 30-second timeout. UK Companies House queries require a separate key.

## Connect a client

Use Node.js 26 or later. Run these commands in the repository directory.

```sh
npm ci
npm test
```

Replace `/absolute/path/to` with the directory that contains your checkout. Add this entry to your client’s Model Context Protocol (MCP) configuration. The client starts the server over standard input and output.

```json
{
  "mcpServers": {
    "eu_filings": {
      "command": "node",
      "args": [
        "/absolute/path/to/eu-filings-mcp-server/build/index.js"
      ]
    }
  }
}
```

## Try a request

Select `eu-filings` in your MCP client. Pass this JSON as the tool arguments.

```json
{
  "method": "search_companies",
  "query": "Siemens",
  "limit": 1
}
```

## Use with BioClaw

Set `EU_FILINGS_MCP_SERVER_PATH` in BioClaw’s `.env` to the absolute path of this checkout. Run `npm run test:healthcare` from BioClaw to check the [whole suite](https://github.com/DanielTillett/bioclaw/blob/main/docs/servers.md). Prepare the other servers in the suite first.

## Operation reference

The server exposes 1 tool and 21 operations.

### `eu-filings`

Pass one of these values in `method`. Use `tools/list` to check the input schema. Each row shows the other fields in one example request. A dash means the example used only `method`.

| Method | Example fields |
| --- | --- |
| `search_companies` | `query`, `limit` |
| `get_company_by_lei` | `lei` |
| `get_company_filings` | `entity_id`, `limit` |
| `get_country_companies` | `country`, `limit` |
| `get_entity_details` | `entity_id` |
| `get_filing_facts` | `filing_id` |
| `get_filing_validation` | `filing_id` |
| `filter_filings` | `filings`, `max_errors` |
| `get_dax40_companies` | — |
| `search_swiss_companies` | `query`, `limit` |
| `get_swiss_company_info` | `lei` |
| `get_six_listed_companies` | — |
| `search_uk_companies` | `query`, `limit` |
| `get_uk_company_profile` | `company_number` |
| `get_uk_company_filings` | `company_number`, `limit` |
| `get_uk_company_accounts` | `company_number` |
| `get_ftse100_companies` | — |
| `get_dimensional_facts` | `entity_id`, `filing_id`, `search_criteria` |
| `build_fact_table` | `entity_id`, `filing_id`, `target_value`, `tolerance` |
| `search_facts_by_value` | `entity_id`, `target_value` |
| `time_series_analysis` | `entity_id`, `options` |

## Follow a filing

Call `get_country_companies` with `{"country":"FR","limit":1}` and the method name. Copy the returned `entity_id` into `get_company_filings` or `get_entity_details`. Use the filing ID for a validation request. A legal entity identifier (LEI), an entity ID and a filing ID identify different records.

Compare XBRL facts only when the reported units and periods agree. A tolerance of zero requests exact matches. Check `skippedFilings` before using a total. If you use Companies House directly, set `UK_COMPANIES_HOUSE_API_KEY` in the server environment.

## Data sources

| Source | Coverage | Data |
|--------|----------|------|
| **GLEIF** | 1.6M+ EU companies | Company search, LEI lookup |
| **ESEF (filings.xbrl.org)** | FR, DK, GB, LT, UA | XBRL financial filings |
| **UK Companies House** | 5M+ UK companies | Filing history, annual accounts |
| **Curated Lists** | DAX40, SIX, FTSE100 | Major index companies |

## API methods

### Company Search (GLEIF - All EU)

Search 1.6M+ European companies:

```json
{
  "method": "search_companies",
  "query": "Siemens",
  "country": "DE",
  "limit": 10
}
```

Supported countries: FR, DE, IT, ES, NL, BE, AT, SE, DK, PL, GB, CH, and more.

### Company by LEI

```json
{
  "method": "get_company_by_lei",
  "lei": "YEH5ZCD6E441RHVHD759"
}
```

### ESEF Filings (FR, DK, GB, LT, UA)

Get companies with ESEF filings:

```json
{
  "method": "get_country_companies",
  "country": "FR",
  "limit": 10
}
```

Get filings for a company:

```json
{
  "method": "get_company_filings",
  "lei": "969500YG7U0UQDEHBD60",
  "limit": 5
}
```

Extract XBRL financial data:

```json
{
  "method": "get_filing_facts",
  "filing_id": "23209"
}
```

### UK Companies House

**Requires API key** - Get one free at https://developer.company-information.service.gov.uk/

Search UK companies:

```json
{
  "method": "search_uk_companies",
  "query": "Shell",
  "limit": 10
}
```

Get company profile:

```json
{
  "method": "get_uk_company_profile",
  "company_number": "04366849"
}
```

Get filing history:

```json
{
  "method": "get_uk_company_filings",
  "company_number": "04366849",
  "category": "accounts",
  "limit": 10
}
```

Get annual accounts:

```json
{
  "method": "get_uk_company_accounts",
  "company_number": "04366849",
  "limit": 5
}
```

### Curated Index Lists

DAX 40 (Germany):

```json
{
  "method": "get_dax40_companies"
}
```

FTSE 100 (UK):

```json
{
  "method": "get_ftse100_companies"
}
```

SIX (Switzerland):

```json
{
  "method": "get_six_listed_companies"
}
```

### Swiss Companies

```json
{
  "method": "search_swiss_companies",
  "query": "Nestle",
  "limit": 5
}
```

```json
{
  "method": "get_swiss_company_info",
  "lei": "549300U41AUUVOAAOB37"
}
```

## Limitations

- **ESEF Filings**: Only available for FR, DK, GB, LT, UA
- **Germany**: No public filing API - use DAX40 list + Bundesanzeiger manual lookup
- **UK**: Requires free API key for Companies House methods
- **Switzerland**: Company metadata only, no XBRL filings (not EU member)

## License

MIT
