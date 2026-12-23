const { dynamodb, updateItem, getStockTableName } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { validateStock } = require('../utils/validations');
const { formatDate } = require('../utils');

const TABLE_MEDICINE = process.env.MEDICINE_TABLE;

// Fields that can be edited on a stock batch. Kept in one place so the
// update expression stays in sync with the fields created by addStock.
const EDITABLE_STOCK_FIELDS = [
  'totalStrips', 'countPerStrip', 'mrpPerStrip',
  'totalBox', 'bottlePerBox', 'mrpPerBottle', 'ratePerBottle',
  'dropsPerBox', 'mrpPerDrops', 'ratePerDrop',
  'respulesSheetPerBox', 'respulesItemPerSheet', 'mrpPerRespule', 'ratePerRespule',
  'totalInjectionsSheet', 'injectionsPerSheet', 'mrpPerInjections', 'ratePerInjection',
  'tubePerBox', 'mrpPerTube', 'ratePerOintment',
  'totalSurgicalBox', 'piecesPerBox', 'mrpPerPiece', 'ratePerPiece',
  'totalFluidBox', 'fluidsPerBox', 'mrpPerFluid', 'ratePerFluid',
];

module.exports.handler = async (event) => {
  try {
    const stockId = event.pathParameters.stockId;
    const body = JSON.parse(event.body);
    
    if (!stockId) {
      throw new Error('Stock ID is required');
    }
    
    if (!body.medicineType) {
      throw new Error('medicineType is required');
    }
    
    const medicineType = body.medicineType.toLowerCase();
    const actualMedicineType = medicineType;
    
    const stockTableName = getStockTableName(actualMedicineType);
    
    // Get existing stock to calculate quantity difference
    const existingStock = await dynamodb.get({
      TableName: stockTableName,
      Key: { stockId }
    }).promise();
    
    if (!existingStock.Item) {
      throw new Error('Stock not found');
    }
    
    // Build dynamic update expression only for provided fields
    const updates = [];
    const values = {};
    const expNames = {};
    
    if (body.tradeName !== undefined) {
      updates.push('#tn = :tradeName');
      values[':tradeName'] = body.tradeName;
      expNames['#tn'] = 'tradeName';
    }
    if (body.vendorName !== undefined) {
      updates.push('vendorName = :vendorName');
      values[':vendorName'] = body.vendorName;
    }
    if (body.vendorId !== undefined) {
      updates.push('vendorId = :vendorId');
      values[':vendorId'] = body.vendorId;
    }
    if (body.expiryDate !== undefined) {
      updates.push('expiryDate = :expiryDate');
      values[':expiryDate'] = formatDate(body.expiryDate);
    }
    if (body.purchaseDate !== undefined) {
      updates.push('purchaseDate = :purchaseDate');
      values[':purchaseDate'] = formatDate(body.purchaseDate).split('T')[0];
    }
    if (body.rate !== undefined) {
      updates.push('rate = :rate');
      values[':rate'] = body.rate;
    }
    if (body.totalQuantity !== undefined) {
      updates.push('totalQuantity = :totalQuantity');
      values[':totalQuantity'] = body.totalQuantity;
    }
    if (body.totalRate !== undefined) {
      updates.push('totalRate = :totalRate');
      values[':totalRate'] = body.totalRate;
    }
    if (body.gstPercent !== undefined) {
      updates.push('gstPercent = :gstPercent');
      values[':gstPercent'] = body.gstPercent;
    }
    if (body.balanceQuantity !== undefined) {
      updates.push('balanceQuantity = :balanceQuantity');
      values[':balanceQuantity'] = body.balanceQuantity;
    }
    if (body.mrpPerItem !== undefined) {
      updates.push('mrpPerItem = :mrpPerItem');
      values[':mrpPerItem'] = body.mrpPerItem;
    }
    if (body.ratePerItem !== undefined) {
      updates.push('ratePerItem = :ratePerItem');
      values[':ratePerItem'] = body.ratePerItem;
    }
    
    // Type-specific fields (MRP/rate per unit for each medicine type)
    EDITABLE_STOCK_FIELDS.forEach((field) => {
      if (body[field] !== undefined) {
        const valueKey = `:${field}`;
        updates.push(`${field} = ${valueKey}`);
        values[valueKey] = body[field];
      }
    });
    
    // Always update lastUpdatedDate
    updates.push('lastUpdatedDate = :updated');
    values[':updated'] = formatDate(new Date().toISOString());
    
    if (updates.length === 1) {
      throw new Error('No fields to update');
    }
    
    // Update stock
    const updatedStock = await dynamodb.update({
      TableName: stockTableName,
      Key: { stockId },
      UpdateExpression: 'SET ' + updates.join(', '),
      ExpressionAttributeValues: values,
      ExpressionAttributeNames: Object.keys(expNames).length > 0 ? expNames : undefined,
      ReturnValues: 'ALL_NEW'
    }).promise();
    
    // Keep the medicine-level balance in sync when a stock batch balance changes.
    // Medicine balance represents the sum of balanceQuantity across stock batches
    // (see addStock.js and invoiceUtils.js), so use the balance delta, not totalQuantity.
    if (body.balanceQuantity !== undefined && body.medicineId) {
      const previousStockBalance = Number(existingStock.Item.balanceQuantity || 0);
      const newStockBalance = Number(body.balanceQuantity);
      const balanceDiff = newStockBalance - previousStockBalance;

      if (balanceDiff !== 0 && TABLE_MEDICINE) {
        const medicine = await dynamodb.get({
          TableName: TABLE_MEDICINE,
          Key: { medicineId: body.medicineId }
        }).promise();

        if (medicine.Item) {
          const newMedicineBalance = Math.max(0, Number(medicine.Item.balanceQuantity || 0) + balanceDiff);
          await dynamodb.update({
            TableName: TABLE_MEDICINE,
            Key: { medicineId: body.medicineId },
            UpdateExpression: 'SET balanceQuantity = :balance, lastUpdatedDateTime = :updated',
            ExpressionAttributeValues: {
              ':balance': newMedicineBalance,
              ':updated': formatDate(new Date().toISOString())
            }
          }).promise();
        }
      }
    }
    
    return success(updatedStock.Attributes);
  } catch (err) {
    return error(err);
  }
};
