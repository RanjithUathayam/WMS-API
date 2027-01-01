jest.mock('../config/database', () => ({
    sequelize: { transaction: jest.fn(fn => fn({})) }
}));
jest.mock('../repository/rackRepository');
jest.mock('../repository/preBinningRepository');
jest.mock('../service/settingsService');

const repository = require('../repository/rackRepository');
const service = require('../service/rackService');
const settingsService = require('../service/settingsService');

// No master data: a rack is just (warehouse, scanned rack code).
const RACK = { WarehouseCode: 'WH1', LocationCode: 'WH1-A-005' };
const OTHER_RACK = { WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' };
const ITEM = { ItemCode: 'ITM-1', ItemName: 'Widget', ItemGroup: 'GRP' };
const TAG_QR = 'ITM-1|T1|GRN1|GRP|0001|2';
const TAG_QR_2 = 'ITM-1|T1|GRN1|GRP|0002|3';

beforeEach(() => {
    jest.clearAllMocks();
    settingsService.isRackStoreTagValidationEnabled.mockResolvedValue(true);
    repository.findWarehouse.mockImplementation(async (code) => (String(code).toUpperCase() === 'WH1' || String(code).toUpperCase() === 'WH2')
        ? { whsCode: String(code).toUpperCase(), whsName: 'Warehouse ' + code } : null);
    repository.lockRack.mockResolvedValue(undefined);
    repository.findItem.mockResolvedValue(ITEM);
    repository.findRackStockRow.mockResolvedValue(null);
    repository.findTag.mockResolvedValue(null);
    repository.getRackStock.mockResolvedValue([]);
    repository.findTransactionByClientRequestId.mockResolvedValue(null);
    repository.lockRackStockRow.mockResolvedValue(null);
    repository.lockTag.mockResolvedValue(null);
    repository.insertRackStockRow.mockImplementation(async (tx, r) => ({ RackInventoryID: 77, Quantity: r.quantity }));
    repository.insertTransaction.mockImplementation(async (tx, h) => ({
        RackTransactionID: 900, TransactionNo: h.transactionType === 'STORE' ? 'RS00000900' : 'RP00000900',
        TransactionType: h.transactionType, LocationCode: h.locationCode,
        WarehouseCode: h.warehouseCode, TotalLines: h.totalLines, TotalQty: h.totalQty,
        CreatedBy: h.createdBy, CreatedAt: '2026-10-21T10:00:00Z'
    }));
});

describe('parseItemScan', () => {
    test('parses a pre-binning label as a tagged line with the QR quantity', () => {
        expect(service.parseItemScan(TAG_QR)).toMatchObject({
            itemCode: 'ITM-1', grnNo: 'GRN1', uniqueNumber: '0001', itemGroup: 'GRP', qty: 2, tagged: true
        });
    });

    test('drops the unit of measure from the QR quantity in ATTM OTC', () => {
        expect(service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|8.5 MTR', 'ATTM OTC')).toMatchObject({
            itemCode: 'MAX44WHFAB', itemType: 'ST', grnNo: '25265', itemGroup: 'SHIRTINGS',
            uniqueNumber: '11', qty: 8.5, tagged: true
        });
        expect(service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|8 MTR', 'ATTM OTC')).toMatchObject({ qty: 8 });
        expect(service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|12|10MTR', ' attm  otc ')).toMatchObject({ qty: 10 });
    });

    test('ATTM OTC still accepts the old format (plain number)', () => {
        expect(service.parseItemScan('VLRDCF3841004|ST|498|SHIRT|1|1', 'ATTM OTC')).toMatchObject({ qty: 1 });
    });

    test('rejects a quantity with a unit in any other warehouse', () => {
        expect(() => service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|8.5 MTR', 'WH1')).toThrow(expect.objectContaining({ code: 'QR_FORMAT_NOT_ALLOWED' }));
        expect(() => service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|8.5 MTR', 'ATTM')).toThrow(expect.objectContaining({ code: 'QR_FORMAT_NOT_ALLOWED' }));
        expect(() => service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|8.5 MTR')).toThrow(expect.objectContaining({ code: 'QR_FORMAT_NOT_ALLOWED' }));
    });

    test('other warehouses accept the old format', () => {
        expect(service.parseItemScan(TAG_QR, 'WH1')).toMatchObject({ qty: 2, tagged: true });
    });

    test('rejects a quantity that is only a unit', () => {
        expect(() => service.parseItemScan('MAX44WHFAB|ST|25265|SHIRTINGS|11|MTR', 'ATTM OTC')).toThrow(expect.objectContaining({ code: 'INVALID_ITEM_QR' }));
    });

    test('scan item in a non-ATTM/OTC warehouse rejects a unit label', async () => {
        await expect(service.scanItemAsync({ mode: 'STORE', whsCode: 'WH1', rackCode: 'WH1-A-005', itemQr: 'ITM-1|T1|GRN1|GRP|0001|2 MTR' }))
            .rejects.toMatchObject({ code: 'QR_FORMAT_NOT_ALLOWED' });
    });

    test('save in a non-ATTM/OTC warehouse rejects a unit label', async () => {
        await expect(service.saveAsync({ mode: 'STORE', whsCode: 'WH1', rackCode: 'WH1-A-005', items: [{ itemQr: 'ITM-1|T1|GRN1|GRP|0001|2 MTR' }] }, { userName: 'u' }))
            .rejects.toMatchObject({ code: 'QR_FORMAT_NOT_ALLOWED' });
    });

    test('treats a bare item code as untagged with no quantity', () => {
        expect(service.parseItemScan('  ITM-1 ')).toMatchObject({ itemCode: 'ITM-1', tagged: false, qty: null });
    });

    test('rejects a malformed label', () => {
        expect(() => service.parseItemScan('ITM-1|T1|GRN1')).toThrow(expect.objectContaining({ code: 'INVALID_ITEM_QR' }));
    });

    test('rejects a label with a non-positive quantity', () => {
        expect(() => service.parseItemScan('ITM-1|T1|GRN1|GRP|0001|0')).toThrow(expect.objectContaining({ code: 'INVALID_ITEM_QR' }));
    });
});

describe('scanRackAsync', () => {
    test('requires a warehouse', async () => {
        await expect(service.scanRackAsync({ mode: 'STORE', rackCode: 'WH1-A-005' })).rejects.toMatchObject({ code: 'WAREHOUSE_REQUIRED' });
    });

    test('rejects an unknown or inactive SAP warehouse', async () => {
        await expect(service.scanRackAsync({ whsCode: 'NOPE', mode: 'STORE', rackCode: 'WH1-A-005' }))
            .rejects.toMatchObject({ code: 'INVALID_WAREHOUSE' });
    });

    test('uses the canonical warehouse code and an upper-cased rack code', async () => {
        const result = await service.scanRackAsync({ whsCode: 'wh1', mode: 'STORE', rackCode: ' thdw-a01 ' });
        expect(result.rack).toEqual({ rackCode: 'THDW-A01', warehouseCode: 'WH1' });
        expect(repository.getRackStock).toHaveBeenCalledWith('WH1', 'THDW-A01');
    });

    test('rejects an invalid mode', async () => {
        await expect(service.scanRackAsync({ whsCode: 'WH1', mode: 'MOVE', rackCode: 'WH1-A-005' })).rejects.toMatchObject({ code: 'INVALID_MODE' });
    });

    test('accepts any new rack code without master data (empty stock)', async () => {
        const result = await service.scanRackAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'BRAND-NEW-RACK' });
        expect(result).toMatchObject({ mode: 'STORE', rack: { rackCode: 'BRAND-NEW-RACK', warehouseCode: 'WH1' }, stock: [], totalQty: 0 });
    });

    test('rejects an item label scanned into the rack field', async () => {
        await expect(service.scanRackAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: TAG_QR })).rejects.toMatchObject({ code: 'INVALID_RACK_QR' });
    });

    test('rejects a blank rack code', async () => {
        await expect(service.scanRackAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: '   ' })).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('rejects picking from an empty rack', async () => {
        await expect(service.scanRackAsync({ whsCode: 'WH1', mode: 'pick', rackCode: 'WH1-A-005' })).rejects.toMatchObject({ code: 'RACK_EMPTY' });
    });

    test('returns current rack stock', async () => {
        repository.getRackStock.mockResolvedValue([{ RackInventoryID: 1, ItemCode: 'ITM-1', ItemName: 'Widget', Quantity: '4.000' }]);
        const result = await service.scanRackAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005' });
        expect(result.stock).toEqual([expect.objectContaining({ itemCode: 'ITM-1', quantity: 4 })]);
        expect(result.totalQty).toBe(4);
    });
});

describe('scanItemAsync', () => {
    test('rejects an item missing from the item master', async () => {
        repository.findItem.mockResolvedValue(null);
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: 'XX' })).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
    });

    test('store: returns the tagged line with the rack quantity', async () => {
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 3 });
        const result = await service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: TAG_QR });
        expect(result.item).toMatchObject({ itemCode: 'ITM-1', itemName: 'Widget', qty: 2, availableQty: 3, tagged: true, itemQr: TAG_QR });
    });

    test('store: untagged item defaults to qty 1', async () => {
        const result = await service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: 'ITM-1' });
        expect(result.item).toMatchObject({ qty: 1, tagged: false, itemQr: null });
    });

    test('store: rejects a label already stored in a rack', async () => {
        repository.findTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: TAG_QR }))
            .rejects.toMatchObject({ code: 'TAG_ALREADY_STORED' });
    });

    test('store: validation OFF accepts a label already stored in a rack', async () => {
        settingsService.isRackStoreTagValidationEnabled.mockResolvedValue(false);
        repository.findTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: TAG_QR }))
            .resolves.toMatchObject({ item: { qty: 2, tagged: true } });
    });

    test('pick: validation OFF does not relax the picking checks', async () => {
        settingsService.isRackStoreTagValidationEnabled.mockResolvedValue(false);
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 10 });
        repository.findTag.mockResolvedValue({ Status: 'PICKED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-005' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: TAG_QR }))
            .rejects.toMatchObject({ code: 'TAG_ALREADY_PICKED' });
    });

    test('store: a previously picked label can be stored again', async () => {
        repository.findTag.mockResolvedValue({ Status: 'PICKED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', itemQr: TAG_QR })).resolves.toBeTruthy();
    });

    test('pick: rejects an item the rack does not hold', async () => {
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: 'ITM-1' }))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });

    test('pick: rejects a label stored in a different rack', async () => {
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 10 });
        repository.findTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: TAG_QR }))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });

    test('pick: rejects a label already picked', async () => {
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 10 });
        repository.findTag.mockResolvedValue({ Status: 'PICKED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-005' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: TAG_QR }))
            .rejects.toMatchObject({ code: 'TAG_ALREADY_PICKED' });
    });

    test('pick: counts quantity already in the unsaved list against rack stock', async () => {
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 3 });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: TAG_QR, scannedQty: 2 }))
            .rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', data: { availableQty: 3, requestedQty: 4 } });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', itemQr: TAG_QR, scannedQty: 1 }))
            .resolves.toMatchObject({ item: { qty: 2, availableQty: 3 } });
    });
});

