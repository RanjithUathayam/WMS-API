jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(fn => fn({})) } }));
jest.mock('../repository/stockTransferRepository');
jest.mock('../repository/preBinningRepository');
jest.mock('../repository/palletMappingRepository');
jest.mock('../repository/locationRepository');
jest.mock('../service/locationMappingService', () => ({
    LocationMappingError: class extends Error {}, mapPalletInTransaction: jest.fn()
}));
jest.mock('../service/sapStockTransferService', () => ({ postStockTransfer: jest.fn() }));

const { createFake, sourceRow } = require('./stockTransferFake');
const { PickingError } = require('../service/pickingCommon');
const { mapPalletInTransaction } = require('../service/locationMappingService');
const sap = require('../service/sapStockTransferService');
const service = require('../service/stockTransferService');

const USER = { UserName: 'operator1' };
const MANAGER = { UserName: 'manager1' };
let db;
let unit;

beforeEach(() => {
    jest.clearAllMocks();
    const fake = createFake();
    db = fake.db;
    unit = 0;
    for (const [name, impl] of [['stockTransferRepository', fake.repository], ['preBinningRepository', fake.preBinning], ['palletMappingRepository', fake.palletMapping]]) {
        const mock = require(`../repository/${name}`);
        Object.keys(impl).forEach(fn => mock[fn].mockImplementation(impl[fn]));
    }
    require('../repository/locationRepository').getWarehouses.mockResolvedValue(
        ['ASRS', 'TRANSIT', 'DISPATCH'].map(whsCode => ({ whsCode, whsName: whsCode })));
    sap.postStockTransfer.mockResolvedValue({ docEntry: 88, docNum: 8800, created: true });
    mapPalletInTransaction.mockResolvedValue({});
    db.source = [sourceRow(), sourceRow({ LineNum: 1, BaseLine: 1, ItemCode: 'FG002', ItemName: 'Towel', RequestedQty: 10, TransferredQty: 10 })];
});

const start = (docEntry = 501) => service.startTransferAsync({ docEntry, fromWarehouse: 'ASRS', toWarehouse: 'TRANSIT' }, USER);
const qr = (itemCode, qty, unique = `U${++unit}`) => `${itemCode}|FG|GRN1|DHOTI|${unique}|${qty}`;
const item = (id, box, code, qty, unique) => service.scanItemAsync(id, { boxNumber: box, itemQr: qr(code, qty, unique) }, USER);

async function pack(id, box, contents) {
    await service.scanBoxAsync(id, { boxNumber: box }, USER);
    for (const [code, qty] of contents) await item(id, box, code, qty);
    await service.completeBoxAsync(id, { boxNumber: box }, USER);
}

async function toDispatched() {
    const { transferId: id } = await start();
    await pack(id, 'BX1', [['FG001', 20], ['FG002', 10]]);
    await pack(id, 'BX2', [['FG001', 10]]);
    await service.checkQuantityAsync(id, USER);
    await service.generateDocumentsAsync(id, { dispatchWarehouse: 'DISPATCH' }, USER);
    await service.dispatchAsync(id, USER);
    return id;
}

async function toMismatch() {
    const { transferId: id } = await start();
    await pack(id, 'BX1', [['FG001', 25], ['FG002', 10]]);
    const check = await service.checkQuantityAsync(id, USER);
    return { id, check };
}

