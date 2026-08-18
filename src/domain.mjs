import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 1;

export const TASK_STATUS = Object.freeze({
  PENDING: 'pending',
  READY: 'ready',
  ASSIGNED: 'assigned',
  RUNNING: 'running',
  REVIEW: 'review',
  COMPLETED: 'completed',
  FAILED: 'failed',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled'
});

export const BOT_STATUS = Object.freeze({
  IDLE: 'idle',
  WORKING: 'working',
  REMOVED: 'removed'
});

export const TEAM_STATUS = Object.freeze({
  ACTIVE: 'active',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  ARCHIVED: 'archived'
});

export const MESSAGE_KIND = Object.freeze({
  REQUEST: 'request',
  REPORT: 'report',
  HANDOFF: 'handoff',
  QUESTION: 'question'
});

export const DELIVERY_STATE = Object.freeze({
  QUEUED: 'queued',
  CLAIMED: 'claimed',
  ACKNOWLEDGED: 'acknowledged',
  DEAD_LETTER: 'dead-letter'
});

export const APPROVAL_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired'
});

const TASK_TRANSITIONS = Object.freeze({
  pending: new Set(['ready', 'blocked', 'cancelled']),
  ready: new Set(['assigned', 'blocked', 'cancelled']),
  assigned: new Set(['running', 'ready', 'blocked', 'failed']),
  running: new Set(['review', 'failed', 'blocked']),
  review: new Set(['completed', 'failed', 'blocked']),
  failed: new Set(['ready', 'cancelled', 'blocked']),
  blocked: new Set(['ready', 'cancelled']),
  completed: new Set(),
  cancelled: new Set()
});

export function createId(prefix) {
  return `${prefix}_${randomUUID()}`;
}

export function isoNow(clock = () => new Date()) {
  const value = clock();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

export function uniqueStrings(values = []) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(value => typeof value === 'string' && value.trim() !== '').map(value => value.trim()))];
}

export function createTeam({ id = createId('team'), name, description = '', workspaceRoot, captainSessionId = null, clock } = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    name: requireText(name, 'team.name'),
    description: String(description),
    workspaceRoot: requireText(workspaceRoot, 'team.workspaceRoot'),
    captainSessionId,
    status: TEAM_STATUS.ACTIVE,
    bots: [],
    tasks: [],
    approvals: [],
    artifacts: [],
    createdAt: isoNow(clock),
    updatedAt: isoNow(clock)
  };
}

export function createBot({ id = createId('bot'), name, role = '', provider = null, model = null, capabilities = [], toolPolicy = {}, clock } = {}) {
  return {
    id,
    name: requireText(name, 'bot.name'),
    role: String(role),
    provider,
    model,
    capabilities: uniqueStrings(capabilities),
    toolPolicy: toolPolicy && typeof toolPolicy === 'object' ? toolPolicy : {},
    status: BOT_STATUS.IDLE,
    joinedAt: isoNow(clock),
    updatedAt: isoNow(clock)
  };
}

export function createTask({ id = createId('task'), subject, description = '', dependencies = [], requiredCapabilities = [], priority = 0, acceptanceCriteria = [], maxRetries = 2, clock } = {}) {
  const deps = uniqueStrings(dependencies);
  return {
    id,
    subject: requireText(subject, 'task.subject'),
    description: String(description),
    dependencies: deps,
    requiredCapabilities: uniqueStrings(requiredCapabilities),
    priority: Number.isFinite(priority) ? priority : 0,
    acceptanceCriteria: uniqueStrings(acceptanceCriteria),
    status: deps.length === 0 ? TASK_STATUS.READY : TASK_STATUS.PENDING,
    ownerBotId: null,
    attempt: 0,
    attemptId: null,
    handoffId: null,
    maxRetries: Math.max(0, Number.isInteger(maxRetries) ? maxRetries : 2),
    retryCount: 0,
    output: null,
    artifactIds: [],
    blockedReason: null,
    createdAt: isoNow(clock),
    updatedAt: isoNow(clock),
    assignedAt: null,
    startedAt: null,
    completedAt: null
  };
}

export function transitionTask(task, nextStatus, clock) {
  const allowed = TASK_TRANSITIONS[task.status];
  if (!allowed || !allowed.has(nextStatus)) {
    throw new Error(`invalid task transition: ${task.status} -> ${nextStatus}`);
  }
  task.status = nextStatus;
  task.updatedAt = isoNow(clock);
  return task;
}

export function taskDependenciesCompleted(team, task) {
  const byId = new Map(team.tasks.map(item => [item.id, item]));
  return task.dependencies.every(dependencyId => byId.get(dependencyId)?.status === TASK_STATUS.COMPLETED);
}

export function botCanRunTask(bot, task) {
  const available = new Set(bot.capabilities || []);
  return (task.requiredCapabilities || []).every(capability => available.has(capability));
}

export function assertMember(team, botId) {
  const bot = team.bots.find(item => item.id === botId);
  if (!bot || bot.status === BOT_STATUS.REMOVED) throw new Error(`active bot not found: ${botId}`);
  return bot;
}

export function assertTask(team, taskId) {
  const task = team.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`task not found: ${taskId}`);
  return task;
}

