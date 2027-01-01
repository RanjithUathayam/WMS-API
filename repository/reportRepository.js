const { sequelize } = require('../config/database');
const { QueryTypes } = require('sequelize');

const MASTER_PART_JOIN = `LEFT JOIN Master_Part mp WITH (NOLOCK) ON mp.ItemCode = %ALIAS%.ItemCode AND (mp.isDelete = 0 OR mp.isDelete IS NULL)`;
const MASTER_PART_SELECT = `mp.ItemCode AS MasterItemCode, mp.ItemName AS MasterItemName, mp.ItemGroup AS MasterItemGroup, mp.Category AS Category, mp.Description AS Description, mp.Color AS Color, mp.Size AS Size, mp.Style AS Style, mp.BinCapacity AS BinCapacity`;
/** Global-search fragment over every displayed Master_Part text column (expects a :search replacement). */
const MASTER_PART_SEARCH = `mp.ItemName LIKE :search OR mp.ItemGroup LIKE :search OR mp.Category LIKE :search OR mp.Description LIKE :search OR mp.Color LIKE :search OR mp.Size LIKE :search OR mp.Style LIKE :search`;

/**
 * Runs a paged data query + a matching COUNT(*) query against the same FROM/JOIN/WHERE (and GROUP BY, if any).
 * When `sumSelect` is given (e.g. "SUM(bc.Quantity) AS BinnedQty"), also runs a flat SUM(...) query across every
 * row matching the same FROM/JOIN/WHERE (ignoring GROUP BY/paging) so totals reflect the whole filtered set, not
 * just the current page. Sum is associative, so a flat SUM equals the sum of any GROUP BY'd per-row sums.
 */
async function runPagedQuery({ selectColumns, fromJoin, whereSql, groupBy, orderBy, replacements, offset, pageSize, sumSelect }) {
    const dataSql = `
        SELECT ${selectColumns}
        FROM ${fromJoin}
        ${whereSql}
        ${groupBy ? `GROUP BY ${groupBy}` : ''}
        ORDER BY ${orderBy}
        OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY
    `;
    const countSql = groupBy
        ? `SELECT COUNT(*) AS Total FROM (SELECT 1 AS x FROM ${fromJoin} ${whereSql} GROUP BY ${groupBy}) t`
        : `SELECT COUNT(*) AS Total FROM ${fromJoin} ${whereSql}`;

    const queries = [
        sequelize.query(dataSql, { replacements: { ...replacements, offset, pageSize }, type: QueryTypes.SELECT }),
        sequelize.query(countSql, { replacements, type: QueryTypes.SELECT })
    ];
    if (sumSelect) {
        const sumSql = `SELECT ${sumSelect} FROM ${fromJoin} ${whereSql}`;
        queries.push(sequelize.query(sumSql, { replacements, type: QueryTypes.SELECT }));
    }

    const [rows, countRows, sumRows] = await Promise.all(queries);
    return {
        rows,
        totalRecords: Number(countRows[0].Total),
        totals: sumSelect ? sumRows[0] : undefined
    };
}

/** Runs the same query as an unpaged, capped TOP(N) — used for export (full filtered set, not one page). */
async function runFullQuery({ selectColumns, fromJoin, whereSql, groupBy, orderBy, replacements, maxRows }) {
    const sql = `
        SELECT TOP (:maxRows) ${selectColumns}
        FROM ${fromJoin}
        ${whereSql}
        ${groupBy ? `GROUP BY ${groupBy}` : ''}
        ORDER BY ${orderBy}
    `;
    return sequelize.query(sql, { replacements: { ...replacements, maxRows }, type: QueryTypes.SELECT });
}

// ---------------------------------------------------------------------------
// Pre-Binning Report — read straight from the pre-binning source tables:
// T_PREBIN_ITEM (scanned units) pre-aggregated to one line per (box, GRN, item), joined to
// T_PREBIN_BOX (warehouse / status / completion) and, for metadata only, ERP_Pre_Binning + Master_Part.
// It used to read T_BIN_COMPLETE, but that copy is missing rows for >1,100 completed boxes (and has
// wrong qty on a few), so the report totals did not match SUM(T_PREBIN_ITEM.Qty). IN_PROGRESS boxes are
// included too (Status filter separates them), so with no filters the total equals SUM(T_PREBIN_ITEM.Qty).
// ERP_Pre_Binning is OUTER APPLY TOP 1 so a duplicate ERP line can never multiply a pre-bin line.
// Master_Part is joined on a VARCHAR copy of ItemCode (see the Pallet Mapping note below on why).
// ---------------------------------------------------------------------------
const PREBINNING_ITEM_SOURCE = `(
    SELECT PreBinBoxID, GRNNo, ItemCode, CAST(ItemCode AS VARCHAR(500)) AS ItemCodeV,
           MAX(ItemGroup) AS ItemGroup, MAX(Type) AS GRNType, SUM(Qty) AS Qty, COUNT(*) AS ScannedUnits
    FROM T_PREBIN_ITEM WITH (NOLOCK)
    GROUP BY PreBinBoxID, GRNNo, ItemCode
) pi`;
const PREBINNING_DATE = 'ISNULL(pb.CompletedAt, pb.CreatedAt)';

