jest.mock('../config/database', () => ({
    sequelize: { transaction: jest.fn(fn => fn({})) }
}));
jest.mock('../repository/locationMappingRepository');
jest.mock('../repository/palletMappingRepository');
jest.mock('../repository/inventoryRepository');

const repository = require('../repository/locationMappingRepository');
const palletMappingRepository = require('../repository/palletMappingRepository');
const inventoryRepository = require('../repository/inventoryRepository');
const service = require('../service/locationMappingService');

const USER = { UserName: 'op1' };

function mapping(palletId, id, overrides = {}) {
    return { PalletMappingID: id, PalletID: palletId, Status: 'COMPLETED', PickingStatus: null, ...overrides };
}

function item(boxNumber, itemCode, qty, warehouseCode = 'WH1') {
    return { BoxNumber: boxNumber, ItemCode: itemCode, ItemGroup: 'GRP', Quantity: qty, WarehouseCode: warehouseCode };
}

const MAPPINGS = { 'PLT-1': mapping('PLT-1', 1), 'PLT-2': mapping('PLT-2', 2) };
const ITEMS = {
    1: [item('BOX-1', 'ITM-A', 5), item('BOX-1', 'ITM-B', 3), item('BOX-2', 'ITM-A', 2)],
    2: [item('BOX-3', 'ITM-C', 10)]
};

beforeEach(() => {
    jest.clearAllMocks();
    palletMappingRepository.lockLatestMappingByPalletId.mockImplementation(async (tx, id) => MAPPINGS[id.toUpperCase()] || null);
    repository.findActiveMappingForPallet.mockResolvedValue(null);
    inventoryRepository.getItemBreakdownForBoxes.mockImplementation(async (tx, id) => ITEMS[id] || []);
    repository.insertLocationMapping.mockImplementation(async (tx, r) => ({
        LocationMappingID: 100 + r.palletMappingId, MappedAt: '2026-12-08T10:00:00'
    }));
    inventoryRepository.upsertInventoryRow.mockResolvedValue();
});

