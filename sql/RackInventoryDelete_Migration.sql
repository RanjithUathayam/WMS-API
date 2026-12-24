/*
    Rack Inventory — Location Code based item delete (web Inventory > Rack Inventory).
    Database: [WMS_NEW].[dbo]

    POST /api/rack/rackinventorydelete removes items from a rack location (selected items, or every item
    in the location). Rack stock rows are referenced by T_RACK_TRANSACTION_DETAIL, so a delete does not
    remove the T_RACK_INVENTORY row: it sets Quantity = 0 (hidden from the report like a fully picked
    item), marks the location's STORED labelled pieces as PICKED (so the labels can be stored again), and
    records the change as a 'DELETE' rack transaction (TransactionNo prefix RD) for the audit trail.

    What this script does (every statement is guarded, safe to run more than once):
      1. Allows TransactionType 'DELETE' on T_RACK_TRANSACTION.
      2. Re-creates the computed TransactionNo column so DELETE transactions are numbered RDxxxxxxxx
         (STORE stays RS, PICK stays RP — existing numbers do not change).
      3. Seeds the 'inventory_rack_deletes' right (Admin passes without it; grant it via the Rights UI).

    Run this BEFORE deploying the API build that contains the rack inventory delete.
*/

-- 1. CHECK constraint
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_RACK_TRANSACTION_TYPE'
           AND parent_object_id = OBJECT_ID('dbo.T_RACK_TRANSACTION') AND definition NOT LIKE '%DELETE%')
    ALTER TABLE dbo.T_RACK_TRANSACTION DROP CONSTRAINT CK_RACK_TRANSACTION_TYPE;
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_RACK_TRANSACTION_TYPE'
               AND parent_object_id = OBJECT_ID('dbo.T_RACK_TRANSACTION'))
    ALTER TABLE dbo.T_RACK_TRANSACTION ADD CONSTRAINT CK_RACK_TRANSACTION_TYPE
        CHECK (TransactionType IN ('STORE', 'PICK', 'DELETE'));
GO

-- 2. TransactionNo prefix (a computed column's definition cannot be altered in place: drop + re-add)
IF EXISTS (SELECT 1 FROM sys.computed_columns WHERE object_id = OBJECT_ID('dbo.T_RACK_TRANSACTION')
           AND name = 'TransactionNo' AND definition NOT LIKE '%DELETE%')
    ALTER TABLE dbo.T_RACK_TRANSACTION DROP COLUMN TransactionNo;
GO
IF COL_LENGTH('dbo.T_RACK_TRANSACTION', 'TransactionNo') IS NULL
    ALTER TABLE dbo.T_RACK_TRANSACTION ADD TransactionNo AS (CAST(
        CASE TransactionType WHEN 'STORE' THEN 'RS' WHEN 'DELETE' THEN 'RD' ELSE 'RP' END
        + RIGHT('00000000' + CAST(RackTransactionID AS VARCHAR(20)), 8) AS NVARCHAR(30))) PERSISTED;
GO

-- 3. Right for the delete
INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Inventory', 'Rack Inventory Delete', 0,0,0,1,0, 'inventory_rack_deletes')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern
);
GO
