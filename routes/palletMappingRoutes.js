const express = require('express');
const router = express.Router();
const palletMappingController = require('../controller/palletMappingController');

router.post('/pallet/validate', palletMappingController.validatePallet);
router.get('/pallet/:palletId', palletMappingController.getPalletMapping);
router.post('/box', palletMappingController.addBox);
router.post('/complete', palletMappingController.completePallet);
// Web corrections: remove a box from its pallet / move it to another pallet.
router.post('/boxdelete', palletMappingController.deleteBoxMapping);
router.post('/boxchange', palletMappingController.changeBoxPallet);
// Web multi-select delete: removes the boxes from their pallets and deletes their pre-binning data.
router.post('/boxbulkdelete', palletMappingController.bulkDeleteBoxes);

module.exports = router;
