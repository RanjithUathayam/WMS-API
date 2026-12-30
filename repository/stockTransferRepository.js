const { sequelize } = require('../config/database');
const { QueryTypes } = require('sequelize');

const SQL_UNIQUE_VIOLATION_NUMBERS = [2601, 2627];

function isUniqueViolation(error) {
    const original = error && error.original;
    return !!original && SQL_UNIQUE_VIOLATION_NUMBERS.includes(original.number);
}

function select(sql, replacements, transaction) {
    return sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
}

function update(sql, replacements, transaction) {
    return sequelize.query(sql, { replacements, transaction, type: QueryTypes.UPDATE });
}

/* ------------------------------------------------------------------------------------------------
 * SAP Business One source documents (read-only, cross-database [BBLive])
 * ---------------------------------------------------------------------------------------------- */

/**
 * The "ST request details query" of the process document, plus the From/To Warehouse condition the
 * screen needs and without cancelled documents: posted stock transfers with the request line behind them.
 */
async function getTransferDocumentLines({ fromWarehouse, toWarehouse, startDate, docEntry }, transaction) {
    return select(`
        SELECT
            T0.DocNum, T0.DocEntry, T0.DocDate, Q0.DocNum AS RequestNo, T1.LineNum,
            T1.BaseEntry, T1.BaseLine, T1.ItemCode, T1.Dscription AS ItemName,
            Q1.Quantity AS RequestedQty, T1.Quantity AS TransferredQty, Q1.OpenQty AS PendingQty,
            T1.unitMsr AS Unit, T1.FromWhsCod AS FromWarehouse, T1.WhsCode AS ToWarehouse
        FROM [BBLive].[dbo].OWTR T0 WITH (NOLOCK)
        INNER JOIN [BBLive].[dbo].WTR1 T1 WITH (NOLOCK) ON T0.DocEntry = T1.DocEntry
        INNER JOIN [BBLive].[dbo].WTQ1 Q1 WITH (NOLOCK) ON T1.BaseEntry = Q1.DocEntry
                       AND T1.BaseLine = Q1.LineNum
                       AND T1.BaseType = 1250000001
        LEFT JOIN [BBLive].[dbo].OWTQ Q0 WITH (NOLOCK) ON Q1.DocEntry = Q0.DocEntry
        WHERE T0.DocDate >= :startDate
          AND T0.CANCELED = 'N'
          AND T1.FromWhsCod = :fromWarehouse
          AND T1.WhsCode = :toWarehouse
          ${docEntry ? 'AND T0.DocEntry = :docEntry' : ''}
        ORDER BY T0.DocNum DESC, T1.LineNum
    `, { fromWarehouse, toWarehouse, startDate, docEntry: docEntry || null }, transaction);
}

/** Alternative source (ST_SOURCE=REQUEST): open ST requests themselves, whether or not anything was transferred yet. */
async function getRequestDocumentLines({ fromWarehouse, toWarehouse, startDate, docEntry }, transaction) {
    return select(`
        SELECT
            T0.DocNum, T0.DocEntry, T0.DocDate, T0.DocNum AS RequestNo, T1.LineNum,
            T1.DocEntry AS BaseEntry, T1.LineNum AS BaseLine, T1.ItemCode, T1.Dscription AS ItemName,
            T1.Quantity AS RequestedQty, T1.Quantity - T1.OpenQty AS TransferredQty, T1.OpenQty AS PendingQty,
            T1.unitMsr AS Unit, T1.FromWhsCod AS FromWarehouse, T1.WhsCode AS ToWarehouse
        FROM [BBLive].[dbo].OWTQ T0 WITH (NOLOCK)
        INNER JOIN [BBLive].[dbo].WTQ1 T1 WITH (NOLOCK) ON T0.DocEntry = T1.DocEntry
        WHERE T0.DocDate >= :startDate
          AND T0.CANCELED = 'N'
          AND T1.LineStatus = 'O'
          AND T1.FromWhsCod = :fromWarehouse
          AND T1.WhsCode = :toWarehouse
          ${docEntry ? 'AND T0.DocEntry = :docEntry' : ''}
        ORDER BY T0.DocNum DESC, T1.LineNum
    `, { fromWarehouse, toWarehouse, startDate, docEntry: docEntry || null }, transaction);
}

