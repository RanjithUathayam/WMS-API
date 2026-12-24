/*
    RightsMenuList seed row for the web Pre-Binning Report multi-select delete:
      - POST /api/pre-binning/prebinboxdelete  -> preBinning_deletes
    (The Pallet Mapping Report multi-select delete, POST /api/pallet-mapping/boxbulkdelete, reuses the
     existing 'palletMapping_deletes' right — see RightsMenuList_PalletMappingEdit_Data.sql.)
    Database: [WMS_NEW].[dbo]

    Safe to run multiple times — skips any pattern that already exists.
    Admin users pass the permission check without this; grant it to other user groups via the Rights UI.
*/

INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Pre-Binning', 'Box Delete',  0,0,0,1,0, 'preBinning_deletes')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern
);
GO
