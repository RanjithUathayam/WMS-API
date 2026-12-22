const { sequelize } = require('../config/database');
const { QueryTypes } = require('sequelize');

/** Application settings (dbo.M_APP_SETTINGS, see sql/AppSettings_Schema.sql). */

async function listSettings() {
    return sequelize.query(`
        SELECT SettingKey, SettingValue, Description, UpdatedBy, CONVERT(VARCHAR(19), UpdatedAt, 120) AS UpdatedAt
        FROM M_APP_SETTINGS WITH (NOLOCK)
    `, { type: QueryTypes.SELECT });
}

async function findSetting(settingKey) {
    const rows = await sequelize.query(`
        SELECT SettingKey, SettingValue, Description, UpdatedBy, CONVERT(VARCHAR(19), UpdatedAt, 120) AS UpdatedAt
        FROM M_APP_SETTINGS WITH (NOLOCK)
        WHERE SettingKey = :settingKey
    `, {
        replacements: { settingKey },
        type: QueryTypes.SELECT
    });
    return rows[0] || null;
}

async function upsertSetting({ settingKey, settingValue, description, updatedBy }) {
    await sequelize.query(`
        MERGE M_APP_SETTINGS WITH (HOLDLOCK) AS target
        USING (SELECT :settingKey AS SettingKey) AS src ON target.SettingKey = src.SettingKey
        WHEN MATCHED THEN
            UPDATE SET SettingValue = :settingValue, UpdatedBy = :updatedBy, UpdatedAt = GETDATE()
        WHEN NOT MATCHED THEN
            INSERT (SettingKey, SettingValue, Description, UpdatedBy, UpdatedAt)
            VALUES (:settingKey, :settingValue, :description, :updatedBy, GETDATE());
    `, {
        replacements: { settingKey, settingValue, description: description || null, updatedBy },
        type: QueryTypes.UPSERT
    });
}

module.exports = {
    listSettings,
    findSetting,
    upsertSetting
};
