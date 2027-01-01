const service = require('../service/rackService');
const { RackError } = service;

const ERROR_STATUS = {
    MISSING_FIELDS: 400,
    WAREHOUSE_REQUIRED: 400,
    INVALID_REQUEST: 400,
    INVALID_MODE: 400,
    INVALID_WAREHOUSE: 400,
    INVALID_RACK_QR: 400,
    INVALID_ITEM_QR: 400,
    INVALID_QTY: 400,
    TOO_MANY_LINES: 400,
    RACK_NOT_FOUND: 404,
    ITEM_NOT_FOUND: 404,
    TRANSACTION_NOT_FOUND: 404,
    WAREHOUSE_MISMATCH: 409,
    RACK_INACTIVE: 409,
    RACK_BLOCKED: 409,
    RACK_EMPTY: 409,
    ITEM_NOT_IN_RACK: 409,
    INSUFFICIENT_STOCK: 409,
    DUPLICATE_SCAN: 409,
    QTY_UNCHANGED: 400,
    QTY_CHANGED: 409,
    TAG_ALREADY_STORED: 409,
    TAG_ALREADY_PICKED: 409
};

function handleError(res, error) {
    if (error instanceof RackError) {
        return res.status(ERROR_STATUS[error.code] || 400).json({
            success: false,
            message: error.message,
            errorCode: error.code,
            code: error.code,
            data: error.data || null
        });
    }
    console.error('Rack management error:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong.', errorCode: 'INTERNAL_ERROR', code: 'INTERNAL_ERROR', data: null });
}

/** Wraps a service call in the standard { success, message, data } envelope. */
function handle(fn, message, status = 200) {
    return async (req, res) => {
        try {
            const data = await fn(req);
            const text = typeof message === 'function' ? message(data) : message;
            return res.status(status).json({ success: true, message: text, data });
        } catch (error) {
            return handleError(res, error);
        }
    };
}

const getWarehouses = handle(() => service.getWarehousesAsync(), 'Rack warehouses');

const scanRack = handle(req => service.scanRackAsync(req.body), data => `Rack ${data.rack.rackCode} validated`);

const scanItem = handle(req => service.scanItemAsync(req.body), data => `Item ${data.item.itemCode} validated`);

const save = handle(req => service.saveAsync(req.body, req.user),
    data => (data.duplicate
        ? `Transaction ${data.transactionNo} was already saved`
        : `${data.mode === 'STORE' ? 'Store' : 'Picking'} ${data.transactionNo} saved successfully`), 201);

const listHistory = handle(req => service.listHistoryAsync(req.query), 'Rack transactions');

const getHistory = handle(req => service.getHistoryAsync(req.params.transactionId), 'Rack transaction');

/** Web Rack Inventory: Location Code based item delete. 200 with per-item results (success = anything deleted). */
const deleteInventory = async (req, res) => {
    try {
        const data = await service.deleteRackItemsAsync(req.body, req.user);
        return res.status(200).json({
            success: data.deleted.length > 0,
            message: `${data.deleted.length} item(s) deleted from rack location(s).`,
            data
        });
    } catch (error) {
        return handleError(res, error);
    }
};

/** Web Rack Inventory: quantity edit of one item in one location. */
const editInventoryQty = handle(req => service.editRackItemQtyAsync(req.body, req.user),
    data => `Quantity of ${data.itemCode} in ${data.locationCode} changed from ${data.qtyBefore} to ${data.qtyAfter}.`);

module.exports = {
    getWarehouses,
    scanRack,
    scanItem,
    save,
    listHistory,
    getHistory,
    deleteInventory,
    editInventoryQty
};
