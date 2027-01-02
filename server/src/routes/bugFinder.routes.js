import { Router } from 'express';
import { BugFinderController } from '../controllers/bugFinder.controller.js';
import { authenticateJwt } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { consentSchema, hideSchema } from '../validators/bugFinder.validator.js';

const router = Router();

router.get('/', BugFinderController.getBugs);
router.post('/consent', authenticateJwt, validateRequest(consentSchema), BugFinderController.setConsent);
router.post('/hide', authenticateJwt, validateRequest(hideSchema), BugFinderController.hide);

export default router;
