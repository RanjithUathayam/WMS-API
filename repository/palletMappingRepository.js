const { sequelize } = require('../config/database');
const { QueryTypes } = require('sequelize');

// SQL Server error numbers for a unique-index violation.
const SQL_UNIQUE_VIOLATION_NUMBERS = [2601, 2627];

function isUniqueViolation(error) {
    const original = error && error.original;
    return !!original && SQL_UNIQUE_VIOLATION_NUMBERS.includes(original.number);
}

/** Most recent mapping (any status) for a PalletID, locked for mutation — used to enforce the single-use-for-life rule and to serialize concurrent validate calls for the same PalletID. */
async function lockLatestMappingByPalletId(transaction, palletId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingID, PalletID, TotalBoxCount, Status, PickingStatus, CreatedBy, CreatedAt, CompletedBy, CompletedAt
        FROM T_PALLET_MAPPING WITH (UPDLOCK, ROWLOCK, HOLDLOCK)
        WHERE PalletID = :palletId
        ORDER BY PalletMappingID DESC
    `, {
        replacements: { palletId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** Open mapping for a PalletID, locked for mutation (box add / complete). */
async function lockOpenMappingByPalletId(transaction, palletId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingID, PalletID, TotalBoxCount, Status, CreatedBy, CreatedAt, CompletedBy, CompletedAt
        FROM T_PALLET_MAPPING WITH (UPDLOCK, ROWLOCK, HOLDLOCK)
        WHERE PalletID = :palletId AND Status = 'OPEN'
    `, {
        replacements: { palletId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** Latest mapping for a PalletID, unlocked read — used for the GET status endpoint. */
async function findMappingByPalletId(palletId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingID, PalletID, TotalBoxCount, Status, PickingStatus, CreatedBy, CreatedAt, CompletedBy, CompletedAt
        FROM T_PALLET_MAPPING WITH (NOLOCK)
        WHERE PalletID = :palletId
        ORDER BY PalletMappingID DESC
    `, {
        replacements: { palletId },
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

async function createOpenMapping(transaction, { palletId, createdBy }) {
    try {
        const rows = await sequelize.query(`
            INSERT INTO T_PALLET_MAPPING (PalletID, TotalBoxCount, Status, CreatedBy, CreatedAt)
            OUTPUT INSERTED.PalletMappingID, INSERTED.PalletID, INSERTED.TotalBoxCount, INSERTED.Status,
                   INSERTED.CreatedBy, INSERTED.CreatedAt, INSERTED.CompletedBy, INSERTED.CompletedAt
            VALUES (:palletId, 0, 'OPEN', :createdBy, GETDATE())
        `, {
            replacements: { palletId, createdBy },
            transaction,
            type: QueryTypes.SELECT
        });
        return rows[0];
    } catch (error) {
        if (isUniqueViolation(error)) {
            const duplicateError = new Error(`An open pallet mapping for ${palletId} was just created by another request.`);
            duplicateError.code = 'PALLET_ALREADY_OPEN';
            throw duplicateError;
        }
        throw error;
    }
}

/** Box master lookup (T_PREBIN_BOX), locked — a box only becomes eligible once its Pre-Binning workflow is COMPLETED. */
async function lockPrebinBoxByNumber(transaction, boxNumber) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PreBinBoxID, BoxNumber, WarehouseCode, ItemGroup, TotalQty, Status
        FROM T_PREBIN_BOX WITH (UPDLOCK, ROWLOCK, HOLDLOCK)
        WHERE BoxNumber = :boxNumber
    `, {
        replacements: { boxNumber },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

async function findMappingBoxByBoxNumber(boxNumber, transaction) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingBoxID, PalletMappingID, PalletID, BoxNumber
        FROM T_PALLET_MAPPING_BOX WITH (NOLOCK)
        WHERE BoxNumber = :boxNumber
    `, {
        replacements: { boxNumber },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

async function insertMappingBox(transaction, { palletMappingId, palletId, boxNumber, warehouseCode, itemGroup, boxTotalQty, mappedBy }) {
    try {
        const rows = await sequelize.query(`
            INSERT INTO T_PALLET_MAPPING_BOX
                (PalletMappingID, PalletID, BoxNumber, WarehouseCode, ItemGroup, BoxTotalQty, MappedBy, MappedAt)
            OUTPUT INSERTED.PalletMappingBoxID, INSERTED.PalletMappingID, INSERTED.PalletID, INSERTED.BoxNumber,
                   INSERTED.WarehouseCode, INSERTED.ItemGroup, INSERTED.BoxTotalQty, INSERTED.MappedBy, INSERTED.MappedAt
            VALUES (:palletMappingId, :palletId, :boxNumber, :warehouseCode, :itemGroup, :boxTotalQty, :mappedBy, GETDATE())
        `, {
            replacements: { palletMappingId, palletId, boxNumber, warehouseCode, itemGroup, boxTotalQty, mappedBy },
            transaction,
            type: QueryTypes.SELECT
        });
        return rows[0];
    } catch (error) {
        if (isUniqueViolation(error)) {
            const duplicateError = new Error(`Box ${boxNumber} is already mapped to a pallet.`);
            duplicateError.code = 'BOX_ALREADY_MAPPED';
            throw duplicateError;
        }
        throw error;
    }
}

async function incrementBoxCount(transaction, palletMappingId) {
    await sequelize.query(`
        UPDATE T_PALLET_MAPPING SET TotalBoxCount = TotalBoxCount + 1 WHERE PalletMappingID = :palletMappingId
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.UPDATE
    });
}

async function completeMapping(transaction, palletMappingId, completedBy) {
    await sequelize.query(`
        UPDATE T_PALLET_MAPPING
        SET Status = 'COMPLETED', CompletedBy = :completedBy, CompletedAt = GETDATE()
        WHERE PalletMappingID = :palletMappingId
    `, {
        replacements: { palletMappingId, completedBy },
        transaction,
        type: QueryTypes.UPDATE
    });
}

async function getBoxesByMappingId(palletMappingId) {
    return sequelize.query(`
        SELECT PalletMappingBoxID, PalletMappingID, PalletID, BoxNumber, WarehouseCode, ItemGroup, BoxTotalQty, MappedBy, MappedAt
        FROM T_PALLET_MAPPING_BOX WITH (NOLOCK)
        WHERE PalletMappingID = :palletMappingId
        ORDER BY PalletMappingBoxID
    `, {
        replacements: { palletMappingId },
        type: QueryTypes.SELECT
    });
}

/** One mapped box, locked for mutation (delete / change pallet) — joined to its pallet mapping for status. */
async function lockMappingBoxByBoxNumber(transaction, boxNumber) {
    const rows = await sequelize.query(`
        SELECT TOP 1 pmb.PalletMappingBoxID, pmb.PalletMappingID, pmb.PalletID, pmb.BoxNumber, pmb.WarehouseCode,
               pmb.ItemGroup, pmb.BoxTotalQty, pmb.MappedBy, pmb.MappedAt,
               pm.Status AS PalletStatus, pm.PickingStatus, pm.TotalBoxCount
        FROM T_PALLET_MAPPING_BOX pmb WITH (UPDLOCK, ROWLOCK, HOLDLOCK)
        INNER JOIN T_PALLET_MAPPING pm ON pm.PalletMappingID = pmb.PalletMappingID
        WHERE pmb.BoxNumber = :boxNumber
    `, {
        replacements: { boxNumber },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** Locks a pallet mapping row by its id (used to serialize box-count changes on the source pallet). */
async function lockMappingById(transaction, palletMappingId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingID, PalletID, TotalBoxCount, Status, PickingStatus, CreatedBy, CreatedAt, CompletedBy, CompletedAt
        FROM T_PALLET_MAPPING WITH (UPDLOCK, ROWLOCK, HOLDLOCK)
        WHERE PalletMappingID = :palletMappingId
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/**
 * Whether any stock movement has already happened against this box on this pallet: a picking history row,
 * a pick-list transaction, or inventory that is allocated / partly consumed. Such a box can no longer be
 * removed or moved, because its inventory rows are referenced by (or diverge from) those records.
 */
async function getBoxStockActivity(transaction, palletMappingId, boxNumber) {
    const rows = await sequelize.query(`
        SELECT
            (SELECT COUNT(1) FROM T_PICKING_HISTORY WITH (NOLOCK)
              WHERE PalletMappingID = :palletMappingId AND BoxNumber = :boxNumber) AS PickingCount,
            (SELECT COUNT(1) FROM T_PICK_TRANSACTION WITH (NOLOCK)
              WHERE PalletMappingID = :palletMappingId AND BoxNumber = :boxNumber) AS PickTransactionCount,
            (SELECT COUNT(1) FROM T_INVENTORY WITH (UPDLOCK, HOLDLOCK)
              WHERE PalletMappingID = :palletMappingId AND BoxNumber = :boxNumber
                AND (AllocatedQty > 0 OR Status <> 'AVAILABLE')) AS BlockedInventoryCount
    `, {
        replacements: { palletMappingId, boxNumber },
        transaction,
        type: QueryTypes.SELECT
    });
    const r = rows[0] || {};
    return {
        pickingCount: Number(r.PickingCount) || 0,
        pickTransactionCount: Number(r.PickTransactionCount) || 0,
        blockedInventoryCount: Number(r.BlockedInventoryCount) || 0
    };
}

/** The location a pallet currently sits on (its ACTIVE location mapping), or null when it hasn't been put away yet. Read from T_LOCATION_MAPPING itself — new mappings have no Location Master row (LocationID/RowCode NULL). */
async function findActiveLocationForMapping(transaction, palletMappingId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 lm.LocationID, lm.LocationCode, lm.WarehouseCode, lm.RowCode
        FROM T_LOCATION_MAPPING lm WITH (NOLOCK)
        WHERE lm.PalletMappingID = :palletMappingId AND lm.Status = 'ACTIVE'
        ORDER BY lm.LocationMappingID DESC
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** Unlocked read of a pallet mapping by its id. */
async function findMappingById(palletMappingId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 PalletMappingID, PalletID, TotalBoxCount, Status, PickingStatus, CreatedBy, CreatedAt, CompletedBy, CompletedAt
        FROM T_PALLET_MAPPING WITH (NOLOCK)
        WHERE PalletMappingID = :palletMappingId
    `, {
        replacements: { palletMappingId },
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** Distinct warehouses of the boxes already on a pallet (a pallet should never mix warehouses). */
async function getWarehousesForMapping(transaction, palletMappingId) {
    const rows = await sequelize.query(`
        SELECT DISTINCT WarehouseCode
        FROM T_PALLET_MAPPING_BOX WITH (NOLOCK)
        WHERE PalletMappingID = :palletMappingId AND WarehouseCode IS NOT NULL
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows.map(r => r.WarehouseCode);
}

/** Item/quantity breakdown of a single box (same source and grouping as inventoryRepository.getItemBreakdownForBoxes). */
async function getItemBreakdownForBox(transaction, boxNumber) {
    return sequelize.query(`
        SELECT pb.BoxNumber, pi.ItemCode, MAX(pi.ItemGroup) AS ItemGroup, SUM(pi.Qty) AS Quantity
        FROM T_PREBIN_BOX pb WITH (NOLOCK)
        INNER JOIN T_PREBIN_ITEM pi WITH (NOLOCK) ON pi.PreBinBoxID = pb.PreBinBoxID
        WHERE pb.BoxNumber = :boxNumber
        GROUP BY pb.BoxNumber, pi.ItemCode
    `, {
        replacements: { boxNumber },
        transaction,
        type: QueryTypes.SELECT
    });
}

/** Removes the box's inventory rows under one pallet mapping. */
async function deleteInventoryForBox(transaction, palletMappingId, boxNumber) {
    await sequelize.query(`
        DELETE FROM T_INVENTORY WHERE PalletMappingID = :palletMappingId AND BoxNumber = :boxNumber
    `, {
        replacements: { palletMappingId, boxNumber },
        transaction,
        type: QueryTypes.DELETE
    });
}

async function deleteMappingBox(transaction, palletMappingBoxId) {
    await sequelize.query(`
        DELETE FROM T_PALLET_MAPPING_BOX WHERE PalletMappingBoxID = :palletMappingBoxId
    `, {
        replacements: { palletMappingBoxId },
        transaction,
        type: QueryTypes.DELETE
    });
}

async function moveMappingBox(transaction, palletMappingBoxId, { palletMappingId, palletId, mappedBy }) {
    await sequelize.query(`
        UPDATE T_PALLET_MAPPING_BOX
        SET PalletMappingID = :palletMappingId, PalletID = :palletId, MappedBy = :mappedBy, MappedAt = GETDATE()
        WHERE PalletMappingBoxID = :palletMappingBoxId
    `, {
        replacements: { palletMappingBoxId, palletMappingId, palletId, mappedBy },
        transaction,
        type: QueryTypes.UPDATE
    });
}

/** Re-syncs TotalBoxCount from the real box rows (safer than +/-1 when boxes are removed or moved). */
async function refreshBoxCount(transaction, palletMappingId) {
    await sequelize.query(`
        UPDATE T_PALLET_MAPPING
        SET TotalBoxCount = (SELECT COUNT(1) FROM T_PALLET_MAPPING_BOX WHERE PalletMappingID = :palletMappingId)
        WHERE PalletMappingID = :palletMappingId
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.UPDATE
    });
}

module.exports = {
    lockLatestMappingByPalletId,
    lockOpenMappingByPalletId,
    findMappingByPalletId,
    createOpenMapping,
    lockPrebinBoxByNumber,
    findMappingBoxByBoxNumber,
    insertMappingBox,
    incrementBoxCount,
    completeMapping,
    getBoxesByMappingId,
    lockMappingBoxByBoxNumber,
    lockMappingById,
    findMappingById,
    getBoxStockActivity,
    findActiveLocationForMapping,
    getWarehousesForMapping,
    getItemBreakdownForBox,
    deleteInventoryForBox,
    deleteMappingBox,
    moveMappingBox,
    refreshBoxCount
};
