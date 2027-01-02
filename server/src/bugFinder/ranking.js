import { bugRiskOf } from '../bugRisk/bugRiskService.js';

const LOOK_EVERY = 1000;
const PATIENCE = 5 * 60 * 1000;

/** The riskiest files by the bug-risk model, or null when it cannot say: no history, no GitHub, or too slow. */
export async function riskiestFiles(project, token, { clock, signal, risk = bugRiskOf }) {
  const deadline = clock.now() + PATIENCE;
  for (;;) {
    const answer = risk(project, token);
    if (answer.state === 'ready') return answer.files.map((file) => file.path);
    if (answer.state !== 'preparing' || clock.now() >= deadline) return null;
    await clock.sleep(LOOK_EVERY, signal);
  }
}