describe('completeLocationMappingAsync', () => {
    test('rejects a blank location code', async () => {
        await expect(service.completeLocationMappingAsync({ locationCode: ' ', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('rejects when no pallets were scanned', async () => {
        await expect(service.completeLocationMappingAsync({ locationCode: 'ANY QR', palletIds: [' ', null] }, USER))
            .rejects.toMatchObject({ code: 'NO_PALLETS' });
    });

    test('accepts any location text — no Location Master lookup', async () => {
        const result = await service.completeLocationMappingAsync({ locationCode: '  free text QR #9 ', palletIds: ['PLT-2'] }, USER);
        expect(result.locationCode).toBe('free text QR #9');
        expect(repository.insertLocationMapping).toHaveBeenCalledWith({}, {
            locationCode: 'free text QR #9', warehouseCode: 'WH1', palletMappingId: 2, palletId: 'PLT-2', mappedBy: 'op1'
        });
    });

    test('maps several pallets to one location and creates inventory for every box item', async () => {
        const result = await service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-2', 'PLT-1'] }, USER);

        expect(repository.insertLocationMapping).toHaveBeenCalledTimes(2);
        expect(inventoryRepository.upsertInventoryRow).toHaveBeenCalledTimes(4);
        expect(inventoryRepository.upsertInventoryRow).toHaveBeenCalledWith({}, expect.objectContaining({
            warehouseCode: 'WH1', locationCode: 'LOC-1', palletMappingId: 1, palletId: 'PLT-1',
            boxNumber: 'BOX-1', itemCode: 'ITM-B', quantity: 3, mappedBy: 'op1'
        }));
        expect(result).toMatchObject({ locationCode: 'LOC-1', palletCount: 2, totalBoxCount: 3, totalQty: 20 });
        // reported in scan order
        expect(result.pallets.map(p => p.palletId)).toEqual(['PLT-2', 'PLT-1']);
        expect(result.pallets[1]).toMatchObject({ boxCount: 2, totalQty: 10, locationMappingId: 101 });
    });

    test('locks pallets in sorted order and ignores duplicate scans', async () => {
        await service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-2', 'plt-1', 'PLT-1'] }, USER);
        const locked = palletMappingRepository.lockLatestMappingByPalletId.mock.calls.map(c => c[1]);
        expect(locked).toEqual(['plt-1', 'PLT-2']);
    });

    test('rejects an unknown pallet and names it', async () => {
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1', 'NOPE'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_NOT_FOUND', palletId: 'NOPE' });
    });

    test('rejects a pallet whose pallet mapping is not completed', async () => {
        palletMappingRepository.lockLatestMappingByPalletId.mockResolvedValue(mapping('PLT-1', 1, { Status: 'OPEN' }));
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_NOT_COMPLETED' });
        expect(repository.insertLocationMapping).not.toHaveBeenCalled();
    });

    test('rejects a pallet already in a location', async () => {
        repository.findActiveMappingForPallet.mockResolvedValue({ LocationMappingID: 7, LocationCode: 'OLD-LOC' });
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_ALREADY_MAPPED', message: expect.stringContaining('OLD-LOC') });
    });

    test('rejects a pallet with no boxes', async () => {
        inventoryRepository.getItemBreakdownForBoxes.mockResolvedValue([]);
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_HAS_NO_BOXES' });
    });

    test('rejects a pallet that mixes warehouses', async () => {
        inventoryRepository.getItemBreakdownForBoxes.mockResolvedValue([item('BOX-1', 'A', 1, 'WH1'), item('BOX-2', 'A', 1, 'WH2')]);
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_MIXED_WAREHOUSE' });
    });

    test('turns a duplicate-insert race into PALLET_ALREADY_MAPPED', async () => {
        const raced = new Error('dup');
        raced.code = 'PALLET_ALREADY_MAPPED';
        repository.insertLocationMapping.mockRejectedValue(raced);
        await expect(service.completeLocationMappingAsync({ locationCode: 'LOC-1', palletIds: ['PLT-1'] }, USER))
            .rejects.toMatchObject({ code: 'PALLET_ALREADY_MAPPED', palletId: 'PLT-1' });
    });
});

describe('validatePalletAsync', () => {
    const SUMMARY = {
        PalletMappingID: 1, PalletID: 'PLT-1', Status: 'COMPLETED', PickingStatus: null,
        BoxCount: 2, TotalQty: 10, WarehouseCount: 1, WarehouseCode: 'WH1', ActiveLocationCode: null
    };

    test('returns the pallet details for a mappable pallet', async () => {
        repository.getPalletSummary.mockResolvedValue(SUMMARY);
        await expect(service.validatePalletAsync(' PLT-1 ')).resolves.toEqual({
            palletId: 'PLT-1', palletMappingId: 1, status: 'COMPLETED', warehouseCode: 'WH1', boxCount: 2, totalQty: 10
        });
        expect(repository.getPalletSummary).toHaveBeenCalledWith('PLT-1');
    });

    test('rejects a blank pallet id', async () => {
        await expect(service.validatePalletAsync('  ')).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('rejects an unknown pallet', async () => {
        repository.getPalletSummary.mockResolvedValue(null);
        await expect(service.validatePalletAsync('X')).rejects.toMatchObject({ code: 'PALLET_NOT_FOUND' });
    });

    test('rejects an open pallet', async () => {
        repository.getPalletSummary.mockResolvedValue({ ...SUMMARY, Status: 'OPEN' });
        await expect(service.validatePalletAsync('PLT-1')).rejects.toMatchObject({ code: 'PALLET_NOT_COMPLETED' });
    });

    test('rejects a pallet already in a location', async () => {
        repository.getPalletSummary.mockResolvedValue({ ...SUMMARY, ActiveLocationCode: 'LOC-9' });
        await expect(service.validatePalletAsync('PLT-1')).rejects.toMatchObject({ code: 'PALLET_ALREADY_MAPPED' });
    });

    test('rejects a pallet with no boxes or mixed warehouses', async () => {
        repository.getPalletSummary.mockResolvedValue({ ...SUMMARY, BoxCount: 0 });
        await expect(service.validatePalletAsync('PLT-1')).rejects.toMatchObject({ code: 'PALLET_HAS_NO_BOXES' });
        repository.getPalletSummary.mockResolvedValue({ ...SUMMARY, WarehouseCount: 2 });
        await expect(service.validatePalletAsync('PLT-1')).rejects.toMatchObject({ code: 'PALLET_MIXED_WAREHOUSE' });
    });
});
