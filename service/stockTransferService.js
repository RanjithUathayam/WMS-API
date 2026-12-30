const crypto = require('crypto');
const { sequelize } = require('../config/database');
const repository = require('../repository/stockTransferRepository');
const locationRepository = require('../repository/locationRepository');
const preBinningRepository = require('../repository/preBinningRepository');
const palletMappingRepository = require('../repository/palletMappingRepository');
const { parseItemQr, PreBinningError } = require('./preBinningService');
const { mapPalletInTransaction, LocationMappingError } = require('./locationMappingService');
const sapStockTransferService = require('./sapStockTransferService');
const { PickingError: StockTransferError, isBlank, readString, readId, toQty, subtractQty, sumQty } = require('./pickingCommon');

/**
 * Stock Transfer: SAP ST document -> box-wise scanning at the ASRS -> quantity check (manager approval on a
 * mismatch) -> DC + SAP Stock Transfer to the Dispatch Warehouse -> dispatch -> box receipt (= pre-binning) -> putaway.
 * Status lifecycle: see sql/StockTransfer_Schema.sql.
 */

/**
 * Open points of the process document, answered here and overridable per deployment:
 *  ST_SOURCE       TRANSFER (default) = posted stock transfers, i.e. the document's own "ST request details query";
 *                  REQUEST = open ST requests (OWTQ), including those with no transfer posted yet.
 *  ST_COMPARE_QTY  REQUESTED (default) | PENDING — what Scanned Qty must equal.
 *  ST_START_DATE   oldest document date listed (YYYYMMDD).
 */
const SOURCE = (process.env.ST_SOURCE || 'TRANSFER').trim().toUpperCase() === 'REQUEST' ? 'REQUEST' : 'TRANSFER';
const COMPARE_QTY = (process.env.ST_COMPARE_QTY || 'REQUESTED').trim().toUpperCase() === 'PENDING' ? 'PENDING' : 'REQUESTED';
const START_DATE = (process.env.ST_START_DATE || '20261201').trim();

/** Must exceed the SAP timeout: a crashed "generate" call frees the transfer for a retry after this long. */
const PROCESSING_LEASE_SECONDS = 300;
const MAX_CODE_LENGTH = 100;

const REASONS = [
    { code: 'SHORT_STOCK', label: 'Short stock' },
    { code: 'DAMAGED_ITEM', label: 'Damaged item' },
    { code: 'LABEL_UNREADABLE', label: 'Label unreadable' },
    { code: 'SYSTEM_STOCK_ERROR', label: 'System stock error' },
    { code: 'OTHER', label: 'Other' }
];

const fail = (code, message, data) => { throw new StockTransferError(code, message, data); };
const userName = user => (user && user.UserName) || 'SYSTEM';
const keyOf = code => readString(code).toUpperCase();

function readCode(value, label) {
    const code = readString(value);
    if (!code) fail('MISSING_FIELDS', `${label} is required.`);
    if (code.length > MAX_CODE_LENGTH) fail('INVALID_CODE', `${label} is too long (max ${MAX_CODE_LENGTH} characters).`);
    return code;
}

/** Runs a mutation with the transfer locked and in one of the allowed statuses. */
async function withTransfer(transferId, statuses, fn) {
    const id = readId(transferId);
    if (!id) fail('MISSING_FIELDS', 'A valid transferId is required.');
    return sequelize.transaction(async (transaction) => {
        const transfer = await repository.lockById(transaction, id);
        if (!transfer) fail('TRANSFER_NOT_FOUND', `Stock Transfer ${id} was not found.`);
        if (!statuses.includes(transfer.Status)) {
            fail('INVALID_STATUS', `Stock Transfer ${transfer.TransferNumber} is ${transfer.Status}; this step is not allowed now.`);
        }
        return fn(transaction, transfer);
    });
}

/* ================================================================================================
 * Phase 2 — select the ST document
 * ============================================================================================== */

async function getWarehousesAsync() {
    return locationRepository.getWarehouses();
}

function loadSourceLines(filter, transaction) {
    return SOURCE === 'REQUEST'
        ? repository.getRequestDocumentLines(filter, transaction)
        : repository.getTransferDocumentLines(filter, transaction);
}

/**
 * One line per ST request line. A stock transfer can split one request line over several of its own lines
 * (e.g. per batch); the request quantity must then count once, while the transferred quantities add up.
 */
function mergeSourceLines(rows) {
    const lines = new Map();
    for (const r of rows) {
        const key = `${r.BaseEntry}|${r.BaseLine}`;
        const existing = lines.get(key);
        if (existing) {
            existing.transferredQty = sumQty([existing.transferredQty, r.TransferredQty]);
            continue;
        }
        const pendingQty = toQty(r.PendingQty);
        lines.set(key, {
            lineNum: r.LineNum, requestNo: r.RequestNo || null, itemCode: r.ItemCode, itemName: r.ItemName || null, unit: r.Unit || null,
            requestedQty: COMPARE_QTY === 'PENDING' ? pendingQty : toQty(r.RequestedQty),
            transferredQty: toQty(r.TransferredQty),
            pendingQty
        });
    }
    return [...lines.values()].filter(l => l.requestedQty > 0);
}

