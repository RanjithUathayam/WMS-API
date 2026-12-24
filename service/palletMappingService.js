const { sequelize } = require('../config/database');
const repository = require('../repository/palletMappingRepository');
const inventoryRepository = require('../repository/inventoryRepository');
const pickingRepository = require('../repository/pickingRepository');
const preBinningService = require('./preBinningService');

class PalletMappingError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

function isBlank(value) {
    return value === undefined || value === null || String(value).trim() === '';
}

function toBoxDto(box) {
    return {
        palletMappingBoxId: box.PalletMappingBoxID,
        palletMappingId: box.PalletMappingID,
        palletId: box.PalletID,
        boxNumber: box.BoxNumber,
        warehouseCode: box.WarehouseCode || null,
        itemGroup: box.ItemGroup || null,
        boxTotalQty: box.BoxTotalQty !== undefined && box.BoxTotalQty !== null ? Number(box.BoxTotalQty) : null,
        mappedBy: box.MappedBy,
        mappedAt: box.MappedAt
    };
}

function toMappingDto(mapping, boxes) {
    return {
        palletMappingId: mapping.PalletMappingID,
        palletId: mapping.PalletID,
        totalBoxCount: mapping.TotalBoxCount,
        status: mapping.Status,
        createdBy: mapping.CreatedBy,
        createdAt: mapping.CreatedAt,
        completedBy: mapping.CompletedBy || null,
        completedAt: mapping.CompletedAt || null,
        boxes: (boxes || []).map(toBoxDto)
    };
}

/** Validates/scans a PalletID: resumes its existing OPEN mapping, or opens a new one. Rejects PalletIDs that have already been COMPLETED — a PalletID is single-use for its whole lifetime. */
async function validatePalletAsync(rawRequest, user) {
    const palletId = rawRequest && String(rawRequest.palletId || '').trim();
    if (isBlank(palletId)) {
        throw new PalletMappingError('MISSING_FIELDS', 'palletId is required.');
    }
    const createdBy = user && user.UserName;

    const mapping = await sequelize.transaction(async (transaction) => {
        const latest = await repository.lockLatestMappingByPalletId(transaction, palletId);
        if (latest && latest.Status === 'COMPLETED') {
            throw new PalletMappingError('PALLET_ALREADY_COMPLETED', `Pallet ${palletId} has already been completed and cannot be reused.`);
        }
        if (latest && latest.Status === 'OPEN') {
            return latest;
        }
        try {
            return await repository.createOpenMapping(transaction, { palletId, createdBy });
        } catch (error) {
            if (error.code === 'PALLET_ALREADY_OPEN') {
                const existing = await repository.lockLatestMappingByPalletId(transaction, palletId);
                if (existing) return existing;
            }
            throw error;
        }
    });

    const boxes = await repository.getBoxesByMappingId(mapping.PalletMappingID);
    return toMappingDto(mapping, boxes);
}

/** Maps one eligible box (Pre-Binning COMPLETED, not already mapped) onto the pallet's OPEN mapping. */
async function addBoxAsync(rawRequest, user) {
    const palletId = rawRequest && String(rawRequest.palletId || '').trim();
    const boxNumber = rawRequest && String(rawRequest.boxNumber || '').trim();
    if (isBlank(palletId) || isBlank(boxNumber)) {
        throw new PalletMappingError('MISSING_FIELDS', 'palletId and boxNumber are required.');
    }
    const mappedBy = user && user.UserName;

    const mapping = await sequelize.transaction(async (transaction) => {
        const openMapping = await repository.lockOpenMappingByPalletId(transaction, palletId);
        if (!openMapping) {
            throw new PalletMappingError('PALLET_NOT_OPEN', `No open pallet mapping found for ${palletId}. Validate the pallet first.`);
        }

        const prebinBox = await repository.lockPrebinBoxByNumber(transaction, boxNumber);
        if (!prebinBox) {
            throw new PalletMappingError('BOX_NOT_FOUND', `Box ${boxNumber} was not found.`);
        }
        if (prebinBox.Status !== 'COMPLETED') {
            throw new PalletMappingError('BOX_NOT_ELIGIBLE', `Box ${boxNumber} has not completed Pre-Binning yet.`);
        }

        const existingBoxMapping = await repository.findMappingBoxByBoxNumber(boxNumber);
        if (existingBoxMapping) {
            throw new PalletMappingError('BOX_ALREADY_MAPPED', `Box ${boxNumber} is already mapped to pallet ${existingBoxMapping.PalletID}.`);
        }

        try {
            await repository.insertMappingBox(transaction, {
                palletMappingId: openMapping.PalletMappingID,
                palletId,
                boxNumber,
                warehouseCode: prebinBox.WarehouseCode,
                itemGroup: prebinBox.ItemGroup,
                boxTotalQty: prebinBox.TotalQty,
                mappedBy
            });
        } catch (error) {
            if (error.code === 'BOX_ALREADY_MAPPED') {
                throw new PalletMappingError('BOX_ALREADY_MAPPED', error.message);
            }
            throw error;
        }

        await repository.incrementBoxCount(transaction, openMapping.PalletMappingID);
        return { ...openMapping, TotalBoxCount: openMapping.TotalBoxCount + 1 };
    });

    const boxes = await repository.getBoxesByMappingId(mapping.PalletMappingID);
    return toMappingDto(mapping, boxes);
}