test('complete flow: match, DC + SAP Stock Transfer, dispatch, receipt as pre-binning, putaway, closed', async () => {
    const id = await toDispatched();
    let t = await service.getTransferAsync(id);
    expect(t).toMatchObject({ status: 'DISPATCHED', dcNumber: 'STDC000001', sapTransferDocNum: 8800, dispatchedBoxCount: 2, dispatchWarehouse: 'DISPATCH' });
    expect(sap.postStockTransfer).toHaveBeenCalledWith(expect.objectContaining({
        Reference2: 'ST000001', FromWarehouse: 'TRANSIT', ToWarehouse: 'DISPATCH',
        StockTransferLines: [
            { ItemCode: 'FG001', Quantity: 30, FromWarehouseCode: 'TRANSIT', WarehouseCode: 'DISPATCH' },
            { ItemCode: 'FG002', Quantity: 10, FromWarehouseCode: 'TRANSIT', WarehouseCode: 'DISPATCH' }
        ]
    }));

    const received = await service.receiveBoxAsync(id, { boxNumber: 'BX1' }, USER);
    expect(received).toMatchObject({ totalQty: 30, receivedBoxCount: 1, dispatchedBoxCount: 2 });
    await service.receiveBoxAsync(id, { boxNumber: 'BX2' }, USER);
    await service.completeReceiptAsync(id, USER);
    expect(db.prebin).toEqual([
        expect.objectContaining({ BoxNumber: 'BX1', WarehouseCode: 'DISPATCH', TotalQty: 30, Status: 'COMPLETED' }),
        expect.objectContaining({ BoxNumber: 'BX2', WarehouseCode: 'DISPATCH', TotalQty: 10, Status: 'COMPLETED' })
    ]);

    const first = await service.putawayAsync(id, { palletId: 'P1', locationCode: 'A-01', boxNumbers: ['BX1'] }, USER);
    expect(first).toMatchObject({ boxCount: 1, pendingBoxCount: 1, closed: false });
    await expect(service.putawayAsync(id, { palletId: 'P1', locationCode: 'A-02' }, USER)).rejects.toMatchObject({ code: 'PALLET_IN_USE' });
    const last = await service.putawayAsync(id, { palletId: 'P2', locationCode: 'A-02' }, USER);
    expect(last.closed).toBe(true);
    expect(mapPalletInTransaction).toHaveBeenCalledTimes(2);
    t = await service.getTransferAsync(id);
    expect(t.status).toBe('CLOSED');
});

describe('document selection', () => {
    test('lists documents per warehouse pair and resumes a started one', async () => {
        const first = await start();
        expect(await start()).toEqual({ ...first, resumed: true });
        const list = await service.getDocumentsAsync({ fromWarehouse: 'ASRS', toWarehouse: 'TRANSIT' });
        expect(list.documents).toHaveLength(1);
        expect(list.documents[0]).toMatchObject({ docNum: 9001, totalRequestedQty: 40, transferNumber: 'ST000001' });
        expect((await service.getDocumentsAsync({ fromWarehouse: 'ASRS', toWarehouse: 'OTHER' })).documents).toEqual([]);
    });

    test('a request line split over two transfer lines counts its Requested Qty once', async () => {
        db.source = [sourceRow({ TransferredQty: 10 }), sourceRow({ LineNum: 1, TransferredQty: 20 })];
        const { documents } = await service.getDocumentsAsync({ fromWarehouse: 'ASRS', toWarehouse: 'TRANSIT' });
        expect(documents[0].lines).toEqual([expect.objectContaining({ requestedQty: 30, transferredQty: 30 })]);
    });
});

