/** In-memory stand-in for the repositories used by service/stockTransferService.js (tests only). */
const key = v => String(v).toUpperCase();

function duplicate() {
    const error = new Error('unique');
    error.isDuplicate = true;
    return error;
}

function createFake() {
    const db = { source: [], transfers: [], lines: [], boxes: [], scans: [], approvals: [], log: [], prebin: [], prebinItems: [], pallets: [], palletBoxes: [] };
    const now = () => new Date().toISOString();
    const byId = id => db.transfers.find(t => t.TransferID === Number(id));
    const copy = o => (o ? { ...o } : null);

    const repository = {
        getTransferDocumentLines: async f => db.source.filter(r => r.FromWarehouse === f.fromWarehouse && r.ToWarehouse === f.toWarehouse && (!f.docEntry || r.DocEntry === f.docEntry)),
        getRequestDocumentLines: async () => { throw new Error('not the configured source'); },
        findBySource: async (type, entries) => db.transfers.filter(t => t.SourceType === type && entries.includes(t.SourceDocEntry)).map(copy),
        getBlockingTransfers: async from => db.transfers.filter(t => t.MismatchBlock && t.FromWarehouse === from).map(copy),
        insertTransfer: async (tx, t) => {
            if (db.transfers.some(x => x.SourceDocEntry === t.docEntry)) throw duplicate();
            const id = db.transfers.length + 1;
            const row = {
                TransferID: id, TransferNumber: `ST${String(id).padStart(6, '0')}`, Status: 'SCANNING', SourceType: t.sourceType,
                SourceDocEntry: t.docEntry, SourceDocNum: t.docNum, RequestNos: t.requestNos, FromWarehouse: t.fromWarehouse,
                ToWarehouse: t.toWarehouse, MismatchBlock: 0, CreatedBy: t.createdBy, CreatedAt: now()
            };
            db.transfers.push(row);
            return copy(row);
        },
        insertLine: async (tx, l) => {
            db.lines.push({
                TransferID: l.transferId, SourceLineNum: l.lineNum, RequestNo: l.requestNo, ItemCode: l.itemCode, ItemName: l.itemName, Unit: l.unit,
                RequestedQty: l.requestedQty, TransferredQty: l.transferredQty, PendingQty: l.pendingQty
            });
        },
        findById: async id => copy(byId(id)),
        lockById: async (tx, id) => copy(byId(id)),
        listTransfers: async ({ status }) => db.transfers.filter(t => !status || t.Status === status).map(t => ({
            ...t,
            RequestedQty: db.lines.filter(l => l.TransferID === t.TransferID).reduce((s, l) => s + l.RequestedQty, 0),
            ScannedQty: db.scans.filter(s => s.TransferID === t.TransferID).reduce((s, x) => s + x.Qty, 0),
            BoxCount: db.boxes.filter(b => b.TransferID === t.TransferID).length,
            ScannedReceiptCount: db.boxes.filter(b => b.TransferID === t.TransferID && b.ReceivedAt).length
        })).reverse(),
        getLines: async id => db.lines.filter(l => l.TransferID === id).map(copy),
        updateHeader: async (tx, id, fields, stamps = []) => {
            const t = byId(id);
            Object.assign(t, fields);
            stamps.forEach(s => { t[s] = now(); });
            if (t.DCDate) t.DCDateText = t.DCDate.slice(0, 10);
            if (stamps.includes('ProcessingStartedAt')) t.ProcessingAgeSeconds = 0;
        },
        releaseLease: async (id, token, message) => {
            const t = byId(id);
            if (t.ProcessingToken === token) Object.assign(t, { ProcessingToken: null, LastError: message });
        },
        getBoxes: async id => db.boxes.filter(b => b.TransferID === id).map(copy),
        findBoxByNumber: async n => {
            const b = db.boxes.find(x => key(x.BoxNumber) === key(n));
            return b ? { ...b, TransferNumber: byId(b.TransferID).TransferNumber } : null;
        },
        insertBox: async (tx, { transferId, boxNumber, user }) => {
            if (db.boxes.some(b => key(b.BoxNumber) === key(boxNumber))) throw duplicate();
            db.boxes.push({ BoxID: Math.max(0, ...db.boxes.map(b => b.BoxID)) + 1, TransferID: transferId, BoxNumber: boxNumber, Status: 'OPEN', OpenedBy: user, ReceivedAt: null, PutawayAt: null });
        },
        completeBox: async (tx, id, user) => Object.assign(db.boxes.find(b => b.BoxID === id), { Status: 'COMPLETED', CompletedBy: user, CompletedAt: now() }),
        deleteBox: async (tx, id) => {
            db.scans = db.scans.filter(s => s.BoxID !== id);
            db.boxes = db.boxes.filter(b => b.BoxID !== id);
        },
        markBoxReceived: async (tx, id, user) => Object.assign(db.boxes.find(b => b.BoxID === id), { ReceivedBy: user, ReceivedAt: now() }),
        markBoxesPutAway: async (tx, ids, p) => db.boxes.filter(b => ids.includes(b.BoxID)).forEach(b => Object.assign(b, { PalletID: p.palletId, LocationCode: p.locationCode, PutawayAt: now() })),
        syncPutawayFromMappings: async () => {},
        findUnitScan: async i => {
            const s = db.scans.find(x => key(x.ItemCode) === key(i.itemCode) && x.GRNNo === i.grnNo && x.UniqueNumber === i.uniqueNumber && byId(x.TransferID).Status !== 'CLOSED');
            return s ? { TransferID: s.TransferID, TransferNumber: byId(s.TransferID).TransferNumber, BoxNumber: db.boxes.find(b => b.BoxID === s.BoxID).BoxNumber } : null;
        },
        insertScan: async (tx, s) => {
            db.scans.push({ TransferID: s.transferId, BoxID: s.boxId, ItemCode: s.itemCode, GRNNo: s.grnNo, ItemGroup: s.itemGroup, UniqueNumber: s.uniqueNumber, Qty: s.qty });
        },
        getBoxItems: async id => {
            const rows = new Map();
            db.scans.filter(s => s.TransferID === id).forEach(s => {
                const k = `${s.BoxID}|${s.ItemCode}`;
                const r = rows.get(k) || { BoxID: s.BoxID, ItemCode: s.ItemCode, ItemGroup: s.ItemGroup, Qty: 0, ScanCount: 0 };
                r.Qty += s.Qty;
                r.ScanCount += 1;
                rows.set(k, r);
            });
            return [...rows.values()];
        },
        insertApproval: async (tx, a) => { db.approvals.unshift({ ApprovalID: db.approvals.length + 1, TransferID: a.transferId, ReasonCode: a.reasonCode, Remarks: a.remarks, Status: 'PENDING', RequestedBy: a.user, RequestedAt: now() }); },
        decideApproval: async (tx, d) => Object.assign(db.approvals.find(a => a.TransferID === d.transferId && a.Status === 'PENDING'), { Status: d.status, DecisionRemarks: d.remarks, DecidedBy: d.user, DecidedAt: now() }),
        getApprovals: async id => db.approvals.filter(a => a.TransferID === id),
        insertLog: async (tx, l) => { db.log.unshift({ TransferID: l.transferId, Action: l.action, Message: l.message, CreatedBy: l.user, CreatedAt: now() }); },
        getLog: async id => db.log.filter(l => l.TransferID === id)
    };

    const preBinning = {
        lockLatestBoxByNumber: async (tx, n) => copy(db.prebin.find(b => key(b.BoxNumber) === key(n))),
        createBox: async (tx, b) => {
            const row = { PreBinBoxID: db.prebin.length + 1, BoxNumber: b.boxNumber, WarehouseCode: b.warehouseCode, ItemGroup: b.itemGroup, TotalQty: 0, Status: 'IN_PROGRESS' };
            db.prebin.push(row);
            return copy(row);
        },
        insertScannedItem: async (tx, i) => { db.prebinItems.push(i); },
        incrementBoxTotalQty: async (tx, id, qty) => { db.prebin.find(b => b.PreBinBoxID === id).TotalQty += qty; },
        completeBox: async (tx, id) => { db.prebin.find(b => b.PreBinBoxID === id).Status = 'COMPLETED'; }
    };

    const palletMapping = {
        lockLatestMappingByPalletId: async (tx, id) => copy(db.pallets.find(p => key(p.PalletID) === key(id))),
        createOpenMapping: async (tx, p) => {
            const row = { PalletMappingID: db.pallets.length + 1, PalletID: p.palletId, TotalBoxCount: 0, Status: 'OPEN' };
            db.pallets.push(row);
            return copy(row);
        },
        lockPrebinBoxByNumber: preBinning.lockLatestBoxByNumber,
        insertMappingBox: async (tx, b) => {
            if (db.palletBoxes.some(x => key(x.boxNumber) === key(b.boxNumber))) throw Object.assign(new Error('mapped'), { code: 'BOX_ALREADY_MAPPED' });
            db.palletBoxes.push(b);
        },
        incrementBoxCount: async (tx, id) => { db.pallets.find(p => p.PalletMappingID === id).TotalBoxCount += 1; },
        completeMapping: async (tx, id) => { db.pallets.find(p => p.PalletMappingID === id).Status = 'COMPLETED'; }
    };

    return { db, repository, preBinning, palletMapping };
}

/** One source row as returned by the ST request details query. */
function sourceRow(overrides = {}) {
    return {
        DocNum: 9001, DocEntry: 501, DocDate: '2026-12-10', RequestNo: 7001, LineNum: 0, BaseEntry: 301, BaseLine: 0,
        ItemCode: 'FG001', ItemName: 'Dhoti White', RequestedQty: 30, TransferredQty: 30, PendingQty: 0, Unit: 'PCS',
        FromWarehouse: 'ASRS', ToWarehouse: 'TRANSIT', ...overrides
    };
}

module.exports = { createFake, sourceRow };
