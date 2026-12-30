/*
    Stock Transfer (SAP -> ASRS -> Dispatch Warehouse) — schema objects
    Database: [WMS_NEW].[dbo]

    Review before running. Nothing here is executed automatically by the application.
    Safe to run multiple times (every statement is guarded).

    Existing objects reused (NOT recreated here):
      - [BBLive].[dbo].OWTR / WTR1 / OWTQ / WTQ1 / OWHS (SAP Business One, read-only)
      - T_PREBIN_BOX / T_PREBIN_ITEM  -> written once, when receipt completes: a received box IS pre-binned.
      - T_PALLET_MAPPING / T_PALLET_MAPPING_BOX / T_LOCATION_MAPPING / T_INVENTORY -> written by putaway.

    Status lifecycle (T_ST_TRANSFER.Status):
        SCANNING -> VERIFIED -> DC_CREATED -> READY -> DISPATCHED -> RECEIVED -> CLOSED
        SCANNING -> MISMATCH -> PENDING_APPROVAL -> VERIFIED (approved) | SCANNING (rejected: recount / re-pick)
      DC_CREATED = DC exists, the Stock Transfer to the Dispatch Warehouse is not posted in SAP yet (failed / retry).
      MismatchBlock = 1 from the moment a mismatch is found until a manager approves it, or a recount
      matches. While it is 1 no new ST request may be started for that From Warehouse.
*/

