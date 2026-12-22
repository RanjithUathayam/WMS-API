jest.mock('../config/database', () => ({ sequelize: {} }));
jest.mock('../repository/settingsRepository');

const repository = require('../repository/settingsRepository');
const service = require('../service/settingsService');

const KEY = 'RACK_STORE_TAG_VALIDATION';

beforeEach(() => {
    jest.clearAllMocks();
    repository.findSetting.mockResolvedValue(null);
    repository.listSettings.mockResolvedValue([]);
    repository.upsertSetting.mockResolvedValue(undefined);
});

describe('isRackStoreTagValidationEnabled', () => {
    test('defaults to ON when the setting has no row', async () => {
        await expect(service.isRackStoreTagValidationEnabled()).resolves.toBe(true);
    });

    test('reads 0 as OFF and 1 as ON', async () => {
        repository.findSetting.mockResolvedValue({ SettingKey: KEY, SettingValue: '0' });
        await expect(service.isRackStoreTagValidationEnabled()).resolves.toBe(false);
        repository.findSetting.mockResolvedValue({ SettingKey: KEY, SettingValue: '1' });
        await expect(service.isRackStoreTagValidationEnabled()).resolves.toBe(true);
    });

    test('stays ON when the setting cannot be read (e.g. table not created yet)', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { });
        repository.findSetting.mockRejectedValue(new Error("Invalid object name 'M_APP_SETTINGS'"));
        await expect(service.isRackStoreTagValidationEnabled()).resolves.toBe(true);
        console.error.mockRestore();
    });
});

describe('listSettingsAsync', () => {
    test('lists every known setting, with its default when there is no row', async () => {
        const result = await service.listSettingsAsync();
        expect(result).toEqual([expect.objectContaining({ settingKey: KEY, value: true, defaultValue: true, updatedBy: null })]);
    });

    test('shows the stored value and who changed it', async () => {
        repository.listSettings.mockResolvedValue([{ SettingKey: KEY, SettingValue: '0', UpdatedBy: 'admin', UpdatedAt: '2026-12-22 10:00:00' }]);
        const result = await service.listSettingsAsync();
        expect(result[0]).toMatchObject({ value: false, updatedBy: 'admin', updatedAt: '2026-12-22 10:00:00' });
    });
});

describe('updateSettingAsync', () => {
    test('saves OFF as 0 with the user name', async () => {
        repository.findSetting.mockResolvedValue({ SettingKey: KEY, SettingValue: '0', UpdatedBy: 'admin' });
        const result = await service.updateSettingAsync({ settingKey: 'rack_store_tag_validation', value: false }, { UserName: 'admin' });
        expect(repository.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({ settingKey: KEY, settingValue: '0', updatedBy: 'admin' }));
        expect(result).toMatchObject({ settingKey: KEY, value: false });
    });

    test('rejects an unknown key or a non-boolean value', async () => {
        await expect(service.updateSettingAsync({ settingKey: 'NOPE', value: true }, {})).rejects.toMatchObject({ code: 'INVALID_SETTING' });
        await expect(service.updateSettingAsync({ settingKey: KEY, value: 'maybe' }, {})).rejects.toMatchObject({ code: 'INVALID_VALUE' });
        await expect(service.updateSettingAsync({ value: true }, {})).rejects.toMatchObject({ code: 'MISSING_FIELDS' });
        expect(repository.upsertSetting).not.toHaveBeenCalled();
    });
});