describe('saveAsync — validation', () => {
    test('rejects an empty item list', async () => {
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [] }, { UserName: 'op' }))
            .rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('rejects the same label scanned twice', async () => {
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }, { itemQr: TAG_QR }] }, { UserName: 'op' }))
            .rejects.toMatchObject({ code: 'DUPLICATE_SCAN' });
    });

    test('rejects a non-positive or over-precise untagged quantity', async () => {
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemCode: 'ITM-1', qty: 0 }] }, {}))
            .rejects.toMatchObject({ code: 'INVALID_QTY' });
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemCode: 'ITM-1', qty: 1.2345 }] }, {}))
            .rejects.toMatchObject({ code: 'INVALID_QTY' });
    });

    test('returns the original transaction for a repeated clientRequestId without touching inventory', async () => {
        repository.findTransactionByClientRequestId.mockResolvedValue({
            RackTransactionID: 900, TransactionNo: 'RS00000900', TransactionType: 'STORE', LocationCode: 'WH1-A-005', TotalLines: 1, TotalQty: 2
        });
        repository.getTransactionDetails.mockResolvedValue([{ LineNum: 1, ItemCode: 'ITM-1', Qty: 2, QtyBefore: 0, QtyAfter: 2 }]);

        const result = await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', clientRequestId: 'abc', items: [{ itemQr: TAG_QR }] }, { UserName: 'op' });

        expect(result).toMatchObject({ duplicate: true, transactionNo: 'RS00000900' });
        expect(repository.lockRack).not.toHaveBeenCalled();
        expect(repository.setRackStockQty).not.toHaveBeenCalled();
    });

    test('a concurrent duplicate Save (unique-index race) also resolves to the original transaction', async () => {
        const dupError = new Error('dup');
        dupError.isDuplicateClientRequest = true;
        repository.insertTransaction.mockRejectedValue(dupError);
        repository.findTransactionByClientRequestId
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ RackTransactionID: 900, TransactionNo: 'RS00000900', TransactionType: 'STORE', TotalLines: 1, TotalQty: 2 });
        repository.getTransactionDetails.mockResolvedValue([]);

        const result = await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', clientRequestId: 'abc', items: [{ itemQr: TAG_QR }] }, {});
        expect(result).toMatchObject({ duplicate: true });
    });
});

