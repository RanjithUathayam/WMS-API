/*
    Stock Transfer — block new ST requests INSIDE SAP while a quantity mismatch is unapproved.

    THIS IS A TEMPLATE FOR THE SAP ADMINISTRATOR. It is all commented out on purpose.
    The WMS already refuses to start another ST document while a mismatch is unapproved, but only SAP
    can stop a user from adding an Inventory Transfer Request in the SAP client. SAP Business One's
    supported hook for that is SBO_SP_TransactionNotification in the company database (BBLive).

    Paste the block below into the "ADD YOUR CODE HERE" section of that procedure, on a TEST company
    first. The SAP database login needs SELECT on [WMS_NEW].[dbo].[T_ST_TRANSFER].

    Requests the WMS itself posts for a Dispatch Warehouse (Ref2 = ST number) are let through.

    IF @object_type = '1250000001' AND @transaction_type = 'A'
    BEGIN
        DECLARE @blockedBy NVARCHAR(20);
        SELECT TOP 1 @blockedBy = s.TransferNumber
        FROM OWTQ q
        INNER JOIN WTQ1 l ON l.DocEntry = q.DocEntry
        INNER JOIN [WMS_NEW].[dbo].[T_ST_TRANSFER] s
                ON s.FromWarehouse = l.FromWhsCod COLLATE DATABASE_DEFAULT AND s.MismatchBlock = 1
        WHERE q.DocEntry = CAST(@list_of_cols_val_tab_del AS INT)
          AND NOT EXISTS (SELECT 1 FROM [WMS_NEW].[dbo].[T_ST_TRANSFER] w
                          WHERE w.TransferNumber = q.Ref2 COLLATE DATABASE_DEFAULT);
        IF @blockedBy IS NOT NULL
        BEGIN
            SET @error = 10001;
            SET @error_message = 'Stock Transfer ' + @blockedBy + ' has an unapproved quantity mismatch. Ask the warehouse manager to approve it first.';
        END
    END
*/
