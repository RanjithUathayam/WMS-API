const service = require('../service/locationMappingService');
const { LocationMappingError } = service;

const ERROR_STATUS = {
    MISSING_FIELDS: 400,
    INVALID_LOCATION_CODE: 400,
    NO_PALLETS: 400,
    TOO_MANY_PALLETS: 400,
    PALLET_NOT_FOUND: 404,
    PALLET_NOT_COMPLETED: 409,
    PALLET_ALREADY_MAPPED: 409,
    PALLET_HAS_NO_BOXES: 409,
    PALLET_MIXED_WAREHOUSE: 409,
    PALLET_WAREHOUSE_UNKNOWN: 409
};

function handleError(res, error) {
    if (error instanceof LocationMappingError) {
        return res.status(ERROR_STATUS[error.code] || 400).json({
            success: false,
            code: error.code,
            message: error.message,
            palletId: error.palletId
        });
    }
    console.error('Location Mapping error:', error);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong.' });
}

/** GET /map/pallet/:palletId — scan check for one pallet (read only). */
const validatePallet = async (req, res) => {
    try {
        const data = await service.validatePalletAsync(req.params.palletId);
        return res.status(200).json({ success: true, message: 'Pallet is ready to be mapped', data });
    } catch (error) {
        return handleError(res, error);
    }
};

/** POST /map — Complete: { locationCode, palletIds: [] } maps all pallets to the location and creates inventory. */
const completeMapping = async (req, res) => {
    try {
        const data = await service.completeLocationMappingAsync(req.body, req.user);
        return res.status(201).json({ success: true, message: 'Pallets mapped to location successfully', data });
    } catch (error) {
        return handleError(res, error);
    }
};

module.exports = {
    validatePallet,
    completeMapping
};
