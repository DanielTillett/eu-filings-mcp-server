const { getCompanyFilings } = require('./esef-api.js');
const {
  downloadAndParseXBRL,
  findDimensionalFacts,
} = require('./xbrl-parser.js');
const {
  formatCurrency,
  extractGeographyFromDimensions,
  extractSegmentFromDimensions,
} = require('./fact-table-builder.js');
const axios = require('axios');

/**
 * Perform time-series dimensional analysis across multiple periods
 * Adapted from SEC server for IFRS/ESEF filings
 *
 * @param {string} lei - Company LEI or entity ID
 * @param {Object} options - Analysis options
 * @returns {Promise<Object>} Time-series analysis with growth rates and trends
 */
async function timeSeriesAnalysis(lei, options = {}) {
  const defaultOptions = {
    concept: 'Revenue', // IFRS concept to track
    periods: 4, // Number of periods to analyze
    includeGeography: true,
    includeSegments: true,
    showGrowthRates: true,
    minValue: -Number.MAX_SAFE_INTEGER,
    maxValue: Number.MAX_SAFE_INTEGER,
  };

  const analysisOptions = { ...defaultOptions, ...options };

  try {
    // 1. Get recent filings
    const filings = await getCompanyFilings(lei, {
      limit: analysisOptions.periods * 3, // Get extra in case some fail
    });

    if (!filings.filings || filings.filings.length === 0) {
      throw new Error('No filings found for company');
    }

    // 2. Extract facts from each period
    const periodData = [],
      skippedFilings = [];
    if (
      !Number.isInteger(analysisOptions.periods) ||
      analysisOptions.periods < 1 ||
      analysisOptions.periods > 100
    )
      throw new Error('Invalid number of periods');
    let processedCount = 0;

    for (
      let i = 0;
      i < filings.filings.length && processedCount < analysisOptions.periods;
      i++
    ) {
      const filing = filings.filings[i];

      try {
        // Get filing details
        const filingUrl = `https://filings.xbrl.org/api/filings/${filing.filing_id}`;
        const filingResponse = await axios.get(filingUrl, {
          headers: { Accept: 'application/vnd.api+json' },
        });

        const filingAttrs = filingResponse.data.data.attributes;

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

        // Search for the concept
        const searchCriteria = {
          concept: analysisOptions.concept,
          valueRange: {
            min: analysisOptions.minValue,
            max: analysisOptions.maxValue,
          },
        };

        if (periodData.some((p) => p.period === filing.period_end)) continue;
        const candidates = findDimensionalFacts(
          xbrlData,
          searchCriteria,
        ).filter((fact) => {
          if (
            fact.concept.toLowerCase() !==
              analysisOptions.concept.toLowerCase() ||
            !fact.periodEnd
          )
            return false;
          if (analysisOptions.unit && analysisOptions.unit !== fact.unitRef)
            return false;
          // xBRL-JSON uses an exclusive midnight end for reporting dates.
          const end = fact.periodEnd;
          const date = end.includes('T00:00:00')
            ? new Date(Date.parse(end.slice(0, 10)) - 86400000)
                .toISOString()
                .slice(0, 10)
            : end.slice(0, 10);
          return date === filing.period_end;
        });

        const facts = [
          ...new Map(
            candidates.map((f) => [
              JSON.stringify([
                f.namespace,
                f.concept,
                f.unitRef,
                f.periodStart,
                f.periodEnd,
                f.value,
                Object.entries(f.dimensions).sort(),
              ]),
              f,
            ]),
          ).values(),
        ];
        if (facts.length > 0) {
          const enrichedFacts = facts.map((fact) => ({
            ...fact,
            geography:
              extractGeographyFromDimensions(fact.dimensions) ??
              (Object.keys(fact.dimensions).length ? null : 'Total'),
            segment:
              extractSegmentFromDimensions(fact.dimensions) ??
              (Object.keys(fact.dimensions).length ? null : 'Total'),
          }));

          periodData.push({
            period: filing.period_end,
            filing_id: filing.filing_id,
            filing_date: filing.processed,
            country: filing.country,
            facts: enrichedFacts,
          });

          processedCount++;
        }

        // Rate limiting
        await new Promise((resolve) => setTimeout(resolve, 200));
      } catch (error) {
        skippedFilings.push(filing.filing_id);
        continue;
      }
    }

    if (periodData.length === 0) {
      throw new Error(
        `No valid period data found for concept: ${analysisOptions.concept}`,
      );
    }

    periodData.sort((a, b) => b.period.localeCompare(a.period));
    if (
      new Set(periodData.flatMap((p) => p.facts.map((f) => f.unitRef))).size > 1
    )
      throw new Error('Choose a single XBRL unit in options.unit');
    // Retain the detailed rows while comparing only like-for-like totals.
    const timeSeriesTable = buildTimeSeriesTable(periodData, analysisOptions);
    const series = periodData.map(({ period }) => {
      const rows = timeSeriesTable.filter((r) => r.period === period);
      const totals = rows.filter((r) => r.dimensionCount === 0);
      if (totals.length === 1) return totals[0];
      return rows.length === 1 ? rows[0] : null;
    });
    const comparable = comparablePeriods(series);
    // 4. Calculate growth rates
    let growthAnalysis = null;
    if (
      comparable &&
      analysisOptions.showGrowthRates &&
      periodData.length >= 2
    ) {
      growthAnalysis = calculateGrowthRates(series, periodData);
    }

    // 5. Analyze geographic/segment mix
    let mixAnalysis = null;
    if (
      comparable &&
      timeSeriesTable.length === series.length &&
      (analysisOptions.includeGeography || analysisOptions.includeSegments)
    ) {
      mixAnalysis = analyzeMix(timeSeriesTable, analysisOptions);
    }

    // 6. Calculate trends
    const trends = comparable
      ? calculateTrends(series)
      : { direction: 'incomparable_dimensions' };

    return {
      company: lei,
      skippedFilings,
      concept: analysisOptions.concept,
      periods: periodData.map((p) => p.period).sort(),
      periodsAnalyzed: periodData.length,
      timeSeries: timeSeriesTable,
      growthAnalysis,
      mixAnalysis,
      trends,
      summary: {
        totalPeriods: periodData.length,
        totalDataPoints: timeSeriesTable.length,
        dateRange: {
          from: periodData[periodData.length - 1]?.period,
          to: periodData[0]?.period,
        },
        uniqueGeographies: [
          ...new Set(timeSeriesTable.map((t) => t.geography)),
        ],
        uniqueSegments: [...new Set(timeSeriesTable.map((t) => t.segment))],
      },
      source: 'ESEF Time-Series Dimensional Analysis',
    };
  } catch (error) {
    throw new Error(`Time-series analysis failed: ${error.message}`);
  }
}