async function getDocumentsAsync(query = {}) {
    const fromWarehouse = readCode(query.fromWarehouse, 'From Warehouse');
    const toWarehouse = readCode(query.toWarehouse, 'To Warehouse');
    const rows = await loadSourceLines({ fromWarehouse, toWarehouse, startDate: START_DATE });

    const byDoc = new Map();
    for (const r of rows) {
        if (!byDoc.has(r.DocEntry)) byDoc.set(r.DocEntry, []);
        byDoc.get(r.DocEntry).push(r);
    }
    const started = new Map();
    const docEntries = [...byDoc.keys()];
    for (let i = 0; i < docEntries.length; i += 1000) { // SQL Server allows ~2100 parameters per statement
        for (const t of await repository.findBySource(SOURCE, docEntries.slice(i, i + 1000))) started.set(Number(t.SourceDocEntry), t);
    }

    const documents = [...byDoc.values()].map(docRows => {
        const lines = mergeSourceLines(docRows);
        const existing = started.get(Number(docRows[0].DocEntry));
        return {
            docEntry: docRows[0].DocEntry,
            docNum: docRows[0].DocNum,
            docDate: docRows[0].DocDate,
            requestNos: [...new Set(lines.map(l => l.requestNo).filter(Boolean))],
            totalRequestedQty: sumQty(lines.map(l => l.requestedQty)),
            transferId: existing ? existing.TransferID : null,
            transferNumber: existing ? existing.TransferNumber : null,
            transferStatus: existing ? existing.Status : null,
            lines
        };
    }).filter(d => d.lines.length > 0);

    const blocking = await repository.getBlockingTransfers(fromWarehouse);
    return { source: SOURCE, fromWarehouse, toWarehouse, documents, blockedBy: blocking.map(toBlockingDto) };
}

function toBlockingDto(b) {
    return { transferId: b.TransferID, transferNumber: b.TransferNumber, docNum: b.SourceDocNum, status: b.Status };
}

/** Selects a document for scanning. Selecting one that was already started resumes it. */
async function startTransferAsync(body = {}, user) {
    const docEntry = readId(body.docEntry);
    if (!docEntry) fail('MISSING_FIELDS', 'A valid docEntry is required.');
    const fromWarehouse = readCode(body.fromWarehouse, 'From Warehouse');
    const toWarehouse = readCode(body.toWarehouse, 'To Warehouse');
    const createdBy = userName(user);
    const resume = t => ({ transferId: t.TransferID, transferNumber: t.TransferNumber, resumed: true });

    const [existing] = await repository.findBySource(SOURCE, [docEntry]);
    if (existing) return resume(existing);

    try {
        return await sequelize.transaction(async (transaction) => {
            const blocking = await repository.getBlockingTransfers(fromWarehouse, transaction);
            if (blocking.length > 0) {
                fail('ST_BLOCKED', `The next ST request is blocked: ${blocking.map(b => b.TransferNumber).join(', ')} has a quantity mismatch that is not approved yet.`,
                    { blockedBy: blocking.map(toBlockingDto) });
            }
            // Always re-read from SAP: the request only names the document.
            const rows = await loadSourceLines({ fromWarehouse, toWarehouse, startDate: START_DATE, docEntry }, transaction);
            const lines = mergeSourceLines(rows);
            if (lines.length === 0) {
                fail('DOCUMENT_NOT_FOUND', `This ST document has no transferable lines from ${fromWarehouse} to ${toWarehouse}.`);
            }
            const header = await repository.insertTransfer(transaction, {
                sourceType: SOURCE, docEntry, docNum: rows[0].DocNum,
                requestNos: [...new Set(lines.map(l => l.requestNo).filter(Boolean))].join(', ').slice(0, 200) || null,
                fromWarehouse, toWarehouse, createdBy
            });
            for (const line of lines) {
                await repository.insertLine(transaction, { ...line, transferId: header.TransferID });
            }
            await repository.insertLog(transaction, {
                transferId: header.TransferID, action: 'STARTED', message: `ST document ${rows[0].DocNum} selected.`, user: createdBy
            });
            return { transferId: header.TransferID, transferNumber: header.TransferNumber, resumed: false };
        });
    } catch (error) {
        if (error.isDuplicate) { // another operator selected the same document at the same moment
            const [rival] = await repository.findBySource(SOURCE, [docEntry]);
            if (rival) return resume(rival);
        }
        throw error;
    }
}

/* ================================================================================================
 * Queries
 * ============================================================================================== */

