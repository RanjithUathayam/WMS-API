const service = require('../service/stockTransferService');
const { PickingError } = require('../service/pickingCommon');

const NOT_FOUND = new Set(['TRANSFER_NOT_FOUND', 'DOCUMENT_NOT_FOUND', 'BOX_NOT_FOUND', 'PALLET_NOT_FOUND']);
const BAD_REQUEST = new Set(['MISSING_FIELDS', 'INVALID_CODE', 'INVALID_QR', 'INVALID_QR_FORMAT', 'REASON_REQUIRED', 'REMARKS_REQUIRED',
    'REMARKS_TOO_LONG', 'INVALID_DECISION', 'INVALID_WAREHOUSE', 'SAME_WAREHOUSE', 'NO_BOXES']);

function statusOf(code) {
    if (NOT_FOUND.has(code)) return 404;
    if (BAD_REQUEST.has(code)) return 400;
    return code === 'SAP_STOCK_TRANSFER_FAILED' ? 502 : 409; // everything else: the transfer's state does not allow it
}

/** Wraps a service call in the standard { success, message, data } envelope. */
function handle(fn, message) {
    return async (req, res) => {
        try {
            return res.status(200).json({ success: true, message, data: await fn(req) });
        } catch (error) {
            if (error instanceof PickingError) {
                return res.status(statusOf(error.code)).json({ success: false, message: error.message, errorCode: error.code, data: error.data || null });
            }
            console.error('Stock Transfer error:', error);
            return res.status(500).json({ success: false, message: 'Something went wrong.', errorCode: 'INTERNAL_ERROR', data: null });
        }
    };
}

const id = req => req.params.transferId;

module.exports = {
    getWarehouses: handle(() => service.getWarehousesAsync(), 'Warehouses'),
    getDocuments: handle(req => service.getDocumentsAsync(req.query), 'ST documents'),
    listTransfers: handle(req => service.listTransfersAsync(req.query), 'Stock Transfers'),
    getTransfer: handle(req => service.getTransferAsync(id(req)), 'Stock Transfer'),
    startTransfer: handle(req => service.startTransferAsync(req.body, req.user), 'ST document selected'),
    scanBox: handle(req => service.scanBoxAsync(id(req), req.body, req.user), 'Box opened'),
    scanItem: handle(req => service.scanItemAsync(id(req), req.body, req.user), 'Item scanned'),
    completeBox: handle(req => service.completeBoxAsync(id(req), req.body, req.user), 'Box completed'),
    removeBox: handle(req => service.removeBoxAsync(id(req), req.body, req.user), 'Box removed'),
    checkQuantity: handle(req => service.checkQuantityAsync(id(req), req.user), 'Quantity checked'),
    resumeScanning: handle(req => service.resumeScanningAsync(id(req), req.user), 'Scanning resumed'),
    requestApproval: handle(req => service.requestApprovalAsync(id(req), req.body, req.user), 'Sent for approval'),
    decideApproval: handle(req => service.decideApprovalAsync(id(req), req.body, req.user), 'Decision saved'),
    generateDocuments: handle(req => service.generateDocumentsAsync(id(req), req.body, req.user), 'DC and SAP Stock Transfer generated'),
    dispatch: handle(req => service.dispatchAsync(id(req), req.user), 'Boxes dispatched'),
    receiveBox: handle(req => service.receiveBoxAsync(id(req), req.body, req.user), 'Box received'),
    completeReceipt: handle(req => service.completeReceiptAsync(id(req), req.user), 'Receipt completed'),
    putaway: handle(req => service.putawayAsync(id(req), req.body, req.user), 'Pallet mapped to location')
};