/* ------------------------------------------------------------------------------------------------
 * Transfer header / lines
 * ---------------------------------------------------------------------------------------------- */

const HEADER_COLUMNS = `
    t.TransferID, t.TransferNumber, t.Status, t.SourceType, t.SourceDocEntry, t.SourceDocNum, t.RequestNos,
    t.FromWarehouse, t.ToWarehouse, t.MismatchBlock, t.DispatchWarehouse, t.DCNumber, t.DCDate, t.DCCreatedBy,
    CONVERT(VARCHAR(10), t.DCDate, 23) AS DCDateText, t.SapTransferDocEntry, t.SapTransferDocNum,
    t.ProcessingToken, DATEDIFF(SECOND, t.ProcessingStartedAt, GETDATE()) AS ProcessingAgeSeconds, t.LastError,
    t.DispatchedBoxCount, t.DispatchedBy, t.DispatchedAt, t.ReceivedBoxCount, t.ReceivedBy, t.ReceivedAt,
    t.ClosedBy, t.ClosedAt, t.CreatedBy, t.CreatedAt`;

async function findBySource(sourceType, docEntries, transaction) {
    if (!docEntries.length) return [];
    return select(`
        SELECT ${HEADER_COLUMNS} FROM T_ST_TRANSFER t WHERE t.SourceType = :sourceType AND t.SourceDocEntry IN (:docEntries)
    `, { sourceType, docEntries }, transaction);
}

/** Transfers whose quantity mismatch is not approved yet: they block the next ST request of the same From Warehouse. */
async function getBlockingTransfers(fromWarehouse, transaction) {
    return select(`
        SELECT TransferID, TransferNumber, SourceDocNum, FromWarehouse, Status
        FROM T_ST_TRANSFER
        WHERE MismatchBlock = 1 AND FromWarehouse = :fromWarehouse
        ORDER BY TransferID
    `, { fromWarehouse }, transaction);
}

async function insertTransfer(transaction, t) {
    try {
        const rows = await select(`
            INSERT INTO T_ST_TRANSFER (Status, SourceType, SourceDocEntry, SourceDocNum, RequestNos, FromWarehouse, ToWarehouse, CreatedBy, CreatedAt)
            OUTPUT INSERTED.TransferID, INSERTED.TransferNumber
            VALUES ('SCANNING', :sourceType, :docEntry, :docNum, :requestNos, :fromWarehouse, :toWarehouse, :createdBy, GETDATE())
        `, t, transaction);
        return rows[0];
    } catch (error) {
        if (isUniqueViolation(error)) error.isDuplicate = true;
        throw error;
    }
}

async function insertLine(transaction, line) {
    await sequelize.query(`
        INSERT INTO T_ST_LINE (TransferID, RequestNo, SourceLineNum, ItemCode, ItemName, Unit, RequestedQty, TransferredQty, PendingQty)
        VALUES (:transferId, :requestNo, :lineNum, :itemCode, :itemName, :unit, :requestedQty, :transferredQty, :pendingQty)
    `, { replacements: line, transaction, type: QueryTypes.INSERT });
}

async function findById(transferId, transaction) {
    const rows = await select(`SELECT ${HEADER_COLUMNS} FROM T_ST_TRANSFER t WHERE t.TransferID = :transferId`, { transferId }, transaction);
    return rows[0] || null;
}

