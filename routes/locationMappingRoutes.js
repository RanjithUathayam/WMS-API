const express = require('express');
const router = express.Router();
const locationMappingController = require('../controller/locationMappingController');

// Both routes sit under the '/map' first segment so they share the 'locationMapping_creates' right
// (authenticateToken.js checkPermission() keys off the first path segment only).
router.get('/map/pallet/:palletId', locationMappingController.validatePallet);
router.post('/map', locationMappingController.completeMapping);

module.exports = router;