/** Requested vs Scanned per item. Item scans carry no line number, so lines of the same item are compared together. */
function buildItemSummary(lines, boxItems) {
    const items = new Map();
    for (const l of lines) {
        const key = keyOf(l.ItemCode);
        if (!items.has(key)) {
            items.set(key, { itemCode: l.ItemCode, itemName: l.ItemName, unit: l.Unit, requestedQty: 0, scannedQty: 0 });
        }
        items.get(key).requestedQty = sumQty([items.get(key).requestedQty, l.RequestedQty]);
    }
    for (const b of boxItems) {
        const item = items.get(keyOf(b.ItemCode));
        if (item) item.scannedQty = sumQty([item.scannedQty, b.Qty]);
    }
    return [...items.values()].map(i => ({ ...i, differenceQty: subtractQty(i.scannedQty, i.requestedQty) }));
}

function toHeaderDto(t) {
    return {
        transferId: t.TransferID,
        transferNumber: t.TransferNumber,
        status: t.Status,
        docEntry: t.SourceDocEntry,
        docNum: t.SourceDocNum,
        requestNos: t.RequestNos || '',
        fromWarehouse: t.FromWarehouse,
        toWarehouse: t.ToWarehouse,
        mismatchBlock: !!t.MismatchBlock,
        dispatchWarehouse: t.DispatchWarehouse || null,
        dcNumber: t.DCNumber || null,
        dcDate: t.DCDate || null,
        sapTransferDocNum: t.SapTransferDocNum || null,
        lastError: t.LastError || null,
        dispatchedBoxCount: t.DispatchedBoxCount === undefined ? null : t.DispatchedBoxCount,
        dispatchedBy: t.DispatchedBy || null,
        dispatchedAt: t.DispatchedAt || null,
        receivedBoxCount: t.ReceivedBoxCount === undefined ? null : t.ReceivedBoxCount,
        receivedBy: t.ReceivedBy || null,
        receivedAt: t.ReceivedAt || null,
        closedAt: t.ClosedAt || null,
        createdBy: t.CreatedBy,
        createdAt: t.CreatedAt
    };
}

async function listTransfersAsync(query = {}) {
    const rows = await repository.listTransfers({
        status: isBlank(query.status) ? null : String(query.status).trim().toUpperCase(), limit: query.limit
    });
    return rows.map(t => ({
        ...toHeaderDto(t), requestedQty: toQty(t.RequestedQty), scannedQty: toQty(t.ScannedQty),
        boxCount: Number(t.BoxCount), scannedReceiptCount: Number(t.ScannedReceiptCount)
    }));
}

async function getTransferAsync(transferId) {
    const id = readId(transferId);
    if (!id) fail('MISSING_FIELDS', 'A valid transferId is required.');
    let header = await repository.findById(id);
    if (!header) fail('TRANSFER_NOT_FOUND', `Stock Transfer ${id} was not found.`);
    if (header.Status === 'RECEIVED') {
        // Pick up a putaway done on the HHT Pallet / Location Mapping screens.
        await sequelize.transaction(async (transaction) => {
            const locked = await repository.lockById(transaction, id);
            if (locked.Status !== 'RECEIVED') return;
            await repository.syncPutawayFromMappings(transaction, id);
            await closeIfPutAway(transaction, locked, 'SYSTEM');
        });
        header = await repository.findById(id);
    }

    const [lines, boxes, boxItems, approvals, log] = await Promise.all([
        repository.getLines(id), repository.getBoxes(id), repository.getBoxItems(id), repository.getApprovals(id), repository.getLog(id)
    ]);
    const itemsByBox = new Map();
    for (const i of boxItems) {
        if (!itemsByBox.has(i.BoxID)) itemsByBox.set(i.BoxID, []);
        itemsByBox.get(i.BoxID).push({ itemCode: i.ItemCode, qty: toQty(i.Qty), scanCount: Number(i.ScanCount) });
    }
    return {
        ...toHeaderDto(header),
        reasons: REASONS,
        items: buildItemSummary(lines, boxItems),
        lines: lines.map(l => ({
            lineNum: l.SourceLineNum, requestNo: l.RequestNo, itemCode: l.ItemCode, itemName: l.ItemName, unit: l.Unit,
            requestedQty: toQty(l.RequestedQty), transferredQty: toQty(l.TransferredQty), pendingQty: toQty(l.PendingQty)
        })),
        boxes: boxes.map(b => {
            const items = itemsByBox.get(b.BoxID) || [];
            return {
                boxId: b.BoxID, boxNumber: b.BoxNumber, status: b.Status, totalQty: sumQty(items.map(i => i.qty)), items,
                completedBy: b.CompletedBy, completedAt: b.CompletedAt, receivedBy: b.ReceivedBy, receivedAt: b.ReceivedAt,
                palletId: b.PalletID, locationCode: b.LocationCode, putawayAt: b.PutawayAt
            };
        }),
        approvals: approvals.map(a => ({
            approvalId: a.ApprovalID, reasonCode: a.ReasonCode,
            reason: (REASONS.find(r => r.code === a.ReasonCode) || { label: a.ReasonCode }).label,
            remarks: a.Remarks, status: a.Status, requestedBy: a.RequestedBy, requestedAt: a.RequestedAt,
            decidedBy: a.DecidedBy, decidedAt: a.DecidedAt, decisionRemarks: a.DecisionRemarks
        })),
        log: log.map(l => ({ action: l.Action, message: l.Message, createdBy: l.CreatedBy, createdAt: l.CreatedAt }))
    };
}

