// Shared revenue calculations for the dashboard and the custom-period report.
// All date boundaries are computed for Asia/Kolkata (IST), which is how the
// application stores invoice and lab-test date strings.

const IST_OFFSET_MINUTES = 330;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEZONE = 'Asia/Kolkata';

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const toAmount = (value) => Math.floor(toNumber(value));

const sumAmounts = (items) => {
  if (!Array.isArray(items)) return 0;
  return items.reduce((total, item) => total + toAmount(item && item.amount), 0);
};

const parseStoredDate = (value) => {
  if (!value || typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  // YYYY-MM-DD: treat as midnight IST.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, 0, -IST_OFFSET_MINUTES, 0, 0));
  }

  // formatDate() output (YYYY-MM-DDTHH:mm:ss) is stored in IST.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
    if (match) {
      const [, year, month, day, hour, minute, second] = match.map(Number);
      return new Date(Date.UTC(year, month - 1, day, hour, minute - IST_OFFSET_MINUTES, second));
    }
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const parseIstDateInput = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim())) return null;
  const [year, month, day] = String(value).trim().split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, day, 0, -IST_OFFSET_MINUTES, 0, 0));
  return Number.isNaN(start.getTime()) ? null : start;
};

const formatIstDate = (date) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
};

const istMidnightUtc = (year, month, day) =>
  new Date(Date.UTC(year, month - 1, day, 0, -IST_OFFSET_MINUTES, 0, 0));

const getIstRange = (type, offset = 0, now = new Date()) => {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth() + 1;
  const day = istNow.getUTCDate();

  if (type === 'day') {
    const start = istMidnightUtc(year, month, day + offset);
    return { start, end: new Date(start.getTime() + DAY_MS) };
  }

  if (type === 'week') {
    const dayOfWeek = istNow.getUTCDay();
    const isoDay = dayOfWeek === 0 ? 7 : dayOfWeek;
    const start = istMidnightUtc(year, month, day - (isoDay - 1) + offset * 7);
    return { start, end: new Date(start.getTime() + 7 * DAY_MS) };
  }

  if (type === 'month') {
    const start = istMidnightUtc(year, month + offset, 1);
    const end = istMidnightUtc(year, month + offset + 1, 1);
    return { start, end };
  }

  throw new Error(`Unsupported period type: ${type}`);
};

const isInRange = (date, range) => !!date && date >= range.start && date < range.end;

const createBucket = (range, label) => ({
  label,
  dateRange: {
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    startDate: formatIstDate(range.start),
    endDate: formatIstDate(new Date(range.end.getTime() - 1)),
  },
  medicineRevenue: 0,
  procedureRevenue: 0,
  labRevenue: 0,
  otherRevenue: 0,
  totalRevenue: 0,
  paidRevenue: 0,
  balanceAmount: 0,
  cashRevenue: 0,
  onlineRevenue: 0,
  cardRevenue: 0,
  invoiceCount: 0,
  labTestCount: 0,
});

const addInvoiceToBucket = (bucket, invoice) => {
  bucket.medicineRevenue += sumAmounts(invoice && invoice.medicines);
  bucket.procedureRevenue += sumAmounts(invoice && invoice.procedures);
  bucket.labRevenue += sumAmounts(invoice && invoice.labTests);
  bucket.otherRevenue += toAmount(invoice && invoice.doctorFee)
    + sumAmounts(invoice && invoice.miscellaneous)
    - toAmount(invoice && invoice.discount);
  bucket.totalRevenue += toAmount(invoice && invoice.totalAmount);
  bucket.paidRevenue += toAmount(invoice && invoice.paidAmount);
  bucket.balanceAmount += toAmount(invoice && invoice.balanceAmount);
  bucket.cashRevenue += toAmount(invoice && invoice.cashPaymentAmount);
  bucket.onlineRevenue += toAmount(invoice && invoice.onlinePaymentAmount);
  bucket.cardRevenue += toAmount(invoice && invoice.cardPaymentAmount);
  bucket.invoiceCount += 1;
};

const addLabTestToBucket = (bucket, labTest) => {
  const paidAmount = toAmount(labTest && labTest.paidRate);
  bucket.labRevenue += paidAmount;
  bucket.totalRevenue += paidAmount;
  bucket.paidRevenue += paidAmount;
  bucket.labTestCount += 1;
};

const roundBucket = (bucket) => {
  const rounded = { ...bucket };
  Object.keys(rounded).forEach((key) => {
    if (typeof rounded[key] === 'number') rounded[key] = Math.round(rounded[key]);
  });
  return rounded;
};

const getBilledLabTestIds = (invoices) => {
  const ids = new Set();
  (Array.isArray(invoices) ? invoices : []).forEach((invoice) => {
    const labTests = Array.isArray(invoice && invoice.labTests) ? invoice.labTests : [];
    labTests.forEach((test) => {
      if (test && test.patientLabTestsId) ids.add(String(test.patientLabTestsId));
    });
  });
  return ids;
};

const isUnbilledLabTest = (labTest, billedLabTestIds) => {
  if (!labTest) return false;
  if (labTest.invoiceId) return false;
  return !billedLabTestIds.has(String(labTest.patientLabTestsId));
};

const labelForRange = (range, type) => {
  if (type === 'month') {
    return new Intl.DateTimeFormat('en-IN', { timeZone: TIMEZONE, month: 'short', year: '2-digit' }).format(range.start);
  }
  return new Intl.DateTimeFormat('en-IN', { timeZone: TIMEZONE, day: 'numeric', month: 'short' }).format(range.start);
};

