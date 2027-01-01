const repository = require('../repository/reportRepository');

class ReportError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;
const MAX_EXPORT_ROWS = 50000;

function normalizePaging(query) {
    let page = parseInt(query.page, 10);
    if (!Number.isFinite(page) || page < 1) page = 1;

    let pageSize = parseInt(query.pageSize, 10);
    if (!Number.isFinite(pageSize) || pageSize < 1) pageSize = DEFAULT_PAGE_SIZE;
    if (pageSize > MAX_PAGE_SIZE) pageSize = MAX_PAGE_SIZE;

    return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Resolves sortBy/sortDir against a per-report whitelist so nothing gets interpolated into ORDER BY unvalidated. */
function resolveSort(query, sortColumns, defaultOrderBy) {
    if (!query.sortBy) return defaultOrderBy;

    const column = sortColumns[query.sortBy];
    if (!column) {
        throw new ReportError('INVALID_SORT_COLUMN', `Cannot sort by "${query.sortBy}".`);
    }
    const dir = String(query.sortDir || '').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    return `${column} ${dir}`;
}

function trimOrUndefined(value) {
    if (value === undefined || value === null) return undefined;
    const trimmed = String(value).trim();
    return trimmed === '' ? undefined : trimmed;
}

function buildPagination(page, pageSize, totalRecords) {
    return {
        page,
        pageSize,
        totalRecords,
        totalPages: pageSize > 0 ? Math.ceil(totalRecords / pageSize) : 0
    };
}

/** Converts a raw SUM(...) result row into camelCase totals, defaulting missing/NULL sums to 0. */
function toTotals(totals, keyMap) {
    const result = {};
    Object.keys(keyMap).forEach((sqlKey) => {
        const value = totals ? totals[sqlKey] : undefined;
        result[keyMap[sqlKey]] = value !== undefined && value !== null ? Number(value) : 0;
    });
    return result;
}

/**
 * Report timestamps are written with GETDATE() (server local time, e.g. IST) into DATETIME columns, but the
 * mssql driver reads DATETIME as if it were UTC. Sending those Date objects on as-is made the screen
 * (new Date(...).toLocaleString()) and the CSV/Excel/PDF export shift the time (+05:30 in IST) and sometimes the
 * date, so reports no longer matched the database. The UTC parts of the Date are exactly the stored wall-clock
 * value, so format them back into the same "YYYY-MM-DD HH:mm:ss" text the database shows.
 */
function toDbDateTime(value) {
    if (!(value instanceof Date) || isNaN(value.getTime())) return value;
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())} `
        + `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`;
}

/** Converts every Date column of a raw SQL row (see toDbDateTime) — used for both the JSON page and the export. */
function normalizeDates(row) {
    if (!row) return row;
    const result = {};
    Object.keys(row).forEach((key) => { result[key] = toDbDateTime(row[key]); });
    return result;
}

function buildItemMaster(row) {
    if (!row.MasterItemCode) return null;
    return {
        itemName: row.MasterItemName || null,
        itemGroup: row.MasterItemGroup || null,
        category: row.Category || null,
        description: row.Description || null,
        color: row.Color || null,
        size: row.Size || null,
        style: row.Style || null,
        binCapacity: row.BinCapacity !== undefined && row.BinCapacity !== null ? Number(row.BinCapacity) : null
    };
}

// ---------------------------------------------------------------------------
// Pre-Binning Report
// ---------------------------------------------------------------------------
const PREBINNING_SORT_COLUMNS = {
    grnNo: 'GRNNo', whsCode: 'WhsCode', itemCode: 'ItemCode', itemName: 'ItemName', itemGroup: 'ItemGroup', binId: 'BinID',
    binnedQty: 'BinnedQty', requestedQty: 'RequestedQty', binningStatus: 'BinningStatus', status: 'BinningStatus',
    createdBy: 'CreatedBy', createdDate: 'CreatedDate'
};
const PREBINNING_DEFAULT_ORDER = 'CreatedDate DESC';
const PREBINNING_EXPORT_COLUMNS = [
    { header: 'GRN No', data: 'GRNNo' }, { header: 'GRN Type', data: 'GRNType' }, { header: 'Doc No', data: 'DocNo' },
    { header: 'Bin ID', data: 'BinID' }, { header: 'Item Code', data: 'ItemCode' }, { header: 'Item Name', data: 'ItemName' },
    { header: 'Item Group', data: 'ItemGroup' }, { header: 'Binned Qty', data: 'BinnedQty' }, { header: 'Requested Qty', data: 'RequestedQty' },
    { header: 'Scanned Units', data: 'ScannedUnits' }, { header: 'Box Status', data: 'BinningStatus' }, { header: 'GRN Status', data: 'GRNStatus' },
    { header: 'Remarks', data: 'GRNRemarks' }, { header: 'Party Name', data: 'PartyName' }, { header: 'Warehouse', data: 'WhsCode' },
    { header: 'Completed By', data: 'CreatedBy' }, { header: 'Completed Date', data: 'CreatedDate' },
    { header: 'Box Created By', data: 'BoxCreatedBy' }, { header: 'Box Created At', data: 'BoxCreatedAt' },
    { header: 'Master Item Name', data: 'MasterItemName' }, { header: 'Master Item Group', data: 'MasterItemGroup' },
    { header: 'Category', data: 'Category' }, { header: 'Description', data: 'Description' }, { header: 'Color', data: 'Color' },
    { header: 'Size', data: 'Size' }, { header: 'Style', data: 'Style' }, { header: 'Bin Capacity', data: 'BinCapacity' }
];

function toPreBinningFilters(query) {
    return {
        grnNo: trimOrUndefined(query.grnNo),
        whsCode: trimOrUndefined(query.whsCode),
        itemCode: trimOrUndefined(query.itemCode),
        itemName: trimOrUndefined(query.itemName),
        binId: trimOrUndefined(query.binId),
        status: trimOrUndefined(query.status),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toPreBinningDto(row) {
    return {
        preBinBoxId: row.PreBinBoxID,
        grnNo: row.GRNNo,
        grnType: row.GRNType,
        docNo: row.DocNo,
        binId: row.BinID,
        itemCode: row.ItemCode,
        itemName: row.ItemName,
        itemGroup: row.ItemGroup,
        binnedQty: row.BinnedQty !== null ? Number(row.BinnedQty) : null,
        requestedQty: row.RequestedQty !== null && row.RequestedQty !== undefined ? Number(row.RequestedQty) : null,
        scannedUnits: toNumberOrNull(row.ScannedUnits),
        binningStatus: row.BinningStatus,
        grnStatus: row.GRNStatus || null,
        grnRemarks: row.GRNRemarks || null,
        partyName: row.PartyName || null,
        whsCode: row.WhsCode || null,
        // createdBy/createdDate = who/when the box was completed (box creator/time while still IN_PROGRESS).
        createdBy: row.CreatedBy,
        createdDate: row.CreatedDate,
        boxCreatedBy: row.BoxCreatedBy || null,
        boxCreatedAt: row.BoxCreatedAt || null,
        itemMaster: buildItemMaster(row)
    };
}

async function getPreBinningReportAsync(query) {
    const filters = toPreBinningFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, PREBINNING_SORT_COLUMNS, PREBINNING_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getPreBinningReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toPreBinningDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { BinnedQty: 'binnedQty', RequestedQty: 'requestedQty' })
    };
}

async function getPreBinningReportExportAsync(query) {
    const filters = toPreBinningFilters(query);
    const orderBy = resolveSort(query, PREBINNING_SORT_COLUMNS, PREBINNING_DEFAULT_ORDER);
    const rows = await repository.getPreBinningReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: PREBINNING_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Pallet Mapping Report
// ---------------------------------------------------------------------------
const PALLETMAPPING_SORT_COLUMNS = {
    palletId: 'PalletID', boxNumber: 'BoxNumber', itemCode: 'ItemCode', warehouseCode: 'WarehouseCode',
    boxTotalQty: 'BoxTotalQty', itemQty: 'ItemQty', status: 'PalletStatus', palletStatus: 'PalletStatus', mappedAt: 'MappedAt'
};
const PALLETMAPPING_DEFAULT_ORDER = 'MappedAt DESC';
const PALLETMAPPING_EXPORT_COLUMNS = [
    { header: 'Pallet ID', data: 'PalletID' }, { header: 'Pallet Mapping ID', data: 'PalletMappingID' },
    { header: 'Pallet Status', data: 'PalletStatus' }, { header: 'Box Number', data: 'BoxNumber' },
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Box Total Qty', data: 'BoxTotalQty' },
    { header: 'Item Code', data: 'ItemCode' }, { header: 'Item Qty', data: 'ItemQty' },
    { header: 'Mapped By', data: 'MappedBy' }, { header: 'Mapped At', data: 'MappedAt' },
    { header: 'Master Item Name', data: 'MasterItemName' }, { header: 'Master Item Group', data: 'MasterItemGroup' },
    { header: 'Category', data: 'Category' }, { header: 'Description', data: 'Description' }, { header: 'Color', data: 'Color' },
    { header: 'Size', data: 'Size' }, { header: 'Style', data: 'Style' }, { header: 'Bin Capacity', data: 'BinCapacity' }
];

function toPalletMappingFilters(query) {
    return {
        palletId: trimOrUndefined(query.palletId),
        boxNumber: trimOrUndefined(query.boxNumber),
        itemCode: trimOrUndefined(query.itemCode),
        itemName: trimOrUndefined(query.itemName),
        warehouseCode: trimOrUndefined(query.warehouseCode),
        status: trimOrUndefined(query.status),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toPalletMappingDto(row) {
    return {
        palletMappingId: row.PalletMappingID,
        palletId: row.PalletID,
        palletStatus: row.PalletStatus,
        palletCreatedBy: row.PalletCreatedBy,
        palletCreatedAt: row.PalletCreatedAt,
        palletCompletedBy: row.PalletCompletedBy || null,
        palletCompletedAt: row.PalletCompletedAt || null,
        palletMappingBoxId: row.PalletMappingBoxID,
        boxNumber: row.BoxNumber,
        warehouseCode: row.WarehouseCode || null,
        boxItemGroup: row.BoxItemGroup || null,
        boxTotalQty: row.BoxTotalQty !== null && row.BoxTotalQty !== undefined ? Number(row.BoxTotalQty) : null,
        itemCode: row.ItemCode || null,
        itemQty: row.ItemQty !== null && row.ItemQty !== undefined ? Number(row.ItemQty) : null,
        mappedBy: row.MappedBy,
        mappedAt: row.MappedAt,
        itemMaster: buildItemMaster(row)
    };
}

async function getPalletMappingReportAsync(query) {
    const filters = toPalletMappingFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, PALLETMAPPING_SORT_COLUMNS, PALLETMAPPING_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getPalletMappingReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toPalletMappingDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { ItemQty: 'itemQty' })
    };
}

async function getPalletMappingReportExportAsync(query) {
    const filters = toPalletMappingFilters(query);
    const orderBy = resolveSort(query, PALLETMAPPING_SORT_COLUMNS, PALLETMAPPING_DEFAULT_ORDER);
    const rows = await repository.getPalletMappingReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: PALLETMAPPING_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Location Mapping Report
// ---------------------------------------------------------------------------
const LOCATIONMAPPING_SORT_COLUMNS = {
    locationCode: 'LocationCode', warehouseCode: 'WarehouseCode', rowCode: 'RowCode', positionNo: 'PositionNo',
    palletId: 'PalletID', status: 'MappingStatus', mappingStatus: 'MappingStatus', mappedAt: 'MappedAt'
};
const LOCATIONMAPPING_DEFAULT_ORDER = 'MappedAt DESC';
const LOCATIONMAPPING_EXPORT_COLUMNS = [
    { header: 'Location Code', data: 'LocationCode' }, { header: 'Warehouse', data: 'WarehouseCode' },
    { header: 'Row', data: 'RowCode' }, { header: 'Position No', data: 'PositionNo' }, { header: 'Pallet ID', data: 'PalletID' },
    { header: 'Pallet Mapping ID', data: 'PalletMappingID' }, { header: 'Action', data: 'Action' },
    { header: 'Mapping Status', data: 'MappingStatus' }, { header: 'Current Location Status', data: 'CurrentLocationStatus' },
    { header: 'Currently Occupying Pallet', data: 'CurrentOccupyingPalletID' }, { header: 'Mapped By', data: 'MappedBy' },
    { header: 'Mapped At', data: 'MappedAt' }
];

function toLocationMappingFilters(query) {
    return {
        warehouseCode: trimOrUndefined(query.warehouseCode),
        rowCode: trimOrUndefined(query.rowCode),
        locationCode: trimOrUndefined(query.locationCode),
        palletId: trimOrUndefined(query.palletId),
        status: trimOrUndefined(query.status),
        itemCode: trimOrUndefined(query.itemCode),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toLocationMappingDto(row) {
    return {
        locationMappingId: row.LocationMappingID,
        locationId: row.LocationID,
        locationCode: row.LocationCode,
        warehouseCode: row.WarehouseCode,
        rowCode: row.RowCode,
        positionNo: row.PositionNo,
        palletMappingId: row.PalletMappingID,
        palletId: row.PalletID,
        action: row.Action,
        mappingStatus: row.MappingStatus,
        currentLocationStatus: row.CurrentLocationStatus || null,
        currentOccupyingPalletId: row.CurrentOccupyingPalletID || null,
        mappedBy: row.MappedBy,
        mappedAt: row.MappedAt
    };
}

async function getLocationMappingReportAsync(query) {
    const filters = toLocationMappingFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, LOCATIONMAPPING_SORT_COLUMNS, LOCATIONMAPPING_DEFAULT_ORDER);

    const { rows, totalRecords } = await repository.getLocationMappingReport(filters, { offset, pageSize, orderBy });
    return { data: rows.map(normalizeDates).map(toLocationMappingDto), pagination: buildPagination(page, pageSize, totalRecords) };
}

async function getLocationMappingReportExportAsync(query) {
    const filters = toLocationMappingFilters(query);
    const orderBy = resolveSort(query, LOCATIONMAPPING_SORT_COLUMNS, LOCATIONMAPPING_DEFAULT_ORDER);
    const rows = await repository.getLocationMappingReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: LOCATIONMAPPING_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Inventory Details Report
// ---------------------------------------------------------------------------
const INVENTORY_SORT_COLUMNS = {
    warehouseCode: 'WarehouseCode', locationCode: 'LocationCode', palletId: 'PalletID', boxNumber: 'BoxNumber',
    itemCode: 'ItemCode', quantity: 'Quantity', status: 'Status', createdAt: 'CreatedAt'
};
const INVENTORY_DEFAULT_ORDER = 'CreatedAt DESC';
const INVENTORY_EXPORT_COLUMNS = [
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Row', data: 'RowCode' }, { header: 'Location', data: 'LocationCode' },
    { header: 'Pallet ID', data: 'PalletID' }, { header: 'Box Number', data: 'BoxNumber' }, { header: 'Item Code', data: 'ItemCode' },
    { header: 'Item Group', data: 'InventoryItemGroup' }, { header: 'Quantity', data: 'Quantity' }, { header: 'Allocated Qty', data: 'AllocatedQty' },
    { header: 'Status', data: 'Status' }, { header: 'Created By', data: 'CreatedBy' }, { header: 'Created At', data: 'CreatedAt' },
    { header: 'Master Item Name', data: 'MasterItemName' }, { header: 'Master Item Group', data: 'MasterItemGroup' },
    { header: 'Category', data: 'Category' }, { header: 'Description', data: 'Description' }, { header: 'Color', data: 'Color' },
    { header: 'Size', data: 'Size' }, { header: 'Style', data: 'Style' }, { header: 'Bin Capacity', data: 'BinCapacity' }
];

function toInventoryDetailsFilters(query) {
    return {
        itemCode: trimOrUndefined(query.itemCode),
        itemName: trimOrUndefined(query.itemName),
        itemGroup: trimOrUndefined(query.itemGroup),
        warehouseCode: trimOrUndefined(query.warehouseCode),
        locationCode: trimOrUndefined(query.locationCode),
        palletId: trimOrUndefined(query.palletId),
        boxNumber: trimOrUndefined(query.boxNumber),
        status: trimOrUndefined(query.status),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toInventoryDetailsDto(row) {
    return {
        inventoryId: row.InventoryID,
        warehouseCode: row.WarehouseCode,
        rowCode: row.RowCode,
        locationId: row.LocationID,
        locationCode: row.LocationCode || null,
        palletMappingId: row.PalletMappingID,
        palletId: row.PalletID || null,
        boxNumber: row.BoxNumber,
        itemCode: row.ItemCode,
        itemGroup: row.InventoryItemGroup || null,
        quantity: row.Quantity !== null && row.Quantity !== undefined ? Number(row.Quantity) : null,
        allocatedQty: row.AllocatedQty !== null && row.AllocatedQty !== undefined ? Number(row.AllocatedQty) : null,
        status: row.Status,
        createdBy: row.CreatedBy,
        createdAt: row.CreatedAt,
        updatedBy: row.UpdatedBy || null,
        updatedAt: row.UpdatedAt || null,
        itemMaster: buildItemMaster(row)
    };
}

async function getInventoryDetailsReportAsync(query) {
    const filters = toInventoryDetailsFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, INVENTORY_SORT_COLUMNS, INVENTORY_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getInventoryDetailsReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toInventoryDetailsDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { Quantity: 'quantity', AllocatedQty: 'allocatedQty' })
    };
}

async function getInventoryDetailsReportExportAsync(query) {
    const filters = toInventoryDetailsFilters(query);
    const orderBy = resolveSort(query, INVENTORY_SORT_COLUMNS, INVENTORY_DEFAULT_ORDER);
    const rows = await repository.getInventoryDetailsReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: INVENTORY_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Warehouse Stock Report (warehouse-wise, item-wise) + drill-down details
// ---------------------------------------------------------------------------
const STOCK_TOTALS_KEYS = { Quantity: 'quantity', AllocatedQty: 'allocatedQty', AvailableQty: 'availableQty' };
const STOCK_SUMMARY_TOTALS_KEYS = {
    ...STOCK_TOTALS_KEYS, PreBinnedQty: 'preBinnedQty', PalletMappedQty: 'palletMappedQty', InLocationQty: 'inLocationQty'
};
const STOCK_STAGES = ['PRE-BINNED', 'PALLET MAPPED', 'IN LOCATION'];

function toNumberOrNull(value) {
    return value !== null && value !== undefined ? Number(value) : null;
}

/** Only the three known stages are accepted — anything else is ignored (treated as "All"). */
function toStockStage(value) {
    const stage = trimOrUndefined(value);
    return stage && STOCK_STAGES.includes(stage.toUpperCase()) ? stage.toUpperCase() : undefined;
}

const WAREHOUSESTOCK_SORT_COLUMNS = {
    warehouseCode: 'WarehouseCode', itemCode: 'ItemCode', 'itemMaster.itemName': 'MasterItemName',
    quantity: 'Quantity', allocatedQty: 'AllocatedQty', availableQty: 'AvailableQty',
    preBinnedQty: 'PreBinnedQty', palletMappedQty: 'PalletMappedQty', inLocationQty: 'InLocationQty',
    locationCount: 'LocationCount', palletCount: 'PalletCount', boxCount: 'BoxCount'
};
const WAREHOUSESTOCK_DEFAULT_ORDER = 'WarehouseCode ASC, ItemCode ASC';
const WAREHOUSESTOCK_EXPORT_COLUMNS = [
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Item Code', data: 'ItemCode' },
    { header: 'Item Name', data: 'MasterItemName' }, { header: 'Item Group', data: 'InventoryItemGroup' },
    { header: 'Category', data: 'Category' }, { header: 'Color', data: 'Color' }, { header: 'Size', data: 'Size' },
    { header: 'Style', data: 'Style' }, { header: 'Total Stock Qty', data: 'Quantity' },
    { header: 'Boxes', data: 'BoxCount' }, { header: 'Pallets', data: 'PalletCount' },
    { header: 'Locations', data: 'LocationCount' }, { header: 'Pre-Binned Qty (No Pallet)', data: 'PreBinnedQty' },
    { header: 'Pallet Mapped Qty (No Location)', data: 'PalletMappedQty' }, { header: 'In Location Qty', data: 'InLocationQty' },
    { header: 'Allocated Qty', data: 'AllocatedQty' },
    { header: 'Available Qty', data: 'AvailableQty' }
];

function toWarehouseStockFilters(query) {
    return {
        warehouseCode: trimOrUndefined(query.warehouseCode),
        itemCode: trimOrUndefined(query.itemCode),
        itemName: trimOrUndefined(query.itemName),
        itemGroup: trimOrUndefined(query.itemGroup),
        category: trimOrUndefined(query.category),
        stage: toStockStage(query.stage),
        search: trimOrUndefined(query.search)
    };
}

function toWarehouseStockDto(row) {
    return {
        warehouseCode: row.WarehouseCode,
        itemCode: row.ItemCode,
        itemGroup: row.InventoryItemGroup || row.MasterItemGroup || null,
        quantity: toNumberOrNull(row.Quantity),
        allocatedQty: toNumberOrNull(row.AllocatedQty),
        availableQty: toNumberOrNull(row.AvailableQty),
        preBinnedQty: toNumberOrNull(row.PreBinnedQty),
        palletMappedQty: toNumberOrNull(row.PalletMappedQty),
        inLocationQty: toNumberOrNull(row.InLocationQty),
        locationCount: Number(row.LocationCount) || 0,
        palletCount: Number(row.PalletCount) || 0,
        boxCount: Number(row.BoxCount) || 0,
        itemMaster: buildItemMaster(row)
    };
}

async function getWarehouseStockReportAsync(query) {
    const filters = toWarehouseStockFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, WAREHOUSESTOCK_SORT_COLUMNS, WAREHOUSESTOCK_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getWarehouseStockReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toWarehouseStockDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, STOCK_SUMMARY_TOTALS_KEYS)
    };
}

async function getWarehouseStockReportExportAsync(query) {
    const filters = toWarehouseStockFilters(query);
    const orderBy = resolveSort(query, WAREHOUSESTOCK_SORT_COLUMNS, WAREHOUSESTOCK_DEFAULT_ORDER);
    const rows = await repository.getWarehouseStockReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: WAREHOUSESTOCK_EXPORT_COLUMNS };
}

const WAREHOUSESTOCKDETAILS_SORT_COLUMNS = {
    stage: 'Stage', rowCode: 'RowCode', locationCode: 'LocationCode', palletId: 'PalletID', boxNumber: 'BoxNumber',
    quantity: 'Quantity', allocatedQty: 'AllocatedQty', availableQty: 'AvailableQty', stockDate: 'StockDate'
};
const WAREHOUSESTOCKDETAILS_DEFAULT_ORDER = 'LocationCode ASC, PalletID ASC, BoxNumber ASC';
const WAREHOUSESTOCKDETAILS_EXPORT_COLUMNS = [
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Item Code', data: 'ItemCode' }, { header: 'Stage', data: 'Stage' },
    { header: 'Row', data: 'RowCode' }, { header: 'Location', data: 'LocationCode' }, { header: 'Pallet ID', data: 'PalletID' },
    { header: 'Box Number', data: 'BoxNumber' }, { header: 'Stock Qty', data: 'Quantity' }, { header: 'Allocated Qty', data: 'AllocatedQty' },
    { header: 'Available Qty', data: 'AvailableQty' }, { header: 'Stock Date', data: 'StockDate' }
];

function toWarehouseStockDetailsFilters(query) {
    const filters = {
        warehouseCode: trimOrUndefined(query.warehouseCode),
        itemCode: trimOrUndefined(query.itemCode),
        stage: toStockStage(query.stage),
        search: trimOrUndefined(query.search)
    };
    if (!filters.warehouseCode || !filters.itemCode) {
        throw new ReportError('MISSING_PARAMETERS', 'warehouseCode and itemCode are required.');
    }
    return filters;
}

function toWarehouseStockDetailsDto(row) {
    // Pallet / location are null for boxes not yet mapped that far — the UI shows them as "Not Mapped".
    return {
        warehouseCode: row.WarehouseCode,
        itemCode: row.ItemCode,
        stage: row.Stage,
        rowCode: row.RowCode || null,
        locationCode: row.LocationCode || null,
        palletMappingId: row.PalletMappingID || null,
        palletId: row.PalletID || null,
        boxNumber: row.BoxNumber || null,
        quantity: toNumberOrNull(row.Quantity),
        allocatedQty: toNumberOrNull(row.AllocatedQty),
        availableQty: toNumberOrNull(row.AvailableQty),
        stockDate: row.StockDate || null
    };
}

async function getWarehouseStockDetailsReportAsync(query) {
    const filters = toWarehouseStockDetailsFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, WAREHOUSESTOCKDETAILS_SORT_COLUMNS, WAREHOUSESTOCKDETAILS_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getWarehouseStockDetailsReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toWarehouseStockDetailsDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, STOCK_TOTALS_KEYS)
    };
}

async function getWarehouseStockDetailsReportExportAsync(query) {
    const filters = toWarehouseStockDetailsFilters(query);
    const orderBy = resolveSort(query, WAREHOUSESTOCKDETAILS_SORT_COLUMNS, WAREHOUSESTOCKDETAILS_DEFAULT_ORDER);
    const rows = await repository.getWarehouseStockDetailsReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: WAREHOUSESTOCKDETAILS_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Picking History Report
// ---------------------------------------------------------------------------
const PICKINGHISTORY_SORT_COLUMNS = {
    palletId: 'PalletID', boxNumber: 'BoxNumber', itemCode: 'ItemCode', pickedQty: 'PickedQty',
    status: 'Status', pickedBy: 'PickedBy', pickedAt: 'PickedAt'
};
const PICKINGHISTORY_DEFAULT_ORDER = 'PickedAt DESC';
const PICKINGHISTORY_EXPORT_COLUMNS = [
    { header: 'Picking ID', data: 'PickingID' }, { header: 'Pallet ID', data: 'PalletID' },
    { header: 'Box Number', data: 'BoxNumber' }, { header: 'Item Code', data: 'ItemCode' },
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Location', data: 'LocationCode' },
    { header: 'Picked Qty', data: 'PickedQty' }, { header: 'Remaining Qty', data: 'RemainingQty' },
    { header: 'Status', data: 'Status' }, { header: 'Picked By', data: 'PickedBy' }, { header: 'Picked At', data: 'PickedAt' },
    { header: 'Master Item Name', data: 'MasterItemName' }, { header: 'Master Item Group', data: 'MasterItemGroup' },
    { header: 'Category', data: 'Category' }, { header: 'Description', data: 'Description' }, { header: 'Color', data: 'Color' },
    { header: 'Size', data: 'Size' }, { header: 'Style', data: 'Style' }, { header: 'Bin Capacity', data: 'BinCapacity' }
];

function toPickingHistoryFilters(query) {
    return {
        palletId: trimOrUndefined(query.palletId),
        boxNumber: trimOrUndefined(query.boxNumber),
        itemCode: trimOrUndefined(query.itemCode),
        status: trimOrUndefined(query.status),
        pickedBy: trimOrUndefined(query.user || query.pickedBy),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toPickingHistoryDto(row) {
    return {
        pickingId: row.PickingID,
        inventoryId: row.InventoryID,
        palletMappingId: row.PalletMappingID,
        palletId: row.PalletID,
        boxNumber: row.BoxNumber,
        itemCode: row.ItemCode,
        itemGroup: row.ItemGroup || null,
        warehouseCode: row.WarehouseCode || null,
        locationCode: row.LocationCode || null,
        pickedQty: row.PickedQty !== null && row.PickedQty !== undefined ? Number(row.PickedQty) : null,
        remainingQty: row.RemainingQty !== null && row.RemainingQty !== undefined ? Number(row.RemainingQty) : null,
        status: row.Status,
        pickedBy: row.PickedBy,
        pickedAt: row.PickedAt,
        itemMaster: buildItemMaster(row)
    };
}

async function getPickingHistoryReportAsync(query) {
    const filters = toPickingHistoryFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = resolveSort(query, PICKINGHISTORY_SORT_COLUMNS, PICKINGHISTORY_DEFAULT_ORDER);

    const { rows, totalRecords, totals } = await repository.getPickingHistoryReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toPickingHistoryDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { PickedQty: 'pickedQty' })
    };
}

async function getPickingHistoryReportExportAsync(query) {
    const filters = toPickingHistoryFilters(query);
    const orderBy = resolveSort(query, PICKINGHISTORY_SORT_COLUMNS, PICKINGHISTORY_DEFAULT_ORDER);
    const rows = await repository.getPickingHistoryReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: PICKINGHISTORY_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Rack Inventory Report (current stock per rack / item — T_RACK_INVENTORY)
// ---------------------------------------------------------------------------
const RACKINVENTORY_SORT_COLUMNS = {
    warehouseCode: 'WarehouseCode', rackCode: 'RackCode', itemCode: 'ItemCode', 'itemMaster.itemName': 'MasterItemName',
    itemGroup: 'RackItemGroup', quantity: 'Quantity', labelledPieces: 'LabelledPieces',
    firstStoredAt: 'FirstStoredAt', lastUpdatedAt: 'LastUpdatedAt', lastUpdatedBy: 'LastUpdatedBy'
};
const RACKINVENTORY_DEFAULT_ORDER = 'WarehouseCode ASC, RackCode ASC, ItemCode ASC';
const RACKINVENTORY_TIE_BREAK = 'RackInventoryID ASC';
const RACKINVENTORY_EXPORT_COLUMNS = [
    { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Location Code', data: 'RackCode' },
    { header: 'Item Code', data: 'ItemCode' }, { header: 'Item Name', data: 'MasterItemName' },
    { header: 'Item Group', data: 'RackItemGroup' }, { header: 'Quantity', data: 'Quantity' },
    { header: 'Labelled Pieces', data: 'LabelledPieces' }, { header: 'Category', data: 'Category' },
    { header: 'Color', data: 'Color' }, { header: 'Size', data: 'Size' }, { header: 'Style', data: 'Style' },
    { header: 'First Stored By', data: 'CreatedBy' }, { header: 'First Stored At', data: 'FirstStoredAt' },
    { header: 'Last Updated By', data: 'LastUpdatedBy' }, { header: 'Last Updated At', data: 'LastUpdatedAt' }
];

/** Appends a unique tie-break so OFFSET paging is stable when the chosen sort column has duplicates. */
function withTieBreak(orderBy, tieBreak) {
    return orderBy.includes(tieBreak.split(' ')[0]) ? orderBy : `${orderBy}, ${tieBreak}`;
}

function isTruthyFlag(value) {
    const v = trimOrUndefined(value);
    return v !== undefined && ['1', 'true', 'yes', 'y'].includes(v.toLowerCase());
}

function toRackInventoryFilters(query) {
    return {
        warehouseCode: trimOrUndefined(query.warehouseCode),
        rackCode: trimOrUndefined(query.rackCode),
        itemCode: trimOrUndefined(query.itemCode),
        itemName: trimOrUndefined(query.itemName),
        itemGroup: trimOrUndefined(query.itemGroup),
        includeEmpty: isTruthyFlag(query.includeEmpty),
        search: trimOrUndefined(query.search)
    };
}

function toRackInventoryDto(row) {
    return {
        rackInventoryId: row.RackInventoryID,
        warehouseCode: row.WarehouseCode,
        rackCode: row.RackCode,
        itemCode: row.ItemCode,
        itemGroup: row.RackItemGroup || row.MasterItemGroup || null,
        quantity: toNumberOrNull(row.Quantity),
        labelledPieces: Number(row.LabelledPieces) || 0,
        createdBy: row.CreatedBy || null,
        firstStoredAt: row.FirstStoredAt || null,
        lastUpdatedBy: row.LastUpdatedBy || null,
        lastUpdatedAt: row.LastUpdatedAt || null,
        itemMaster: buildItemMaster(row)
    };
}

async function getRackInventoryReportAsync(query) {
    const filters = toRackInventoryFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = withTieBreak(resolveSort(query, RACKINVENTORY_SORT_COLUMNS, RACKINVENTORY_DEFAULT_ORDER), RACKINVENTORY_TIE_BREAK);

    const { rows, totalRecords, totals } = await repository.getRackInventoryReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toRackInventoryDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { Quantity: 'quantity', LabelledPieces: 'labelledPieces', RackCount: 'rackCount', ItemCount: 'itemCount' })
    };
}

async function getRackInventoryReportExportAsync(query) {
    const filters = toRackInventoryFilters(query);
    const orderBy = withTieBreak(resolveSort(query, RACKINVENTORY_SORT_COLUMNS, RACKINVENTORY_DEFAULT_ORDER), RACKINVENTORY_TIE_BREAK);
    const rows = await repository.getRackInventoryReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: RACKINVENTORY_EXPORT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Rack Management Report (Rack Store / Rack Picking transaction lines)
// ---------------------------------------------------------------------------
const RACK_TRANSACTION_TYPES = ['STORE', 'PICK', 'DELETE', 'EDIT'];
const RACKTRANSACTION_SORT_COLUMNS = {
    transactionNo: 'TransactionNo', transactionType: 'TransactionType', warehouseCode: 'WarehouseCode', rackCode: 'RackCode',
    itemCode: 'ItemCode', 'itemMaster.itemName': 'MasterItemName', grnNo: 'GRNNo', qty: 'Qty', storedQty: 'StoredQty',
    pickedQty: 'PickedQty', deletedQty: 'DeletedQty', adjustedQty: 'AdjustedQty', qtyBefore: 'QtyBefore', qtyAfter: 'QtyAfter', createdBy: 'CreatedBy', createdAt: 'CreatedAt'
};
const RACKTRANSACTION_DEFAULT_ORDER = 'CreatedAt DESC';
const RACKTRANSACTION_TIE_BREAK = 'RackTransactionDetailID DESC';
const RACKTRANSACTION_EXPORT_COLUMNS = [
    { header: 'Transaction No', data: 'TransactionNo' }, { header: 'Type', data: 'TransactionType' },
    { header: 'Date', data: 'CreatedAt' }, { header: 'Warehouse', data: 'WarehouseCode' }, { header: 'Location Code', data: 'RackCode' },
    { header: 'Line', data: 'LineNum' }, { header: 'Item Code', data: 'ItemCode' }, { header: 'Item Name', data: 'MasterItemName' },
    { header: 'Item Group', data: 'RackItemGroup' }, { header: 'Item Type', data: 'ItemType' }, { header: 'GRN No', data: 'GRNNo' },
    { header: 'Unique No', data: 'UniqueNumber' }, { header: 'Stored Qty', data: 'StoredQty' }, { header: 'Picked Qty', data: 'PickedQty' },
    { header: 'Deleted Qty', data: 'DeletedQty' }, { header: 'Adjusted Qty', data: 'AdjustedQty' },
    { header: 'Rack Qty Before', data: 'QtyBefore' }, { header: 'Rack Qty After', data: 'QtyAfter' },
    { header: 'User', data: 'CreatedBy' }, { header: 'Device', data: 'DeviceID' }
];

function toRackTransactionType(value) {
    const type = trimOrUndefined(value);
    return type && RACK_TRANSACTION_TYPES.includes(type.toUpperCase()) ? type.toUpperCase() : undefined;
}

function toRackTransactionFilters(query) {
    return {
        transactionType: toRackTransactionType(query.transactionType),
        transactionNo: trimOrUndefined(query.transactionNo),
        warehouseCode: trimOrUndefined(query.warehouseCode),
        rackCode: trimOrUndefined(query.rackCode),
        // exact* are used by the Rack Inventory drill-down (one rack + one item), the plain ones are "contains" filters.
        exactRackCode: trimOrUndefined(query.exactRackCode),
        itemCode: trimOrUndefined(query.itemCode),
        exactItemCode: trimOrUndefined(query.exactItemCode),
        itemName: trimOrUndefined(query.itemName),
        grnNo: trimOrUndefined(query.grnNo),
        createdBy: trimOrUndefined(query.createdBy),
        fromDate: trimOrUndefined(query.fromDate),
        toDate: trimOrUndefined(query.toDate),
        search: trimOrUndefined(query.search)
    };
}

function toRackTransactionDto(row) {
    return {
        rackTransactionDetailId: row.RackTransactionDetailID,
        rackTransactionId: row.RackTransactionID,
        transactionNo: row.TransactionNo,
        transactionType: row.TransactionType,
        warehouseCode: row.WarehouseCode,
        rackCode: row.RackCode,
        lineNum: row.LineNum,
        itemCode: row.ItemCode,
        itemGroup: row.RackItemGroup || row.MasterItemGroup || null,
        itemType: row.ItemType || null,
        grnNo: row.GRNNo || null,
        uniqueNumber: row.UniqueNumber || null,
        qty: toNumberOrNull(row.Qty),
        storedQty: toNumberOrNull(row.StoredQty),
        pickedQty: toNumberOrNull(row.PickedQty),
        deletedQty: toNumberOrNull(row.DeletedQty),
        adjustedQty: toNumberOrNull(row.AdjustedQty),
        qtyBefore: toNumberOrNull(row.QtyBefore),
        qtyAfter: toNumberOrNull(row.QtyAfter),
        createdBy: row.CreatedBy,
        createdAt: row.CreatedAt,
        deviceId: row.DeviceID || null,
        itemMaster: buildItemMaster(row)
    };
}

async function getRackTransactionReportAsync(query) {
    const filters = toRackTransactionFilters(query);
    const { page, pageSize, offset } = normalizePaging(query);
    const orderBy = withTieBreak(resolveSort(query, RACKTRANSACTION_SORT_COLUMNS, RACKTRANSACTION_DEFAULT_ORDER), RACKTRANSACTION_TIE_BREAK);

    const { rows, totalRecords, totals } = await repository.getRackTransactionReport(filters, { offset, pageSize, orderBy });
    return {
        data: rows.map(normalizeDates).map(toRackTransactionDto),
        pagination: buildPagination(page, pageSize, totalRecords),
        totals: toTotals(totals, { StoredQty: 'storedQty', PickedQty: 'pickedQty', DeletedQty: 'deletedQty', AdjustedQty: 'adjustedQty', TransactionCount: 'transactionCount' })
    };
}

async function getRackTransactionReportExportAsync(query) {
    const filters = toRackTransactionFilters(query);
    const orderBy = withTieBreak(resolveSort(query, RACKTRANSACTION_SORT_COLUMNS, RACKTRANSACTION_DEFAULT_ORDER), RACKTRANSACTION_TIE_BREAK);
    const rows = await repository.getRackTransactionReportForExport(filters, { orderBy, maxRows: MAX_EXPORT_ROWS });
    return { rows: rows.map(normalizeDates), columns: RACKTRANSACTION_EXPORT_COLUMNS };
}

module.exports = {
    ReportError,
    getRackInventoryReportAsync,
    getRackInventoryReportExportAsync,
    getRackTransactionReportAsync,
    getRackTransactionReportExportAsync,
    getPreBinningReportAsync,
    getPreBinningReportExportAsync,
    getPalletMappingReportAsync,
    getPalletMappingReportExportAsync,
    getLocationMappingReportAsync,
    getLocationMappingReportExportAsync,
    getInventoryDetailsReportAsync,
    getInventoryDetailsReportExportAsync,
    getWarehouseStockReportAsync,
    getWarehouseStockReportExportAsync,
    getWarehouseStockDetailsReportAsync,
    getWarehouseStockDetailsReportExportAsync,
    getPickingHistoryReportAsync,
    getPickingHistoryReportExportAsync
};