/* ================================================================================================
 * Phase 3 — box and item scanning
 * ============================================================================================== */

async function scanBoxAsync(transferId, body = {}, user) {
    const boxNumber = readCode(body.boxNumber, 'Box QR');
    return withTransfer(transferId, ['SCANNING'], async (transaction, transfer) => {
        const open = (await repository.getBoxes(transfer.TransferID, transaction)).find(b => b.Status === 'OPEN');
        if (open) {
            if (keyOf(open.BoxNumber) === keyOf(boxNumber)) return { boxNumber: open.BoxNumber, resumed: true };
            fail('BOX_STILL_OPEN', `Box ${open.BoxNumber} is still open. Click Box Completed before scanning the next box.`);
        }
        const used = await repository.findBoxByNumber(boxNumber, transaction);
        if (used) {
            fail('BOX_ALREADY_SCANNED', used.TransferID === transfer.TransferID
                ? `Box ${boxNumber} was already scanned on this Stock Transfer.`
                : `Box ${boxNumber} is already used on Stock Transfer ${used.TransferNumber}.`);
        }
        // Receipt creates this box in Pre-Binning, where a box number is single-use for its whole lifetime.
        if (await preBinningRepository.lockLatestBoxByNumber(transaction, boxNumber)) {
            fail('BOX_ALREADY_USED', `Box ${boxNumber} was already used in Pre-Binning. Use a new box label.`);
        }
        try {
            await repository.insertBox(transaction, { transferId: transfer.TransferID, boxNumber, user: userName(user) });
        } catch (error) {
            if (error.isDuplicate) fail('BOX_ALREADY_SCANNED', `Box ${boxNumber} was just scanned by another operator.`);
            throw error;
        }
        return { boxNumber, resumed: false };
    });
}

async function scanItemAsync(transferId, body = {}, user) {
    const boxNumber = readCode(body.boxNumber, 'Box QR');
    let item;
    try {
        item = parseItemQr(body.itemQr); // the quantity only ever comes from the QR
    } catch (error) {
        if (error instanceof PreBinningError) fail(error.code, error.message);
        throw error;
    }
    return withTransfer(transferId, ['SCANNING'], async (transaction, transfer) => {
        const box = (await repository.getBoxes(transfer.TransferID, transaction)).find(b => b.Status === 'OPEN');
        if (!box || keyOf(box.BoxNumber) !== keyOf(boxNumber)) {
            fail('BOX_NOT_OPEN', `Box ${boxNumber} is not open. Scan the box before scanning items into it.`);
        }
        const lines = await repository.getLines(transfer.TransferID, transaction);
        const line = lines.find(l => keyOf(l.ItemCode) === keyOf(item.itemCode));
        if (!line) {
            fail('ITEM_NOT_IN_DOCUMENT', `Item ${item.itemCode} is not on ST document ${transfer.SourceDocNum}.`);
        }
        const used = await repository.findUnitScan(item, transaction);
        if (used) {
            fail('ITEM_ALREADY_SCANNED', `This item label (${item.itemCode} / ${item.uniqueNumber}) was already scanned into box ${used.BoxNumber} on ${used.TransferNumber}.`);
        }
        try {
            await repository.insertScan(transaction, {
                ...item, itemCode: line.ItemCode, qty: toQty(item.qty), transferId: transfer.TransferID, boxId: box.BoxID, user: userName(user)
            });
        } catch (error) {
            if (error.isDuplicate) fail('ITEM_ALREADY_SCANNED', `This item label (${item.itemCode} / ${item.uniqueNumber}) was already scanned.`);
            throw error;
        }
        const summary = buildItemSummary(lines, await repository.getBoxItems(transfer.TransferID, transaction))
            .find(i => keyOf(i.itemCode) === keyOf(item.itemCode));
        return { boxNumber: box.BoxNumber, qty: toQty(item.qty), ...summary };
    });
}

async function completeBoxAsync(transferId, body = {}, user) {
    const boxNumber = readCode(body.boxNumber, 'Box QR');
    return withTransfer(transferId, ['SCANNING'], async (transaction, transfer) => {
        const box = (await repository.getBoxes(transfer.TransferID, transaction)).find(b => b.Status === 'OPEN');
        if (!box || keyOf(box.BoxNumber) !== keyOf(boxNumber)) fail('BOX_NOT_OPEN', `Box ${boxNumber} is not open.`);
        const items = (await repository.getBoxItems(transfer.TransferID, transaction)).filter(i => i.BoxID === box.BoxID);
        if (items.length === 0) fail('BOX_EMPTY', `Box ${boxNumber} has no scanned items.`);
        await repository.completeBox(transaction, box.BoxID, userName(user));
        return { boxNumber: box.BoxNumber, totalQty: sumQty(items.map(i => i.Qty)) };
    });
}