/** Marks the pallet's OPEN mapping COMPLETED — permanently, per the single-use-for-life rule. Requires at least one mapped box. */
async function completePalletAsync(rawRequest, user) {
    const palletId = rawRequest && String(rawRequest.palletId || '').trim();
    if (isBlank(palletId)) {
        throw new PalletMappingError('MISSING_FIELDS', 'palletId is required.');
    }
    const completedBy = user && user.UserName;

    const mapping = await sequelize.transaction(async (transaction) => {
        const openMapping = await repository.lockOpenMappingByPalletId(transaction, palletId);
        if (!openMapping) {
            throw new PalletMappingError('PALLET_NOT_OPEN', `No open pallet mapping found for ${palletId}.`);
        }
        if (openMapping.TotalBoxCount === 0) {
            throw new PalletMappingError('PALLET_HAS_NO_BOXES', `At least one box must be mapped before completing pallet ${palletId}.`);
        }
        await repository.completeMapping(transaction, openMapping.PalletMappingID, completedBy);
        return { ...openMapping, Status: 'COMPLETED', CompletedBy: completedBy, CompletedAt: new Date() };
    });

    const boxes = await repository.getBoxesByMappingId(mapping.PalletMappingID);
    return toMappingDto(mapping, boxes);
}

async function getPalletMappingAsync(palletId) {
    if (isBlank(palletId)) {
        throw new PalletMappingError('MISSING_FIELDS', 'palletId is required.');
    }
    const mapping = await repository.findMappingByPalletId(String(palletId).trim());
    if (!mapping) {
        throw new PalletMappingError('PALLET_NOT_FOUND', `Pallet ${palletId} was not found.`);
    }
    const boxes = await repository.getBoxesByMappingId(mapping.PalletMappingID);
    return toMappingDto(mapping, boxes);
}

/**
 * Loads + locks a mapped box and refuses it if stock has already moved against it (picked, put on a
 * pick list, allocated). Shared guard for delete and change-pallet.
 */
async function lockMovableBox(transaction, boxNumber) {
    const box = await repository.lockMappingBoxByBoxNumber(transaction, boxNumber);
    if (!box) {
        throw new PalletMappingError('BOX_NOT_MAPPED', `Box ${boxNumber} is not mapped to any pallet.`);
    }
    const activity = await repository.getBoxStockActivity(transaction, box.PalletMappingID, boxNumber);
    if (activity.pickingCount > 0 || activity.pickTransactionCount > 0 || activity.blockedInventoryCount > 0) {
        throw new PalletMappingError('BOX_HAS_STOCK_ACTIVITY',
            `Box ${boxNumber} on pallet ${box.PalletID} has already been picked or allocated and cannot be removed or moved.`);
    }
    return box;
}

/** After stock leaves a pallet that is mid-picking, roll its PickingStatus forward (it may now have nothing left to pick). */
async function refreshPickingStatusIfStarted(transaction, mapping) {
    if (mapping && mapping.PickingStatus === 'IN_PROGRESS') {
        const remaining = await inventoryRepository.countAvailableInventoryForPallet(transaction, mapping.PalletMappingID);
        await pickingRepository.updatePalletPickingStatus(transaction, mapping.PalletMappingID, remaining === 0 ? 'COMPLETED' : 'IN_PROGRESS');
    }
}

async function loadMappingDto(palletMappingId) {
    const mapping = await repository.findMappingById(palletMappingId);
    if (!mapping) return null;
    const boxes = await repository.getBoxesByMappingId(palletMappingId);
    return toMappingDto(mapping, boxes);
}

