const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { getTables, queryBySupplyId, computeSupplyAnalytics } = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) {
      return error({ message: 'supplyId is required' }, 400);
    }

    const { supplies, stocks, usage } = getTables();
    const res = await dynamodb.get({
      TableName: supplies,
      Key: { supplyId },
    }).promise();

    const supply = res?.Item;
    if (!supply || supply.isDelete) {
      return error({ message: 'Lab supply not found' }, 404);
    }

    const [stockBatches, usageRecords] = await Promise.all([
      queryBySupplyId(stocks, supplyId, true),
      queryBySupplyId(usage, supplyId, false),
    ]);

    stockBatches.sort((a, b) => String(a.expiryDate || '9999-12-31').localeCompare(String(b.expiryDate || '9999-12-31')));
    usageRecords.sort((a, b) => {
      const da = String(a.openedAt || a.usedAt || '');
      const db = String(b.openedAt || b.usedAt || '');
      return db.localeCompare(da);
    });

    const analytics = computeSupplyAnalytics(supply, usageRecords);

    return success({
      ...supply,
      stocks: stockBatches,
      usageHistory: usageRecords,
      openBottle: analytics.openBottle,
      isLowStock: analytics.isLowStock,
      analytics,
    });
  } catch (err) {
    console.error('Error fetching lab supply details:', err);
    return error(err, err.statusCode || 500);
  }
};
