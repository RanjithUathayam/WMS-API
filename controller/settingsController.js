const service = require('../service/settingsService');
const { SettingsError } = service;

function handleError(res, error) {
    if (error instanceof SettingsError) {
        return res.status(400).json({ success: false, message: error.message, code: error.code, data: null });
    }
    console.error('Settings error:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong.', code: 'INTERNAL_ERROR', data: null });
}

const listSettings = async (req, res) => {
    try {
        const data = await service.listSettingsAsync();
        return res.status(200).json({ success: true, message: 'Settings', data });
    } catch (error) {
        return handleError(res, error);
    }
};

const updateSetting = async (req, res) => {
    try {
        const data = await service.updateSettingAsync(req.body, req.user);
        return res.status(200).json({ success: true, message: `${data.title} turned ${data.value ? 'ON' : 'OFF'}`, data });
    } catch (error) {
        return handleError(res, error);
    }
};

module.exports = {
    listSettings,
    updateSetting
};
