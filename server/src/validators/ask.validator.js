import { z } from 'zod';

export const askSchema = z.object({
  body: z.object({
    question: z.string().trim().min(2, 'Ask a question of at least 2 characters').max(500, 'Keep the question below 500 characters'),
    /** Off: only search on this server, nothing is sent to the AI model. */
    write: z.boolean(),
    /** Earlier questions of this conversation, oldest first, so that "it" can be understood. */
    history: z.array(z.object({ question: z.string().max(500), answer: z.string().max(4000) })).max(3).optional(),
  }),
});