/**
 * Build time series table from period data
 */
function buildTimeSeriesTable(periodData, options) {
  const table = [];

  periodData.forEach((period) => {
    period.facts.forEach((fact) => {
      table.push({
        period: period.period,
        filing_id: period.filing_id,
        country: period.country,
        concept: fact.concept,
        namespace: fact.namespace,
        value: fact.value,
        unit: fact.unitRef,
        valueFormatted: formatCurrency(fact.value),
        geography: fact.geography,
        segment: fact.segment,
        periodType: fact.periodType,
        periodStart: fact.periodStart,
        periodEnd: fact.periodEnd,
        dimensions: fact.dimensions,
        dimensionCount: Object.keys(fact.dimensions || {}).length,
      });
    });
  });

  // Sort by period (newest first), then by value
  table.sort((a, b) => {
    const periodCompare = b.period.localeCompare(a.period);
    if (periodCompare !== 0) return periodCompare;
    return b.value - a.value;
  });

  return table;
}

/**
 * Calculate period-over-period growth rates
 */
function comparablePeriods(rows) {
  if (rows.some((r) => !r)) return false;
  const keys = rows.map((r) =>
    JSON.stringify([
      r.namespace,
      r.periodType,
      r.unit,
      Object.entries(r.dimensions).sort(),
    ]),
  );
  if (new Set(keys).size !== 1) return false;
  if (rows[0].periodType === 'instant') return true;
  // Allow calendar and 52/53-week variation, but never compare a quarter with a year.
  const days = rows.map(
    (r) => (Date.parse(r.periodEnd) - Date.parse(r.periodStart)) / 86400000,
  );
  return Math.min(...days) > 0 && Math.max(...days) - Math.min(...days) <= 7;
}
function calculateGrowthRates(timeSeries, periodData) {
  const periods = periodData.map((p) => p.period).sort();

  if (periods.length < 2) {
    return null;
  }

  const growthRates = [];

  for (let i = 0; i < periods.length - 1; i++) {
    const priorPeriod = periods[i];
    const currentPeriod = periods[i + 1];

    const currentData = timeSeries.filter((t) => t.period === currentPeriod);
    const priorData = timeSeries.filter((t) => t.period === priorPeriod);

    // Calculate growth by geography
    const geographies = [
      ...new Set([
        ...currentData.map((d) => d.geography),
        ...priorData.map((d) => d.geography),
      ]),
    ];

    geographies.forEach((geo) => {
      const currentValue = currentData
        .filter((d) => d.geography === geo)
        .reduce((sum, d) => sum + d.value, 0);

      const priorValue = priorData
        .filter((d) => d.geography === geo)
        .reduce((sum, d) => sum + d.value, 0);

      if (priorValue > 0) {
        const growthRate = ((currentValue - priorValue) / priorValue) * 100;
        const absoluteChange = currentValue - priorValue;

        growthRates.push({
          from: priorPeriod,
          to: currentPeriod,
          geography: geo,
          priorValue,
          currentValue,
          priorValueFormatted: formatCurrency(priorValue),
          currentValueFormatted: formatCurrency(currentValue),
          absoluteChange,
          absoluteChangeFormatted: formatCurrency(absoluteChange),
          growthRate: parseFloat(growthRate.toFixed(2)),
          growthFormatted: `${growthRate >= 0 ? '+' : ''}${growthRate.toFixed(1)}%`,
        });
      }
    });
  }

  // Sort by growth rate (highest first)
  growthRates.sort((a, b) => b.growthRate - a.growthRate);

  return {
    rates: growthRates,
    summary: {
      totalComparisons: growthRates.length,
      averageGrowthRate:
        growthRates.length > 0
          ? (
              growthRates.reduce((sum, r) => sum + r.growthRate, 0) /
              growthRates.length
            ).toFixed(2) + '%'
          : 'N/A',
      highestGrowth: growthRates[0] || null,
      lowestGrowth: growthRates[growthRates.length - 1] || null,
    },
  };
}