const buildSeriesBuckets = (range, groupBy = 'day') => {
  const buckets = [];
  let cursor = new Date(range.start);

  while (cursor < range.end) {
    let bucketEnd;
    if (groupBy === 'week') {
      bucketEnd = new Date(cursor.getTime() + 7 * DAY_MS);
    } else if (groupBy === 'month') {
      const cursorIst = new Date(cursor.getTime() + IST_OFFSET_MS);
      bucketEnd = istMidnightUtc(
        cursorIst.getUTCFullYear(),
        cursorIst.getUTCMonth() + 2,
        1,
      );
    } else {
      bucketEnd = new Date(cursor.getTime() + DAY_MS);
    }

    if (bucketEnd > range.end) bucketEnd = new Date(range.end);
    const bucketRange = { start: cursor, end: bucketEnd };
    buckets.push(createBucket(bucketRange, labelForRange(bucketRange, groupBy)));
    cursor = bucketEnd;
  }

  return buckets;
};

const aggregate = ({ invoices, labTests, ranges }) => {
  const billedLabTestIds = getBilledLabTestIds(invoices);
  const buckets = ranges.map((entry) => createBucket(entry.range, entry.label));

  (Array.isArray(invoices) ? invoices : []).forEach((invoice) => {
    const createdAt = parseStoredDate(invoice && invoice.createdDateTime);
    buckets.forEach((bucket, index) => {
      if (isInRange(createdAt, ranges[index].range)) addInvoiceToBucket(bucket, invoice);
    });
  });

  (Array.isArray(labTests) ? labTests : []).forEach((labTest) => {
    if (!isUnbilledLabTest(labTest, billedLabTestIds)) return;
    const testedAt = parseStoredDate(labTest && labTest.dateTime);
    buckets.forEach((bucket, index) => {
      if (isInRange(testedAt, ranges[index].range)) addLabTestToBucket(bucket, labTest);
    });
  });

  // Keep the shape stable for both the dashboard and the custom report.
  return buckets.map((bucket, index) => ({
    ...roundBucket(bucket),
    bucketLabel: ranges[index].label,
  }));
};

const buildDashboardRevenue = ({ invoices = [], labTests = [], now = new Date() } = {}) => {
  const periodTypes = ['day', 'week', 'month'];
  const labels = { day: 'Today', week: 'This week', month: 'This month' };

  const periodKeys = { day: 'daily', week: 'weekly', month: 'monthly' };
  const currentRanges = periodTypes.map((type) => ({ type, label: labels[type], range: getIstRange(type, 0, now) }));
  const currentBuckets = aggregate({ invoices, labTests, ranges: currentRanges });
  const periods = {};
  currentRanges.forEach((entry, index) => {
    const { bucketLabel, ...bucket } = currentBuckets[index];
    periods[periodKeys[entry.type]] = bucket;
  });

  const previousRanges = [
    { type: 'week', label: 'Previous week', range: getIstRange('week', -1, now) },
    { type: 'month', label: 'Previous month', range: getIstRange('month', -1, now) },
  ];
  const previousBuckets = aggregate({ invoices, labTests, ranges: previousRanges });
  const previous = {};
  previousRanges.forEach((entry, index) => {
    const { bucketLabel, ...bucket } = previousBuckets[index];
    previous[entry.type] = bucket;
  });

  const trendConfig = [
    { key: 'daily', type: 'day', count: 7 },
    { key: 'weekly', type: 'week', count: 8 },
    { key: 'monthly', type: 'month', count: 6 },
  ];
  const trend = {};
  trendConfig.forEach(({ key, type, count }) => {
    const ranges = [];
    for (let offset = -(count - 1); offset <= 0; offset += 1) {
      const range = getIstRange(type, offset, now);
      ranges.push({ type, label: labelForRange(range, type), range });
    }
    const buckets = aggregate({ invoices, labTests, ranges });
    trend[key] = buckets.map(({ bucketLabel, ...bucket }) => bucket);
  });

  return {
    periods,
    previousWeek: previous.week,
    previousMonth: previous.month,
    trend,
  };
};

const buildPeriodReport = ({ invoices = [], labTests = [], range, groupBy = 'day', now = new Date() } = {}) => {
  const buckets = buildSeriesBuckets(range, groupBy);
  const ranges = buckets.map((bucket) => ({
    type: groupBy,
    label: bucket.label,
    range: {
      start: new Date(bucket.dateRange.start),
      end: new Date(bucket.dateRange.end),
    },
  }));
  const series = aggregate({ invoices, labTests, ranges });

  const summary = createBucket(range, 'Selected period');
  series.forEach((bucket) => {
    summary.medicineRevenue += bucket.medicineRevenue;
    summary.procedureRevenue += bucket.procedureRevenue;
    summary.labRevenue += bucket.labRevenue;
    summary.otherRevenue += bucket.otherRevenue;
    summary.totalRevenue += bucket.totalRevenue;
    summary.paidRevenue += bucket.paidRevenue;
    summary.balanceAmount += bucket.balanceAmount;
    summary.cashRevenue += bucket.cashRevenue;
    summary.onlineRevenue += bucket.onlineRevenue;
    summary.cardRevenue += bucket.cardRevenue;
    summary.invoiceCount += bucket.invoiceCount;
    summary.labTestCount += bucket.labTestCount;
  });

  return {
    dateRange: {
      start: formatIstDate(range.start),
      end: formatIstDate(new Date(range.end.getTime() - 1)),
    },
    groupBy,
    summary: roundBucket(summary),
    series: series.map(({ bucketLabel, ...bucket }) => bucket),
  };
};

module.exports = {
  TIMEZONE,
  toNumber,
  toAmount,
  parseStoredDate,
  parseIstDateInput,
  formatIstDate,
  getIstRange,
  buildSeriesBuckets,
  buildDashboardRevenue,
  buildPeriodReport,
};
