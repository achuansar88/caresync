const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const {
  TIMEZONE,
  getIstRange,
  parseIstDateInput,
  buildPeriodReport,
} = require('./revenueUtils');

const TABLE_INVOICE = process.env.INVOICE_TABLE || `${process.env.stage}InvoiceTable`;
const TABLE_PATIENT_LABTESTS = process.env.PATIENT_LABTESTS_TABLE || `${process.env.stage}PatientLabTests`;
const DAY_MS = 24 * 60 * 60 * 1000;

const scanAll = async (params) => {
  const items = [];
  let lastEvaluatedKey;

  do {
    const result = await dynamodb.scan({
      ...params,
      ExclusiveStartKey: lastEvaluatedKey,
    }).promise();

    if (Array.isArray(result.Items)) items.push(...result.Items);
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return items;
};

const PRESET_RANGES = {
  today: ['day', 0],
  yesterday: ['day', -1],
  week: ['week', 0],
  lastweek: ['week', -1],
  month: ['month', 0],
  lastmonth: ['month', -1],
};

const resolveRange = (query, now) => {
  if (query.startDate && query.endDate) {
    const start = parseIstDateInput(query.startDate);
    const endDay = parseIstDateInput(query.endDate);
    if (!start || !endDay || endDay < start) {
      throw new Error('Invalid startDate/endDate. Use YYYY-MM-DD with endDate on or after startDate.');
    }
    return { start, end: new Date(endDay.getTime() + DAY_MS) };
  }

  const preset = PRESET_RANGES[String(query.period || 'month').toLowerCase().replace(/[\s_-]/g, '')];
  if (!preset) {
    throw new Error('Provide startDate and endDate, or a supported period (today, yesterday, week, lastWeek, month, lastMonth).');
  }
  return getIstRange(preset[0], preset[1], now);
};

module.exports.handler = async (event) => {
  try {
    const query = event.queryStringParameters || {};
    const now = new Date();
    const range = resolveRange(query, now);
    const groupBy = ['day', 'week', 'month'].includes(String(query.groupBy || '').toLowerCase())
      ? String(query.groupBy).toLowerCase()
      : 'day';

    const [invoices, labTests] = await Promise.all([
      scanAll({
        TableName: TABLE_INVOICE,
        ProjectionExpression: '#invoiceId, patientId, totalAmount, paidAmount, cashPaymentAmount, onlinePaymentAmount, cardPaymentAmount, createdDateTime, #medicines, #procedures, #labTests, #miscellaneous, doctorFee, discount, balanceAmount',
        ExpressionAttributeNames: {
          '#invoiceId': 'invoiceId',
          '#medicines': 'medicines',
          '#procedures': 'procedures',
          '#labTests': 'labTests',
          '#miscellaneous': 'miscellaneous',
        },
      }),
      scanAll({
        TableName: TABLE_PATIENT_LABTESTS,
        ProjectionExpression: 'patientLabTestsId, patientId, totalAmount, paidRate, #dt, invoiceId',
        ExpressionAttributeNames: { '#dt': 'dateTime' },
      }),
    ]);

    const report = buildPeriodReport({ invoices, labTests, range, groupBy, now });
    const { summary } = report;

    return success({
      timezone: TIMEZONE,
      generatedAt: now.toISOString(),
      dateRange: report.dateRange,
      groupBy: report.groupBy,
      summary,
      series: report.series,
      byPaymentMethod: {
        cash: summary.cashRevenue,
        online: summary.onlineRevenue,
        card: summary.cardRevenue,
      },
      // Flat fields kept for compatibility with the original revenue endpoint.
      totalRevenue: summary.totalRevenue,
      medicineRevenue: summary.medicineRevenue,
      procedureRevenue: summary.procedureRevenue,
      labRevenue: summary.labRevenue,
      miscellaneousRevenue: summary.otherRevenue,
      paidTotal: summary.paidRevenue,
      balanceTotal: summary.balanceAmount,
      discountTotal: 0,
      invoiceCount: summary.invoiceCount,
    });
  } catch (err) {
    console.error('Error in getInvoicerevenue:', err);
    return error(err, 400);
  }
};
