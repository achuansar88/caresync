const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { buildDashboardRevenue, parseStoredDate } = require('./revenueUtils');

const TABLE_INVOICE = process.env.INVOICE_TABLE || `${process.env.stage}InvoiceTable`;
const TABLE_PATIENTS = process.env.PATIENTS_TABLE || `${process.env.stage}Patients`;
const TABLE_PATIENT_LABTESTS = process.env.PATIENT_LABTESTS_TABLE || `${process.env.stage}PatientLabTests`;
const IST_OFFSET_MINUTES = 330;
const TIMEZONE = 'Asia/Kolkata';

const scanAllItems = async (params) => {
  const items = [];
  let lastEvaluatedKey;

  do {
    const result = await dynamodb.scan({
      ...params,
      ExclusiveStartKey: lastEvaluatedKey
    }).promise();

    if (Array.isArray(result.Items)) {
      items.push(...result.Items);
    }

    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return items;
};

const getNowInIst = () => {
  const now = new Date();
  return new Date(now.getTime() + IST_OFFSET_MINUTES * 60 * 1000);
};

const getUtcDateFromIstParts = (year, month, day) =>
  new Date(Date.UTC(year, month - 1, day, 0, -IST_OFFSET_MINUTES, 0, 0));

const getPeriodRanges = () => {
  const nowIst = getNowInIst();
  const year = nowIst.getUTCFullYear();
  const month = nowIst.getUTCMonth() + 1;
  const day = nowIst.getUTCDate();

  const dailyStart = getUtcDateFromIstParts(year, month, day);
  const dailyEnd = new Date(dailyStart.getTime() + 24 * 60 * 60 * 1000);

  const dayOfWeek = nowIst.getUTCDay();
  const isoDay = dayOfWeek === 0 ? 7 : dayOfWeek;
  const weeklyStart = new Date(dailyStart.getTime() - (isoDay - 1) * 24 * 60 * 60 * 1000);
  const weeklyEnd = new Date(weeklyStart.getTime() + 7 * 24 * 60 * 60 * 1000);

  const monthlyStart = getUtcDateFromIstParts(year, month, 1);
  const nextMonthYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const monthlyEnd = getUtcDateFromIstParts(nextMonthYear, nextMonth, 1);

  return {
    daily: { start: dailyStart, end: dailyEnd },
    weekly: { start: weeklyStart, end: weeklyEnd },
    monthly: { start: monthlyStart, end: monthlyEnd }
  };
};

const isInRange = (date, range) => !!date && date >= range.start && date < range.end;

const createPeriodStats = (range) => ({
  dateRange: {
    start: range.start.toISOString(),
    end: range.end.toISOString()
  },
  revenue: 0,
  cashRevenue: 0,
  onlineRevenue: 0,
  cardRevenue: 0,
  notPaidRevenue: 0,
  patientVisits: 0,
  numberOfPatients: 0,
  newPatients: 0,
  _patientIds: new Set()
});

const createLabStats = (range) => ({
  dateRange: {
    start: range.start.toISOString(),
    end: range.end.toISOString()
  },
  revenue: 0,
  patientsCount: 0,
  testsCount: 0,
  _patientIds: new Set(),
  _invoiceLabItems: 0,
  _unbilledLabTests: 0
});

module.exports.handler = async () => {
  try {
    const [invoices, patients, labTests] = await Promise.all([
      scanAllItems({
        TableName: TABLE_INVOICE,
        ProjectionExpression: '#invoiceId, patientId, totalAmount, paidAmount, cashPaymentAmount, onlinePaymentAmount, cardPaymentAmount, createdDateTime, #medicines, #procedures, #labTests, #miscellaneous, doctorFee, discount, balanceAmount',
        ExpressionAttributeNames: {
          '#invoiceId': 'invoiceId',
          '#medicines': 'medicines',
          '#procedures': 'procedures',
          '#labTests': 'labTests',
          '#miscellaneous': 'miscellaneous',
        }
      }),
      scanAllItems({
        TableName: TABLE_PATIENTS,
        ProjectionExpression: 'patientId, createdDateTime, lastVisits'
      }),
      scanAllItems({
        TableName: TABLE_PATIENT_LABTESTS,
        ProjectionExpression: 'patientLabTestsId, patientId, totalAmount, paidRate, #dt, tests, invoiceId',
        ExpressionAttributeNames: {
          '#dt': 'dateTime'
        }
      })
    ]);

    const ranges = getPeriodRanges();
    const billedLabTestIds = new Set();
    invoices.forEach((invoice) => {
      (Array.isArray(invoice?.labTests) ? invoice.labTests : []).forEach((item) => {
        if (item?.patientLabTestsId) billedLabTestIds.add(String(item.patientLabTestsId));
      });
    });
    const stats = {
      daily: createPeriodStats(ranges.daily),
      weekly: createPeriodStats(ranges.weekly),
      monthly: createPeriodStats(ranges.monthly)
    };

    const labStats = {
      daily: createLabStats(ranges.daily),
      weekly: createLabStats(ranges.weekly),
      monthly: createLabStats(ranges.monthly)
    };

    // Total patients count
    const totalPatients = patients.length;

    // Process invoices for revenue and payment methods
    for (const invoice of invoices) {
      const createdDate = parseStoredDate(invoice.createdDateTime);
      if (!createdDate) {
        continue;
      }

      const totalAmount = Number(invoice.totalAmount) || 0;
      const cashPayment = Number(invoice.cashPaymentAmount) || 0;
      const onlinePayment = Number(invoice.onlinePaymentAmount) || 0;
      const cardPayment = Number(invoice.cardPaymentAmount) || 0;

      const invoiceLabItems = Array.isArray(invoice.labTests) ? invoice.labTests.length : 0;

      for (const [period, range] of Object.entries(ranges)) {
        if (isInRange(createdDate, range)) {
          stats[period].revenue += totalAmount;
          stats[period].cashRevenue += cashPayment;
          stats[period].onlineRevenue += onlinePayment;
          stats[period].cardRevenue += cardPayment;
          labStats[period]._invoiceLabItems += invoiceLabItems;
        }
      }
    }

    // Process patients for visits and new patients
    for (const patient of patients) {
      const patientId = patient.patientId;
      const createdDate = parseStoredDate(patient.createdDateTime);
      const lastVisits = Array.isArray(patient.lastVisits) ? patient.lastVisits : [];

      for (const [period, range] of Object.entries(ranges)) {
        if (isInRange(createdDate, range)) {
          stats[period].newPatients += 1;
        }
      }

      for (const visit of lastVisits) {
        const visitDate = parseStoredDate(visit?.visitDateTime);
        if (!visitDate) {
          continue;
        }

        for (const [period, range] of Object.entries(ranges)) {
          if (isInRange(visitDate, range)) {
            stats[period].patientVisits += 1;
            if (patientId !== undefined && patientId !== null) {
              stats[period]._patientIds.add(String(patientId));
            }
          }
        }
      }
    }

    // Process lab tests for patient counts and unbilled lab payments.
    // Billed lab tests are counted from invoice line items above so the lab
    // figures reconcile with invoice revenue.
    for (const labTest of labTests) {
      const testDate = parseStoredDate(labTest.dateTime);
      if (!testDate) {
        continue;
      }

      const isBilled = !!labTest.invoiceId
        || billedLabTestIds.has(String(labTest.patientLabTestsId));
      const paidAmount = Number(labTest.paidRate) || 0;
      const testsCount = Array.isArray(labTest.tests) ? labTest.tests.length : 0;

      for (const [period, range] of Object.entries(ranges)) {
        if (isInRange(testDate, range)) {
          if (!isBilled) {
            labStats[period].revenue += paidAmount;
            labStats[period]._unbilledLabTests += testsCount;
          }
          if (labTest.patientId) {
            labStats[period]._patientIds.add(String(labTest.patientId));
          }
        }
      }
    }

    // Finalize stats
    for (const period of Object.keys(stats)) {
      stats[period].numberOfPatients = stats[period]._patientIds.size;
      delete stats[period]._patientIds;
    }

    for (const period of Object.keys(labStats)) {
      labStats[period].patientsCount = labStats[period]._patientIds.size;
      labStats[period].testsCount = labStats[period]._invoiceLabItems + labStats[period]._unbilledLabTests;
      delete labStats[period]._patientIds;
      delete labStats[period]._invoiceLabItems;
      delete labStats[period]._unbilledLabTests;
    }

    // Category breakdown, previous-period comparisons and trend buckets. These
    // are additive fields so existing dashboard consumers keep working.
    const revenueAnalytics = buildDashboardRevenue({ invoices, labTests });
    ['daily', 'weekly', 'monthly'].forEach((period) => {
      Object.assign(stats[period], revenueAnalytics.periods[period]);
      // Keep `revenue` and `totalRevenue` identical so every card/chart uses the
      // same invoice-derived total (including any unbilled lab payments).
      stats[period].revenue = revenueAnalytics.periods[period].totalRevenue;
      // Lab revenue must come from the same invoice line items as the invoice
      // totals (plus any unbilled lab payments), not from labTests.paidRate.
      labStats[period].revenue = revenueAnalytics.periods[period].labRevenue;
      // Unpaid invoices and the remaining balance on partially paid invoices
      // are both counted as not paid so daily collections reconcile with total.
      stats[period].notPaidRevenue = revenueAnalytics.periods[period].balanceAmount;
    });

    return success({
      timezone: TIMEZONE,
      generatedAt: new Date().toISOString(),
      daily: stats.daily,
      weekly: stats.weekly,
      monthly: stats.monthly,
      previousWeek: revenueAnalytics.previousWeek,
      previousMonth: revenueAnalytics.previousMonth,
      trend: revenueAnalytics.trend,
      lab: {
        daily: labStats.daily,
        weekly: labStats.weekly,
        monthly: labStats.monthly
      },
      totalPatients: totalPatients
    });
  } catch (err) {
    console.error('Error in getDashboardStats:', err);
    return error(err);
  }
};
