const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const {
  getTables,
  getActor,
  findOpenBottleForSupply,
  applyReagentTestRuns,
  recordManualSupplyUsage,
} = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) {
      return error({ message: 'supplyId is required' }, 400);
    }

    const body = JSON.parse(event.body || '{}');
    const { supplies } = getTables();

    const supplyRes = await dynamodb.get({
      TableName: supplies,
      Key: { supplyId },
    }).promise();
    const supply = supplyRes?.Item;
    if (!supply || supply.isDelete) {
      return error({ message: 'Lab supply not found' }, 404);
    }

    const now = formatDate(new Date().toISOString());
    const actor = getActor(event);
    const notes = String(body.notes || '').trim();
    const testName = String(body.testName || '').trim().toUpperCase();
    const labTestsId = String(body.labTestsId || '').trim();
    const patientLabTestsId = String(body.patientLabTestsId || '').trim();

    // Bottle-tracked supplies increment the test count on the currently open bottle
    if (supply.trackingMode === 'bottle') {
      const openBottle = await findOpenBottleForSupply(supply, body.usageId);
      if (!openBottle) {
        return error({ message: 'No open bottle found. Open a bottle first before recording tests.' }, 400);
      }

      const testsToAdd = Math.max(1, Math.floor(Number(body.testsCount || body.quantity) || 1));
      const updated = await applyReagentTestRuns({
        supply,
        openBottle,
        testsCount: testsToAdd,
        testName,
        labTestsId,
        patientLabTestsId,
        actor,
        now,
        notes,
      });

      return success(updated, 200);
    }

    // Manual supplies deduct quantity directly from sealed stock batches
    const quantity = Math.floor(Number(body.quantity) || 0);
    if (quantity <= 0) {
      return error({ message: 'Quantity must be greater than 0' }, 400);
    }

    const usageItem = await recordManualSupplyUsage({
      supplyId,
      quantity,
      stockId: body.stockId || undefined,
      labTestsId,
      testName,
      patientLabTestsId,
      actor,
      now,
      notes,
    });

    return success(usageItem, 201);
  } catch (err) {
    console.error('Error recording lab supply usage:', err);
    return error(err, err.statusCode || 500);
  }
};