/**
 * Removes a box from its pallet. Its inventory rows under that pallet (if the pallet was already put
 * away) are deleted too, and the box becomes free to be mapped again. Refused once stock moved on it.
 */
async function deleteBoxMappingAsync(rawRequest, user) {
    const boxNumber = rawRequest && String(rawRequest.boxNumber || '').trim();
    if (isBlank(boxNumber)) {
        throw new PalletMappingError('MISSING_FIELDS', 'boxNumber is required.');
    }

    const result = await sequelize.transaction(async (transaction) => {
        const box = await lockMovableBox(transaction, boxNumber);
        const source = await repository.lockMappingById(transaction, box.PalletMappingID);

        await repository.deleteInventoryForBox(transaction, box.PalletMappingID, boxNumber);
        await repository.deleteMappingBox(transaction, box.PalletMappingBoxID);
        await repository.refreshBoxCount(transaction, box.PalletMappingID);
        await refreshPickingStatusIfStarted(transaction, source);

        return { box, palletMappingId: box.PalletMappingID };
    });

    return {
        boxNumber,
        removedFromPalletId: result.box.PalletID,
        deletedBy: user && user.UserName,
        pallet: await loadMappingDto(result.palletMappingId)
    };
}

/**
 * Moves a box from its current pallet to another pallet. The target pallet is resumed if it exists
 * (OPEN or COMPLETED, but not fully picked) or opened fresh if it has never been used. Inventory
 * follows the box: removed from the old pallet's location and, if the target pallet is already put
 * away, re-created at the target pallet's location.
 */
async function changeBoxPalletAsync(rawRequest, user) {
    const boxNumber = rawRequest && String(rawRequest.boxNumber || '').trim();
    const newPalletId = rawRequest && String(rawRequest.newPalletId || '').trim();
    if (isBlank(boxNumber) || isBlank(newPalletId)) {
        throw new PalletMappingError('MISSING_FIELDS', 'boxNumber and newPalletId are required.');
    }
    const userName = user && user.UserName;

    const result = await sequelize.transaction(async (transaction) => {
        const box = await lockMovableBox(transaction, boxNumber);
        if (box.PalletID === newPalletId) {
            throw new PalletMappingError('SAME_PALLET', `Box ${boxNumber} is already on pallet ${newPalletId}.`);
        }

        let target = await repository.lockLatestMappingByPalletId(transaction, newPalletId);
        if (target && target.PickingStatus === 'COMPLETED') {
            throw new PalletMappingError('TARGET_PALLET_CLOSED', `Pallet ${newPalletId} has been fully picked and cannot take new boxes.`);
        }
        if (!target) {
            target = await repository.createOpenMapping(transaction, { palletId: newPalletId, createdBy: userName });
        }

        // A pallet never mixes warehouses: check against its boxes and against where it is stored.
        const targetLocation = await repository.findActiveLocationForMapping(transaction, target.PalletMappingID);
        if (box.WarehouseCode) {
            const targetWarehouses = await repository.getWarehousesForMapping(transaction, target.PalletMappingID);
            const otherWarehouse = targetWarehouses.find(w => w !== box.WarehouseCode);
            if (otherWarehouse) {
                throw new PalletMappingError('WAREHOUSE_MISMATCH',
                    `Box ${boxNumber} belongs to warehouse ${box.WarehouseCode} but pallet ${newPalletId} holds boxes of warehouse ${otherWarehouse}.`);
            }
            if (targetLocation && targetLocation.WarehouseCode && targetLocation.WarehouseCode !== box.WarehouseCode) {
                throw new PalletMappingError('WAREHOUSE_MISMATCH',
                    `Box ${boxNumber} belongs to warehouse ${box.WarehouseCode} but pallet ${newPalletId} is stored at ${targetLocation.LocationCode} (${targetLocation.WarehouseCode}).`);
            }
        }

        const source = await repository.lockMappingById(transaction, box.PalletMappingID);

        await repository.deleteInventoryForBox(transaction, box.PalletMappingID, boxNumber);
        await repository.moveMappingBox(transaction, box.PalletMappingBoxID, {
            palletMappingId: target.PalletMappingID,
            palletId: newPalletId,
            mappedBy: userName
        });
        await repository.refreshBoxCount(transaction, box.PalletMappingID);
        await repository.refreshBoxCount(transaction, target.PalletMappingID);

        if (targetLocation) {
            const items = await repository.getItemBreakdownForBox(transaction, boxNumber);
            for (const item of items) {
                await inventoryRepository.upsertInventoryRow(transaction, {
                    warehouseCode: targetLocation.WarehouseCode || box.WarehouseCode,
                    rowCode: targetLocation.RowCode || null,
                    locationId: targetLocation.LocationID || null,
                    locationCode: targetLocation.LocationCode,
                    palletMappingId: target.PalletMappingID,
                    palletId: newPalletId,
                    boxNumber,
                    itemCode: item.ItemCode,
                    itemGroup: item.ItemGroup,
                    quantity: item.Quantity,
                    mappedBy: userName
                });
            }
        }

        await refreshPickingStatusIfStarted(transaction, source);

        return { box, sourceMappingId: box.PalletMappingID, targetMappingId: target.PalletMappingID, targetLocation };
    });

    return {
        boxNumber,
        fromPalletId: result.box.PalletID,
        toPalletId: newPalletId,
        targetLocationCode: result.targetLocation ? result.targetLocation.LocationCode : null,
        sourcePallet: await loadMappingDto(result.sourceMappingId),
        targetPallet: await loadMappingDto(result.targetMappingId)
    };
}

