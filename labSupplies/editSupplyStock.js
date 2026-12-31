const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const { getTables, getActor, canManageStock, getActiveOpenBottle } = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    if (!canManageStock(event)) {
      return error({ message: 'Only admin or doctors can edit lab supply stock' }, 403);
    }

    const supplyId = event.pathParameters?.supplyId;
    const stockId = event.pathParameters?.stockId;
    if (!supplyId || !stockId) {
      return error({ message: 'supplyId and stockId are required' }, 400);
    }

    const body = JSON.parse(event.body || '{}');
    const { supplies, stocks, vendors } = getTables();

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
        { message: 'This stock batch is linked to the currently open bottle. Finish the open bottle before editing it.' },
        409
      );
    }

    const consumed = Math.max(0, Number(stock.totalQuantity || 0) - Number(stock.balanceQuantity || 0));
    const totalQuantity = body.totalQuantity !== undefined
      ? Math.floor(Number(body.totalQuantity) || 0)
      : Number(stock.totalQuantity || 0);
    if (totalQuantity < consumed || totalQuantity <= 0) {
      return error(
        { message: `Total quantity cannot be less than the ${consumed} already used from this batch` },
        400
      );
    }
    const balanceQuantity = totalQuantity - consumed;

    let vendorName = body.vendorName !== undefined
      ? String(body.vendorName).trim()
      : String(stock.vendorName || '');
    const vendorId = body.vendorId !== undefined
      ? String(body.vendorId || '').trim()
      : String(stock.vendorId || '');
    if (vendorId) {
      const vendorRes = await dynamodb.get({ TableName: vendors, Key: { vendorId } }).promise();
      if (!vendorRes?.Item || vendorRes.Item.isActive === false) {
        return error({ message: 'Vendor not found or inactive' }, 400);
      }
      vendorName = vendorRes.Item.vendorName || vendorName;
    }

    const purchaseDate = body.purchaseDate !== undefined
      ? formatDate(body.purchaseDate).split('T')[0]
      : String(stock.purchaseDate || '');
    if (!purchaseDate) {
      return error({ message: 'purchaseDate is required' }, 400);
    }
    const expiryDate = body.expiryDate !== undefined
      ? (body.expiryDate ? formatDate(body.expiryDate).split('T')[0] : '')
      : String(stock.expiryDate || '');

    const totalRateOriginal = body.totalRate !== undefined
      ? Math.max(0, Number(body.totalRate) || 0)
      : Number(stock.totalRateOriginal || 0);
    const gstPercent = body.gstPercent !== undefined
      ? Math.max(0, Number(body.gstPercent) || 0)
      : Number(stock.gstPercent || 0);
    const totalRateWithGst = Number((totalRateOriginal + (totalRateOriginal * gstPercent) / 100).toFixed(2));
    const ratePerUnit = Number((totalRateWithGst / totalQuantity).toFixed(2));
    const now = formatDate(new Date().toISOString());

    const updated = await dynamodb.update({
      TableName: stocks,
      Key: { stockId },
      UpdateExpression: `SET vendorId = :vendorId, vendorName = :vendorName, tradeName = :tradeName,
        batchNumber = :batchNumber, purchaseDate = :purchaseDate, expiryDate = :expiryDate,
        totalQuantity = :totalQuantity, balanceQuantity = :balanceQuantity,
        totalRateOriginal = :totalRateOriginal, gstPercent = :gstPercent,
        totalRate = :totalRate, ratePerUnit = :ratePerUnit,
        notes = :notes, lastUpdatedDate = :now, updatedBy = :actor`,
      ExpressionAttributeValues: {
        ':vendorId': vendorId || null,
        ':vendorName': vendorName,
        ':tradeName': body.tradeName !== undefined ? String(body.tradeName || '').trim() : String(stock.tradeName || ''),
        ':batchNumber': body.batchNumber !== undefined ? String(body.batchNumber || '').trim() : String(stock.batchNumber || ''),
        ':purchaseDate': purchaseDate,
        ':expiryDate': expiryDate,
        ':totalQuantity': totalQuantity,
        ':balanceQuantity': balanceQuantity,
        ':totalRateOriginal': totalRateOriginal,
        ':gstPercent': gstPercent,
        ':totalRate': totalRateWithGst,
        ':ratePerUnit': ratePerUnit,
        ':notes': body.notes !== undefined ? String(body.notes || '').trim() : String(stock.notes || ''),
        ':now': now,
        ':actor': getActor(event),
      },
      ReturnValues: 'ALL_NEW',
    }).promise();

    const balanceDelta = balanceQuantity - Number(stock.balanceQuantity || 0);
    if (balanceDelta !== 0) {
      const values = {
        ':zero': 0,
        ':delta': balanceDelta,
        ':now': now,
      };
      await dynamodb.update({
        TableName: supplies,
        Key: { supplyId },
        UpdateExpression: 'SET balanceQuantity = if_not_exists(balanceQuantity, :zero) + :delta, lastUpdatedDateTime = :now',
        ConditionExpression: balanceDelta < 0 ? 'balanceQuantity >= :required' : undefined,
        ExpressionAttributeValues: balanceDelta < 0
          ? { ...values, ':required': Math.abs(balanceDelta) }
          : values,
      }).promise();
    }

    return success(updated.Attributes, 200);
  } catch (err) {
    console.error('Error editing lab supply stock:', err);
    return error(err, err.statusCode || 500);
  }
};