describe('scanning rules', () => {
    test('no item without an open box, one open box at a time, no empty box', async () => {
        const { transferId: id } = await start();
        await expect(item(id, 'BX1', 'FG001', 1)).rejects.toMatchObject({ code: 'BOX_NOT_OPEN' });
        await service.scanBoxAsync(id, { boxNumber: 'BX1' }, USER);
        await expect(service.scanBoxAsync(id, { boxNumber: 'BX2' }, USER)).rejects.toMatchObject({ code: 'BOX_STILL_OPEN' });
        await expect(service.completeBoxAsync(id, { boxNumber: 'BX1' }, USER)).rejects.toMatchObject({ code: 'BOX_EMPTY' });
        await expect(service.checkQuantityAsync(id, USER)).rejects.toMatchObject({ code: 'BOX_STILL_OPEN' });
    });

    test('rejects foreign items, repeated labels, malformed QRs and used boxes', async () => {
        const { transferId: id } = await start();
        db.prebin.push({ BoxNumber: 'OLD', Status: 'COMPLETED' });
        await expect(service.scanBoxAsync(id, { boxNumber: 'OLD' }, USER)).rejects.toMatchObject({ code: 'BOX_ALREADY_USED' });
        await service.scanBoxAsync(id, { boxNumber: 'BX1' }, USER);
        await expect(item(id, 'BX1', 'NOPE', 1)).rejects.toMatchObject({ code: 'ITEM_NOT_IN_DOCUMENT' });
        await item(id, 'BX1', 'fg001', 5, 'SAME');
        await expect(item(id, 'BX1', 'FG001', 5, 'SAME')).rejects.toMatchObject({ code: 'ITEM_ALREADY_SCANNED' });
        await expect(service.scanItemAsync(id, { boxNumber: 'BX1', itemQr: 'FG001', qty: 5 }, USER)).rejects.toMatchObject({ code: 'INVALID_QR_FORMAT' });
        await service.completeBoxAsync(id, { boxNumber: 'BX1' }, USER);
        await expect(service.scanBoxAsync(id, { boxNumber: 'bx1' }, USER)).rejects.toMatchObject({ code: 'BOX_ALREADY_SCANNED' });
    });

    test('a removed box can be scanned again', async () => {
        const { transferId: id } = await start();
        await pack(id, 'BX1', [['FG001', 5]]);
        await service.removeBoxAsync(id, { boxNumber: 'BX1' }, USER);
        expect((await service.getTransferAsync(id)).items[0].scannedQty).toBe(0);
        await pack(id, 'BX1', [['FG001', 30]]);
    });
});

describe('quantity mismatch', () => {
    test('blocks the next document and the DC until a manager approves; DC uses the scanned quantity', async () => {
        db.source.push(sourceRow({ DocEntry: 502, DocNum: 9002, BaseEntry: 302 }));
        const { id, check } = await toMismatch();
        expect(check).toMatchObject({ matched: false, mismatches: [{ itemCode: 'FG001', requestedQty: 30, scannedQty: 25, differenceQty: -5 }] });
        await expect(start(502)).rejects.toMatchObject({ code: 'ST_BLOCKED' });
        await expect(service.generateDocumentsAsync(id, { dispatchWarehouse: 'DISPATCH' }, USER)).rejects.toMatchObject({ code: 'INVALID_STATUS' });

        await expect(service.requestApprovalAsync(id, { remarks: 'x' }, USER)).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
        await expect(service.requestApprovalAsync(id, { reasonCode: 'SHORT_STOCK', remarks: ' ' }, USER)).rejects.toMatchObject({ code: 'REMARKS_REQUIRED' });
        await service.requestApprovalAsync(id, { reasonCode: 'SHORT_STOCK', remarks: '5 missing' }, USER);
        await expect(start(502)).rejects.toMatchObject({ code: 'ST_BLOCKED' });

        await service.decideApprovalAsync(id, { decision: 'APPROVED' }, MANAGER);
        expect((await service.getTransferAsync(id)).approvals[0]).toMatchObject({ status: 'APPROVED', decidedBy: 'manager1', reason: 'Short stock' });
        await expect(start(502)).resolves.toMatchObject({ resumed: false });
        await service.generateDocumentsAsync(id, { dispatchWarehouse: 'DISPATCH' }, USER);
        expect(sap.postStockTransfer.mock.calls[0][0].StockTransferLines[0].Quantity).toBe(25);
    });

    test('rejection returns to scanning, keeps the block, and a matching recount lifts it', async () => {
        const { id } = await toMismatch();
        await service.requestApprovalAsync(id, { reasonCode: 'OTHER', remarks: 'check' }, USER);
        await expect(service.decideApprovalAsync(id, { decision: 'REJECTED' }, MANAGER)).rejects.toMatchObject({ code: 'REMARKS_REQUIRED' });
        await service.decideApprovalAsync(id, { decision: 'REJECTED', remarks: 'recount' }, MANAGER);
        expect(await service.getTransferAsync(id)).toMatchObject({ status: 'SCANNING', mismatchBlock: true });
        await pack(id, 'BX2', [['FG001', 5]]);
        expect((await service.checkQuantityAsync(id, USER)).matched).toBe(true);
        expect(await service.getTransferAsync(id)).toMatchObject({ status: 'VERIFIED', mismatchBlock: false });
    });

    test('scanning more than requested is a mismatch too', async () => {
        const { transferId: id } = await start();
        await pack(id, 'BX1', [['FG001', 31], ['FG002', 10]]);
        expect((await service.checkQuantityAsync(id, USER)).mismatches[0].differenceQty).toBe(1);
    });
});

