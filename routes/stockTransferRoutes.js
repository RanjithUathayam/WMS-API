const express = require('express');
const router = express.Router();
const controller = require('../controller/stockTransferController');

// The first path segment decides the right needed (authenticateToken.js moduleNames).
router.get('/st-warehouses', controller.getWarehouses);
router.get('/st-documents', controller.getDocuments);

router.get('/st-transfers', controller.listTransfers);
router.post('/st-transfers', controller.startTransfer);
router.get('/st-transfers/:transferId', controller.getTransfer);

// ASRS: scan box -> scan items -> Box Completed (repeat) -> quantity check
router.post('/st-transfers/:transferId/box', controller.scanBox);
router.post('/st-transfers/:transferId/item', controller.scanItem);
router.post('/st-transfers/:transferId/box-complete', controller.completeBox);
router.post('/st-transfers/:transferId/box-remove', controller.removeBox);
router.post('/st-transfers/:transferId/check', controller.checkQuantity);

// Mismatch
router.post('/st-transfers/:transferId/resume', controller.resumeScanning);
router.post('/st-transfers/:transferId/approval-request', controller.requestApproval);
router.post('/st-approvals/:transferId', controller.decideApproval);

// DC + SAP Stock Transfer, dispatch, Dispatch Warehouse receipt, putaway
router.post('/st-transfers/:transferId/documents', controller.generateDocuments);
router.post('/st-transfers/:transferId/dispatch', controller.dispatch);
router.post('/st-transfers/:transferId/receive-box', controller.receiveBox);
router.post('/st-transfers/:transferId/receipt-complete', controller.completeReceipt);
router.post('/st-transfers/:transferId/putaway', controller.putaway);

module.exports = router;
