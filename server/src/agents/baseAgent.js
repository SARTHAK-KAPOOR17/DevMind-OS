/** Agents set name, role, icon and keywords, and implement execute(prompt, context). */
export class BaseAgent {
  createThinkingStep(stepNumber, action, details) {
    return {
      step: stepNumber,
      agentName: this.name,
      action,
      details,
      timestamp: new Date().toISOString(),
    };
  }
}
