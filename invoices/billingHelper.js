const { dynamodb, putItem } = require('../utils/db');
const { formatDate } = require('../utils');
const { calculateTotalAmount } = require('./invoiceUtils');

const TABLE_INVOICE = process.env.INVOICE_TABLE || `${process.env.stage}InvoiceTable`;
const PATIENT_LABTESTS_TABLE = process.env.PATIENT_LABTESTS_TABLE || `${process.env.stage}PatientLabTests`;
const PAYMENT_FIELDS = {
  cash: 'cashPaymentAmount',
  online: 'onlinePaymentAmount',
  card: 'cardPaymentAmount',
};

const dayKey = (dateTime) => String(dateTime || '').slice(0, 10);

const resolveBillingDateTime = (dateInput) => {
  const currentIst = formatDate(new Date().toISOString());
  if (!dateInput) return currentIst;
  const trimmed = String(dateInput).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}${currentIst.slice(10)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? currentIst : formatDate(parsed.toISOString());
};

// A pending invoice is anything that is not fully paid (0 = unpaid, 1 = partial).
const isOpenInvoice = (invoice) => Number(invoice.paymentStatus || 0) !== 2;

const queryByPatientId = async (patientId) => {
  if (patientId === undefined || patientId === null || patientId === '') return [];
  try {
    const result = await dynamodb.query({
      TableName: TABLE_INVOICE,
      IndexName: 'patientId-index',
      KeyConditionExpression: 'patientId = :patientId',
      ExpressionAttributeValues: { ':patientId': patientId },
    }).promise();
    return result.Items || [];
  } catch (err) {
    // Different callers store patientId as a string or a number. A query with
    // the wrong type cannot use the GSI, so simply ignore it and try the other.
    return [];
  }
};

/**
 * Finds the patient's open invoice for the given day (or null).
 * Procedure, medicine and lab-test billing all share this rule so a patient
 * gets one invoice per day until it is fully paid.
 */
const findOpenInvoiceForPatient = async (patientId, dateTime) => {
  const targetDay = dayKey(dateTime);
  const values = [patientId];
  const asString = String(patientId);
  const asNumber = Number(patientId);
  if (!values.includes(asString)) values.push(asString);
  if (Number.isFinite(asNumber) && !values.includes(asNumber)) values.push(asNumber);

  const results = await Promise.all(values.map(queryByPatientId));
  const invoices = [];
  const seen = new Set();
  results.flat().forEach((invoice) => {
    if (!invoice?.invoiceId || seen.has(invoice.invoiceId)) return;
    seen.add(invoice.invoiceId);
    invoices.push(invoice);
  });

  return invoices
    .filter((invoice) => isOpenInvoice(invoice) && dayKey(invoice.createdDateTime) === targetDay)
    .sort((a, b) => String(b.createdDateTime || '').localeCompare(String(a.createdDateTime || '')))[0] || null;
};

/**
 * Append line items to today's open invoice, or create a new invoice.
 * doctorFee, discount and paidAmount are incremental for this event.
 */
