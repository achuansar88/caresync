// Lambda to confirm a patient procedure, set status=1, set confirmationDateTime, update stocks
const AWS = require('aws-sdk');
const docClient = new AWS.DynamoDB.DocumentClient();
const TABLE = process.env.PATIENT_PROCEDURE_TABLE;
const PROCEDURES_TABLE = process.env.PROCEDURES_TABLE || `${process.env.stage || 'dev'}ProceduresTable`;
const { getStockTableName } = require('../utils/db');
const { addItemsToInvoice } = require('../invoices/billingHelper');
const { formatDate } = require('../utils');

exports.handler = async (event) => {
  try {
    
    const patientProcedureId = event.pathParameters && event.pathParameters.patientProcedureId;

    // Fetch current item
    const { Item } = await docClient.get({ TableName: TABLE, Key: { patientProcedureId } }).promise();
    if (!Item) return { statusCode: 404, body: JSON.stringify({ message: 'Not found' }) };
    if (Item.status === 1) return { statusCode: 400, body: JSON.stringify({ message: 'Already confirmed' }) };
    const { procedure, requirements, patientId, procedureId } = Item;
    const procedures = (await docClient.get({ TableName: PROCEDURES_TABLE, Key: { procedureId } }).promise())?.Item || null;

    const PATIENTS_TABLE = process.env.PATIENTS_TABLE || `${process.env.stage || 'dev'}PatientsTable`;
    let patientObject = null;
    if (patientId) {
      const patientResult = await docClient.get({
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
    }

    // Update status and confirmationDateTime
    const confirmationDateTime = formatDate(new Date().toISOString());
    const confirmedBy = event?.requestContext?.authorizer?.lambda?.username || event?.requestContext?.authorizer?.username || 'system';
    await docClient.update({
      TableName: TABLE,
      Key: { patientProcedureId },
      UpdateExpression: 'SET #s = :s, #c = :c',
      ExpressionAttributeNames: { '#s': 'status', '#c': 'confirmationDateTime' },
      ExpressionAttributeValues: { ':s': 1, ':c': confirmationDateTime },
    }).promise();

    let totalAmount = 0;
    // If a procedure record was fetched, use its fixed rate and prevent later updates from requirements
    const useProcedureRate = !!procedures;
    if (useProcedureRate) {
      totalAmount = Number(procedures.rate || 0);
    }
    // const procedureDetails = [];
    const stockUpdates = [];
    const stockWarnings = [];
    // Process requirements if provided
    if (requirements && Array.isArray(requirements)) {
      for (const med of requirements) {
        const { medicineId, medicineType, quantity } = med;
        if (!medicineId || !medicineType || !quantity) continue;

        const stockTable = getStockTableName(medicineType);
        
        // Find available stocks with balanceQuantity > 0, ordered by expiryDate (oldest first)
        const stockQuery = {
          TableName: stockTable,
          IndexName: 'medicineId-index',
          KeyConditionExpression: 'medicineId = :medicineId',
          FilterExpression: 'balanceQuantity > :zero',
          ExpressionAttributeValues: {
            ':medicineId': medicineId,
            ':zero': 0
          },
          ScanIndexForward: true // Ascending order (oldest expiry first)
        };

        const stockResult = await docClient.query(stockQuery).promise();
        const availableStocks = stockResult.Items || [];

        if (availableStocks.length === 0) {
          stockWarnings.push({ medicineId, medicineType, quantity, reason: 'No stock available' });
          
          continue;
        }

        let remainingQuantity = quantity;
        const stocksToUse = [];
        let totalMRP = 0;

        // Find stocks to fulfill the requirement
        for (const stock of availableStocks) {
          if (remainingQuantity <= 0) break;

          const availableQty = Math.min(stock.balanceQuantity, remainingQuantity);
          stocksToUse.push({
            stockId: stock.stockId,
            quantityUsed: availableQty,
            mrpPerUnit: stock.mrpPerItem || stock.mrpPerBottle || stock.mrpPerDrop || stock.mrpPerRespule || stock.mrpPerInjections || stock.mrpPerTube || stock.mrpPerPiece || stock.mrpPerFluid || 0
          });

          totalMRP += availableQty * (stock.mrpPerItem || stock.mrpPerBottle || stock.mrpPerDrop || stock.mrpPerRespule || stock.mrpPerInjections || stock.mrpPerTube || stock.mrpPerPiece || stock.mrpPerFluid || 0);
          remainingQuantity -= availableQty;
        }

        if (remainingQuantity > 0) {
          stockWarnings.push({ medicineId, medicineType, quantity, available: quantity - remainingQuantity, reason: 'Insufficient stock' });
        }

        // Update stocks and medicine balance only for available quantity
        for (const stockUsage of stocksToUse) {
          await docClient.update({
            TableName: stockTable,
            Key: { stockId: stockUsage.stockId },
            UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q',
            ExpressionAttributeValues: { ':q': stockUsage.quantityUsed },
            ConditionExpression: 'balanceQuantity >= :q'
          }).promise();

          stockUpdates.push({
            stockId: stockUsage.stockId,
            quantityUsed: stockUsage.quantityUsed,
            medicineId,
            medicineType
          });
        }

        // Update medicine balance quantity only for available quantity
        const totalDeducted = quantity - remainingQuantity;
        if (totalDeducted > 0) {
          await docClient.update({
            TableName: process.env.MEDICINE_TABLE,
            Key: { medicineId },
            UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q, lastUpdatedDateTime = :now',
            ExpressionAttributeValues: {
              ':q': totalDeducted,
              ':now': formatDate(new Date().toISOString())
            }
          }).promise();
        }

        // procedureDetails.push({
        //   procedureId: procedure.procedureId,
        //   procedureName: procedure.procedureName,
        //   medicineId,
        //   medicineType,
        //   quantity,
        //   totalMRP: totalMRP
        // });

        if (!useProcedureRate) {
          totalAmount += totalMRP;
        }
      }
    }

    // Handle invoice creation/update using the shared same-day billing rule
    let invoiceId = null;
    if (!patientId) {
      console.log('Warning: No patientId found, skipping invoice creation');
    } else {
      const now = formatDate(new Date().toISOString());

      const buildInvoiceProcedures = (totalAmount, proceduresRecord, patientProcedure) => {
        if (proceduresRecord) {
          return [{
            procedureId: proceduresRecord.procedureId,
            procedureName: proceduresRecord.procedures,
            quantity: 1,
            amount: Number(proceduresRecord.rate || totalAmount)
          }];
        }

        const procName = typeof patientProcedure === 'string'
          ? patientProcedure
          : (patientProcedure || 'Unknown');

        return [{
          procedureId: (patientProcedure && patientProcedure.procedureId) || '0',
          procedureName: procName,
          quantity: 1,
          amount: Number(totalAmount)
        }];
      };

      const invoice = await addItemsToInvoice({
        patientId,
        patient: patientObject,
        sections: {
          procedures: buildInvoiceProcedures(totalAmount, procedures, procedure),
        },
        now,
      });

      invoiceId = invoice.invoiceId;
      console.log('Procedure billed to invoice:', invoice.invoiceId, 'total:', invoice.totalAmount);
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: 'Confirmed',
        confirmationDateTime,
        confirmedBy,
        totalAmount,
        invoiceId,
        stockUpdates,
        stockWarnings: stockWarnings.length > 0 ? stockWarnings : undefined
      })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ message: err.message }) };
  }
};
