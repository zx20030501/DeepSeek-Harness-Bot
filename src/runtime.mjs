import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import {
  APPROVAL_STATUS,
  assertMember,
  assertTask,
  botCanRunTask,
  BOT_STATUS,
  createBot,
  createId,
  createTask,
  createTeam,
  DELIVERY_STATE,
  MESSAGE_KIND,
  isoNow,
  TASK_STATUS,
  taskDependenciesCompleted,
  TEAM_STATUS,
  transitionTask
} from './domain.mjs';
import { KeyedLock, LocalFileStore } from './store.mjs';

const MIME_BY_EXTENSION = Object.freeze({
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.zip': 'application/zip'
});

function mimeTypeFor(filePath) {
  return MIME_BY_EXTENSION[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function isWithin(parent, child) {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === '' || (!relativePath.startsWith('..') && !relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !relativePath.includes('\0'));
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolvePromise);
  });
  return hash.digest('hex');
}

function auditEvent(teamId, eventType, actor, payload, clock) {
  return {
    id: createId('evt'),
    teamId,
    eventType,
    actor: actor ?? 'system',
    payload,
    createdAt: isoNow(clock)
  };
}

function requireTaskOwner(task, botId) {
  if (task.ownerBotId !== botId) throw new Error(`bot ${botId} does not own task ${task.id}`);
}