describe('getWarehousesAsync', () => {
    test('maps SAP warehouses', async () => {
        repository.getRackWarehouses.mockResolvedValue([{ whsCode: 'WH1', whsName: 'Main' }, { whsCode: 'WH9', whsName: null }]);
        await expect(service.getWarehousesAsync()).resolves.toEqual([
            { warehouseCode: 'WH1', warehouseName: 'Main' },
            { warehouseCode: 'WH9', warehouseName: 'WH9' }
        ]);
    });
});

describe('saveAsync — store', () => {
    test('rejects a save for an unknown/inactive warehouse', async () => {
        await expect(service.saveAsync({ whsCode: 'NOPE', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'INVALID_WAREHOUSE' });
        expect(repository.insertTransaction).not.toHaveBeenCalled();
    });

    test('rejects a save without a warehouse', async () => {
        await expect(service.saveAsync({ mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'WAREHOUSE_REQUIRED' });
    });

    test('creates the stock row, writes header/details and marks labels STORED', async () => {
        const result = await service.saveAsync({
            whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', clientRequestId: 'r1', deviceId: 'HHT-1',
            items: [{ itemQr: TAG_QR }, { itemQr: TAG_QR_2 }]
        }, { UserName: 'op' });

        expect(repository.lockRack).toHaveBeenCalledWith({}, 'WH1', 'WH1-A-005');
        expect(repository.lockRackStockRow).toHaveBeenCalledWith({}, 'WH1', 'WH1-A-005', 'ITM-1');
        expect(repository.insertRackStockRow).toHaveBeenCalledWith({}, expect.objectContaining({ warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-1', quantity: 5, createdBy: 'op' }));
        expect(repository.insertTransaction).toHaveBeenCalledWith({}, expect.objectContaining({
            transactionType: 'STORE', warehouseCode: 'WH1', locationCode: 'WH1-A-005', totalLines: 2, totalQty: 5, clientRequestId: 'r1', deviceId: 'HHT-1', createdBy: 'op'
        }));
        expect(repository.upsertTag).toHaveBeenCalledTimes(2);
        expect(repository.upsertTag).toHaveBeenCalledWith({}, expect.objectContaining({ uniqueNumber: '0001', status: 'STORED', warehouseCode: 'WH1', locationCode: 'WH1-A-005' }));
        expect(result.items.map(i => [i.qtyBefore, i.qtyAfter])).toEqual([[0, 2], [2, 5]]);
        expect(result).toMatchObject({ mode: 'STORE', transactionNo: 'RS00000900', totalQty: 5, duplicate: false });
    });

    test('adds to an existing stock row', async () => {
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: '10.000' });
        await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemCode: 'ITM-1', qty: 2.5 }] }, { UserName: 'op' });
        expect(repository.setRackStockQty).toHaveBeenCalledWith({}, 11, expect.objectContaining({ quantity: 12.5 }));
        expect(repository.insertRackStockRow).not.toHaveBeenCalled();
    });

    test('rejects (and rolls back) when a label was stored by someone else in the meantime', async () => {
        repository.lockTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'TAG_ALREADY_STORED' });
        expect(repository.insertTransactionDetail).not.toHaveBeenCalled();
    });

    test('validation OFF: a label already stored elsewhere is saved and its qty added', async () => {
        settingsService.isRackStoreTagValidationEnabled.mockResolvedValue(false);
        repository.lockTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-006' });
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: '10.000' });
        const result = await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, { UserName: 'op' });
        expect(repository.setRackStockQty).toHaveBeenCalledWith({}, 11, expect.objectContaining({ quantity: 12 }));
        expect(repository.upsertTag).toHaveBeenCalledWith({}, expect.objectContaining({ uniqueNumber: '0001', status: 'STORED', locationCode: 'WH1-A-005' }));
        expect(result).toMatchObject({ totalQty: 2, duplicate: false });
    });

    test('validation OFF: still rejects the same label twice in one save', async () => {
        settingsService.isRackStoreTagValidationEnabled.mockResolvedValue(false);
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }, { itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'DUPLICATE_SCAN' });
    });

    test('stores into a brand-new rack (first store creates its inventory)', async () => {
        const result = await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'thdw-a01', items: [{ itemCode: 'ITM-1', qty: 4 }] }, { UserName: 'op' });
        expect(repository.insertRackStockRow).toHaveBeenCalledWith({}, expect.objectContaining({ warehouseCode: 'WH1', locationCode: 'THDW-A01', quantity: 4 }));
        expect(result).toMatchObject({ rackCode: 'THDW-A01', warehouseCode: 'WH1', totalQty: 4 });
    });
});

