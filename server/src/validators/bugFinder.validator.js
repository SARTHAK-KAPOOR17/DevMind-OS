import { z } from 'zod';

/** The project the page shows: a choice is about that one, whatever is open by the time it arrives. */
const projectId = z.string().min(1).max(64);

export const consentSchema = z.object({
  body: z.object({ projectId, enabled: z.boolean('Say whether it is switched on') }),
});

export const hideSchema = z.object({
  body: z.object({ projectId, id: z.string().regex(/^[0-9a-f]{64}$/, 'Unknown bug'), hidden: z.boolean('Say whether it is hidden') }),
});