export class BotMeshRuntime {
  constructor({ workspaceRoot, clock = () => new Date(), adapter = null } = {}) {
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
      throw new Error('workspaceRoot is required');
    }
    this.workspaceRoot = resolve(workspaceRoot);
    this.clock = clock;
    this.adapter = adapter;
    this.store = new LocalFileStore(this.workspaceRoot);
    this.lock = new KeyedLock();
  }

  now() {
    return isoNow(this.clock);
  }

  async #load(teamId) {
    const team = await this.store.loadTeam(teamId);
    if (!team) throw new Error(`team not found: ${teamId}`);
    return team;
  }

  async #audit(teamId, eventType, actor, payload) {
    await this.store.appendAudit(teamId, auditEvent(teamId, eventType, actor, payload, this.clock));
  }

  async #mutate(teamId, operation) {
    return this.lock.run(teamId, async () => {
      const team = await this.#load(teamId);
      if (team.status === TEAM_STATUS.ARCHIVED) throw new Error(`team is archived: ${teamId}`);
      const result = await operation(team);
      team.updatedAt = this.now();
      await this.store.saveTeam(team);
      return result;
    });
  }

  async createTeam({ name, description = '', captainSessionId = null } = {}) {
    const team = createTeam({
      name,
      description,
      captainSessionId,
      workspaceRoot: this.workspaceRoot,
      clock: this.clock
    });
    await this.store.saveTeam(team);
    await this.#audit(team.id, 'team.created', captainSessionId, { name: team.name });
    return team;
  }

  async getTeam(teamId) {
    return this.#load(teamId);
  }

  async addBot(teamId, options = {}) {
    return this.#mutate(teamId, async team => {
      const normalizedName = String(options.name ?? '').trim().toLowerCase();
      if (!normalizedName) throw new Error('bot.name must be a non-empty string');
      if (team.bots.some(bot => bot.name.toLowerCase() === normalizedName && bot.status !== BOT_STATUS.REMOVED)) {
        throw new Error(`bot name already exists: ${options.name}`);
      }
      const bot = createBot({ ...options, clock: this.clock });
      team.bots.push(bot);
      await this.#audit(team.id, 'bot.created', bot.id, { role: bot.role, capabilities: bot.capabilities });
      return bot;
    });
  }

  async removeBot(teamId, botId, actor = 'system') {
    return this.#mutate(teamId, async team => {
      const bot = assertMember(team, botId);
      bot.status = BOT_STATUS.REMOVED;
      bot.updatedAt = this.now();
      for (const task of team.tasks) {
        if (task.ownerBotId === botId && ![TASK_STATUS.COMPLETED, TASK_STATUS.CANCELLED].includes(task.status)) {
          task.ownerBotId = null;
          task.blockedReason = `owner removed: ${botId}`;
          if (task.status !== TASK_STATUS.BLOCKED) {
            if (task.status === TASK_STATUS.ASSIGNED || task.status === TASK_STATUS.RUNNING || task.status === TASK_STATUS.REVIEW) {
              transitionTask(task, TASK_STATUS.FAILED, this.clock);
            }
            if (task.status === TASK_STATUS.FAILED) transitionTask(task, TASK_STATUS.BLOCKED, this.clock);
          }
        }
      }
      await this.#audit(team.id, 'bot.removed', actor, { botId });
      return bot;
    });
  }

  async createTask(teamId, options = {}) {
    return this.#mutate(teamId, async team => {
      const dependencies = [...new Set(options.dependencies ?? [])];
      if (dependencies.includes(options.id)) throw new Error('task cannot depend on itself');
      for (const dependencyId of dependencies) assertTask(team, dependencyId);
      const task = createTask({ ...options, dependencies, clock: this.clock });
      team.tasks.push(task);
      await this.#audit(team.id, 'task.created', 'captain', {
        taskId: task.id,
        dependencies: task.dependencies,
        requiredCapabilities: task.requiredCapabilities
      });
      return task;
    });
  }

  async refreshReadyTasks(teamId, actor = 'scheduler') {
    return this.#mutate(teamId, async team => {
      const changed = [];
      for (const task of team.tasks) {
        if (task.status === TASK_STATUS.PENDING && taskDependenciesCompleted(team, task)) {
          transitionTask(task, TASK_STATUS.READY, this.clock);
          changed.push(task.id);
        }
      }
      if (changed.length > 0) await this.#audit(team.id, 'scheduler.tasks_ready', actor, { taskIds: changed });
      return changed;
    });
  }

  async claimNextTask(teamId, botId) {
    return this.#mutate(teamId, async team => {
      const bot = assertMember(team, botId);
      if (bot.status === BOT_STATUS.WORKING) throw new Error(`bot is already working: ${botId}`);
      const candidates = team.tasks
        .filter(task => task.status === TASK_STATUS.READY && task.ownerBotId === null && taskDependenciesCompleted(team, task) && botCanRunTask(bot, task))
        .sort((left, right) => right.priority - left.priority || left.createdAt.localeCompare(right.createdAt));
      const task = candidates[0];
      if (!task) return null;
      transitionTask(task, TASK_STATUS.ASSIGNED, this.clock);
      task.ownerBotId = botId;
      task.attempt += 1;
      task.attemptId = createId('attempt');
      task.assignedAt = this.now();
      bot.status = BOT_STATUS.WORKING;
      bot.updatedAt = this.now();
      await this.#audit(team.id, 'task.claimed', botId, {
        taskId: task.id,
        attemptId: task.attemptId,
        attempt: task.attempt
      });
      return task;
    });
  }

  async startTask(teamId, taskId, botId) {
    const result = await this.#mutate(teamId, async team => {
      const task = assertTask(team, taskId);
      assertMember(team, botId);
      requireTaskOwner(task, botId);
      if (task.status !== TASK_STATUS.ASSIGNED) throw new Error(`task is not assigned: ${taskId}`);
      transitionTask(task, TASK_STATUS.RUNNING, this.clock);
      task.startedAt = this.now();
      await this.#audit(team.id, 'task.started', botId, { taskId, attemptId: task.attemptId });
      return { task, bot: team.bots.find(item => item.id === botId) };
    });
    if (this.adapter?.startTask) {
      try {
        await this.adapter.startTask(result);
      } catch (error) {
        await this.failTask(teamId, taskId, botId, `adapter start failed: ${error.message}`);
        throw error;
      }
    }
    return result.task;
  }

  async reportTask(teamId, taskId, botId, { output = null, artifactIds = [] } = {}) {
    return this.#mutate(teamId, async team => {
      const task = assertTask(team, taskId);
      assertMember(team, botId);
      requireTaskOwner(task, botId);
      if (task.status !== TASK_STATUS.RUNNING) throw new Error(`task is not running: ${taskId}`);
      transitionTask(task, TASK_STATUS.REVIEW, this.clock);
      task.output = output;
      task.artifactIds = [...new Set(artifactIds)];
      await this.#audit(team.id, 'task.reported', botId, {
        taskId,
        attemptId: task.attemptId,
        artifactIds: task.artifactIds
      });
      return task;
    });
  }

  async reviewTask(teamId, taskId, reviewerId, { accepted, reason = '' } = {}) {
    return this.#mutate(teamId, async team => {
      const task = assertTask(team, taskId);
      assertMember(team, reviewerId);
      if (task.status !== TASK_STATUS.REVIEW) throw new Error(`task is not awaiting review: ${taskId}`);
      if (accepted) {
        transitionTask(task, TASK_STATUS.COMPLETED, this.clock);
        task.completedAt = this.now();
        task.blockedReason = null;
        const owner = team.bots.find(bot => bot.id === task.ownerBotId);
        if (owner) {
          owner.status = BOT_STATUS.IDLE;
          owner.updatedAt = this.now();
        }
        await this.#audit(team.id, 'task.completed', reviewerId, { taskId, attemptId: task.attemptId });
      } else {
        transitionTask(task, TASK_STATUS.FAILED, this.clock);
        task.retryCount += 1;
        task.blockedReason = reason || 'review rejected';
        const owner = team.bots.find(bot => bot.id === task.ownerBotId);
        if (owner) owner.status = BOT_STATUS.IDLE;
        task.ownerBotId = null;
        if (task.retryCount <= task.maxRetries) transitionTask(task, TASK_STATUS.READY, this.clock);
        else transitionTask(task, TASK_STATUS.BLOCKED, this.clock);
        await this.#audit(team.id, 'task.review_rejected', reviewerId, {
          taskId,
          retryCount: task.retryCount,
          reason: task.blockedReason
        });
      }
      return task;
    });
  }

  async failTask(teamId, taskId, botId, reason) {
    return this.#mutate(teamId, async team => {
      const task = assertTask(team, taskId);
      assertMember(team, botId);
      requireTaskOwner(task, botId);
      if (![TASK_STATUS.ASSIGNED, TASK_STATUS.RUNNING, TASK_STATUS.REVIEW].includes(task.status)) {
        throw new Error(`task cannot fail from status ${task.status}`);
      }
      transitionTask(task, TASK_STATUS.FAILED, this.clock);
      task.retryCount += 1;
      task.blockedReason = reason || 'task failed';
      const owner = team.bots.find(bot => bot.id === botId);
      if (owner) {
        owner.status = BOT_STATUS.IDLE;
        owner.updatedAt = this.now();
      }
      task.ownerBotId = null;
      if (task.retryCount <= task.maxRetries) transitionTask(task, TASK_STATUS.READY, this.clock);
      else transitionTask(task, TASK_STATUS.BLOCKED, this.clock);
      await this.#audit(team.id, 'task.failed', botId, {
        taskId,
        retryCount: task.retryCount,
        reason: task.blockedReason
      });
      return task;
    });
  }

  async handoffTask(teamId, taskId, fromBotId, toBotId, reason = '') {
    return this.#mutate(teamId, async team => {
      const task = assertTask(team, taskId);
      assertMember(team, fromBotId);
      assertMember(team, toBotId);
      requireTaskOwner(task, fromBotId);
      if (![TASK_STATUS.ASSIGNED, TASK_STATUS.RUNNING, TASK_STATUS.REVIEW].includes(task.status)) {
        throw new Error(`task cannot be handed off from status ${task.status}`);
      }
      const previousAttemptId = task.attemptId;
      transitionTask(task, TASK_STATUS.FAILED, this.clock);
      transitionTask(task, TASK_STATUS.READY, this.clock);
      task.ownerBotId = null;
      task.attemptId = null;
      task.handoffId = createId('handoff');
      task.blockedReason = null;
      const fromBot = team.bots.find(bot => bot.id === fromBotId);
      if (fromBot) fromBot.status = BOT_STATUS.IDLE;
      await this.#audit(team.id, 'task.handoff', fromBotId, {
        taskId,
        toBotId,
        handoffId: task.handoffId,
        invalidatedAttemptId: previousAttemptId,
        reason
      });
      return task;
    });
  }

  async sendMessage(teamId, { fromBotId, toBotId, kind, taskId = null, payload = {}, idempotencyKey = null } = {}) {
    return this.lock.run(teamId, async () => {
      const team = await this.#load(teamId);
      assertMember(team, fromBotId);
      assertMember(team, toBotId);
      if (!Object.values(MESSAGE_KIND).includes(kind)) throw new Error(`unsupported message kind: ${kind}`);
      if (taskId) assertTask(team, taskId);
      const existing = await this.store.readMailbox(teamId, toBotId);
      if (idempotencyKey) {
        const duplicate = existing.find(message => message.idempotencyKey === idempotencyKey);
        if (duplicate) return duplicate;
      }
      const message = {
        id: createId('msg'),
        teamId,
        taskId,
        fromBotId,
        toBotId,
        kind,
        payload,
        idempotencyKey,
        deliveryState: DELIVERY_STATE.QUEUED,
        createdAt: this.now(),
        deliveryClaimedAt: null,
        deliveredAt: null,
        readAt: null
      };
      await this.store.appendMailboxMessage(teamId, toBotId, message);
      await this.#audit(teamId, 'message.queued', fromBotId, { messageId: message.id, taskId, toBotId, kind });
      return message;
    });
  }

  async claimMailbox(teamId, botId, limit = 50) {
    return this.lock.run(teamId, async () => {
      const team = await this.#load(teamId);
      assertMember(team, botId);
      const messages = await this.store.readMailbox(teamId, botId);
      const claimed = [];
      for (const message of messages) {
        if (claimed.length >= limit) break;
        if (message.deliveryState === DELIVERY_STATE.QUEUED) {
          message.deliveryState = DELIVERY_STATE.CLAIMED;
          message.deliveryClaimedAt = this.now();
          message.deliveredAt = this.now();
          claimed.push(message);
        }
      }
      if (claimed.length > 0) {
        await this.store.replaceMailbox(teamId, botId, messages);
        await this.#audit(teamId, 'mailbox.claimed', botId, { messageIds: claimed.map(message => message.id) });
      }
      return claimed;
    });
  }

  async acknowledgeMessage(teamId, botId, messageId) {
    return this.lock.run(teamId, async () => {
      await this.#load(teamId);
      assertMember(await this.#load(teamId), botId);
      const messages = await this.store.readMailbox(teamId, botId);
      const message = messages.find(item => item.id === messageId);
      if (!message) throw new Error(`mailbox message not found: ${messageId}`);
      if (![DELIVERY_STATE.CLAIMED, DELIVERY_STATE.ACKNOWLEDGED].includes(message.deliveryState)) {
        throw new Error(`message is not claimed: ${messageId}`);
      }
      message.deliveryState = DELIVERY_STATE.ACKNOWLEDGED;
      message.readAt = this.now();
      await this.store.replaceMailbox(teamId, botId, messages);
      await this.#audit(teamId, 'mailbox.acknowledged', botId, { messageId });
      return message;
    });
  }

  async requestApproval(teamId, { taskId, actionType, parametersDigest, requestedBy, expiresAt = null } = {}) {
    return this.#mutate(teamId, async team => {
      assertTask(team, taskId);
      if (!actionType) throw new Error('approval.actionType is required');
      const approval = {
        id: createId('approval'),
        taskId,
        actionType,
        parametersDigest: parametersDigest || null,
        requestedBy: requestedBy || 'system',
        status: APPROVAL_STATUS.PENDING,
        decidedBy: null,
        decision: null,
        expiresAt,
        requestedAt: this.now(),
        decidedAt: null
      };
      team.approvals.push(approval);
      await this.#audit(team.id, 'approval.requested', approval.requestedBy, {
        approvalId: approval.id,
        taskId,
        actionType
      });
      return approval;
    });
  }

  async decideApproval(teamId, approvalId, actorId, { approved, decision = '' } = {}) {
    return this.#mutate(teamId, async team => {
      const approval = team.approvals.find(item => item.id === approvalId);
      if (!approval) throw new Error(`approval not found: ${approvalId}`);
      if (approval.status !== APPROVAL_STATUS.PENDING) throw new Error(`approval is not pending: ${approvalId}`);
      approval.status = approved ? APPROVAL_STATUS.APPROVED : APPROVAL_STATUS.REJECTED;
      approval.decidedBy = actorId;
      approval.decision = decision || (approved ? 'approved' : 'rejected');
      approval.decidedAt = this.now();
      await this.#audit(team.id, 'approval.decided', actorId, {
        approvalId,
        status: approval.status,
        taskId: approval.taskId
      });
      return approval;
    });
  }

  async registerArtifact(teamId, taskId, botId, filePath, { visibility = 'team' } = {}) {
    return this.#mutate(teamId, async team => {
      assertTask(team, taskId);
      assertMember(team, botId);
      const absolutePath = resolve(filePath);
      if (!isWithin(team.workspaceRoot, absolutePath)) {
        throw new Error('artifact path must stay inside the local workspace');
      }
      const fileStats = await stat(absolutePath);
      if (!fileStats.isFile()) throw new Error('artifact path must point to a regular file');
      const artifact = {
        id: createId('artifact'),
        taskId,
        ownerBotId: botId,
        localPath: absolutePath,
        mediaType: mimeTypeFor(absolutePath),
        bytes: fileStats.size,
        sha256: await sha256File(absolutePath),
        visibility,
        retention: 'workspace-controlled',
        createdAt: this.now()
      };
      team.artifacts.push(artifact);
      await this.#audit(team.id, 'artifact.registered', botId, {
        artifactId: artifact.id,
        taskId,
        bytes: artifact.bytes,
        sha256: artifact.sha256
      });
      return artifact;
    });
  }

  async pauseTeam(teamId, actor = 'captain') {
    return this.#mutate(teamId, async team => {
      team.status = TEAM_STATUS.PAUSED;
      await this.#audit(team.id, 'team.paused', actor, {});
      return team;
    });
  }

  async resumeTeam(teamId, actor = 'captain') {
    return this.lock.run(teamId, async () => {
      const team = await this.#load(teamId);
      if (team.status !== TEAM_STATUS.PAUSED) throw new Error(`team is not paused: ${teamId}`);
      team.status = TEAM_STATUS.ACTIVE;
      team.updatedAt = this.now();
      await this.store.saveTeam(team);
      await this.#audit(team.id, 'team.resumed', actor, {});
      return team;
    });
  }

  async getMailbox(teamId, botId) {
    const team = await this.#load(teamId);
    assertMember(team, botId);
    return this.store.readMailbox(teamId, botId);
  }

  async getAudit(teamId) {
    await this.#load(teamId);
    return this.store.readAudit(teamId);
  }

  async getSnapshot(teamId) {
    const team = await this.#load(teamId);
    const mailbox = {};
    for (const bot of team.bots) mailbox[bot.id] = (await this.store.readMailbox(teamId, bot.id)).filter(message => message.deliveryState !== DELIVERY_STATE.ACKNOWLEDGED).length;
    return { team, mailbox }; 
  }
}

