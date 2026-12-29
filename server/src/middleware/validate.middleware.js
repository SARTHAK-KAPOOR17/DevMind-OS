import { ZodError } from 'zod';
import { ApiError } from './error.middleware.js';

/** Says "Required" for a missing field; every other message comes from the schema. */
const describeIssue = (issue) =>
  issue.code === 'invalid_type' && issue.input === undefined ? 'Required' : undefined;

export const validateRequest = (schema) => {
  return async (req, _res, next) => {
    try {
      await schema.parseAsync(
        {
          body: req.body,
          query: req.query,
          params: req.params,
        },
        { error: describeIssue }
      );
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const formattedErrors = error.issues.map((e) => ({
          field: e.path.slice(1).join('.'),
          message: e.message,
        }));
        return next(new ApiError(400, 'Validation Error: Invalid request payload', formattedErrors));
      }
      next(error);
    }
  };
};
