/*
    Application settings — global ON/OFF switches changed from the web app (Masters > Settings).
    Database: [WMS_NEW].[dbo]

    One row per setting. SettingValue is text so other kinds of settings can be added later; boolean
    settings are stored as '1' (ON) / '0' (OFF). The API only reads/writes keys it knows about
    (service/settingsService.js); a missing row falls back to that key's default.

    Settings seeded here:
      - RACK_STORE_TAG_VALIDATION  '1' = Rack Store rejects a label that is already stored in a rack
                                         ("Item ... is already stored in rack ...").
                                   '0' = no check: every scanned label is accepted and its qty is added
                                         to the rack being stored into.

    Also seeds the RightsMenuList rows for the screen:
      - master_settings_list     -> GET /api/settings/appsettings
      - master_settings_modifies -> PUT /api/settings/appsettingsupdate
    Admin bypasses the rights check; grant these from the Rights UI for other user groups.

    Guarded, safe to run more than once. Run this BEFORE deploying the API build that reads the flag
    (if it is not run, the API keeps the validation ON — the previous behaviour).
*/

IF OBJECT_ID('dbo.M_APP_SETTINGS', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.M_APP_SETTINGS (
        SettingKey   NVARCHAR(100) NOT NULL CONSTRAINT PK_M_APP_SETTINGS PRIMARY KEY,
        SettingValue NVARCHAR(200) NOT NULL,
        Description  NVARCHAR(500) NULL,
        UpdatedBy    NVARCHAR(100) NULL,
        UpdatedAt    DATETIME      NOT NULL CONSTRAINT DF_M_APP_SETTINGS_UpdatedAt DEFAULT GETDATE()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM dbo.M_APP_SETTINGS WHERE SettingKey = 'RACK_STORE_TAG_VALIDATION')
    INSERT INTO dbo.M_APP_SETTINGS (SettingKey, SettingValue, Description, UpdatedBy, UpdatedAt)
    VALUES ('RACK_STORE_TAG_VALIDATION', '1',
            'Rack Store: reject a label that is already stored in a rack. OFF = accept every scan and add its qty.',
            'SYSTEM', GETDATE());
GO

INSERT INTO dbo.RightsMenuList (module, sub_module, lists, creates, modifies, deletes, exports, pattern, IsDelete, createdAt)
SELECT v.module, v.sub_module, v.lists, v.creates, v.modifies, v.deletes, v.exports, v.pattern, 0, GETDATE()
FROM (VALUES
    ('Masters', 'Settings',          1,0,0,0,0, 'master_settings_list'),
    ('Masters', 'Settings - Modify', 0,0,1,0,0, 'master_settings_modifies')
) AS v(module, sub_module, lists, creates, modifies, deletes, exports, pattern)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.RightsMenuList r WHERE r.pattern = v.pattern
);
GO
