/**
 * Small integration boundary for DeepSeek Harness continuable subagents.
 * The adapter intentionally receives functions from the host instead of
 * importing a preview-specific DSH package.
 */
export class DshSubagentAdapter {
  constructor({ startContinuable, followup, interrupt } = {}) {
    this.startContinuable = startContinuable;
    this.followup = followup;
    this.interrupt = interrupt;
  }

  async startTask({ bot, task }) {
    if (typeof this.startContinuable !== 'function') return null;
    return this.startContinuable({
      memberId: bot.id,
      name: bot.name,
      role: bot.role,
      provider: bot.provider,
      model: bot.model,
      capabilities: bot.capabilities,
      taskId: task.id,
      attemptId: task.attemptId,
      prompt: task.description || task.subject
    });
  }

  async deliverMessage({ captainSessionId, childId, message }) {
    if (typeof this.followup !== 'function') return null;
    return this.followup(captainSessionId, childId, message);
  }

  async stopMember({ captainSessionId, childId, reason }) {
    if (typeof this.interrupt !== 'function') return null;
    return this.interrupt(captainSessionId, childId, reason);
  }
}