/** Stable tie-break so OFFSET paging never repeats/skips lines that share the sort value. */
function withPreBinningTieBreak(orderBy) {
    // Skip any tie-break column already in the ORDER BY (SQL Server rejects a column listed twice).
    const used = orderBy.split(',').map((part) => part.trim().split(/\s+/)[0].toLowerCase());
    const extra = ['PreBinBoxID DESC', 'GRNNo ASC', 'ItemCode ASC']
        .filter((col) => !used.includes(col.split(' ')[0].toLowerCase()));
    return extra.length ? `${orderBy}, ${extra.join(', ')}` : orderBy;
}

function buildPreBinningQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.grnNo) { conditions.push('pi.GRNNo LIKE :grnNo'); replacements.grnNo = `%${filters.grnNo}%`; }
    if (filters.whsCode) { conditions.push('pb.WarehouseCode = :whsCode'); replacements.whsCode = filters.whsCode; }
    if (filters.itemCode) { conditions.push('pi.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.binId) { conditions.push('pb.BoxNumber LIKE :binId'); replacements.binId = `%${filters.binId}%`; }
    // Box status: COMPLETED | IN_PROGRESS. Legacy "Completed" still matches (case-insensitive collation).
    if (filters.status) { conditions.push('pb.Status = :status'); replacements.status = filters.status; }
    if (filters.fromDate) { conditions.push(`CAST(${PREBINNING_DATE} AS DATE) >= :fromDate`); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push(`CAST(${PREBINNING_DATE} AS DATE) <= :toDate`); replacements.toDate = filters.toDate; }
    if (filters.search) {
        conditions.push(`(pi.GRNNo LIKE :search OR pb.WarehouseCode LIKE :search OR pi.GRNType LIKE :search OR erp.DocNo LIKE :search
            OR pb.BoxNumber LIKE :search OR pi.ItemCode LIKE :search OR pi.ItemGroup LIKE :search OR pb.Status LIKE :search
            OR pb.CreatedBy LIKE :search OR pb.CompletedBy LIKE :search OR erp.PartyName LIKE :search
            OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            pb.PreBinBoxID AS PreBinBoxID, pi.GRNNo AS GRNNo, pi.GRNType AS GRNType, erp.DocNo AS DocNo, pb.BoxNumber AS BinID,
            pi.ItemCode AS ItemCode, ISNULL(mp.ItemName, pi.ItemCode) AS ItemName, pi.ItemGroup AS ItemGroup,
            pi.Qty AS BinnedQty, pi.ScannedUnits AS ScannedUnits, pb.Status AS BinningStatus, pb.WarehouseCode AS WhsCode,
            ${PREBINNING_DATE} AS CreatedDate, ISNULL(pb.CompletedBy, pb.CreatedBy) AS CreatedBy,
            pb.CreatedBy AS BoxCreatedBy, pb.CreatedAt AS BoxCreatedAt, pb.CompletedBy AS CompletedBy, pb.CompletedAt AS CompletedAt,
            erp.Quantity AS RequestedQty, erp.GRNStatus AS GRNStatus, erp.GRNRemarks AS GRNRemarks, erp.PartyName AS PartyName,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            ${PREBINNING_ITEM_SOURCE}
            INNER JOIN T_PREBIN_BOX pb WITH (NOLOCK) ON pb.PreBinBoxID = pi.PreBinBoxID
            OUTER APPLY (
                SELECT TOP 1 e.Quantity, e.GRNStatus, e.GRNRemarks, e.PartyName, e.DocNo
                FROM ERP_Pre_Binning e WITH (NOLOCK)
                WHERE e.GRNNo = pi.GRNNo AND e.ItemCode = pi.ItemCode AND (e.isDelete = 0 OR e.isDelete IS NULL)
            ) erp
            LEFT JOIN Master_Part mp WITH (NOLOCK) ON mp.ItemCode = pi.ItemCodeV AND (mp.isDelete = 0 OR mp.isDelete IS NULL)
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: 'SUM(pi.Qty) AS BinnedQty, SUM(erp.Quantity) AS RequestedQty',
        replacements
    };
}

async function getPreBinningReport(filters, { offset, pageSize, orderBy }) {
    const q = buildPreBinningQuery(filters);
    return runPagedQuery({ ...q, orderBy: withPreBinningTieBreak(orderBy), offset, pageSize });
}

async function getPreBinningReportForExport(filters, { orderBy, maxRows }) {
    const q = buildPreBinningQuery(filters);
    return runFullQuery({ ...q, orderBy: withPreBinningTieBreak(orderBy), maxRows });
}

// ---------------------------------------------------------------------------
// Pallet Mapping Report — one row per (box, item) mapped onto a pallet.
// T_PALLET_MAPPING_BOX -> T_PALLET_MAPPING (status) -> T_PREBIN_BOX -> T_PREBIN_ITEM (qty per item) -> Master_Part.
// T_PREBIN_ITEM holds one row per scanned unit, so it is pre-aggregated to (box, item) BEFORE joining Master_Part.
// Joining Master_Part per unit row and grouping afterwards timed out (40s): Master_Part.ItemCode is VARCHAR vs
// NVARCHAR here, so every unit row paid for an implicit-conversion lookup. For the same reason Master_Part is joined
// on a VARCHAR copy of the item code (ItemCodeV): that lets SQL Server seek PK_Master_Part instead of scanning it,
// which the paged query could get away with but global search / export (no TOP 25) could not.
// ---------------------------------------------------------------------------
const PALLETMAPPING_ITEM_SOURCE = `(
    SELECT PreBinBoxID, ItemCode, CAST(ItemCode AS VARCHAR(500)) AS ItemCodeV, SUM(Qty) AS Qty
    FROM T_PREBIN_ITEM WITH (NOLOCK)
    GROUP BY PreBinBoxID, ItemCode
) pi`;
const PALLETMAPPING_MASTER_PART_JOIN = `LEFT JOIN Master_Part mp WITH (NOLOCK) ON mp.ItemCode = pi.ItemCodeV AND (mp.isDelete = 0 OR mp.isDelete IS NULL)`;

/** Adds stable tie-breakers so OFFSET paging never repeats/skips rows that share the sort value (e.g. same MappedAt). */
function withPalletMappingTieBreak(orderBy) {
    const extra = ['PalletMappingBoxID DESC'];
    if (!/\bItemCode\b/i.test(orderBy)) extra.push('ItemCode ASC');
    return `${orderBy}, ${extra.join(', ')}`;
}

function buildPalletMappingQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.palletId) { conditions.push('pm.PalletID LIKE :palletId'); replacements.palletId = `%${filters.palletId}%`; }
    if (filters.boxNumber) { conditions.push('pmb.BoxNumber LIKE :boxNumber'); replacements.boxNumber = `%${filters.boxNumber}%`; }
    if (filters.itemCode) { conditions.push('pi.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.warehouseCode) { conditions.push('pmb.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.status) { conditions.push('pm.Status = :status'); replacements.status = filters.status; }
    if (filters.fromDate) { conditions.push('CAST(pmb.MappedAt AS DATE) >= :fromDate'); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push('CAST(pmb.MappedAt AS DATE) <= :toDate'); replacements.toDate = filters.toDate; }
    if (filters.search) {
        conditions.push(`(pm.PalletID LIKE :search OR pm.Status LIKE :search OR pmb.BoxNumber LIKE :search OR pmb.WarehouseCode LIKE :search
            OR pmb.ItemGroup LIKE :search OR pi.ItemCode LIKE :search OR pmb.MappedBy LIKE :search
            OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            pm.PalletMappingID AS PalletMappingID, pm.PalletID AS PalletID, pm.Status AS PalletStatus,
            pm.CreatedBy AS PalletCreatedBy, pm.CreatedAt AS PalletCreatedAt, pm.CompletedBy AS PalletCompletedBy, pm.CompletedAt AS PalletCompletedAt,
            pmb.PalletMappingBoxID AS PalletMappingBoxID, pmb.BoxNumber AS BoxNumber, pmb.WarehouseCode AS WarehouseCode,
            pmb.ItemGroup AS BoxItemGroup, pmb.BoxTotalQty AS BoxTotalQty, pmb.MappedBy AS MappedBy, pmb.MappedAt AS MappedAt,
            pi.ItemCode AS ItemCode, pi.Qty AS ItemQty,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            T_PALLET_MAPPING_BOX pmb WITH (NOLOCK)
            INNER JOIN T_PALLET_MAPPING pm WITH (NOLOCK) ON pm.PalletMappingID = pmb.PalletMappingID
            LEFT JOIN T_PREBIN_BOX pb WITH (NOLOCK) ON pb.BoxNumber = pmb.BoxNumber
            LEFT JOIN ${PALLETMAPPING_ITEM_SOURCE} ON pi.PreBinBoxID = pb.PreBinBoxID
            ${PALLETMAPPING_MASTER_PART_JOIN}
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: 'SUM(pi.Qty) AS ItemQty',
        replacements
    };
}

async function getPalletMappingReport(filters, { offset, pageSize, orderBy }) {
    const q = buildPalletMappingQuery(filters);
    return runPagedQuery({ ...q, orderBy: withPalletMappingTieBreak(orderBy), offset, pageSize });
}

async function getPalletMappingReportForExport(filters, { orderBy, maxRows }) {
    const q = buildPalletMappingQuery(filters);
    return runFullQuery({ ...q, orderBy: withPalletMappingTieBreak(orderBy), maxRows });
}

// ---------------------------------------------------------------------------
// Location Mapping Report — T_LOCATION_MAPPING (append-only audit trail). There is no Location
// master any more (the scanned Location QR is stored as-is in LocationCode), so the location's
// *current* status is derived from T_LOCATION_MAPPING itself: OCCUPIED when the LocationCode has any
// ACTIVE mapping, with every pallet currently there (a location can hold many pallets). ItemCode is filter-only (via EXISTS),
// not a displayed column, since a location mapping row is pallet-grain, not item-grain.
// ---------------------------------------------------------------------------
function buildLocationMappingQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.warehouseCode) { conditions.push('lm.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.rowCode) { conditions.push('lm.RowCode = :rowCode'); replacements.rowCode = filters.rowCode; }
    if (filters.locationCode) { conditions.push('lm.LocationCode LIKE :locationCode'); replacements.locationCode = `%${filters.locationCode}%`; }
    if (filters.palletId) { conditions.push('lm.PalletID LIKE :palletId'); replacements.palletId = `%${filters.palletId}%`; }
    if (filters.status) { conditions.push('lm.Status = :status'); replacements.status = filters.status; }
    if (filters.fromDate) { conditions.push('CAST(lm.MappedAt AS DATE) >= :fromDate'); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push('CAST(lm.MappedAt AS DATE) <= :toDate'); replacements.toDate = filters.toDate; }
    if (filters.itemCode) {
        conditions.push(`EXISTS (
            SELECT 1 FROM T_PALLET_MAPPING_BOX pmb WITH (NOLOCK)
            INNER JOIN T_PREBIN_BOX pb WITH (NOLOCK) ON pb.BoxNumber = pmb.BoxNumber
            INNER JOIN T_PREBIN_ITEM pi WITH (NOLOCK) ON pi.PreBinBoxID = pb.PreBinBoxID
            WHERE pmb.PalletMappingID = lm.PalletMappingID AND pi.ItemCode LIKE :itemCode
        )`);
        replacements.itemCode = `%${filters.itemCode}%`;
    }
    if (filters.search) {
        conditions.push(`(lm.LocationCode LIKE :search OR lm.WarehouseCode LIKE :search OR lm.RowCode LIKE :search
            OR CAST(lm.PositionNo AS NVARCHAR(20)) LIKE :search OR lm.PalletID LIKE :search OR CAST(lm.PalletMappingID AS NVARCHAR(20)) LIKE :search
            OR lm.Action LIKE :search OR lm.Status LIKE :search OR lm.MappedBy LIKE :search
            OR cur.CurrentLocationStatus LIKE :search OR cur.CurrentOccupyingPalletID LIKE :search)`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            lm.LocationMappingID AS LocationMappingID, lm.LocationID AS LocationID, lm.LocationCode AS LocationCode,
            lm.WarehouseCode AS WarehouseCode, lm.RowCode AS RowCode, lm.PositionNo AS PositionNo,
            lm.PalletMappingID AS PalletMappingID, lm.PalletID AS PalletID, lm.Action AS Action, lm.Status AS MappingStatus,
            lm.MappedBy AS MappedBy, lm.MappedAt AS MappedAt,
            cur.CurrentLocationStatus AS CurrentLocationStatus, cur.CurrentOccupyingPalletID AS CurrentOccupyingPalletID
        `,
        fromJoin: `
            T_LOCATION_MAPPING lm WITH (NOLOCK)
            OUTER APPLY (
                SELECT CASE WHEN COUNT(*) > 0 THEN 'OCCUPIED' ELSE 'AVAILABLE' END AS CurrentLocationStatus,
                       STRING_AGG(CAST(a.PalletID AS NVARCHAR(MAX)), ', ') AS CurrentOccupyingPalletID
                FROM T_LOCATION_MAPPING a WITH (NOLOCK)
                WHERE a.LocationCode = lm.LocationCode AND a.Status = 'ACTIVE'
            ) cur
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        replacements
    };
}

async function getLocationMappingReport(filters, { offset, pageSize, orderBy }) {
    const q = buildLocationMappingQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getLocationMappingReportForExport(filters, { orderBy, maxRows }) {
    const q = buildLocationMappingQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

// ---------------------------------------------------------------------------
// Inventory Details Report — T_INVENTORY left-joined to Master_Part.
// ---------------------------------------------------------------------------
function buildInventoryDetailsQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.itemCode) { conditions.push('inv.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.itemGroup) { conditions.push('inv.ItemGroup LIKE :itemGroup'); replacements.itemGroup = `%${filters.itemGroup}%`; }
    if (filters.warehouseCode) { conditions.push('inv.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.locationCode) { conditions.push('inv.LocationCode LIKE :locationCode'); replacements.locationCode = `%${filters.locationCode}%`; }
    if (filters.palletId) { conditions.push('inv.PalletID LIKE :palletId'); replacements.palletId = `%${filters.palletId}%`; }
    if (filters.boxNumber) { conditions.push('inv.BoxNumber LIKE :boxNumber'); replacements.boxNumber = `%${filters.boxNumber}%`; }
    if (filters.status) { conditions.push('inv.Status = :status'); replacements.status = filters.status; }
    if (filters.fromDate) { conditions.push('CAST(inv.CreatedAt AS DATE) >= :fromDate'); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push('CAST(inv.CreatedAt AS DATE) <= :toDate'); replacements.toDate = filters.toDate; }
    if (filters.search) {
        conditions.push(`(inv.WarehouseCode LIKE :search OR inv.RowCode LIKE :search OR inv.LocationCode LIKE :search OR inv.PalletID LIKE :search
            OR inv.BoxNumber LIKE :search OR inv.ItemCode LIKE :search OR inv.ItemGroup LIKE :search OR inv.Status LIKE :search
            OR inv.CreatedBy LIKE :search OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            inv.InventoryID AS InventoryID, inv.WarehouseCode AS WarehouseCode, inv.RowCode AS RowCode,
            inv.LocationID AS LocationID, inv.LocationCode AS LocationCode, inv.PalletMappingID AS PalletMappingID,
            inv.PalletID AS PalletID, inv.BoxNumber AS BoxNumber, inv.ItemCode AS ItemCode, inv.ItemGroup AS InventoryItemGroup,
            inv.Quantity AS Quantity, inv.AllocatedQty AS AllocatedQty, inv.Status AS Status,
            inv.CreatedBy AS CreatedBy, inv.CreatedAt AS CreatedAt, inv.UpdatedBy AS UpdatedBy, inv.UpdatedAt AS UpdatedAt,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            T_INVENTORY inv WITH (NOLOCK)
            ${MASTER_PART_JOIN.replace('%ALIAS%', 'inv')}
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: 'SUM(inv.Quantity) AS Quantity, SUM(inv.AllocatedQty) AS AllocatedQty',
        replacements
    };
}

async function getInventoryDetailsReport(filters, { offset, pageSize, orderBy }) {
    const q = buildInventoryDetailsQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getInventoryDetailsReportForExport(filters, { orderBy, maxRows }) {
    const q = buildInventoryDetailsQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

// ---------------------------------------------------------------------------
// Warehouse Stock Report — warehouse-wise, item-wise stock, plus a drill-down
// listing the box / pallet / location lines behind one warehouse + item.
//
// One stock line per (box, item), built from two sources (UNION ALL):
//   A) Boxes that have reached T_INVENTORY (location mapping done) — the
//      AVAILABLE, Quantity > 0 inventory rows, which already reflect picking.
//   B) Pre-binning COMPLETED boxes that have NOT reached T_INVENTORY yet —
//      quantities from T_PREBIN_ITEM; pallet (T_PALLET_MAPPING_BOX) and
//      location (the pallet's ACTIVE T_LOCATION_MAPPING row) shown when present,
//      NULL otherwise. A box is in exactly one source (NOT EXISTS on BoxNumber).
// Stage tells where the line is: PRE-BINNED / PALLET MAPPED / IN LOCATION.
// Master_Part is a plain LEFT JOIN: ItemCode is its primary key, so it can't
// multiply lines. (Don't switch to a per-row OUTER APPLY — Master_Part.ItemCode
// is VARCHAR vs NVARCHAR here, and the per-row lookup timed out at 40s.)
// ---------------------------------------------------------------------------
const STOCK_LINES_SOURCE = `
    (
        SELECT inv.WarehouseCode, inv.ItemCode, inv.ItemGroup, inv.BoxNumber, inv.PalletID, inv.PalletMappingID,
               inv.LocationCode, inv.RowCode, CAST(inv.Quantity AS DECIMAL(18, 3)) AS Quantity,
               CAST(ISNULL(inv.AllocatedQty, 0) AS DECIMAL(18, 3)) AS AllocatedQty,
               CAST('IN LOCATION' AS NVARCHAR(20)) AS Stage, inv.CreatedAt AS StockDate
        FROM T_INVENTORY inv WITH (NOLOCK)
        WHERE inv.Status = 'AVAILABLE' AND inv.Quantity > 0

        UNION ALL

        SELECT pb.WarehouseCode, pi.ItemCode, MAX(pi.ItemGroup) AS ItemGroup, pb.BoxNumber, pmb.PalletID, pmb.PalletMappingID,
               loc.LocationCode, loc.RowCode, CAST(SUM(pi.Qty) AS DECIMAL(18, 3)) AS Quantity, CAST(0 AS DECIMAL(18, 3)) AS AllocatedQty,
               CAST(CASE WHEN loc.LocationMappingID IS NOT NULL THEN 'IN LOCATION'
                         WHEN pmb.PalletMappingBoxID IS NOT NULL THEN 'PALLET MAPPED'
                         ELSE 'PRE-BINNED' END AS NVARCHAR(20)) AS Stage,
               pb.CompletedAt AS StockDate
        FROM T_PREBIN_BOX pb WITH (NOLOCK)
        INNER JOIN T_PREBIN_ITEM pi WITH (NOLOCK) ON pi.PreBinBoxID = pb.PreBinBoxID
        LEFT JOIN T_PALLET_MAPPING_BOX pmb WITH (NOLOCK) ON pmb.BoxNumber = pb.BoxNumber
        LEFT JOIN T_LOCATION_MAPPING loc WITH (NOLOCK) ON pmb.PalletMappingID IS NOT NULL AND loc.PalletMappingID = pmb.PalletMappingID AND loc.Status = 'ACTIVE'
        WHERE pb.Status = 'COMPLETED'
          AND NOT EXISTS (SELECT 1 FROM T_INVENTORY i WITH (NOLOCK) WHERE i.BoxNumber = pb.BoxNumber)
        GROUP BY pb.WarehouseCode, pi.ItemCode, pb.BoxNumber, pmb.PalletID, pmb.PalletMappingID, pmb.PalletMappingBoxID,
                 loc.LocationMappingID, loc.LocationCode, loc.RowCode, pb.CompletedAt
        HAVING SUM(pi.Qty) > 0
    ) s`;
const STOCK_MASTER_PART_JOIN = MASTER_PART_JOIN.replace('%ALIAS%', 's');
const STOCK_SUM_SELECT = 'SUM(s.Quantity) AS Quantity, SUM(s.AllocatedQty) AS AllocatedQty, SUM(s.Quantity) - SUM(s.AllocatedQty) AS AvailableQty';
const STOCK_STAGE_SUM_SELECT = `
    SUM(CASE WHEN s.Stage = 'PRE-BINNED' THEN s.Quantity ELSE 0 END) AS PreBinnedQty,
    SUM(CASE WHEN s.Stage = 'PALLET MAPPED' THEN s.Quantity ELSE 0 END) AS PalletMappedQty,
    SUM(CASE WHEN s.Stage = 'IN LOCATION' THEN s.Quantity ELSE 0 END) AS InLocationQty`;

function buildWarehouseStockQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.warehouseCode) { conditions.push('s.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.itemCode) { conditions.push('s.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.itemGroup) { conditions.push('(s.ItemGroup LIKE :itemGroup OR mp.ItemGroup LIKE :itemGroup)'); replacements.itemGroup = `%${filters.itemGroup}%`; }
    if (filters.category) { conditions.push('mp.Category LIKE :category'); replacements.category = `%${filters.category}%`; }
    if (filters.stage) { conditions.push('s.Stage = :stage'); replacements.stage = filters.stage; }
    if (filters.search) {
        conditions.push(`(s.WarehouseCode LIKE :search OR s.ItemCode LIKE :search OR s.ItemGroup LIKE :search OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            s.WarehouseCode AS WarehouseCode, s.ItemCode AS ItemCode, MAX(s.ItemGroup) AS InventoryItemGroup,
            ${STOCK_SUM_SELECT}, ${STOCK_STAGE_SUM_SELECT},
            COUNT(DISTINCT s.LocationCode) AS LocationCount, COUNT(DISTINCT s.PalletID) AS PalletCount,
            COUNT(DISTINCT s.BoxNumber) AS BoxCount,
            MAX(mp.ItemCode) AS MasterItemCode, MAX(mp.ItemName) AS MasterItemName, MAX(mp.ItemGroup) AS MasterItemGroup,
            MAX(mp.Category) AS Category, MAX(mp.Description) AS Description, MAX(mp.Color) AS Color,
            MAX(mp.Size) AS Size, MAX(mp.Style) AS Style, MAX(mp.BinCapacity) AS BinCapacity
        `,
        fromJoin: `${STOCK_LINES_SOURCE} ${STOCK_MASTER_PART_JOIN}`,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: 's.WarehouseCode, s.ItemCode',
        sumSelect: `${STOCK_SUM_SELECT}, ${STOCK_STAGE_SUM_SELECT}`,
        replacements
    };
}

async function getWarehouseStockReport(filters, { offset, pageSize, orderBy }) {
    const q = buildWarehouseStockQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getWarehouseStockReportForExport(filters, { orderBy, maxRows }) {
    const q = buildWarehouseStockQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

function buildWarehouseStockDetailsQuery(filters) {
    // warehouseCode + itemCode are required (validated in the service) and matched exactly —
    // this is the drill-down for one row of the grouped report above.
    const conditions = ['s.WarehouseCode = :warehouseCode', 's.ItemCode = :itemCode'];
    const replacements = { warehouseCode: filters.warehouseCode, itemCode: filters.itemCode };

    if (filters.stage) { conditions.push('s.Stage = :stage'); replacements.stage = filters.stage; }
    if (filters.search) {
        conditions.push('(s.RowCode LIKE :search OR s.LocationCode LIKE :search OR s.PalletID LIKE :search OR s.BoxNumber LIKE :search OR s.Stage LIKE :search)');
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            s.WarehouseCode AS WarehouseCode, s.ItemCode AS ItemCode, s.Stage AS Stage, s.RowCode AS RowCode,
            s.LocationCode AS LocationCode, s.PalletMappingID AS PalletMappingID, s.PalletID AS PalletID,
            s.BoxNumber AS BoxNumber, s.Quantity AS Quantity, s.AllocatedQty AS AllocatedQty,
            s.Quantity - s.AllocatedQty AS AvailableQty, s.StockDate AS StockDate
        `,
        fromJoin: STOCK_LINES_SOURCE,
        whereSql: `WHERE ${conditions.join(' AND ')}`,
        groupBy: null,
        sumSelect: STOCK_SUM_SELECT,
        replacements
    };
}

async function getWarehouseStockDetailsReport(filters, { offset, pageSize, orderBy }) {
    const q = buildWarehouseStockDetailsQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getWarehouseStockDetailsReportForExport(filters, { orderBy, maxRows }) {
    const q = buildWarehouseStockDetailsQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

// ---------------------------------------------------------------------------
// Picking History Report — T_PICKING_HISTORY (one row per completed picking
// transaction) left-joined to Master_Part for item name.
// ---------------------------------------------------------------------------
function buildPickingHistoryQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.palletId) { conditions.push('ph.PalletID LIKE :palletId'); replacements.palletId = `%${filters.palletId}%`; }
    if (filters.boxNumber) { conditions.push('ph.BoxNumber LIKE :boxNumber'); replacements.boxNumber = `%${filters.boxNumber}%`; }
    if (filters.itemCode) { conditions.push('ph.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.status) { conditions.push('ph.Status = :status'); replacements.status = filters.status; }
    if (filters.pickedBy) { conditions.push('ph.PickedBy LIKE :pickedBy'); replacements.pickedBy = `%${filters.pickedBy}%`; }
    if (filters.fromDate) { conditions.push('CAST(ph.PickedAt AS DATE) >= :fromDate'); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push('CAST(ph.PickedAt AS DATE) <= :toDate'); replacements.toDate = filters.toDate; }
    if (filters.search) {
        conditions.push(`(ph.PalletID LIKE :search OR ph.BoxNumber LIKE :search OR ph.ItemCode LIKE :search OR ph.ItemGroup LIKE :search
            OR ph.WarehouseCode LIKE :search OR ph.LocationCode LIKE :search OR ph.Status LIKE :search OR ph.PickedBy LIKE :search
            OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            ph.PickingID AS PickingID, ph.InventoryID AS InventoryID, ph.PalletMappingID AS PalletMappingID,
            ph.PalletID AS PalletID, ph.BoxNumber AS BoxNumber, ph.ItemCode AS ItemCode, ph.ItemGroup AS ItemGroup,
            ph.WarehouseCode AS WarehouseCode, ph.LocationCode AS LocationCode, ph.PickedQty AS PickedQty,
            ph.RemainingQty AS RemainingQty, ph.Status AS Status, ph.PickedBy AS PickedBy, ph.PickedAt AS PickedAt,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            T_PICKING_HISTORY ph WITH (NOLOCK)
            ${MASTER_PART_JOIN.replace('%ALIAS%', 'ph')}
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: 'SUM(ph.PickedQty) AS PickedQty',
        replacements
    };
}

async function getPickingHistoryReport(filters, { offset, pageSize, orderBy }) {
    const q = buildPickingHistoryQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getPickingHistoryReportForExport(filters, { orderBy, maxRows }) {
    const q = buildPickingHistoryQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

// ---------------------------------------------------------------------------
// Rack Inventory Report — current loose-item stock per rack (T_RACK_INVENTORY,
// written by Rack Store / Rack Picking on the HHT). One row per (warehouse, rack,
// item). Rack stock is its own ledger, separate from the pallet/box T_INVENTORY,
// so it is reported on its own and never summed into the Warehouse Stock Report.
// LabelledPieces = labelled pieces (T_RACK_ITEM_TAG) currently STORED in that rack
// for that item; bare-ItemCode scans have no tag, so it can be lower than Quantity.
// ---------------------------------------------------------------------------
function buildRackInventoryQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (!filters.includeEmpty) { conditions.push('ri.Quantity > 0'); }
    if (filters.warehouseCode) { conditions.push('ri.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.rackCode) { conditions.push('ri.LocationCode LIKE :rackCode'); replacements.rackCode = `%${filters.rackCode}%`; }
    if (filters.itemCode) { conditions.push('ri.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.itemGroup) { conditions.push('(ri.ItemGroup LIKE :itemGroup OR mp.ItemGroup LIKE :itemGroup)'); replacements.itemGroup = `%${filters.itemGroup}%`; }
    if (filters.search) {
        conditions.push(`(ri.WarehouseCode LIKE :search OR ri.LocationCode LIKE :search OR ri.ItemCode LIKE :search
            OR ri.ItemGroup LIKE :search OR ri.CreatedBy LIKE :search OR ri.UpdatedBy LIKE :search OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            ri.RackInventoryID AS RackInventoryID, ri.WarehouseCode AS WarehouseCode, ri.LocationCode AS RackCode,
            ri.ItemCode AS ItemCode, ri.ItemGroup AS RackItemGroup, ri.Quantity AS Quantity,
            ISNULL(tg.LabelledPieces, 0) AS LabelledPieces,
            ri.CreatedBy AS CreatedBy, ri.CreatedAt AS FirstStoredAt,
            ISNULL(ri.UpdatedBy, ri.CreatedBy) AS LastUpdatedBy, ISNULL(ri.UpdatedAt, ri.CreatedAt) AS LastUpdatedAt,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            T_RACK_INVENTORY ri WITH (NOLOCK)
            ${MASTER_PART_JOIN.replace('%ALIAS%', 'ri')}
            OUTER APPLY (
                SELECT COUNT(*) AS LabelledPieces
                FROM T_RACK_ITEM_TAG t WITH (NOLOCK)
                WHERE t.WarehouseCode = ri.WarehouseCode AND t.LocationCode = ri.LocationCode
                  AND t.ItemCode = ri.ItemCode AND t.Status = 'STORED'
            ) tg
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: `SUM(ri.Quantity) AS Quantity, SUM(ISNULL(tg.LabelledPieces, 0)) AS LabelledPieces,
            COUNT(DISTINCT ri.WarehouseCode + '|' + ri.LocationCode) AS RackCount, COUNT(DISTINCT ri.ItemCode) AS ItemCount`,
        replacements
    };
}

async function getRackInventoryReport(filters, { offset, pageSize, orderBy }) {
    const q = buildRackInventoryQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getRackInventoryReportForExport(filters, { orderBy, maxRows }) {
    const q = buildRackInventoryQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

// ---------------------------------------------------------------------------
// Rack Management Report — every Rack Store / Rack Picking line
// (T_RACK_TRANSACTION_DETAIL joined to its T_RACK_TRANSACTION header), with the
// rack quantity before/after each line. StoredQty / PickedQty split Qty by type
// (AdjustedQty is signed: + / - correction from a web quantity edit)
// so the totals show inward vs outward movement for the filtered set.
// ---------------------------------------------------------------------------
function buildRackTransactionQuery(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.transactionType) { conditions.push('t.TransactionType = :transactionType'); replacements.transactionType = filters.transactionType; }
    if (filters.transactionNo) { conditions.push('t.TransactionNo LIKE :transactionNo'); replacements.transactionNo = `%${filters.transactionNo}%`; }
    if (filters.warehouseCode) { conditions.push('t.WarehouseCode = :warehouseCode'); replacements.warehouseCode = filters.warehouseCode; }
    if (filters.rackCode) { conditions.push('t.LocationCode LIKE :rackCode'); replacements.rackCode = `%${filters.rackCode}%`; }
    if (filters.exactRackCode) { conditions.push('t.LocationCode = :exactRackCode'); replacements.exactRackCode = filters.exactRackCode; }
    if (filters.itemCode) { conditions.push('d.ItemCode LIKE :itemCode'); replacements.itemCode = `%${filters.itemCode}%`; }
    if (filters.exactItemCode) { conditions.push('d.ItemCode = :exactItemCode'); replacements.exactItemCode = filters.exactItemCode; }
    if (filters.itemName) { conditions.push('mp.ItemName LIKE :itemName'); replacements.itemName = `%${filters.itemName}%`; }
    if (filters.grnNo) { conditions.push('d.GRNNo LIKE :grnNo'); replacements.grnNo = `%${filters.grnNo}%`; }
    if (filters.createdBy) { conditions.push('t.CreatedBy LIKE :createdBy'); replacements.createdBy = `%${filters.createdBy}%`; }
    if (filters.fromDate) { conditions.push('t.CreatedAt >= CAST(:fromDate AS DATE)'); replacements.fromDate = filters.fromDate; }
    if (filters.toDate) { conditions.push('t.CreatedAt < DATEADD(DAY, 1, CAST(:toDate AS DATE))'); replacements.toDate = filters.toDate; }
    if (filters.search) {
        conditions.push(`(t.TransactionNo LIKE :search OR t.TransactionType LIKE :search OR t.WarehouseCode LIKE :search OR t.LocationCode LIKE :search
            OR d.ItemCode LIKE :search OR d.ItemGroup LIKE :search OR d.ItemType LIKE :search OR d.GRNNo LIKE :search
            OR d.UniqueNumber LIKE :search OR t.CreatedBy LIKE :search OR t.DeviceID LIKE :search OR ${MASTER_PART_SEARCH})`);
        replacements.search = `%${filters.search}%`;
    }

    return {
        selectColumns: `
            d.RackTransactionDetailID AS RackTransactionDetailID, t.RackTransactionID AS RackTransactionID,
            t.TransactionNo AS TransactionNo, t.TransactionType AS TransactionType,
            t.WarehouseCode AS WarehouseCode, t.LocationCode AS RackCode, d.LineNum AS LineNum,
            d.ItemCode AS ItemCode, d.ItemGroup AS RackItemGroup, d.ItemType AS ItemType, d.GRNNo AS GRNNo,
            d.UniqueNumber AS UniqueNumber, d.Qty AS Qty,
            CASE WHEN t.TransactionType = 'STORE' THEN d.Qty ELSE 0 END AS StoredQty,
            CASE WHEN t.TransactionType = 'PICK' THEN d.Qty ELSE 0 END AS PickedQty,
            CASE WHEN t.TransactionType = 'DELETE' THEN d.Qty ELSE 0 END AS DeletedQty,
            CASE WHEN t.TransactionType = 'EDIT' THEN d.QtyAfter - d.QtyBefore ELSE 0 END AS AdjustedQty,
            d.QtyBefore AS QtyBefore, d.QtyAfter AS QtyAfter,
            t.CreatedBy AS CreatedBy, t.CreatedAt AS CreatedAt, t.DeviceID AS DeviceID,
            ${MASTER_PART_SELECT}
        `,
        fromJoin: `
            T_RACK_TRANSACTION_DETAIL d WITH (NOLOCK)
            INNER JOIN T_RACK_TRANSACTION t WITH (NOLOCK) ON t.RackTransactionID = d.RackTransactionID
            ${MASTER_PART_JOIN.replace('%ALIAS%', 'd')}
        `,
        whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
        groupBy: null,
        sumSelect: `SUM(CASE WHEN t.TransactionType = 'STORE' THEN d.Qty ELSE 0 END) AS StoredQty,
            SUM(CASE WHEN t.TransactionType = 'PICK' THEN d.Qty ELSE 0 END) AS PickedQty,
            SUM(CASE WHEN t.TransactionType = 'DELETE' THEN d.Qty ELSE 0 END) AS DeletedQty,
            SUM(CASE WHEN t.TransactionType = 'EDIT' THEN d.QtyAfter - d.QtyBefore ELSE 0 END) AS AdjustedQty,
            COUNT(DISTINCT t.RackTransactionID) AS TransactionCount`,
        replacements
    };
}

async function getRackTransactionReport(filters, { offset, pageSize, orderBy }) {
    const q = buildRackTransactionQuery(filters);
    return runPagedQuery({ ...q, orderBy, offset, pageSize });
}

async function getRackTransactionReportForExport(filters, { orderBy, maxRows }) {
    const q = buildRackTransactionQuery(filters);
    return runFullQuery({ ...q, orderBy, maxRows });
}

module.exports = {
    getRackInventoryReport,
    getRackInventoryReportForExport,
    getRackTransactionReport,
    getRackTransactionReportForExport,
    getPreBinningReport,
    getPreBinningReportForExport,
    getPalletMappingReport,
    getPalletMappingReportForExport,
    getLocationMappingReport,
    getLocationMappingReportForExport,
    getInventoryDetailsReport,
    getInventoryDetailsReportForExport,
    getWarehouseStockReport,
    getWarehouseStockReportForExport,
    getWarehouseStockDetailsReport,
    getWarehouseStockDetailsReportForExport,
    getPickingHistoryReport,
    getPickingHistoryReportForExport
};