/** Recount / correction: drops a box with its scans so it can be scanned again. */
async function removeBoxAsync(transferId, body = {}, user) {
    const boxNumber = readCode(body.boxNumber, 'Box QR');
    return withTransfer(transferId, ['SCANNING'], async (transaction, transfer) => {
        const box = (await repository.getBoxes(transfer.TransferID, transaction)).find(b => keyOf(b.BoxNumber) === keyOf(boxNumber));
        if (!box) fail('BOX_NOT_FOUND', `Box ${boxNumber} is not on this Stock Transfer.`);
        const items = (await repository.getBoxItems(transfer.TransferID, transaction)).filter(i => i.BoxID === box.BoxID);
        await repository.deleteBox(transaction, box.BoxID);
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: 'BOX_REMOVED', user: userName(user),
            message: `Box ${box.BoxNumber} removed for rescan (${items.map(i => `${i.ItemCode}: ${toQty(i.Qty)}`).join(', ') || 'empty'}).`
        });
        return { boxNumber: box.BoxNumber };
    });
}

/* ================================================================================================
 * Phase 4 — quantity check, approval, DC + SAP Stock Transfer, dispatch
 * ============================================================================================== */

/** All items scanned: compares Scanned with Requested Qty. A match (also after a recount) lifts the block. */
async function checkQuantityAsync(transferId, user) {
    return withTransfer(transferId, ['SCANNING'], async (transaction, transfer) => {
        const boxes = await repository.getBoxes(transfer.TransferID, transaction);
        const open = boxes.find(b => b.Status === 'OPEN');
        if (open) fail('BOX_STILL_OPEN', `Box ${open.BoxNumber} is still open. Click Box Completed first.`);
        if (boxes.length === 0) fail('NO_BOXES', 'Scan at least one box before the quantity check.');

        const items = buildItemSummary(
            await repository.getLines(transfer.TransferID, transaction), await repository.getBoxItems(transfer.TransferID, transaction));
        const mismatches = items.filter(i => i.differenceQty !== 0);
        const matched = mismatches.length === 0;
        await repository.updateHeader(transaction, transfer.TransferID, { Status: matched ? 'VERIFIED' : 'MISMATCH', MismatchBlock: matched ? 0 : 1 });
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: matched ? 'QTY_MATCHED' : 'QTY_MISMATCH', user: userName(user),
            message: matched ? `Scanned Qty equals Requested Qty (${boxes.length} boxes).`
                : `New ST requests from ${transfer.FromWarehouse} blocked. ${mismatches.map(i => `${i.itemCode}: requested ${i.requestedQty}, scanned ${i.scannedQty}`).join('; ')}`
        });
        return { matched, mismatches };
    });
}

/** Back to scanning from a mismatch (e.g. a forgotten box). The block stays until quantities match or are approved. */
async function resumeScanningAsync(transferId, user) {
    return withTransfer(transferId, ['MISMATCH'], async (transaction, transfer) => {
        await repository.updateHeader(transaction, transfer.TransferID, { Status: 'SCANNING' });
        await repository.insertLog(transaction, { transferId: transfer.TransferID, action: 'RECOUNT', message: 'Scanning resumed for a recount.', user: userName(user) });
        return { status: 'SCANNING' };
    });
}

function readRemarks(value, label) {
    const remarks = readString(value);
    if (!remarks) fail('REMARKS_REQUIRED', `${label} are mandatory.`);
    if (remarks.length > 500) fail('REMARKS_TOO_LONG', `${label} can have at most 500 characters.`);
    return remarks;
}

async function requestApprovalAsync(transferId, body = {}, user) {
    const reason = REASONS.find(r => r.code === readString(body.reasonCode).toUpperCase());
    if (!reason) fail('REASON_REQUIRED', 'Select a reason for the quantity mismatch.');
    const remarks = readRemarks(body.remarks, 'Remarks');
    return withTransfer(transferId, ['MISMATCH'], async (transaction, transfer) => {
        const items = buildItemSummary(
            await repository.getLines(transfer.TransferID, transaction), await repository.getBoxItems(transfer.TransferID, transaction));
        await repository.insertApproval(transaction, {
            transferId: transfer.TransferID, reasonCode: reason.code, remarks, user: userName(user),
            varianceJson: JSON.stringify(items.filter(i => i.differenceQty !== 0))
        });
        await repository.updateHeader(transaction, transfer.TransferID, { Status: 'PENDING_APPROVAL' });
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: 'APPROVAL_REQUESTED', message: `${reason.label}: ${remarks}`, user: userName(user)
        });
        return { status: 'PENDING_APPROVAL' };
    });
}

