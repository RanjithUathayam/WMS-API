const express = require('express');
const router = express.Router();
const settingsController = require('../controller/settingsController');

// Application settings (web Masters > Settings), mounted at /api/settings. Each route has its own literal
// first segment because authenticateToken.js's checkPermission() resolves rights by first segment only.
router.get('/appsettings', settingsController.listSettings);
router.put('/appsettingsupdate', settingsController.updateSetting);

module.exports = router;
