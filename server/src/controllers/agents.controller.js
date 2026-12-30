import { AgentRouter } from '../agents/agentRouter.js';
import { ApiError } from '../middleware/error.middleware.js';

export class AgentsController {
  static async dispatchPrompt(req, res, next) {
    try {
      const { prompt, context } = req.body;
      if (typeof prompt !== 'string' || !prompt) {
        throw new ApiError(400, 'Bad Request: prompt parameter is required');
      }
      // Kept in memory and repeated in the answer.
      if (prompt.length > 20_000) throw new ApiError(400, 'Bad Request: prompt may have at most 20000 characters');

      const result = await AgentRouter.dispatch(prompt, context, req.user.id);

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async listAgents(_req, res, next) {
    try {
      const agents = AgentRouter.listAgents();
      res.status(200).json({
        success: true,
        data: agents,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getHistory(req, res, next) {
    try {
      const history = AgentRouter.getHistory(req.user.id);
      res.status(200).json({
        success: true,
        data: history,
      });
    } catch (error) {
      next(error);
    }
  }
}