/** Manager decision. Approve releases the block; reject sends the transfer back to the ASRS and keeps it. */
async function decideApprovalAsync(transferId, body = {}, user) {
    const decision = readString(body.decision).toUpperCase();
    if (!['APPROVED', 'REJECTED'].includes(decision)) fail('INVALID_DECISION', 'decision must be APPROVED or REJECTED.');
    const approved = decision === 'APPROVED';
    const remarks = approved ? readString(body.remarks).slice(0, 500) : readRemarks(body.remarks, 'Rejection remarks');
    return withTransfer(transferId, ['PENDING_APPROVAL'], async (transaction, transfer) => {
        await repository.decideApproval(transaction, { transferId: transfer.TransferID, status: decision, remarks, user: userName(user) });
        await repository.updateHeader(transaction, transfer.TransferID,
            approved ? { Status: 'VERIFIED', MismatchBlock: 0 } : { Status: 'SCANNING' });
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: decision, user: userName(user),
            message: approved ? `Mismatch approved, block released. ${remarks}`.trim() : `Mismatch rejected, recount or re-pick: ${remarks}`
        });
        return { status: approved ? 'VERIFIED' : 'SCANNING' };
    });
}

/** Where SAP holds the stock now: a posted transfer has already moved it to the To Warehouse, a request has not. */
function stockWarehouse(transfer) {
    return transfer.SourceType === 'TRANSFER' ? transfer.ToWarehouse : transfer.FromWarehouse;
}

function buildTransferPayload(transfer, items) {
    const fromWarehouse = stockWarehouse(transfer);
    return {
        DocDate: transfer.DCDateText,
        TaxDate: transfer.DCDateText,
        Reference2: transfer.TransferNumber,
        Comments: `Stock Transfer ${transfer.TransferNumber} / DC ${transfer.DCNumber} / ST document ${transfer.SourceDocNum}`,
        JournalMemo: `Stock Transfer ${transfer.TransferNumber}`,
        FromWarehouse: fromWarehouse,
        ToWarehouse: transfer.DispatchWarehouse,
        StockTransferLines: items.filter(i => i.scannedQty > 0).map(i => ({
            ItemCode: i.itemCode, Quantity: i.scannedQty, FromWarehouseCode: fromWarehouse, WarehouseCode: transfer.DispatchWarehouse
        }))
    };
}

/**
 * Dispatch Warehouse selected: generates the DC, then posts the Stock Transfer in SAP (moves the stock there), both for the scanned quantity.
 * SAP cannot take part in a SQL transaction, so the DC is committed first (DC_CREATED). If SAP fails,
 * calling this again continues from there with the same DC and warehouse.
 */
async function generateDocumentsAsync(transferId, body = {}, user) {
    const requested = readString(body.dispatchWarehouse);
    const token = crypto.randomUUID();

    const transfer = await withTransfer(transferId, ['VERIFIED', 'DC_CREATED'], async (transaction, t) => {
        if (t.ProcessingToken && Number(t.ProcessingAgeSeconds) < PROCESSING_LEASE_SECONDS) {
            fail('TRANSFER_PROCESSING', `Documents for ${t.TransferNumber} are already being generated. Please wait and refresh.`);
        }
        if (t.Status === 'VERIFIED') {
            if (!requested) fail('MISSING_FIELDS', 'Select the Dispatch Warehouse.');
            const warehouse = (await locationRepository.getWarehouses()).find(w => keyOf(w.whsCode) === keyOf(requested));
            if (!warehouse) fail('INVALID_WAREHOUSE', `Warehouse ${requested} is not available.`);
            if (keyOf(warehouse.whsCode) === keyOf(stockWarehouse(t))) {
                fail('SAME_WAREHOUSE', `The stock is already booked in ${warehouse.whsCode}. Select a different Dispatch Warehouse.`);
            }
            const dcNumber = `STDC${String(t.TransferID).padStart(6, '0')}`;
            await repository.updateHeader(transaction, t.TransferID,
                { Status: 'DC_CREATED', DispatchWarehouse: warehouse.whsCode, DCNumber: dcNumber, DCCreatedBy: userName(user), ProcessingToken: token },
                ['DCDate', 'ProcessingStartedAt']);
            await repository.insertLog(transaction, {
                transferId: t.TransferID, action: 'DC_CREATED', message: `DC ${dcNumber} generated for ${warehouse.whsCode}.`, user: userName(user)
            });
        } else {
            await repository.updateHeader(transaction, t.TransferID, { ProcessingToken: token }, ['ProcessingStartedAt']);
        }
        return repository.findById(t.TransferID, transaction);
    });

    try {
        const items = buildItemSummary(await repository.getLines(transfer.TransferID), await repository.getBoxItems(transfer.TransferID));
        const sap = await sapStockTransferService.postStockTransfer(buildTransferPayload(transfer, items));
        await withTransfer(transfer.TransferID, ['DC_CREATED'], async (transaction, t) => {
            await repository.updateHeader(transaction, t.TransferID, {
                Status: 'READY', SapTransferDocEntry: sap.docEntry, SapTransferDocNum: sap.docNum, ProcessingToken: null, LastError: null
            });
            await repository.insertLog(transaction, {
                transferId: t.TransferID, action: 'STOCK_TRANSFER_POSTED', user: userName(user),
                message: `SAP Stock Transfer ${sap.docNum} ${sap.created ? 'posted' : 'found'} for ${t.DispatchWarehouse}.`
            });
        });
        return { dcNumber: transfer.DCNumber, dispatchWarehouse: transfer.DispatchWarehouse, sapTransferDocNum: sap.docNum };
    } catch (error) {
        const message = error instanceof StockTransferError ? error.message : 'Unexpected error while posting the Stock Transfer.';
        if (!(error instanceof StockTransferError)) console.error(`Stock Transfer ${transfer.TransferNumber} SAP posting failed:`, error);
        await repository.releaseLease(transfer.TransferID, token, message);
        fail('SAP_STOCK_TRANSFER_FAILED', `DC ${transfer.DCNumber} is generated, but the Stock Transfer was not posted in SAP: ${message}`);
    }
}

