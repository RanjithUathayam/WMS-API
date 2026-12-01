/*
    RightsMenuList seed rows for the web Rack screens (routes/reportRoutes.js, mounted at /api/reports):
      - inventory_rack_list        -> GET /api/reports/rackinventory     (Inventory > Rack Inventory)
      - report_rackManagement_list -> GET /api/reports/racktransactions  (Reports > Rack Management Report,
                                      and the movement drill-down on the Rack Inventory screen)
    Database: [WMS_NEW].[dbo]

    Read-only reports over the existing T_RACK_* tables (sql/RackManagement_Schema.sql) — no schema change.
    Same idempotent guard as the other RightsMenuList seed files (safe to run multiple times).
    Admin bypasses the rights check; run this only to grant these screens to other user groups from the
    Rights UI. Grant both patterns together so the Rack Inventory drill-down works.
*/

INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Inventory', 'Rack Inventory',          1,0,0,0,1, 'inventory_rack_list'),
    ('Reports',   'Rack Management Report',  1,0,0,0,1, 'report_rackManagement_list')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern
);
GO
