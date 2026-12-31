const { dynamodb, putItem } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { generateId } = require('../utils/validations');
const { formatDate } = require('../utils');
const { getTables, getActor } = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) {
      return error({ message: 'supplyId is required' }, 400);
    }

    const body = JSON.parse(event.body || '{}');
    const { supplies, stocks, vendors } = getTables();

    const supplyRes = await dynamodb.get({
      TableName: supplies,
      Key: { supplyId },
    }).promise();
    const supply = supplyRes?.Item;
    if (!supply || supply.isDelete) {
      return error({ message: 'Lab supply not found' }, 404);
    }

    const totalQuantity = Math.floor(Number(body.totalQuantity) || 0);
    if (totalQuantity <= 0) {
      return error({ message: 'totalQuantity must be greater than 0' }, 400);
    }
    if (!body.purchaseDate) {
      return error({ message: 'purchaseDate is required' }, 400);
    }

    let vendorName = String(body.vendorName || '').trim();
    const vendorId = String(body.vendorId || '').trim();
    if (vendorId) {
      const vendorRes = await dynamodb.get({
        TableName: vendors,
        Key: { vendorId },
      }).promise();
      if (!vendorRes?.Item || vendorRes.Item.isActive === false) {
        return error({ message: 'Vendor not found or inactive' }, 400);
      }
      vendorName = vendorRes.Item.vendorName || vendorName;
    }

    const totalRateOriginal = Math.max(0, Number(body.totalRate) || 0);
    const gstPercent = Math.max(0, Number(body.gstPercent) || 0);
    const totalRateWithGst = Number((totalRateOriginal + (totalRateOriginal * gstPercent) / 100).toFixed(2));
    const ratePerUnit = totalQuantity > 0
      ? Number((totalRateWithGst / totalQuantity).toFixed(2))
      : 0;

    const now = formatDate(new Date().toISOString());
    const stockItem = {
      stockId: generateId(),
      supplyId,
      vendorId: vendorId || null,
      vendorName,
      tradeName: String(body.tradeName || supply.supplyName).trim(),
      batchNumber: String(body.batchNumber || '').trim(),
      purchaseDate: formatDate(body.purchaseDate).split('T')[0],
      expiryDate: body.expiryDate ? formatDate(body.expiryDate).split('T')[0] : '',
      totalQuantity,
      balanceQuantity: totalQuantity,
      totalRateOriginal,
      gstPercent,
      totalRate: totalRateWithGst,
      ratePerUnit,
      notes: String(body.notes || '').trim(),
      createdBy: getActor(event),
      createdDate: now,
      lastUpdatedDate: now,
    };

    await putItem(stocks, stockItem);

    await dynamodb.update({
      TableName: supplies,
      Key: { supplyId },
      UpdateExpression: 'SET balanceQuantity = if_not_exists(balanceQuantity, :zero) + :q, lastUpdatedDateTime = :now',
      ExpressionAttributeValues: {
        ':zero': 0,
        ':q': totalQuantity,
        ':now': now,
      },
    }).promise();

    return success(stockItem, 201);
  } catch (err) {
    console.error('Error adding lab supply stock:', err);
    return error(err, err.statusCode || 500);
  }
};
