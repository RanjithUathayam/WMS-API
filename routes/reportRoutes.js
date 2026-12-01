const express = require('express');
const router = express.Router();
const reportController = require('../controller/reportController');

router.get('/prebinning', reportController.getPreBinningReport);
router.get('/palletmapping', reportController.getPalletMappingReport);
router.get('/locationmapping', reportController.getLocationMappingReport);
router.get('/inventorydetails', reportController.getInventoryDetailsReport);
router.get('/warehousestock', reportController.getWarehouseStockReport);
router.get('/warehousestockdetails', reportController.getWarehouseStockDetailsReport);
router.get('/picking', reportController.getPickingHistoryReport);
router.get('/rackinventory', reportController.getRackInventoryReport);
router.get('/racktransactions', reportController.getRackTransactionReport);

module.exports = router;
