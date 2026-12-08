const { sequelize } = require('../config/database');
const { QueryTypes } = require('sequelize');

// SQL Server error numbers for a unique-index violation.
const SQL_UNIQUE_VIOLATION_NUMBERS = [2601, 2627];

function isUniqueViolation(error) {
    const original = error && error.original;
    return !!original && SQL_UNIQUE_VIOLATION_NUMBERS.includes(original.number);
}

/**
 * Read-only summary of a pallet's latest mapping for the Location Mapping scan: status, box count,
 * total qty, the warehouse(s) of its boxes and the location it is already in (if any).
 */
async function getPalletSummary(palletId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 pm.PalletMappingID, pm.PalletID, pm.Status, pm.PickingStatus,
               box.BoxCount, box.TotalQty, box.WarehouseCount, box.WarehouseCode,
               lm.LocationCode AS ActiveLocationCode
        FROM T_PALLET_MAPPING pm WITH (NOLOCK)
        OUTER APPLY (
            SELECT COUNT(1) AS BoxCount, ISNULL(SUM(b.BoxTotalQty), 0) AS TotalQty,
                   COUNT(DISTINCT b.WarehouseCode) AS WarehouseCount, MAX(b.WarehouseCode) AS WarehouseCode
            FROM T_PALLET_MAPPING_BOX b WITH (NOLOCK)
            WHERE b.PalletMappingID = pm.PalletMappingID
        ) box
        OUTER APPLY (
            SELECT TOP 1 l.LocationCode
            FROM T_LOCATION_MAPPING l WITH (NOLOCK)
            WHERE l.PalletMappingID = pm.PalletMappingID AND l.Status = 'ACTIVE'
            ORDER BY l.LocationMappingID DESC
        ) lm
        WHERE pm.PalletID = :palletId
        ORDER BY pm.PalletMappingID DESC
    `, {
        replacements: { palletId },
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/** The pallet's ACTIVE location mapping, read inside the Complete transaction (after the pallet row is locked). */
async function findActiveMappingForPallet(transaction, palletMappingId) {
    const rows = await sequelize.query(`
        SELECT TOP 1 LocationMappingID, LocationCode
        FROM T_LOCATION_MAPPING
        WHERE PalletMappingID = :palletMappingId AND Status = 'ACTIVE'
        ORDER BY LocationMappingID DESC
    `, {
        replacements: { palletMappingId },
        transaction,
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

/**
 * Inserts an ACTIVE location<->pallet mapping row. The location is the scanned Location QR as-is
 * (no Location Master: LocationID/RowCode/PositionNo stay NULL). Many pallets may share a location;
 * a pallet may have only one ACTIVE row (UX_LOCMAP_ACTIVE_PALLET).
 */
async function insertLocationMapping(transaction, { locationCode, warehouseCode, palletMappingId, palletId, mappedBy }) {
    try {
        const rows = await sequelize.query(`
            INSERT INTO T_LOCATION_MAPPING
                (LocationID, LocationCode, WarehouseCode, RowCode, PositionNo, PalletMappingID, PalletID, Action, Status, MappedBy, MappedAt)
            OUTPUT INSERTED.LocationMappingID, INSERTED.LocationCode, INSERTED.WarehouseCode,
                   INSERTED.PalletMappingID, INSERTED.PalletID, INSERTED.Action, INSERTED.Status,
                   INSERTED.MappedBy, INSERTED.MappedAt
            VALUES (NULL, :locationCode, :warehouseCode, NULL, NULL, :palletMappingId, :palletId, 'MAPPED', 'ACTIVE', :mappedBy, GETDATE())
        `, {
            replacements: { locationCode, warehouseCode, palletMappingId, palletId, mappedBy },
            transaction,
            type: QueryTypes.SELECT
        });
        return rows[0];
    } catch (error) {
        if (isUniqueViolation(error)) {
            const duplicateError = new Error(`Pallet ${palletId} is already mapped to a location.`);
            duplicateError.code = 'PALLET_ALREADY_MAPPED';
            throw duplicateError;
        }
        throw error;
    }
}

module.exports = {
    getPalletSummary,
    findActiveMappingForPallet,
    insertLocationMapping
};
