const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { updateStockForMedicines } = require('./invoiceUtils');
const { addItemsToInvoice, resolveBillingDateTime } = require('./billingHelper');

const PATIENTS_TABLE = process.env.PATIENTS_TABLE || `${process.env.stage}PatientsTable`;

module.exports.handler = async (event) => {
  try {
    const body = JSON.parse(event.body);
    const patientId = body.patientId;
    if (!patientId) {
      throw new Error('patientId is required');
    }

    const now = resolveBillingDateTime(body.createdDateTime || body.date);
    let patientObject = {};

    const patientResult = await dynamodb.get({
      TableName: PATIENTS_TABLE,
      Key: { patientId: parseInt(patientId) }
    }).promise();
    const patientItem = patientResult?.Item || null;
    if (patientItem) {
      patientObject = {
        patientId: patientItem.patientId || patientId,
        patientName: patientItem.name || patientItem.fullName || '',
        age: patientItem.age ?? null,
        phoneNumber: patientItem.phoneNumber || patientItem.mobile || '',
        gender: patientItem.gender || ''
      };
    }

    const medicines = body.medicinesArray || [];
    if (medicines.length > 0) {
      await updateStockForMedicines(medicines, 'subtract');
    }

    // Medicines, procedures, lab tests and miscellaneous items all follow the
    // same rule: append to today's open invoice, otherwise start a new one.
    const invoice = await addItemsToInvoice({
      patientId,
      patient: patientObject,
      sections: {
        procedures: body.procedureArray || [],
        medicines,
        labTests: body.labTests || [],
        miscellaneous: body.miscellaneous || [],
      },
      doctorFee: body.doctorFee || 0,
      discount: body.discount || 0,
      now,
    });

    return success(invoice, 201);
  } catch (err) {
    return error(err);
  }
};