describe('saveAsync — pick', () => {
    test('deducts stock and marks labels PICKED', async () => {
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: 10 });
        repository.lockTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'WH1-A-005' });

        const result = await service.saveAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }, { itemCode: 'ITM-1', qty: 1 }] }, { UserName: 'op' });

        expect(repository.setRackStockQty).toHaveBeenCalledWith({}, 11, expect.objectContaining({ quantity: 7 }));
        expect(repository.upsertTag).toHaveBeenCalledWith({}, expect.objectContaining({ status: 'PICKED' }));
        expect(result.items.map(i => [i.qtyBefore, i.qtyAfter])).toEqual([[10, 8], [8, 7]]);
        expect(result.transactionNo).toBe('RP00000900');
    });

    test('rejects picking more than the rack holds (aggregated across lines)', async () => {
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: 2 });
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', items: [{ itemCode: 'ITM-1', qty: 1 }, { itemCode: 'itm-1', qty: 2 }] }, {}))
            .rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', data: { availableQty: 2, requestedQty: 3 } });
        expect(repository.setRackStockQty).not.toHaveBeenCalled();
    });

    test('rejects an item the rack does not hold', async () => {
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', items: [{ itemCode: 'ITM-1', qty: 1 }] }, {}))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });

    test('rejects a label that belongs to another rack', async () => {
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: 10 });
        repository.lockTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: OTHER_RACK.WarehouseCode, LocationCode: OTHER_RACK.LocationCode });
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });

    test('rejects a label stored in the same rack code of another warehouse', async () => {
        repository.lockRackStockRow.mockResolvedValue({ RackInventoryID: 11, Quantity: 10 });
        repository.lockTag.mockResolvedValue({ Status: 'STORED', WarehouseCode: 'WH2', LocationCode: 'WH1-A-005' });
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'WH1-A-005', items: [{ itemQr: TAG_QR }] }, {}))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });
});

