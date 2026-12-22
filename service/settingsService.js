const repository = require('../repository/settingsRepository');

/**
 * Application settings — global switches changed from the web app (Masters > Settings).
 * Only the keys listed in SETTINGS can be read or written. A key with no row in M_APP_SETTINGS (or a
 * failed read) uses its default, so the system keeps its previous behaviour until the setting is changed.
 */

class SettingsError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const RACK_STORE_TAG_VALIDATION = 'RACK_STORE_TAG_VALIDATION';

const SETTINGS = {
    [RACK_STORE_TAG_VALIDATION]: {
        type: 'boolean',
        defaultValue: true,
        module: 'Rack Management',
        title: 'Rack Store - "Already stored in rack" validation',
        description: 'ON: a label that is already stored in a rack cannot be stored again. '
            + 'OFF: no check — every scanned label is accepted and its qty is added to the rack.'
    }
};

function toBoolean(value, defaultValue) {
    if (value === true || value === false) return value;
    const text = String(value === null || value === undefined ? '' : value).trim().toUpperCase();
    if (['1', 'TRUE', 'Y', 'YES', 'ON'].includes(text)) return true;
    if (['0', 'FALSE', 'N', 'NO', 'OFF'].includes(text)) return false;
    return defaultValue;
}

function toDto(key, row) {
    const def = SETTINGS[key];
    return {
        settingKey: key,
        module: def.module,
        title: def.title,
        description: def.description,
        type: def.type,
        value: row ? toBoolean(row.SettingValue, def.defaultValue) : def.defaultValue,
        defaultValue: def.defaultValue,
        updatedBy: row ? row.UpdatedBy || null : null,
        updatedAt: row ? row.UpdatedAt || null : null
    };
}

async function getBooleanSetting(key) {
    const def = SETTINGS[key];
    try {
        const row = await repository.findSetting(key);
        return row ? toBoolean(row.SettingValue, def.defaultValue) : def.defaultValue;
    } catch (error) {
        // Table not created yet / DB hiccup: fall back to the safe default instead of failing the scan.
        console.error(`Setting ${key} could not be read, using default ${def.defaultValue}:`, error.message);
        return def.defaultValue;
    }
}

/** true (default) = Rack Store rejects a label already stored in a rack; false = accept it and add its qty. */
function isRackStoreTagValidationEnabled() {
    return getBooleanSetting(RACK_STORE_TAG_VALIDATION);
}

async function listSettingsAsync() {
    const rows = await repository.listSettings();
    const byKey = new Map(rows.map(r => [String(r.SettingKey).toUpperCase(), r]));
    return Object.keys(SETTINGS).map(key => toDto(key, byKey.get(key)));
}

async function updateSettingAsync(body, user) {
    const key = String((body && body.settingKey) || '').trim().toUpperCase();
    if (!key) throw new SettingsError('MISSING_FIELDS', 'settingKey is required.');
    const def = SETTINGS[key];
    if (!def) throw new SettingsError('INVALID_SETTING', `Unknown setting ${key}.`);

    const value = toBoolean(body.value, null);
    if (value === null) throw new SettingsError('INVALID_VALUE', 'value must be true or false.');

    await repository.upsertSetting({
        settingKey: key,
        settingValue: value ? '1' : '0',
        description: def.description,
        updatedBy: (user && user.UserName) || 'SYSTEM'
    });
    return toDto(key, await repository.findSetting(key));
}

module.exports = {
    SettingsError,
    RACK_STORE_TAG_VALIDATION,
    isRackStoreTagValidationEnabled,
    listSettingsAsync,
    updateSettingAsync
};