const MAX_BULK_DELETE = 500;

/**
 * Web Pallet Mapping Report multi-select delete. For every box, in its own transaction:
 * removes it from its pallet (same rules/side effects as deleteBoxMappingAsync — refused once stock
 * moved on it) and, when deletePreBinning is true (default), also deletes the box's Pre-Binning data
 * (T_PREBIN_BOX/T_PREBIN_ITEM, its T_BIN_COMPLETE rows, ERP_Pre_Binning.Binning_Qty re-synced).
 * Both happen atomically, so a box never ends up half-deleted. One refused box does not block the rest.
 * Body: { boxNumbers: string[], deletePreBinning?: boolean }.
 */
async function bulkDeleteBoxesAsync(rawRequest, user) {
    const list = rawRequest && Array.isArray(rawRequest.boxNumbers) ? rawRequest.boxNumbers : [];
    const boxNumbers = [...new Set(list.map(b => String(b === undefined || b === null ? '' : b).trim()).filter(Boolean))];
    if (boxNumbers.length === 0) {
        throw new PalletMappingError('MISSING_FIELDS', 'Select at least one box to delete.');
    }
    if (boxNumbers.length > MAX_BULK_DELETE) {
        throw new PalletMappingError('TOO_MANY_BOXES', `At most ${MAX_BULK_DELETE} boxes can be deleted at once.`);
    }
    const deletePreBinning = !(rawRequest && rawRequest.deletePreBinning === false);

    const deleted = [];
    const failed = [];
    for (const boxNumber of boxNumbers) {
        try {
            const result = await sequelize.transaction(async (transaction) => {
                const box = await lockMovableBox(transaction, boxNumber);
                const source = await repository.lockMappingById(transaction, box.PalletMappingID);

                await repository.deleteInventoryForBox(transaction, box.PalletMappingID, boxNumber);
                await repository.deleteMappingBox(transaction, box.PalletMappingBoxID);
                await repository.refreshBoxCount(transaction, box.PalletMappingID);
                await refreshPickingStatusIfStarted(transaction, source);

                let preBinning = null;
                if (deletePreBinning) {
                    // The mapping row is gone inside this transaction, so the pre-binning delete's
                    // "already mapped" guard passes; any other refusal rolls the mapping removal back too.
                    preBinning = await preBinningService.deleteBoxInTransaction(transaction, boxNumber, box.WarehouseCode || null);
                }
                return { boxNumber, removedFromPalletId: box.PalletID, preBinningDeleted: !!preBinning };
            });
            deleted.push(result);
        } catch (error) {
            const known = error instanceof PalletMappingError || error instanceof preBinningService.PreBinningError;
            if (!known) console.error(`Pallet Mapping bulk delete failed for box ${boxNumber}:`, error);
            failed.push({ boxNumber, code: error.code || 'INTERNAL_ERROR', message: known ? error.message : 'Something went wrong.' });
        }
    }

    return { requested: boxNumbers.length, deletePreBinning, deleted, failed, deletedBy: user && user.UserName };
}

module.exports = {
    PalletMappingError,
    bulkDeleteBoxesAsync,
    validatePalletAsync,
    addBoxAsync,
    completePalletAsync,
    getPalletMappingAsync,
    deleteBoxMappingAsync,
    changeBoxPalletAsync
};