/**
 * Analyze geographic and segment mix by period
 */
function analyzeMix(timeSeries, options) {
  const periods = [...new Set(timeSeries.map((t) => t.period))].sort();

  const mixByPeriod = {};

  periods.forEach((period) => {
    const periodData = timeSeries.filter((t) => t.period === period);
    const total = periodData.reduce((sum, d) => sum + d.value, 0);

    const periodMix = {
      total,
      totalFormatted: formatCurrency(total),
    };

    // Geographic mix
    if (options.includeGeography) {
      const geographicMix = {};
      const geographies = [...new Set(periodData.map((d) => d.geography))];

      geographies.forEach((geo) => {
        const geoValue = periodData
          .filter((d) => d.geography === geo)
          .reduce((sum, d) => sum + d.value, 0);

        geographicMix[geo] = {
          value: geoValue,
          valueFormatted: formatCurrency(geoValue),
          percentage: total > 0 ? (geoValue / total) * 100 : 0,
          percentageFormatted:
            total > 0 ? `${((geoValue / total) * 100).toFixed(1)}%` : 'N/A',
        };
      });

      periodMix.geographic = geographicMix;
    }

    // Segment mix
    if (options.includeSegments) {
      const segmentMix = {};
      const segments = [...new Set(periodData.map((d) => d.segment))];

      segments.forEach((seg) => {
        const segValue = periodData
          .filter((d) => d.segment === seg)
          .reduce((sum, d) => sum + d.value, 0);

        segmentMix[seg] = {
          value: segValue,
          valueFormatted: formatCurrency(segValue),
          percentage: total > 0 ? (segValue / total) * 100 : 0,
          percentageFormatted:
            total > 0 ? `${((segValue / total) * 100).toFixed(1)}%` : 'N/A',
        };
      });

      periodMix.segment = segmentMix;
    }

    mixByPeriod[period] = periodMix;
  });

  return mixByPeriod;
}

/**
 * Calculate overall trends
 */
function calculateTrends(timeSeries) {
  const periods = [...new Set(timeSeries.map((t) => t.period))].sort();

  if (periods.length < 2) {
    return {
      direction: 'insufficient_data',
      message: 'Need at least 2 periods to calculate trends',
    };
  }

  // Calculate total value per period
  const periodTotals = periods.map((period) => {
    const periodData = timeSeries.filter((t) => t.period === period);
    return {
      period,
      total: periodData.reduce((sum, d) => sum + d.value, 0),
    };
  });

  // Determine trend direction
  const firstTotal = periodTotals[0].total;
  const lastTotal = periodTotals.at(-1).total;
  const overallChange = lastTotal - firstTotal;
  const overallChangePercent =
    firstTotal > 0 ? (overallChange / firstTotal) * 100 : null;

  let direction = overallChangePercent === null ? 'undefined_base' : 'stable';
  if (overallChangePercent > 5) {
    direction = 'increasing';
  } else if (overallChangePercent < -5) {
    direction = 'decreasing';
  }

  return {
    direction,
    overallChange,
    overallChangeFormatted: formatCurrency(overallChange),
    overallChangePercent:
      overallChangePercent == null
        ? null
        : overallChangePercent.toFixed(2) + '%',
    periodTotals,
    firstPeriod: {
      period: periods[0],
      value: firstTotal,
      valueFormatted: formatCurrency(firstTotal),
    },
    lastPeriod: {
      period: periods.at(-1),
      value: lastTotal,
      valueFormatted: formatCurrency(lastTotal),
    },
  };
}

module.exports = {
  comparablePeriods,
  timeSeriesAnalysis,
  buildTimeSeriesTable,
  calculateGrowthRates,
  analyzeMix,
  calculateTrends,
};
