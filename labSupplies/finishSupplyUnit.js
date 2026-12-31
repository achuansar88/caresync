const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const { getTables, getActor, findActiveOpenBottle } = require('./supplyHelper');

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

    const targetUsageId = body.usageId || supply.currentOpenUsageId;
    let openBottle = null;
    if (targetUsageId) {
      const res = await dynamodb.get({
        TableName: usage,
        Key: { usageId: targetUsageId },
      }).promise();
      openBottle = res?.Item || null;
    }
    if (!openBottle) {
      openBottle = await findActiveOpenBottle(supplyId);
    }
    if (!openBottle || openBottle.supplyId !== supplyId || openBottle.status !== 'open') {
      return error({ message: 'No open bottle found for this supply' }, 404);
    }

    const now = formatDate(new Date().toISOString());
    const currentCount = Number(openBottle.testsCount || 0);
    const hasOverride = body.testsCount !== undefined && body.testsCount !== null && body.testsCount !== '';
    const finalTestsCount = hasOverride
      ? Math.max(0, Math.floor(Number(body.testsCount) || 0))
      : currentCount;
    const testsDelta = finalTestsCount - currentCount;

    const updatedNotes = body.notes !== undefined
      ? String(body.notes).trim()
      : (openBottle.notes || '');

    const finishedRes = await dynamodb.update({
      TableName: usage,
      Key: { usageId: openBottle.usageId },
      UpdateExpression: `SET #status = :finished, finishedAt = :now, finishedBy = :actor,
        testsCount = :tc, notes = :notes, lastUpdatedDateTime = :now`,
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':finished': 'finished',
        ':now': now,
        ':actor': getActor(event),
        ':tc': finalTestsCount,
        ':notes': updatedNotes,
      },
      ReturnValues: 'ALL_NEW',
    }).promise();

    const supplyUpdateExpr = testsDelta !== 0
      ? 'SET currentOpenUsageId = :nullVal, openUnitCount = :zero, totalTestsConducted = if_not_exists(totalTestsConducted, :zero) + :delta, lastUpdatedDateTime = :now'
      : 'SET currentOpenUsageId = :nullVal, openUnitCount = :zero, lastUpdatedDateTime = :now';

    const supplyUpdateValues = {
      ':nullVal': null,
      ':zero': 0,
      ':now': now,
    };
    if (testsDelta !== 0) {
      supplyUpdateValues[':delta'] = testsDelta;
    }

    await dynamodb.update({
      TableName: supplies,
      Key: { supplyId },
      UpdateExpression: supplyUpdateExpr,
      ExpressionAttributeValues: supplyUpdateValues,
    }).promise();

    return success(finishedRes.Attributes);
  } catch (err) {
    console.error('Error finishing lab supply bottle:', err);
    return error(err, err.statusCode || 500);
  }
};