describe('history', () => {
    test('lists with paging defaults and normalized filters', async () => {
        repository.listTransactions.mockResolvedValue({ rows: [], total: 0 });
        const result = await service.listHistoryAsync({ whsCode: 'WH1', mode: 'store', fromDate: '2026-10-01' });
        expect(repository.listTransactions).toHaveBeenCalledWith(expect.objectContaining({ transactionType: 'STORE', warehouseCode: 'WH1', fromDate: '2026-10-01', offset: 0, limit: 50 }));
        expect(result).toMatchObject({ page: 1, pageSize: 50, total: 0 });
    });

    test('rejects a malformed date', async () => {
        await expect(service.listHistoryAsync({ fromDate: '21/10/2026' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    });

    test('returns 404 for an unknown transaction', async () => {
        repository.findTransactionById.mockResolvedValue(null);
        await expect(service.getHistoryAsync('5')).rejects.toMatchObject({ code: 'TRANSACTION_NOT_FOUND' });
    });
});

describe('label identity = ItemType + GRNNo + UniqueNumber', () => {
    const PO_QR = 'ITM-1|PO|2402|GRP|12|5';
    const ST_QR = 'ITM-1|ST|2402|GRP|12|5';

    test('scan item looks the label up by ItemType/GRNNo/UniqueNumber', async () => {
        await service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'R1', itemQr: PO_QR });
        expect(repository.findTag).toHaveBeenCalledWith(expect.objectContaining({ itemType: 'PO', grnNo: '2402', uniqueNumber: '12' }));
    });

    test('scan item rejects a label already stored in another rack at scan time', async () => {
        repository.findTag.mockResolvedValue({ ItemType: 'PO', ItemCode: 'ITM-1', Status: 'STORED', WarehouseCode: 'WH1', LocationCode: '01091991' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: '01091981', itemQr: PO_QR }))
            .rejects.toMatchObject({ code: 'TAG_ALREADY_STORED', message: expect.stringContaining('01091991') });
    });

    test('the same GRN/unique number with a different type is a different label in one save', async () => {
        await service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'R1', items: [{ itemQr: PO_QR }, { itemQr: ST_QR }] }, { UserName: 'op' });
        expect(repository.upsertTag).toHaveBeenCalledTimes(2);
        expect(repository.upsertTag).toHaveBeenCalledWith({}, expect.objectContaining({ itemType: 'PO', grnNo: '2402', uniqueNumber: '12' }));
        expect(repository.upsertTag).toHaveBeenCalledWith({}, expect.objectContaining({ itemType: 'ST', grnNo: '2402', uniqueNumber: '12' }));
    });

    test('the same ItemType/GRN/unique scanned twice in one save is a duplicate', async () => {
        await expect(service.saveAsync({ whsCode: 'WH1', mode: 'STORE', rackCode: 'R1', items: [{ itemQr: PO_QR }, { itemQr: 'ITM-1|po|2402|GRP|12|5' }] }, {}))
            .rejects.toMatchObject({ code: 'DUPLICATE_SCAN' });
    });

    test('pick rejects a label that was stored as a different item', async () => {
        repository.findRackStockRow.mockResolvedValue({ RackInventoryID: 1, Quantity: 10 });
        repository.findTag.mockResolvedValue({ ItemType: 'PO', ItemCode: 'OTHER', Status: 'STORED', WarehouseCode: 'WH1', LocationCode: 'R1' });
        await expect(service.scanItemAsync({ whsCode: 'WH1', mode: 'PICK', rackCode: 'R1', itemQr: PO_QR }))
            .rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });
});

