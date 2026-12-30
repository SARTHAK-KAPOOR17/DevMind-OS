import { Router } from 'express';
import { BugRiskController } from '../controllers/bugRisk.controller.js';

const router = Router();

router.get('/', BugRiskController.getBugRisk);

export default router;
