const { sequelize } = require('../config/database');
const repository = require('../repository/locationMappingRepository');
const palletMappingRepository = require('../repository/palletMappingRepository');
const inventoryRepository = require('../repository/inventoryRepository');

/**
 * Location Mapping — no Location Master.
 * HHT flow: scan Location QR (not validated, stored as-is) -> scan one or more Pallet QRs -> Complete.
 * Complete maps every scanned pallet to the location and creates its inventory, all-or-nothing.
 */

const MAX_LOCATION_CODE_LENGTH = 150; // T_LOCATION_MAPPING.LocationCode / T_INVENTORY.LocationCode
const MAX_PALLETS_PER_COMPLETE = 200;

class LocationMappingError extends Error {
    constructor(code, message, palletId) {
        super(message);
        this.code = code;
        this.palletId = palletId || null;
    }
}

function isBlank(value) {
    return value === undefined || value === null || String(value).trim() === '';
}

function toNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

/** Trims, drops blanks and removes case-insensitive duplicates, keeping the first spelling scanned. */
function normalizePalletIds(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const value of raw) {
        if (isBlank(value)) continue;
        const palletId = String(value).trim();
        const key = palletId.toUpperCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(palletId);
    }
    return result;
}

/** Rules shared by the scan check and Complete: the pallet must be a completed pallet mapping that isn't already in a location. */
function assertPalletMappable(mapping, palletId, activeLocationCode) {
    if (!mapping) {
        throw new LocationMappingError('PALLET_NOT_FOUND', `Pallet ${palletId} was not found.`, palletId);
    }
    if (mapping.Status !== 'COMPLETED') {
        throw new LocationMappingError('PALLET_NOT_COMPLETED', `Pallet ${palletId} has not completed Pallet Mapping yet.`, palletId);
    }
    if (activeLocationCode) {
        throw new LocationMappingError('PALLET_ALREADY_MAPPED', `Pallet ${palletId} is already mapped to location ${activeLocationCode}.`, palletId);
    }
}

/** Scan check for one pallet — read only, nothing is saved. Returns what the HHT shows in its scanned list. */
async function validatePalletAsync(rawPalletId) {
    const palletId = isBlank(rawPalletId) ? '' : String(rawPalletId).trim();
    if (isBlank(palletId)) {
        throw new LocationMappingError('MISSING_FIELDS', 'palletId is required.');
    }

    const summary = await repository.getPalletSummary(palletId);
    assertPalletMappable(summary, palletId, summary && summary.ActiveLocationCode);

    if (toNumber(summary.BoxCount) === 0) {
        throw new LocationMappingError('PALLET_HAS_NO_BOXES', `Pallet ${palletId} has no boxes.`, palletId);
    }
    if (toNumber(summary.WarehouseCount) > 1) {
        throw new LocationMappingError('PALLET_MIXED_WAREHOUSE', `Pallet ${palletId} holds boxes of more than one warehouse.`, palletId);
    }

    return {
        palletId: summary.PalletID || palletId,
        palletMappingId: summary.PalletMappingID,
        status: summary.Status,
        warehouseCode: summary.WarehouseCode || null,
        boxCount: toNumber(summary.BoxCount),
        totalQty: toNumber(summary.TotalQty)
    };
}

/**
 * Maps one completed pallet to a location and creates its T_INVENTORY rows inside the caller's transaction.
 * Shared by Complete (below) and Stock Transfer putaway (service/stockTransferService.js).
 */