describe('documents', () => {
    async function verified() {
        const { transferId: id } = await start();
        await pack(id, 'BX1', [['FG001', 30], ['FG002', 10]]);
        await service.checkQuantityAsync(id, USER);
        return id;
    }

    test('validates the Dispatch Warehouse', async () => {
        const id = await verified();
        await expect(service.generateDocumentsAsync(id, {}, USER)).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        await expect(service.generateDocumentsAsync(id, { dispatchWarehouse: 'XX' }, USER)).rejects.toMatchObject({ code: 'INVALID_WAREHOUSE' });
        await expect(service.generateDocumentsAsync(id, { dispatchWarehouse: 'TRANSIT' }, USER)).rejects.toMatchObject({ code: 'SAME_WAREHOUSE' });
    });

    test('an SAP failure keeps the DC; retry continues with the same DC and warehouse', async () => {
        const id = await verified();
        sap.postStockTransfer.mockRejectedValueOnce(new PickingError('SAP_UNREACHABLE', 'SAP is down.'));
        await expect(service.generateDocumentsAsync(id, { dispatchWarehouse: 'DISPATCH' }, USER)).rejects.toMatchObject({ code: 'SAP_STOCK_TRANSFER_FAILED' });
        expect(await service.getTransferAsync(id)).toMatchObject({ status: 'DC_CREATED', dcNumber: 'STDC000001', lastError: 'SAP is down.' });
        await expect(service.dispatchAsync(id, USER)).rejects.toMatchObject({ code: 'INVALID_STATUS' });
        await service.generateDocumentsAsync(id, { dispatchWarehouse: 'ASRS' }, USER);
        expect(await service.getTransferAsync(id)).toMatchObject({ status: 'READY', dispatchWarehouse: 'DISPATCH', lastError: null });
    });

    test('a second call while SAP is being called is refused', async () => {
        const id = await verified();
        let release;
        sap.postStockTransfer.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
        const running = service.generateDocumentsAsync(id, { dispatchWarehouse: 'DISPATCH' }, USER);
        await new Promise(resolve => setImmediate(resolve));
        await expect(service.generateDocumentsAsync(id, {}, USER)).rejects.toMatchObject({ code: 'TRANSFER_PROCESSING' });
        release({ docEntry: 1, docNum: 2, created: true });
        await running;
        expect(sap.postStockTransfer).toHaveBeenCalledTimes(1);
    });
});

describe('receipt', () => {
    test('holds until the box counts match; unknown and repeated boxes are refused', async () => {
        const id = await toDispatched();
        await service.receiveBoxAsync(id, { boxNumber: 'BX1' }, USER);
        await expect(service.receiveBoxAsync(id, { boxNumber: 'BX1' }, USER)).rejects.toMatchObject({ code: 'BOX_ALREADY_SCANNED' });
        await expect(service.receiveBoxAsync(id, { boxNumber: 'BX9' }, USER)).rejects.toMatchObject({ code: 'BOX_NOT_IN_TRANSFER' });
        await expect(service.completeReceiptAsync(id, USER)).rejects.toMatchObject({ code: 'BOX_COUNT_MISMATCH', data: { missingBoxes: ['BX2'] } });
        expect(db.prebin).toHaveLength(0);
        await expect(service.putawayAsync(id, { palletId: 'P1', locationCode: 'A' }, USER)).rejects.toMatchObject({ code: 'INVALID_STATUS' });
    });
});
