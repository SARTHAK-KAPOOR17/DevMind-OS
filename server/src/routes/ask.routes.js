import { Router } from 'express';
import { AskController } from '../controllers/ask.controller.js';
import { askLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { askSchema } from '../validators/ask.validator.js';

const router = Router();

router.get('/', AskController.getStatus);
router.post('/', askLimiter, validateRequest(askSchema), AskController.ask);

export default router;