async function mapPalletInTransaction(transaction, { palletId, locationCode, mappedBy }) {
    const mapping = await palletMappingRepository.lockLatestMappingByPalletId(transaction, palletId);
    const active = mapping ? await repository.findActiveMappingForPallet(transaction, mapping.PalletMappingID) : null;
    assertPalletMappable(mapping, palletId, active && active.LocationCode);

    const items = await inventoryRepository.getItemBreakdownForBoxes(transaction, mapping.PalletMappingID);
    if (items.length === 0) {
        throw new LocationMappingError('PALLET_HAS_NO_BOXES', `Pallet ${palletId} has no boxes/items to put away.`, palletId);
    }
    if (items.some(i => isBlank(i.WarehouseCode))) {
        throw new LocationMappingError('PALLET_WAREHOUSE_UNKNOWN', `Pallet ${palletId} has a box with no warehouse.`, palletId);
    }
    const warehouses = [...new Set(items.map(i => i.WarehouseCode))];
    if (warehouses.length > 1) {
        throw new LocationMappingError('PALLET_MIXED_WAREHOUSE', `Pallet ${palletId} holds boxes of more than one warehouse (${warehouses.join(', ')}).`, palletId);
    }
    const warehouseCode = warehouses[0];

    let inserted;
    try {
        inserted = await repository.insertLocationMapping(transaction, {
            locationCode,
            warehouseCode,
            palletMappingId: mapping.PalletMappingID,
            palletId: mapping.PalletID || palletId,
            mappedBy
        });
    } catch (error) {
        if (error.code === 'PALLET_ALREADY_MAPPED') {
            throw new LocationMappingError(error.code, error.message, palletId);
        }
        throw error;
    }

    for (const item of items) {
        await inventoryRepository.upsertInventoryRow(transaction, {
            warehouseCode,
            locationCode,
            palletMappingId: mapping.PalletMappingID,
            palletId: mapping.PalletID || palletId,
            boxNumber: item.BoxNumber,
            itemCode: item.ItemCode,
            itemGroup: item.ItemGroup,
            quantity: item.Quantity,
            mappedBy
        });
    }

    return {
        locationMappingId: inserted.LocationMappingID,
        palletMappingId: mapping.PalletMappingID,
        palletId: mapping.PalletID || palletId,
        warehouseCode,
        boxCount: new Set(items.map(i => i.BoxNumber)).size,
        itemLineCount: items.length,
        totalQty: items.reduce((sum, i) => sum + toNumber(i.Quantity), 0),
        mappedAt: inserted.MappedAt
    };
}

/**
 * Complete: maps every scanned pallet to the scanned location and creates its T_INVENTORY rows, in
 * one transaction — if any pallet fails, nothing is saved and the error names that pallet.
 * Pallets are locked in sorted order so two concurrent Completes sharing pallets can't deadlock.
 */
async function completeLocationMappingAsync(rawRequest, user) {
    const locationCode = rawRequest && !isBlank(rawRequest.locationCode) ? String(rawRequest.locationCode).trim() : '';
    const palletIds = normalizePalletIds(rawRequest && rawRequest.palletIds);

    if (isBlank(locationCode)) {
        throw new LocationMappingError('MISSING_FIELDS', 'locationCode is required.');
    }
    if (locationCode.length > MAX_LOCATION_CODE_LENGTH) {
        throw new LocationMappingError('INVALID_LOCATION_CODE', `Location QR is too long (max ${MAX_LOCATION_CODE_LENGTH} characters).`);
    }
    if (palletIds.length === 0) {
        throw new LocationMappingError('NO_PALLETS', 'Scan at least one pallet before completing.');
    }
    if (palletIds.length > MAX_PALLETS_PER_COMPLETE) {
        throw new LocationMappingError('TOO_MANY_PALLETS', `At most ${MAX_PALLETS_PER_COMPLETE} pallets can be mapped in one go.`);
    }
    const mappedBy = user && user.UserName;

    const lockOrder = [...palletIds].sort((a, b) => a.toUpperCase().localeCompare(b.toUpperCase()));

    const mappedPallets = await sequelize.transaction(async (transaction) => {
        const results = [];
        for (const palletId of lockOrder) {
            results.push(await mapPalletInTransaction(transaction, { palletId, locationCode, mappedBy }));
        }
        return results;
    });

    // Report back in the order the operator scanned them, not lock order.
    const byKey = new Map(mappedPallets.map(p => [p.palletId.toUpperCase(), p]));
    const pallets = palletIds.map(id => byKey.get(id.toUpperCase())).filter(Boolean);

    return {
        locationCode,
        mappedBy,
        palletCount: pallets.length,
        totalBoxCount: pallets.reduce((sum, p) => sum + p.boxCount, 0),
        totalQty: pallets.reduce((sum, p) => sum + p.totalQty, 0),
        pallets
    };
}

module.exports = {
    LocationMappingError,
    validatePalletAsync,
    mapPalletInTransaction,
    completeLocationMappingAsync
};
