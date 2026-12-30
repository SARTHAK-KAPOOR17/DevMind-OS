import { Router } from 'express';
import { TwinController } from '../controllers/twin.controller.js';
import { simulateLimiter } from '../middleware/rateLimit.middleware.js';

const router = Router();

router.get('/graph', TwinController.getGraph);
router.get('/files', TwinController.getFiles);
router.get('/file-content', TwinController.getFileContent);
router.post('/simulate', simulateLimiter, TwinController.simulateChange);
router.post('/generate-fix', simulateLimiter, TwinController.generateFix);
router.post('/apply-fix', TwinController.applyFix);

export default router;
