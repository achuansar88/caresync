const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const { getTables, canManageStock, getActiveOpenBottle } = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    if (!canManageStock(event)) {
      return error({ message: 'Only admin or doctors can delete lab supply stock' }, 403);
    }

    const supplyId = event.pathParameters?.supplyId;
    const stockId = event.pathParameters?.stockId;
    if (!supplyId || !stockId) {
      return error({ message: 'supplyId and stockId are required' }, 400);
    }

    const { supplies, stocks } = getTables();
    const [supplyRes, stockRes, openBottle] = await Promise.all([
      dynamodb.get({ TableName: supplies, Key: { supplyId } }).promise(),
      dynamodb.get({ TableName: stocks, Key: { stockId } }).promise(),
      getActiveOpenBottle({ supplyId }),
    ]);

    const supply = supplyRes?.Item;
    const stock = stockRes?.Item;
    if (!supply || supply.isDelete) {
      return error({ message: 'Lab supply not found' }, 404);
    }
    if (!stock || stock.supplyId !== supplyId) {
      return error({ message: 'Stock batch not found for this supply' }, 404);
    }
    if (openBottle && openBottle.stockId === stockId) {
      return error(
        { message: 'This stock batch is linked to the currently open bottle. Finish the open bottle before deleting it.' },
        409
      );
    }

    const now = formatDate(new Date().toISOString());
    const remaining = Number(stock.balanceQuantity || 0);

    await dynamodb.delete({
      TableName: stocks,
      Key: { stockId },
    }).promise();

    if (remaining > 0) {
      await dynamodb.update({
        TableName: supplies,
        Key: { supplyId },
        UpdateExpression: 'SET balanceQuantity = if_not_exists(balanceQuantity, :zero) - :q, lastUpdatedDateTime = :now',
        ConditionExpression: 'balanceQuantity >= :q',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':q': remaining,
          ':now': now,
        },
      }).promise();
    }

    return success({ message: 'Stock batch deleted', stockId }, 200);
  } catch (err) {
    console.error('Error deleting lab supply stock:', err);
    return error(err, err.statusCode || 500);
  }
};