describe('deleteRackItemsAsync (web Rack Inventory delete)', () => {
    const STOCK = [
        { RackInventoryID: 11, WarehouseCode: 'WH1', LocationCode: 'WH1-A-005', ItemCode: 'ITM-1', ItemGroup: 'GRP', Quantity: 5 },
        { RackInventoryID: 12, WarehouseCode: 'WH1', LocationCode: 'WH1-A-005', ItemCode: 'ITM-2', ItemGroup: 'GRP', Quantity: 3 }
    ];

    beforeEach(() => {
        repository.lockRackLocationStock.mockResolvedValue(STOCK);
        repository.releaseStoredTags.mockResolvedValue(2);
        repository.setRackStockQty.mockResolvedValue(undefined);
        repository.insertTransactionDetail.mockResolvedValue(undefined);
    });

    test('deletes only the selected item, zeroes its qty, releases its tags and logs a DELETE transaction', async () => {
        const result = await service.deleteRackItemsAsync({
            items: [{ warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'itm-1' }]
        }, { UserName: 'u1' });

        expect(repository.lockRack).toHaveBeenCalledWith(expect.anything(), 'WH1', 'WH1-A-005');
        expect(repository.insertTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            transactionType: 'DELETE', totalLines: 1, totalQty: 5, createdBy: 'u1'
        }));
        expect(repository.setRackStockQty).toHaveBeenCalledTimes(1);
        expect(repository.setRackStockQty).toHaveBeenCalledWith(expect.anything(), 11, expect.objectContaining({ quantity: 0 }));
        expect(repository.insertTransactionDetail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            rackInventoryId: 11, qty: 5, qtyBefore: 5, qtyAfter: 0
        }));
        expect(repository.releaseStoredTags).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ itemCode: 'ITM-1', transactionId: 900 }));
        expect(result.deleted).toEqual([expect.objectContaining({ itemCode: 'ITM-1', qty: 5, labelledPieces: 2 })]);
        expect(result.failed).toEqual([]);
    });

    test('wholeLocation deletes every item in the location in one transaction', async () => {
        const result = await service.deleteRackItemsAsync({
            wholeLocation: true, items: [{ warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-1' }]
        }, { UserName: 'u1' });

        expect(repository.insertTransaction).toHaveBeenCalledTimes(1);
        expect(repository.insertTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ totalLines: 2, totalQty: 8 }));
        expect(repository.setRackStockQty).toHaveBeenCalledTimes(2);
        expect(result.deleted.map(d => d.itemCode)).toEqual(['ITM-1', 'ITM-2']);
    });

    test('an item no longer in the location is reported as failed, the rest still deleted', async () => {
        const result = await service.deleteRackItemsAsync({
            items: [
                { warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-2' },
                { warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-9' }
            ]
        }, { UserName: 'u1' });

        expect(result.deleted.map(d => d.itemCode)).toEqual(['ITM-2']);
        expect(result.failed).toEqual([expect.objectContaining({ itemCode: 'ITM-9', code: 'ITEM_NOT_IN_RACK' })]);
    });

    test('no transaction is written when nothing matches', async () => {
        repository.lockRackLocationStock.mockResolvedValue([]);
        const result = await service.deleteRackItemsAsync({
            wholeLocation: true, items: [{ warehouseCode: 'WH1', locationCode: 'WH1-A-006' }]
        }, { UserName: 'u1' });

        expect(repository.insertTransaction).not.toHaveBeenCalled();
        expect(result.deleted).toEqual([]);
        expect(result.failed).toEqual([expect.objectContaining({ locationCode: 'WH1-A-006', code: 'RACK_EMPTY' })]);
    });

    test('one failing location does not block another', async () => {
        repository.lockRack.mockImplementation(async (tx, whs, rack) => {
            if (rack === 'BAD') throw new Error('lock timeout');
        });
        const result = await service.deleteRackItemsAsync({
            items: [
                { warehouseCode: 'WH1', locationCode: 'BAD', itemCode: 'ITM-1' },
                { warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-1' }
            ]
        }, { UserName: 'u1' });

        expect(result.failed).toEqual([expect.objectContaining({ locationCode: 'BAD', itemCode: 'ITM-1', code: 'INTERNAL_ERROR' })]);
        expect(result.deleted).toEqual([expect.objectContaining({ locationCode: 'WH1-A-005', itemCode: 'ITM-1' })]);
    });

    test('validates the request', async () => {
        await expect(service.deleteRackItemsAsync({ items: [] })).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        await expect(service.deleteRackItemsAsync({ items: [{ warehouseCode: 'WH1', locationCode: 'L1' }] }))
            .rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        const many = Array.from({ length: 501 }, (_, i) => ({ warehouseCode: 'WH1', locationCode: 'L1', itemCode: 'I' + i }));
        await expect(service.deleteRackItemsAsync({ items: many })).rejects.toMatchObject({ code: 'TOO_MANY_LINES' });
    });
});

describe('editRackItemQtyAsync (web Rack Inventory quantity edit)', () => {
    const ROW = { RackInventoryID: 11, WarehouseCode: 'WH1', LocationCode: 'WH1-A-005', ItemCode: 'ITM-1', ItemGroup: 'GRP', Quantity: 5 };
    const BODY = { warehouseCode: 'WH1', locationCode: 'WH1-A-005', itemCode: 'ITM-1', currentQty: 5, newQty: 8 };

    beforeEach(() => {
        repository.lockRack.mockResolvedValue(undefined);
        repository.lockRackStockRow.mockResolvedValue(ROW);
        repository.setRackStockQty.mockResolvedValue(undefined);
        repository.insertTransactionDetail.mockResolvedValue(undefined);
    });

    test.each([[8, 3], [2, 3], [5.125, 0.125]])('sets the qty to %p and logs an EDIT transaction of %p', async (newQty, change) => {
        const result = await service.editRackItemQtyAsync({ ...BODY, newQty }, { UserName: 'u1' });

        expect(repository.lockRack).toHaveBeenCalledWith(expect.anything(), 'WH1', 'WH1-A-005');
        expect(repository.insertTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            transactionType: 'EDIT', totalLines: 1, totalQty: change, createdBy: 'u1'
        }));
        expect(repository.setRackStockQty).toHaveBeenCalledWith(expect.anything(), 11, expect.objectContaining({ quantity: newQty, updatedBy: 'u1' }));
        expect(repository.insertTransactionDetail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            rackInventoryId: 11, qty: change, qtyBefore: 5, qtyAfter: newQty
        }));
        expect(repository.releaseStoredTags).not.toHaveBeenCalled();
        expect(result).toMatchObject({ itemCode: 'ITM-1', qtyBefore: 5, qtyAfter: newQty });
    });

    test('refuses when the stock moved since the user loaded it', async () => {
        repository.lockRackStockRow.mockResolvedValue({ ...ROW, Quantity: 4 });
        await expect(service.editRackItemQtyAsync(BODY, {})).rejects.toMatchObject({ code: 'QTY_CHANGED', data: { currentQty: 4 } });
        expect(repository.insertTransaction).not.toHaveBeenCalled();
        expect(repository.setRackStockQty).not.toHaveBeenCalled();
    });

    test('refuses an item without stock in the location', async () => {
        repository.lockRackStockRow.mockResolvedValue(null);
        await expect(service.editRackItemQtyAsync(BODY, {})).rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
        repository.lockRackStockRow.mockResolvedValue({ ...ROW, Quantity: 0 });
        await expect(service.editRackItemQtyAsync(BODY, {})).rejects.toMatchObject({ code: 'ITEM_NOT_IN_RACK' });
    });

    test('validates the request', async () => {
        for (const newQty of [0, -1, '', 'abc', 1.2345]) {
            await expect(service.editRackItemQtyAsync({ ...BODY, newQty }, {})).rejects.toMatchObject({ code: 'INVALID_QTY' });
        }
        await expect(service.editRackItemQtyAsync({ ...BODY, newQty: 5 }, {})).rejects.toMatchObject({ code: 'QTY_UNCHANGED' });
        await expect(service.editRackItemQtyAsync({ ...BODY, itemCode: '' }, {})).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        await expect(service.editRackItemQtyAsync(undefined, {})).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        expect(repository.lockRack).not.toHaveBeenCalled();
    });
});