async function dispatchAsync(transferId, user) {
    return withTransfer(transferId, ['READY'], async (transaction, transfer) => {
        const count = (await repository.getBoxes(transfer.TransferID, transaction)).length;
        await repository.updateHeader(transaction, transfer.TransferID,
            { Status: 'DISPATCHED', DispatchedBoxCount: count, DispatchedBy: userName(user) }, ['DispatchedAt']);
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: 'DISPATCHED', message: `${count} box(es) dispatched with DC ${transfer.DCNumber}.`, user: userName(user)
        });
        return { dispatchedBoxCount: count };
    });
}

/* ================================================================================================
 * Phase 5 — receipt (= pre-binning)
 * ============================================================================================== */

async function receiveBoxAsync(transferId, body = {}, user) {
    const boxNumber = readCode(body.boxNumber, 'Box QR');
    return withTransfer(transferId, ['DISPATCHED'], async (transaction, transfer) => {
        const boxes = await repository.getBoxes(transfer.TransferID, transaction);
        const box = boxes.find(b => keyOf(b.BoxNumber) === keyOf(boxNumber));
        if (!box) fail('BOX_NOT_IN_TRANSFER', `Box ${boxNumber} was not dispatched on ${transfer.TransferNumber}.`);
        if (box.ReceivedAt) fail('BOX_ALREADY_SCANNED', `Box ${box.BoxNumber} was already received.`);
        await repository.markBoxReceived(transaction, box.BoxID, userName(user));
        const items = (await repository.getBoxItems(transfer.TransferID, transaction)).filter(i => i.BoxID === box.BoxID);
        return {
            boxNumber: box.BoxNumber,
            items: items.map(i => ({ itemCode: i.ItemCode, qty: toQty(i.Qty) })),
            totalQty: sumQty(items.map(i => i.Qty)),
            receivedBoxCount: boxes.filter(b => b.ReceivedAt).length + 1,
            dispatchedBoxCount: transfer.DispatchedBoxCount
        };
    });
}

/**
 * Receipt completes only when every dispatched box was scanned. Each box then becomes a COMPLETED Pre-Binning box
 * of the Dispatch Warehouse, one line per item. GRNNo / UniqueNumber carry the transfer and box number: the units'
 * own GRN + unique numbers may already be in Pre-Binning from their first receipt, and stay traceable in T_ST_SCAN.
 */
async function completeReceiptAsync(transferId, user) {
    const by = userName(user);
    return withTransfer(transferId, ['DISPATCHED'], async (transaction, transfer) => {
        const boxes = await repository.getBoxes(transfer.TransferID, transaction);
        const received = boxes.filter(b => b.ReceivedAt);
        if (received.length !== Number(transfer.DispatchedBoxCount)) {
            const missingBoxes = boxes.filter(b => !b.ReceivedAt).map(b => b.BoxNumber);
            fail('BOX_COUNT_MISMATCH', `Receipt is on hold: ${received.length} of ${transfer.DispatchedBoxCount} dispatched boxes received.`, { missingBoxes });
        }
        const boxItems = await repository.getBoxItems(transfer.TransferID, transaction);
        for (const box of received) {
            if (await preBinningRepository.lockLatestBoxByNumber(transaction, box.BoxNumber)) {
                fail('BOX_ALREADY_USED', `Box ${box.BoxNumber} already exists in Pre-Binning; its receipt cannot be recorded.`);
            }
            const items = boxItems.filter(i => i.BoxID === box.BoxID);
            const groups = [...new Set(items.map(i => i.ItemGroup))];
            const prebin = await preBinningRepository.createBox(transaction, {
                boxNumber: box.BoxNumber, warehouseCode: transfer.DispatchWarehouse, itemGroup: groups.length === 1 ? groups[0] : null, createdBy: by
            });
            for (const item of items) {
                await preBinningRepository.insertScannedItem(transaction, {
                    preBinBoxID: prebin.PreBinBoxID, warehouseCode: transfer.DispatchWarehouse, itemCode: item.ItemCode, type: 'ST',
                    grnNo: transfer.TransferNumber, itemGroup: item.ItemGroup, uniqueNumber: box.BoxNumber, qty: toQty(item.Qty), scannedBy: by
                });
            }
            await preBinningRepository.incrementBoxTotalQty(transaction, prebin.PreBinBoxID, sumQty(items.map(i => i.Qty)));
            await preBinningRepository.completeBox(transaction, prebin.PreBinBoxID, by);
        }
        await repository.updateHeader(transaction, transfer.TransferID,
            { Status: 'RECEIVED', ReceivedBoxCount: received.length, ReceivedBy: by }, ['ReceivedAt']);
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: 'RECEIVED', message: `${received.length} box(es) received and recorded as pre-binned.`, user: by
        });
        return { receivedBoxCount: received.length };
    });
}

