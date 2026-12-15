import express from 'express';
import getSmtpDiagnostics from '../../controllers/admin/diagnostics.controller.js';

const router = express.Router();

router.get('/smtp', getSmtpDiagnostics);

export default router;
