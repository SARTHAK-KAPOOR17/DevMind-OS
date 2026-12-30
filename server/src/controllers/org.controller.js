import { OrgService } from '../services/org.service.js';
import { ApiError } from '../middleware/error.middleware.js';

export class OrgController {
  static async createOrg(req, res, next) {
    try {
      const userId = req.user.id;
      const org = await OrgService.createOrg(userId, req.body);
      res.status(201).json({
        success: true,
        message: 'Organization created successfully',
        data: org,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getOrgById(req, res, next) {
    try {
      const org = await OrgService.getOrgById(req.params.orgId, req.user.id);
      res.status(200).json({
        success: true,
        data: org,
      });
    } catch (error) {
      next(error);
    }
  }

  static async listUserOrgs(req, res, next) {
    try {
      const userId = req.user.id;
      const orgs = await OrgService.listUserOrgs(userId);
      res.status(200).json({
        success: true,
        data: orgs,
      });
    } catch (error) {
      next(error);
    }
  }

  static async inviteMember(req, res, next) {
    try {
      if (req.body.role === 'OWNER' && req.membership.role !== 'OWNER') {
        throw new ApiError(403, 'Forbidden: Only an owner can invite another owner');
      }
      const invitation = await OrgService.inviteMember(req.params.orgId, req.body.email, req.body.role);
      res.status(201).json({
        success: true,
        message: 'Member invited successfully',
        data: invitation,
      });
    } catch (error) {
      next(error);
    }
  }
}