/* ================================================================================================
 * Phase 6 — putaway
 * ============================================================================================== */

async function closeIfPutAway(transaction, transfer, user) {
    const boxes = await repository.getBoxes(transfer.TransferID, transaction);
    const pending = boxes.filter(b => !b.PutawayAt).length;
    if (pending === 0) {
        await repository.updateHeader(transaction, transfer.TransferID, { Status: 'CLOSED', ClosedBy: user }, ['ClosedAt']);
        await repository.insertLog(transaction, { transferId: transfer.TransferID, action: 'CLOSED', message: 'All boxes received and put away.', user });
    }
    return pending;
}

/** Puts received boxes (all remaining ones unless boxNumbers is sent) on a pallet and the pallet in a location. */
async function putawayAsync(transferId, body = {}, user) {
    const palletId = readCode(body.palletId, 'Pallet');
    const locationCode = readCode(body.locationCode, 'Location');
    const by = userName(user);
    if (body.boxNumbers !== undefined && (!Array.isArray(body.boxNumbers) || body.boxNumbers.length === 0)) {
        fail('NO_BOXES', 'Select at least one box for this pallet.');
    }
    return withTransfer(transferId, ['RECEIVED'], async (transaction, transfer) => {
        await repository.syncPutawayFromMappings(transaction, transfer.TransferID);
        const pending = (await repository.getBoxes(transfer.TransferID, transaction)).filter(b => !b.PutawayAt);
        let boxes = pending;
        if (body.boxNumbers) {
            const wanted = new Set(body.boxNumbers.map(keyOf));
            boxes = pending.filter(b => wanted.has(keyOf(b.BoxNumber)));
            if (boxes.length !== wanted.size) fail('BOX_NOT_PENDING', 'Some selected boxes are not waiting for putaway. Refresh and try again.');
        }
        if (boxes.length === 0) fail('NO_BOXES', 'No boxes are waiting for putaway.');

        const latest = await palletMappingRepository.lockLatestMappingByPalletId(transaction, palletId);
        if (latest && (latest.Status === 'COMPLETED' || Number(latest.TotalBoxCount) > 0)) {
            fail('PALLET_IN_USE', `Pallet ${palletId} is already in use. Scan a new pallet.`);
        }
        const mapping = latest || await palletMappingRepository.createOpenMapping(transaction, { palletId, createdBy: by });
        for (const box of boxes) {
            const prebin = await palletMappingRepository.lockPrebinBoxByNumber(transaction, box.BoxNumber);
            if (!prebin) fail('BOX_NOT_FOUND', `Box ${box.BoxNumber} was removed from Pre-Binning.`);
            try {
                await palletMappingRepository.insertMappingBox(transaction, {
                    palletMappingId: mapping.PalletMappingID, palletId, boxNumber: box.BoxNumber,
                    warehouseCode: prebin.WarehouseCode, itemGroup: prebin.ItemGroup, boxTotalQty: prebin.TotalQty, mappedBy: by
                });
            } catch (error) {
                if (error.code === 'BOX_ALREADY_MAPPED') {
                    fail('BOX_ALREADY_MAPPED', `Box ${box.BoxNumber} is already on a pallet (Pallet Mapping). Finish that pallet with Location Mapping.`);
                }
                throw error;
            }
            await palletMappingRepository.incrementBoxCount(transaction, mapping.PalletMappingID);
        }
        await palletMappingRepository.completeMapping(transaction, mapping.PalletMappingID, by);
        try {
            await mapPalletInTransaction(transaction, { palletId, locationCode, mappedBy: by });
        } catch (error) {
            if (error instanceof LocationMappingError) fail(error.code, error.message);
            throw error;
        }
        await repository.markBoxesPutAway(transaction, boxes.map(b => b.BoxID), { palletId, locationCode, user: by });
        await repository.insertLog(transaction, {
            transferId: transfer.TransferID, action: 'PUTAWAY', message: `Pallet ${palletId} (${boxes.length} box(es)) mapped to ${locationCode}.`, user: by
        });
        const pendingBoxCount = await closeIfPutAway(transaction, transfer, by);
        return { palletId, locationCode, boxCount: boxes.length, pendingBoxCount, closed: pendingBoxCount === 0 };
    });
}

module.exports = {
    getWarehousesAsync, getDocumentsAsync, startTransferAsync, listTransfersAsync, getTransferAsync,
    scanBoxAsync, scanItemAsync, completeBoxAsync, removeBoxAsync,
    checkQuantityAsync, resumeScanningAsync, requestApprovalAsync, decideApprovalAsync,
    generateDocumentsAsync, dispatchAsync, receiveBoxAsync, completeReceiptAsync, putawayAsync
};