IF OBJECT_ID('dbo.T_ST_TRANSFER', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.T_ST_TRANSFER
    (
        TransferID          INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferNumber      AS (CAST('ST' + CASE WHEN TransferID < 1000000
                                    THEN RIGHT('000000' + CAST(TransferID AS VARCHAR(10)), 6)
                                    ELSE CAST(TransferID AS VARCHAR(10)) END AS VARCHAR(20))) PERSISTED,
        Status              NVARCHAR(20)   NOT NULL DEFAULT 'SCANNING',
        SourceType          NVARCHAR(10)   NOT NULL,  -- TRANSFER (OWTR) | REQUEST (OWTQ)
        SourceDocEntry      INT            NOT NULL,
        SourceDocNum        INT            NOT NULL,
        RequestNos          NVARCHAR(200)  NULL,      -- OWTQ.DocNum(s) the document is based on
        FromWarehouse       NVARCHAR(50)   NOT NULL,
        ToWarehouse         NVARCHAR(50)   NOT NULL,
        MismatchBlock       BIT            NOT NULL DEFAULT 0,
        DispatchWarehouse   NVARCHAR(50)   NULL,
        DCNumber            NVARCHAR(20)   NULL,      -- 'STDC' + number: one DC per transfer by construction
        DCDate              DATETIME       NULL,
        DCCreatedBy         NVARCHAR(100)  NULL,
        SapTransferDocEntry  INT            NULL,      -- OWTR posted to the Dispatch Warehouse
        SapTransferDocNum    INT            NULL,
        ProcessingToken     UNIQUEIDENTIFIER NULL,
        ProcessingStartedAt DATETIME       NULL,
        LastError           NVARCHAR(2000) NULL,
        DispatchedBoxCount  INT            NULL,
        DispatchedBy        NVARCHAR(100)  NULL,
        DispatchedAt        DATETIME       NULL,
        ReceivedBoxCount    INT            NULL,
        ReceivedBy          NVARCHAR(100)  NULL,
        ReceivedAt          DATETIME       NULL,
        ClosedBy            NVARCHAR(100)  NULL,
        ClosedAt            DATETIME       NULL,
        CreatedBy           NVARCHAR(100)  NOT NULL,
        CreatedAt           DATETIME       NOT NULL DEFAULT GETDATE()
    );
END
GO

-- Tables created with the first version of this script: these columns held an ST request, now a Stock Transfer.
IF COL_LENGTH('dbo.T_ST_TRANSFER', 'SapRequestDocEntry') IS NOT NULL
    EXEC sp_rename 'dbo.T_ST_TRANSFER.SapRequestDocEntry', 'SapTransferDocEntry', 'COLUMN';
IF COL_LENGTH('dbo.T_ST_TRANSFER', 'SapRequestDocNum') IS NOT NULL
    EXEC sp_rename 'dbo.T_ST_TRANSFER.SapRequestDocNum', 'SapTransferDocNum', 'COLUMN';
GO

-- One WMS transfer per SAP document, ever: the same stock can never be dispatched twice.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ST_TRANSFER_SOURCE' AND object_id = OBJECT_ID('dbo.T_ST_TRANSFER'))
    CREATE UNIQUE INDEX UX_ST_TRANSFER_SOURCE ON dbo.T_ST_TRANSFER(SourceType, SourceDocEntry);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ST_TRANSFER_STATUS' AND object_id = OBJECT_ID('dbo.T_ST_TRANSFER'))
    CREATE INDEX IX_ST_TRANSFER_STATUS ON dbo.T_ST_TRANSFER(Status, MismatchBlock);
GO

IF OBJECT_ID('dbo.T_ST_LINE', 'U') IS NULL
    CREATE TABLE dbo.T_ST_LINE
    (
        LineID         INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferID     INT            NOT NULL REFERENCES dbo.T_ST_TRANSFER (TransferID),
        RequestNo      INT            NULL,
        SourceLineNum  INT            NOT NULL,
        ItemCode       NVARCHAR(100)  NOT NULL,
        ItemName       NVARCHAR(200)  NULL,
        Unit           NVARCHAR(100)  NULL,
        RequestedQty   DECIMAL(18,3)  NOT NULL,  -- quantity Scanned Qty is compared with
        TransferredQty DECIMAL(18,3)  NOT NULL DEFAULT 0,
        PendingQty     DECIMAL(18,3)  NOT NULL DEFAULT 0
    );
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ST_LINE_TRANSFER' AND object_id = OBJECT_ID('dbo.T_ST_LINE'))
    CREATE INDEX IX_ST_LINE_TRANSFER ON dbo.T_ST_LINE(TransferID, ItemCode);
GO

IF OBJECT_ID('dbo.T_ST_BOX', 'U') IS NULL
    CREATE TABLE dbo.T_ST_BOX
    (
        BoxID        INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferID   INT            NOT NULL REFERENCES dbo.T_ST_TRANSFER (TransferID),
        BoxNumber    NVARCHAR(100)  NOT NULL,
        Status       NVARCHAR(20)   NOT NULL DEFAULT 'OPEN', -- OPEN | COMPLETED
        OpenedBy     NVARCHAR(100)  NOT NULL,
        OpenedAt     DATETIME       NOT NULL DEFAULT GETDATE(),
        CompletedBy  NVARCHAR(100)  NULL,
        CompletedAt  DATETIME       NULL,
        ReceivedBy   NVARCHAR(100)  NULL,
        ReceivedAt   DATETIME       NULL,
        PalletID     NVARCHAR(100)  NULL,
        LocationCode NVARCHAR(150)  NULL,
        PutawayBy    NVARCHAR(100)  NULL,
        PutawayAt    DATETIME       NULL
    );
GO

-- A box QR is unique: it can never be used on two transfers, nor twice on the same one.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ST_BOX_NUMBER' AND object_id = OBJECT_ID('dbo.T_ST_BOX'))
    CREATE UNIQUE INDEX UX_ST_BOX_NUMBER ON dbo.T_ST_BOX(BoxNumber);
GO

-- Only one box is open at a time per transfer.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ST_BOX_OPEN' AND object_id = OBJECT_ID('dbo.T_ST_BOX'))
    CREATE UNIQUE INDEX UX_ST_BOX_OPEN ON dbo.T_ST_BOX(TransferID) WHERE Status = 'OPEN';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ST_BOX_TRANSFER' AND object_id = OBJECT_ID('dbo.T_ST_BOX'))
    CREATE INDEX IX_ST_BOX_TRANSFER ON dbo.T_ST_BOX(TransferID);
GO

IF OBJECT_ID('dbo.T_ST_SCAN', 'U') IS NULL
    CREATE TABLE dbo.T_ST_SCAN
    (
        ScanID       BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferID   INT            NOT NULL REFERENCES dbo.T_ST_TRANSFER (TransferID),
        BoxID        INT            NOT NULL REFERENCES dbo.T_ST_BOX (BoxID),
        ItemCode     NVARCHAR(100)  NOT NULL,
        Type         NVARCHAR(50)   NULL,
        GRNNo        NVARCHAR(100)  NOT NULL,
        ItemGroup    NVARCHAR(100)  NOT NULL,
        UniqueNumber NVARCHAR(100)  NOT NULL,
        Qty          DECIMAL(18,3)  NOT NULL CHECK (Qty > 0),
        ScannedBy    NVARCHAR(100)  NOT NULL,
        ScannedAt    DATETIME       NOT NULL DEFAULT GETDATE()
    );
GO

-- The same physical unit (item QR) cannot be counted twice on a transfer.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ST_SCAN_UNIT' AND object_id = OBJECT_ID('dbo.T_ST_SCAN'))
    CREATE UNIQUE INDEX UX_ST_SCAN_UNIT ON dbo.T_ST_SCAN(TransferID, ItemCode, GRNNo, UniqueNumber);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ST_SCAN_BOX' AND object_id = OBJECT_ID('dbo.T_ST_SCAN'))
    CREATE INDEX IX_ST_SCAN_BOX ON dbo.T_ST_SCAN(BoxID);
GO

IF OBJECT_ID('dbo.T_ST_APPROVAL', 'U') IS NULL
    CREATE TABLE dbo.T_ST_APPROVAL
    (
        ApprovalID      INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferID      INT            NOT NULL REFERENCES dbo.T_ST_TRANSFER (TransferID),
        ReasonCode      NVARCHAR(30)   NOT NULL,
        Remarks         NVARCHAR(500)  NOT NULL,
        VarianceJson    NVARCHAR(MAX)  NULL,      -- requested / scanned / difference per item, as submitted
        Status          NVARCHAR(20)   NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
        RequestedBy     NVARCHAR(100)  NOT NULL,
        RequestedAt     DATETIME       NOT NULL DEFAULT GETDATE(),
        DecidedBy       NVARCHAR(100)  NULL,
        DecidedAt       DATETIME       NULL,
        DecisionRemarks NVARCHAR(500)  NULL
    );
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_ST_APPROVAL_PENDING' AND object_id = OBJECT_ID('dbo.T_ST_APPROVAL'))
    CREATE UNIQUE INDEX UX_ST_APPROVAL_PENDING ON dbo.T_ST_APPROVAL(TransferID) WHERE Status = 'PENDING';
GO

IF OBJECT_ID('dbo.T_ST_LOG', 'U') IS NULL
    CREATE TABLE dbo.T_ST_LOG
    (
        LogID      BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        TransferID INT            NOT NULL REFERENCES dbo.T_ST_TRANSFER (TransferID),
        Action     NVARCHAR(30)   NOT NULL,
        Message    NVARCHAR(2000) NULL,
        CreatedBy  NVARCHAR(100)  NOT NULL,
        CreatedAt  DATETIME       NOT NULL DEFAULT GETDATE()
    );
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ST_LOG_TRANSFER' AND object_id = OBJECT_ID('dbo.T_ST_LOG'))
    CREATE INDEX IX_ST_LOG_TRANSFER ON dbo.T_ST_LOG(TransferID);
GO

-- Rights (assign them to user groups in User Control). A manager needs both to open and decide a transfer.
INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Stock Transfer', 'Stock Transfer (scan / dispatch / receive / putaway)', 0,1,0,0,0, 'stockTransfer_creates'),
    ('Stock Transfer', 'Approve Quantity Mismatch',                            0,0,1,0,0, 'stockTransfer_approve')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern);
GO