/** Header row locked for mutation. Always the FIRST lock of every write, so all changes to one transfer are serialized. */
async function lockById(transaction, transferId) {
    const rows = await select(`
        SELECT ${HEADER_COLUMNS} FROM T_ST_TRANSFER t WITH (UPDLOCK, ROWLOCK, HOLDLOCK) WHERE t.TransferID = :transferId
    `, { transferId }, transaction);
    return rows[0] || null;
}

async function listTransfers({ status, limit }) {
    const top = Math.min(Math.max(Math.trunc(Number(limit)) || 200, 1), 500);
    return select(`
        SELECT TOP (${top}) ${HEADER_COLUMNS},
               (SELECT ISNULL(SUM(l.RequestedQty), 0) FROM T_ST_LINE l WHERE l.TransferID = t.TransferID) AS RequestedQty,
               (SELECT ISNULL(SUM(s.Qty), 0) FROM T_ST_SCAN s WHERE s.TransferID = t.TransferID) AS ScannedQty,
               (SELECT COUNT(*) FROM T_ST_BOX b WHERE b.TransferID = t.TransferID) AS BoxCount,
               (SELECT COUNT(*) FROM T_ST_BOX b WHERE b.TransferID = t.TransferID AND b.ReceivedAt IS NOT NULL) AS ScannedReceiptCount
        FROM T_ST_TRANSFER t
        WHERE (:status IS NULL OR t.Status = :status)
        ORDER BY t.TransferID DESC
    `, { status: status || null });
}

async function getLines(transferId, transaction) {
    return select(`
        SELECT LineID, RequestNo, SourceLineNum, ItemCode, ItemName, Unit, RequestedQty, TransferredQty, PendingQty
        FROM T_ST_LINE WHERE TransferID = :transferId ORDER BY LineID
    `, { transferId }, transaction);
}

const HEADER_FIELDS = new Set([
    'Status', 'MismatchBlock', 'DispatchWarehouse', 'DCNumber', 'DCCreatedBy', 'SapTransferDocEntry', 'SapTransferDocNum',
    'ProcessingToken', 'LastError', 'DispatchedBoxCount', 'DispatchedBy', 'ReceivedBoxCount', 'ReceivedBy', 'ClosedBy'
]);
const HEADER_TIMESTAMPS = new Set(['DCDate', 'ProcessingStartedAt', 'DispatchedAt', 'ReceivedAt', 'ClosedAt']);

/** Updates whitelisted header columns. `stamps` are set to the database clock (GETDATE()). */
async function updateHeader(transaction, transferId, fields, stamps = []) {
    const names = Object.keys(fields);
    if (names.some(n => !HEADER_FIELDS.has(n)) || stamps.some(s => !HEADER_TIMESTAMPS.has(s))) {
        throw new Error('Unknown T_ST_TRANSFER column.');
    }
    const sets = [...names.map(n => `${n} = :${n}`), ...stamps.map(s => `${s} = GETDATE()`)];
    await update(`UPDATE T_ST_TRANSFER SET ${sets.join(', ')} WHERE TransferID = :transferId`, { ...fields, transferId }, transaction);
}

/** Drops the processing lease after a failed SAP call, only if this request still owns it. */
async function releaseLease(transferId, processingToken, lastError) {
    await update(`
        UPDATE T_ST_TRANSFER SET ProcessingToken = NULL, LastError = :lastError
        WHERE TransferID = :transferId AND ProcessingToken = :processingToken
    `, { transferId, processingToken, lastError: String(lastError || '').slice(0, 2000) });
}

/* ------------------------------------------------------------------------------------------------
 * Boxes and item scans
 * ---------------------------------------------------------------------------------------------- */

const BOX_COLUMNS = `BoxID, TransferID, BoxNumber, Status, OpenedBy, OpenedAt, CompletedBy, CompletedAt,
    ReceivedBy, ReceivedAt, PalletID, LocationCode, PutawayBy, PutawayAt`;

