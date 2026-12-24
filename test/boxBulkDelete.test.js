jest.mock('../config/database', () => ({
    sequelize: { transaction: jest.fn(fn => fn({})) }
}));
jest.mock('../repository/palletMappingRepository');
jest.mock('../repository/inventoryRepository');
jest.mock('../repository/pickingRepository');
jest.mock('../repository/preBinningRepository');

const pmRepo = require('../repository/palletMappingRepository');
const preRepo = require('../repository/preBinningRepository');
const palletMappingService = require('../service/palletMappingService');
const preBinningService = require('../service/preBinningService');

const USER = { UserName: 'op1' };

// Mapped boxes (T_PALLET_MAPPING_BOX) and pre-binning boxes (T_PREBIN_BOX) for the tests.
let mapped;
let prebin;

beforeEach(() => {
    jest.clearAllMocks();
    mapped = {
        'BOX-1': { PalletMappingBoxID: 11, PalletMappingID: 1, PalletID: 'PLT-1', BoxNumber: 'BOX-1', WarehouseCode: 'WH1' },
        'BOX-2': { PalletMappingBoxID: 12, PalletMappingID: 1, PalletID: 'PLT-1', BoxNumber: 'BOX-2', WarehouseCode: 'WH1' },
        'BOX-PICKED': { PalletMappingBoxID: 13, PalletMappingID: 1, PalletID: 'PLT-1', BoxNumber: 'BOX-PICKED', WarehouseCode: 'WH1' }
    };
    prebin = {
        'BOX-1': { PreBinBoxID: 101, BoxNumber: 'BOX-1', WarehouseCode: 'WH1', Status: 'COMPLETED', TotalQty: 5 },
        'BOX-2': { PreBinBoxID: 102, BoxNumber: 'BOX-2', WarehouseCode: 'WH1', Status: 'COMPLETED', TotalQty: 3 },
        'BOX-PICKED': { PreBinBoxID: 103, BoxNumber: 'BOX-PICKED', WarehouseCode: 'WH1', Status: 'COMPLETED', TotalQty: 1 },
        'BOX-FREE': { PreBinBoxID: 104, BoxNumber: 'BOX-FREE', WarehouseCode: 'WH1', Status: 'IN_PROGRESS', TotalQty: 2 }
    };

    pmRepo.lockMappingBoxByBoxNumber.mockImplementation(async (tx, b) => mapped[b] || null);
    pmRepo.getBoxStockActivity.mockImplementation(async (tx, id, b) => ({
        pickingCount: b === 'BOX-PICKED' ? 1 : 0, pickTransactionCount: 0, blockedInventoryCount: 0
    }));
    pmRepo.lockMappingById.mockResolvedValue({ PalletMappingID: 1, PickingStatus: null });
    pmRepo.deleteInventoryForBox.mockResolvedValue();
    pmRepo.deleteMappingBox.mockImplementation(async (tx, id) => {
        const key = Object.keys(mapped).find(k => mapped[k].PalletMappingBoxID === id);
        delete mapped[key];
    });
    pmRepo.refreshBoxCount.mockResolvedValue();

    preRepo.lockLatestBoxByNumber.mockImplementation(async (tx, b) => prebin[b] || null);
    preRepo.findPalletMappingForBox.mockImplementation(async (tx, b) => mapped[b] || null);
    preRepo.getBinCompleteKeysForBox.mockResolvedValue([{ GRNNo: 'G1', ItemCode: 'I1' }]);
    preRepo.deleteBinCompleteRowsForBox.mockResolvedValue();
    preRepo.syncBinningQty.mockResolvedValue();
    preRepo.deleteBoxWithItems.mockResolvedValue();
});

