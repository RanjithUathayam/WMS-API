/*
    RightsMenuList seed rows for the Pallet Mapping box corrections (web Pallet Mapping Report):
      - POST /api/pallet-mapping/boxdelete  -> palletMapping_deletes
      - POST /api/pallet-mapping/boxchange  -> palletMapping_modifies
    Database: [WMS_NEW].[dbo]

    Safe to run multiple times — skips any pattern that already exists.
    Admin users pass the permission check without these; grant them to other user groups via the Rights UI.
*/

INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Pallet Mapping', 'Box Change Pallet',  0,0,1,0,0, 'palletMapping_modifies'),
    ('Pallet Mapping', 'Box Delete',         0,0,0,1,0, 'palletMapping_deletes')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern
);
GO