const addItemsToInvoice = async ({
  patientId,
  patient,
  invoiceId,
  sections = {},
  doctorFee = 0,
  discount = 0,
  paidAmount = 0,
  paymentMethod = 'cash',
  now = formatDate(new Date().toISOString()),
}) => {
  let existing = null;
  if (invoiceId) {
    const result = await dynamodb.get({
      TableName: TABLE_INVOICE,
      Key: { invoiceId },
    }).promise();
    existing = result.Item || null;
  } else {
    existing = await findOpenInvoiceForPatient(patientId, now);
  }

  const invoice = existing ? { ...existing } : {
    invoiceId: invoiceId || `INV-${Date.now()}`,
    patientId: String(patientId),
    patient: patient || {},
    procedures: [],
    medicines: [],
    labTests: [],
    miscellaneous: [],
    returnedMedicines: [],
    doctorFee: 0,
    discount: 0,
    paidAmount: 0,
    onlinePaymentAmount: 0,
    cashPaymentAmount: 0,
    cardPaymentAmount: 0,
    createdDateTime: now,
  };

  if (existing && (!invoice.patient || Object.keys(invoice.patient).length === 0) && patient && Object.keys(patient).length > 0) {
    invoice.patient = patient;
  }

  Object.entries(sections).forEach(([field, items]) => {
    if (Array.isArray(items) && items.length > 0) {
      invoice[field] = [...(Array.isArray(invoice[field]) ? invoice[field] : []), ...items];
    }
  });

  invoice.doctorFee = Math.floor(Number(invoice.doctorFee || 0) + Number(doctorFee || 0));
  invoice.discount = Math.floor(Number(invoice.discount || 0) + Number(discount || 0));
  invoice.totalAmount = Math.floor(calculateTotalAmount(invoice));

  const payment = Math.floor(Number(paidAmount || 0));
  if (payment > 0) {
    invoice.paidAmount = Math.floor(Number(invoice.paidAmount || 0) + payment);
    const paymentField = PAYMENT_FIELDS[paymentMethod] || PAYMENT_FIELDS.cash;
    invoice[paymentField] = Math.floor(Number(invoice[paymentField] || 0) + payment);
  }

  invoice.balanceAmount = Math.max(0, invoice.totalAmount - Math.floor(Number(invoice.paidAmount || 0)));
  invoice.paymentStatus = invoice.balanceAmount === 0
    ? 2
    : Number(invoice.paidAmount || 0) > 0
      ? 1
      : 0;
  invoice.lastUpdatedDateTime = now;
  invoice.lastUpdated = now;

  await putItem(TABLE_INVOICE, invoice);
  return invoice;
};

const syncLabTestsPaymentStatus = async (invoice) => {
  if (!invoice || !Array.isArray(invoice.labTests) || invoice.labTests.length === 0) {
    return;
  }

  const labTestIds = Array.from(
    new Set(
      invoice.labTests
        .map((item) => item?.patientLabTestsId)
        .filter((id) => typeof id === 'string' && id.trim() !== '')
    )
  );

  if (labTestIds.length === 0) return;

  const statusNum = Number(invoice.paymentStatus || 0);
  const targetPaymentStatus = statusNum === 2
    ? 'completed'
    : statusNum === 1
      ? 'partiallypaid'
      : 'pending';

  await Promise.all(
    labTestIds.map(async (patientLabTestsId) => {
      try {
        const res = await dynamodb.get({
          TableName: PATIENT_LABTESTS_TABLE,
          Key: { patientLabTestsId },
        }).promise();
        const record = res?.Item;
        if (!record) return;

        if (targetPaymentStatus === 'completed') {
          const total = Number(record.totalAmount || 0);
          const disc = Number(record.discount || 0);
          const expectedPaid = Math.max(0, total - disc);
          await dynamodb.update({
            TableName: PATIENT_LABTESTS_TABLE,
            Key: { patientLabTestsId },
            UpdateExpression: 'SET paymentStatus = :ps, balanceAmount = :ba, paidRate = :pr, invoiceId = :invoiceId',
            ExpressionAttributeValues: {
              ':ps': 'completed',
              ':ba': 0,
              ':pr': expectedPaid,
              ':invoiceId': record.invoiceId || invoice.invoiceId,
            },
          }).promise();
        } else if (record.paymentStatus !== targetPaymentStatus) {
          await dynamodb.update({
            TableName: PATIENT_LABTESTS_TABLE,
            Key: { patientLabTestsId },
            UpdateExpression: 'SET paymentStatus = :ps, invoiceId = :invoiceId',
            ExpressionAttributeValues: {
              ':ps': targetPaymentStatus,
              ':invoiceId': record.invoiceId || invoice.invoiceId,
            },
          }).promise();
        }
      } catch (err) {
        console.error(`Failed to sync lab test payment status for ${patientLabTestsId}:`, err);
      }
    })
  );
};

module.exports = {
  findOpenInvoiceForPatient,
  addItemsToInvoice,
  resolveBillingDateTime,
  syncLabTestsPaymentStatus,
};