async function getBoxes(transferId, transaction) {
    return select(`SELECT ${BOX_COLUMNS} FROM T_ST_BOX WHERE TransferID = :transferId ORDER BY BoxID`, { transferId }, transaction);
}

async function findBoxByNumber(boxNumber, transaction) {
    const rows = await select(`
        SELECT b.BoxID, b.TransferID, b.BoxNumber, b.Status, t.TransferNumber
        FROM T_ST_BOX b INNER JOIN T_ST_TRANSFER t ON t.TransferID = b.TransferID
        WHERE b.BoxNumber = :boxNumber
    `, { boxNumber }, transaction);
    return rows[0] || null;
}

async function insertBox(transaction, { transferId, boxNumber, user }) {
    try {
        await sequelize.query(`
            INSERT INTO T_ST_BOX (TransferID, BoxNumber, Status, OpenedBy, OpenedAt) VALUES (:transferId, :boxNumber, 'OPEN', :user, GETDATE())
        `, { replacements: { transferId, boxNumber, user }, transaction, type: QueryTypes.INSERT });
    } catch (error) {
        if (isUniqueViolation(error)) error.isDuplicate = true;
        throw error;
    }
}

async function completeBox(transaction, boxId, user) {
    await update(`
        UPDATE T_ST_BOX SET Status = 'COMPLETED', CompletedBy = :user, CompletedAt = GETDATE() WHERE BoxID = :boxId
    `, { boxId, user }, transaction);
}

/** Removes a box and its item scans, so a recount / re-pick can scan them again. */
async function deleteBox(transaction, boxId) {
    await sequelize.query(`
        DELETE FROM T_ST_SCAN WHERE BoxID = :boxId;
        DELETE FROM T_ST_BOX WHERE BoxID = :boxId;
    `, { replacements: { boxId }, transaction, type: QueryTypes.DELETE });
}

async function markBoxReceived(transaction, boxId, user) {
    await update(`UPDATE T_ST_BOX SET ReceivedBy = :user, ReceivedAt = GETDATE() WHERE BoxID = :boxId`, { boxId, user }, transaction);
}

async function markBoxesPutAway(transaction, boxIds, { palletId, locationCode, user }) {
    await update(`
        UPDATE T_ST_BOX SET PalletID = :palletId, LocationCode = :locationCode, PutawayBy = :user, PutawayAt = GETDATE()
        WHERE BoxID IN (:boxIds)
    `, { boxIds, palletId, locationCode, user }, transaction);
}

/**
 * Received boxes are ordinary pre-binned boxes, so the existing HHT Pallet Mapping + Location Mapping
 * screens can put them away too. Copies such a putaway onto the transfer's boxes.
 */
async function syncPutawayFromMappings(transaction, transferId) {
    await update(`
        UPDATE b SET PalletID = lm.PalletID, LocationCode = lm.LocationCode, PutawayBy = lm.MappedBy, PutawayAt = lm.MappedAt
        FROM T_ST_BOX b
        INNER JOIN T_PALLET_MAPPING_BOX pmb ON pmb.BoxNumber = b.BoxNumber
        INNER JOIN T_LOCATION_MAPPING lm ON lm.PalletMappingID = pmb.PalletMappingID AND lm.Status = 'ACTIVE'
        WHERE b.TransferID = :transferId AND b.PutawayAt IS NULL
    `, { transferId }, transaction);
}

/** The transfer (other than a CLOSED one) that already holds this physical unit, or null. */
async function findUnitScan({ itemCode, grnNo, uniqueNumber }, transaction) {
    const rows = await select(`
        SELECT TOP 1 s.TransferID, t.TransferNumber, b.BoxNumber
        FROM T_ST_SCAN s
        INNER JOIN T_ST_TRANSFER t ON t.TransferID = s.TransferID
        INNER JOIN T_ST_BOX b ON b.BoxID = s.BoxID
        WHERE s.ItemCode = :itemCode AND s.GRNNo = :grnNo AND s.UniqueNumber = :uniqueNumber AND t.Status <> 'CLOSED'
    `, { itemCode, grnNo, uniqueNumber }, transaction);
    return rows[0] || null;
}

