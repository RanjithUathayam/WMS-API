/*
    Location Mapping — remove the Location Master dependency.
    Database: [WMS_NEW].[dbo]

    Business process (HHT): scan Location QR -> scan one or more Pallet QRs -> Complete.
    The Location QR is NOT validated and there is no Location Master lookup: the scanned text is stored
    as LocationCode as-is. One location can hold many pallets. Complete inserts one T_LOCATION_MAPPING
    row per pallet and creates the pallet's T_INVENTORY rows, all in one transaction.
    WarehouseCode is taken from the pallet's boxes (a pallet never mixes warehouses).

    What this script does (every statement is guarded, safe to run more than once):
      1. Drops the FKs from T_LOCATION_MAPPING / T_INVENTORY to T_LOCATION.
      2. Drops UX_LOCMAP_ACTIVE_LOCATION (one pallet per location) — a location now holds many pallets.
         UX_LOCMAP_ACTIVE_PALLET (a pallet is in at most one location) is kept.
      3. Makes LocationID nullable on both tables (always NULL for new mappings; old rows keep theirs),
         and T_INVENTORY.RowCode nullable (there is no row in the new flow).
      4. Re-keys T_INVENTORY on (PalletMappingID, BoxNumber, ItemCode) — the key every other process
         (picking, pallet mapping edit) already uses; LocationID is no longer part of it.
      5. Adds an index for "pallets at a location" lookups by LocationCode.

    Step 4 fails if T_INVENTORY already holds two rows for the same (PalletMappingID, BoxNumber, ItemCode).
    That cannot happen through the API (a pallet has at most one ACTIVE location), but check first:
        SELECT PalletMappingID, BoxNumber, ItemCode, COUNT(*) FROM dbo.T_INVENTORY
        GROUP BY PalletMappingID, BoxNumber, ItemCode HAVING COUNT(*) > 1;

    T_LOCATION / T_LOCATION_ROW are left in place (no longer used by Location Mapping).

    Run this BEFORE deploying the API build that contains the "no master data" location mapping service.
*/

-- 1. Foreign keys to T_LOCATION
IF EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_LOCATION_MAPPING_LOCATION')
    ALTER TABLE dbo.T_LOCATION_MAPPING DROP CONSTRAINT FK_LOCATION_MAPPING_LOCATION;
GO
IF EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_INVENTORY_LOCATION')
    ALTER TABLE dbo.T_INVENTORY DROP CONSTRAINT FK_INVENTORY_LOCATION;
GO

-- 2. A location now holds many pallets
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_LOCMAP_ACTIVE_LOCATION' AND object_id = OBJECT_ID('dbo.T_LOCATION_MAPPING'))
    DROP INDEX UX_LOCMAP_ACTIVE_LOCATION ON dbo.T_LOCATION_MAPPING;
GO

-- Indexes that include LocationID / RowCode must go before the columns can be altered.
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_LOCATION_MAPPING_LOCATIONID' AND object_id = OBJECT_ID('dbo.T_LOCATION_MAPPING'))
    DROP INDEX IX_LOCATION_MAPPING_LOCATIONID ON dbo.T_LOCATION_MAPPING;
GO
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_INVENTORY_KEY' AND object_id = OBJECT_ID('dbo.T_INVENTORY'))
    DROP INDEX UX_INVENTORY_KEY ON dbo.T_INVENTORY;
GO
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_INVENTORY_WAREHOUSE' AND object_id = OBJECT_ID('dbo.T_INVENTORY'))
    DROP INDEX IX_INVENTORY_WAREHOUSE ON dbo.T_INVENTORY;
GO

-- 3. Nullable columns
IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.T_LOCATION_MAPPING') AND name = 'LocationID' AND is_nullable = 0)
    ALTER TABLE dbo.T_LOCATION_MAPPING ALTER COLUMN LocationID INT NULL;
GO
IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.T_INVENTORY') AND name = 'LocationID' AND is_nullable = 0)
    ALTER TABLE dbo.T_INVENTORY ALTER COLUMN LocationID INT NULL;
GO
IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.T_INVENTORY') AND name = 'RowCode' AND is_nullable = 0)
    ALTER TABLE dbo.T_INVENTORY ALTER COLUMN RowCode NVARCHAR(50) NULL;
GO

-- 4. New inventory key + re-created indexes
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_INVENTORY_PALLET_BOX_ITEM' AND object_id = OBJECT_ID('dbo.T_INVENTORY'))
    CREATE UNIQUE INDEX UX_INVENTORY_PALLET_BOX_ITEM ON dbo.T_INVENTORY(PalletMappingID, BoxNumber, ItemCode);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_INVENTORY_WAREHOUSE' AND object_id = OBJECT_ID('dbo.T_INVENTORY'))
    CREATE INDEX IX_INVENTORY_WAREHOUSE ON dbo.T_INVENTORY(WarehouseCode, RowCode, Status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_INVENTORY_LOCATIONCODE' AND object_id = OBJECT_ID('dbo.T_INVENTORY'))
    CREATE INDEX IX_INVENTORY_LOCATIONCODE ON dbo.T_INVENTORY(LocationCode);
GO

-- 5. Pallets at a location
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_LOCATION_MAPPING_LOCATIONCODE' AND object_id = OBJECT_ID('dbo.T_LOCATION_MAPPING'))
    CREATE INDEX IX_LOCATION_MAPPING_LOCATIONCODE ON dbo.T_LOCATION_MAPPING(LocationCode, Status);
GO