describe('palletMappingService.bulkDeleteBoxesAsync', () => {
    test('rejects an empty selection', async () => {
        await expect(palletMappingService.bulkDeleteBoxesAsync({ boxNumbers: [' ', null] }, USER))
            .rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('removes the mapping and the pre-binning data of each box, de-duplicating box numbers', async () => {
        const res = await palletMappingService.bulkDeleteBoxesAsync({ boxNumbers: ['BOX-1', 'BOX-1 ', 'BOX-2'] }, USER);

        expect(res.requested).toBe(2);
        expect(res.failed).toEqual([]);
        expect(res.deleted.map(d => d.boxNumber)).toEqual(['BOX-1', 'BOX-2']);
        expect(res.deleted.every(d => d.preBinningDeleted)).toBe(true);
        expect(pmRepo.deleteMappingBox).toHaveBeenCalledTimes(2);
        expect(pmRepo.deleteInventoryForBox).toHaveBeenCalledWith({}, 1, 'BOX-1');
        expect(preRepo.deleteBoxWithItems).toHaveBeenCalledWith({}, 101);
        expect(preRepo.deleteBoxWithItems).toHaveBeenCalledWith({}, 102);
        expect(preRepo.deleteBinCompleteRowsForBox).toHaveBeenCalledWith({}, 'WH1', 'BOX-1');
        expect(preRepo.syncBinningQty).toHaveBeenCalledWith({}, 'G1', 'I1');
    });

    test('keeps pre-binning data when deletePreBinning is false', async () => {
        const res = await palletMappingService.bulkDeleteBoxesAsync({ boxNumbers: ['BOX-1'], deletePreBinning: false }, USER);

        expect(res.deleted).toEqual([{ boxNumber: 'BOX-1', removedFromPalletId: 'PLT-1', preBinningDeleted: false }]);
        expect(pmRepo.deleteMappingBox).toHaveBeenCalledTimes(1);
        expect(preRepo.deleteBoxWithItems).not.toHaveBeenCalled();
    });

    test('reports refused boxes and still deletes the rest', async () => {
        const res = await palletMappingService.bulkDeleteBoxesAsync({ boxNumbers: ['BOX-PICKED', 'BOX-UNKNOWN', 'BOX-2'] }, USER);

        expect(res.deleted.map(d => d.boxNumber)).toEqual(['BOX-2']);
        expect(res.failed).toEqual([
            expect.objectContaining({ boxNumber: 'BOX-PICKED', code: 'BOX_HAS_STOCK_ACTIVITY' }),
            expect.objectContaining({ boxNumber: 'BOX-UNKNOWN', code: 'BOX_NOT_MAPPED' })
        ]);
        expect(preRepo.deleteBoxWithItems).toHaveBeenCalledTimes(1);
    });

    test('reports a box whose pre-binning record is missing as failed', async () => {
        delete prebin['BOX-1'];
        const res = await palletMappingService.bulkDeleteBoxesAsync({ boxNumbers: ['BOX-1'] }, USER);

        expect(res.deleted).toEqual([]);
        expect(res.failed).toEqual([expect.objectContaining({ boxNumber: 'BOX-1', code: 'BOX_NOT_FOUND' })]);
    });
});

describe('preBinningService.bulkDeleteBoxesAsync', () => {
    test('rejects an empty selection', async () => {
        await expect(preBinningService.bulkDeleteBoxesAsync({ boxes: [] }, USER))
            .rejects.toMatchObject({ code: 'MISSING_FIELDS' });
    });

    test('deletes unmapped boxes and refuses boxes that are mapped to a pallet', async () => {
        const res = await preBinningService.bulkDeleteBoxesAsync({
            boxes: [
                { boxNumber: 'BOX-FREE', whsCode: 'WH1' },
                { boxNumber: 'BOX-FREE', whsCode: 'WH1' },
                { boxNumber: 'BOX-1', whsCode: 'WH1' },
                { boxNumber: 'BOX-2', whsCode: 'WH9' }
            ]
        }, USER);

        expect(res.requested).toBe(3);
        expect(res.deleted).toEqual([{ boxNumber: 'BOX-FREE', whsCode: 'WH1', previousStatus: 'IN_PROGRESS', totalQty: 2 }]);
        expect(res.failed).toEqual([
            expect.objectContaining({ boxNumber: 'BOX-1', code: 'BOX_ALREADY_MAPPED' }),
            expect.objectContaining({ boxNumber: 'BOX-2', code: 'BOX_WAREHOUSE_MISMATCH' })
        ]);
        // IN_PROGRESS box wrote no T_BIN_COMPLETE rows.
        expect(preRepo.deleteBinCompleteRowsForBox).not.toHaveBeenCalled();
        expect(preRepo.deleteBoxWithItems).toHaveBeenCalledWith({}, 104);
    });
});

describe('preBinningService.deleteBoxAsync (HHT single delete) is unchanged', () => {
    test('still requires a warehouse', async () => {
        await expect(preBinningService.deleteBoxAsync({ boxNumber: 'BOX-FREE' }, USER))
            .rejects.toMatchObject({ code: 'WAREHOUSE_REQUIRED' });
    });

    test('deletes a free box and returns deletedBy', async () => {
        const res = await preBinningService.deleteBoxAsync({ boxNumber: 'BOX-FREE', whsCode: 'WH1' }, USER);
        expect(res).toEqual({ boxNumber: 'BOX-FREE', whsCode: 'WH1', previousStatus: 'IN_PROGRESS', totalQty: 2, deletedBy: 'op1' });
    });
});
