const { dynamodb, putItem } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { generateId } = require('../utils/validations');
const { formatDate } = require('../utils');
const {
  getTables,
  getActor,
  findActiveOpenBottle,
  deductStock,
} = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) {
      return error({ message: 'supplyId is required' }, 400);
    }

    const body = JSON.parse(event.body || '{}');
    const { supplies, usage } = getTables();

    const supplyRes = await dynamodb.get({
      TableName: supplies,
      Key: { supplyId },
    }).promise();
    const supply = supplyRes?.Item;
    if (!supply || supply.isDelete) {
      return error({ message: 'Lab supply not found' }, 404);
    }
    if (supply.trackingMode !== 'bottle') {
      return error({ message: 'Only bottle-tracked supplies can be opened. Use manual usage logging instead.' }, 400);
    }

    // Strict rule: current open bottle must be finished before opening another one
    const activeBottle = supply.currentOpenUsageId
      ? (await dynamodb.get({ TableName: usage, Key: { usageId: supply.currentOpenUsageId } }).promise())?.Item
      : await findActiveOpenBottle(supplyId);

    if (activeBottle && activeBottle.status === 'open') {
      return error({
        message: 'A bottle is already open for this supply. Mark it as finished before opening a new one.',
      }, 409);
    }

    // Deduct 1 sealed unit from chosen batch (or earliest-expiry FIFO)
    const deducted = await deductStock({
      supplyId,
      quantity: 1,
      stockId: body.stockId || undefined,
    });
    const batch = deducted[0];
    const now = formatDate(new Date().toISOString());
    const usageId = generateId();
    const bottleNumber = Number(supply.totalBottlesOpened || 0) + 1;

    const usageItem = {
      usageId,
      supplyId,
      recordType: 'bottle',
      status: 'open',
      bottleNumber,
      stockId: batch.stockId,
      tradeName: batch.tradeName,
      batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate,
      ratePerUnit: batch.ratePerUnit,
      quantity: 1,
      testsCount: 0,
      testRefs: [],
      openedAt: now,
      openedBy: getActor(event),
      finishedAt: null,
      finishedBy: null,
      notes: String(body.notes || '').trim(),
      lastUpdatedDateTime: now,
    };

    await putItem(usage, usageItem);

    await dynamodb.update({
      TableName: supplies,
      Key: { supplyId },
      UpdateExpression: `SET currentOpenUsageId = :usageId,
        openUnitCount = :one,
        totalBottlesOpened = if_not_exists(totalBottlesOpened, :zero) + :one,
        lastUpdatedDateTime = :now`,
      ExpressionAttributeValues: {
        ':usageId': usageId,
        ':one': 1,
        ':zero': 0,
        ':now': now,
      },
    }).promise();

    return success(usageItem, 201);
  } catch (err) {
    console.error('Error opening lab supply bottle:', err);
    return error(err, err.statusCode || 500);
  }
};