async function insertScan(transaction, scan) {
    try {
        await sequelize.query(`
            INSERT INTO T_ST_SCAN (TransferID, BoxID, ItemCode, Type, GRNNo, ItemGroup, UniqueNumber, Qty, ScannedBy, ScannedAt)
            VALUES (:transferId, :boxId, :itemCode, :type, :grnNo, :itemGroup, :uniqueNumber, :qty, :user, GETDATE())
        `, { replacements: scan, transaction, type: QueryTypes.INSERT });
    } catch (error) {
        if (isUniqueViolation(error)) error.isDuplicate = true;
        throw error;
    }
}

/** Contents of every box of a transfer, one row per (box, item). */
async function getBoxItems(transferId, transaction) {
    return select(`
        SELECT BoxID, ItemCode, MAX(ItemGroup) AS ItemGroup, SUM(Qty) AS Qty, COUNT(*) AS ScanCount
        FROM T_ST_SCAN WHERE TransferID = :transferId
        GROUP BY BoxID, ItemCode ORDER BY BoxID, ItemCode
    `, { transferId }, transaction);
}

/* ------------------------------------------------------------------------------------------------
 * Mismatch approvals and log
 * ---------------------------------------------------------------------------------------------- */

async function insertApproval(transaction, { transferId, reasonCode, remarks, varianceJson, user }) {
    await sequelize.query(`
        INSERT INTO T_ST_APPROVAL (TransferID, ReasonCode, Remarks, VarianceJson, Status, RequestedBy, RequestedAt)
        VALUES (:transferId, :reasonCode, :remarks, :varianceJson, 'PENDING', :user, GETDATE())
    `, { replacements: { transferId, reasonCode, remarks, varianceJson, user }, transaction, type: QueryTypes.INSERT });
}

async function decideApproval(transaction, { transferId, status, remarks, user }) {
    await update(`
        UPDATE T_ST_APPROVAL SET Status = :status, DecisionRemarks = :remarks, DecidedBy = :user, DecidedAt = GETDATE()
        WHERE TransferID = :transferId AND Status = 'PENDING'
    `, { transferId, status, remarks: remarks || null, user }, transaction);
}

async function getApprovals(transferId) {
    return select(`
        SELECT ApprovalID, ReasonCode, Remarks, Status, RequestedBy, RequestedAt, DecidedBy, DecidedAt, DecisionRemarks
        FROM T_ST_APPROVAL WHERE TransferID = :transferId ORDER BY ApprovalID DESC
    `, { transferId });
}

async function insertLog(transaction, { transferId, action, message, user }) {
    await sequelize.query(`
        INSERT INTO T_ST_LOG (TransferID, Action, Message, CreatedBy, CreatedAt) VALUES (:transferId, :action, :message, :user, GETDATE())
    `, { replacements: { transferId, action, message: String(message || '').slice(0, 2000), user }, transaction, type: QueryTypes.INSERT });
}

async function getLog(transferId) {
    return select(`
        SELECT Action, Message, CreatedBy, CreatedAt FROM T_ST_LOG WHERE TransferID = :transferId ORDER BY LogID DESC
    `, { transferId });
}

module.exports = {
    getTransferDocumentLines, getRequestDocumentLines,
    findBySource, getBlockingTransfers, insertTransfer, insertLine, findById, lockById, listTransfers, getLines,
    updateHeader, releaseLease,
    getBoxes, findBoxByNumber, insertBox, completeBox, deleteBox, markBoxReceived, markBoxesPutAway, syncPutawayFromMappings,
    findUnitScan, insertScan, getBoxItems,
    insertApproval, decideApproval, getApprovals, insertLog, getLog
};
