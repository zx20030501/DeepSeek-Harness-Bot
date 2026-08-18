import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
  BotMeshRuntime,
  MESSAGE_KIND,
  TASK_STATUS,
  DELIVERY_STATE,
  APPROVAL_STATUS
} from '../src/index.mjs';

async function withWorkspace(callback) {
  const workspace = await mkdtemp(join(tmpdir(), 'botmesh-test-'));
  try {
    return await callback(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test('runs a dependency DAG and delivers a report through the local mailbox', async () => {
  await withWorkspace(async workspace => {
    const runtime = new BotMeshRuntime({ workspaceRoot: workspace });
    const team = await runtime.createTeam({ name: 'dag-team' });
    const researcher = await runtime.addBot(team.id, {
      name: 'researcher',
      role: 'research',
      capabilities: ['research']
    });
    const reviewer = await runtime.addBot(team.id, {
      name: 'reviewer',
      role: 'review',
      capabilities: ['review']
    });
    const researchTask = await runtime.createTask(team.id, {
      subject: 'collect evidence',
      requiredCapabilities: ['research']
    });
    const reviewTask = await runtime.createTask(team.id, {
      subject: 'review evidence',
      dependencies: [researchTask.id],
      requiredCapabilities: ['review']
    });

    assert.equal(researchTask.status, TASK_STATUS.READY);
    assert.equal(reviewTask.status, TASK_STATUS.PENDING);
    const claimed = await runtime.claimNextTask(team.id, researcher.id);
    assert.equal(claimed.id, researchTask.id);
    assert.match(claimed.attemptId, /^attempt_/);
    await runtime.startTask(team.id, researchTask.id, researcher.id);

    const queued = await runtime.sendMessage(team.id, {
      fromBotId: researcher.id,
      toBotId: reviewer.id,
      kind: MESSAGE_KIND.REPORT,
      taskId: researchTask.id,
      payload: { conclusion: 'evidence collected' },
      idempotencyKey: 'research-report-1'
    });
    const duplicate = await runtime.sendMessage(team.id, {
      fromBotId: researcher.id,
      toBotId: reviewer.id,
      kind: MESSAGE_KIND.REPORT,
      taskId: researchTask.id,
      payload: { conclusion: 'different duplicate payload' },
      idempotencyKey: 'research-report-1'
    });
    assert.equal(duplicate.id, queued.id);

    const claimedMessages = await runtime.claimMailbox(team.id, reviewer.id);
    assert.equal(claimedMessages.length, 1);
    assert.equal(claimedMessages[0].deliveryState, DELIVERY_STATE.CLAIMED);
    await runtime.acknowledgeMessage(team.id, reviewer.id, claimedMessages[0].id);
    assert.equal((await runtime.getMailbox(team.id, reviewer.id))[0].deliveryState, DELIVERY_STATE.ACKNOWLEDGED);

    await runtime.reportTask(team.id, researchTask.id, researcher.id, { output: 'evidence collected' });
    await runtime.reviewTask(team.id, researchTask.id, reviewer.id, { accepted: true });
    assert.equal((await runtime.getTeam(team.id)).tasks[0].status, TASK_STATUS.COMPLETED);

    await runtime.refreshReadyTasks(team.id);
    const next = await runtime.claimNextTask(team.id, reviewer.id);
    assert.equal(next.id, reviewTask.id);
    await runtime.startTask(team.id, reviewTask.id, reviewer.id);
    await runtime.reportTask(team.id, reviewTask.id, reviewer.id, { output: 'review passed' });
    await runtime.reviewTask(team.id, reviewTask.id, researcher.id, { accepted: true });

    const final = await runtime.getTeam(team.id);
    assert.deepEqual(final.tasks.map(task => task.status), [TASK_STATUS.COMPLETED, TASK_STATUS.COMPLETED]);
  });
});

test('invalidates a late result after handoff', async () => {
  await withWorkspace(async workspace => {
    const runtime = new BotMeshRuntime({ workspaceRoot: workspace });
    const team = await runtime.createTeam({ name: 'handoff-team' });
    const first = await runtime.addBot(team.id, { name: 'first', capabilities: ['implement'] });
    const second = await runtime.addBot(team.id, { name: 'second', capabilities: ['implement'] });
    const task = await runtime.createTask(team.id, { subject: 'implement feature', requiredCapabilities: ['implement'] });

    await runtime.claimNextTask(team.id, first.id);
    await runtime.startTask(team.id, task.id, first.id);
    const originalAttemptId = (await runtime.getTeam(team.id)).tasks[0].attemptId;
    const handedOff = await runtime.handoffTask(team.id, task.id, first.id, second.id, 'specialist needed');
    assert.equal(handedOff.status, TASK_STATUS.READY);
    assert.equal(handedOff.ownerBotId, null);
    assert.equal(handedOff.attemptId, null);
    assert.notEqual(handedOff.handoffId, null);

    await assert.rejects(
      runtime.reportTask(team.id, task.id, first.id, { output: 'late result' }),
      /does not own task/
    );

    await runtime.claimNextTask(team.id, second.id);
    await runtime.startTask(team.id, task.id, second.id);
    const current = (await runtime.getTeam(team.id)).tasks[0];
    assert.notEqual(current.attemptId, originalAttemptId);
    await runtime.reportTask(team.id, task.id, second.id, { output: 'new result' });
    await runtime.reviewTask(team.id, task.id, first.id, { accepted: true });
    assert.equal((await runtime.getTeam(team.id)).tasks[0].status, TASK_STATUS.COMPLETED);
  });
});

test('keeps artifacts local and persists approvals and audit across restart', async () => {
  await withWorkspace(async workspace => {
    const runtime = new BotMeshRuntime({ workspaceRoot: workspace });
    const team = await runtime.createTeam({ name: 'local-data-team' });
    const bot = await runtime.addBot(team.id, { name: 'operator', capabilities: ['operate'] });
    const task = await runtime.createTask(team.id, { subject: 'prepare local artifact', requiredCapabilities: ['operate'] });
    const artifactPath = join(workspace, 'result.txt');
    await writeFile(artifactPath, 'local-only-result\n', 'utf8');
    const artifact = await runtime.registerArtifact(team.id, task.id, bot.id, artifactPath);
    assert.equal(artifact.localPath, artifactPath);
    assert.equal(artifact.bytes, 18);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
    assert.equal(await readFile(artifact.localPath, 'utf8'), 'local-only-result\n');

    const approval = await runtime.requestApproval(team.id, {
      taskId: task.id,
      actionType: 'external_publish',
      parametersDigest: 'sha256:example',
      requestedBy: bot.id
    });
    assert.equal(approval.status, APPROVAL_STATUS.PENDING);
    await runtime.decideApproval(team.id, approval.id, 'captain', { approved: true, decision: 'approved for test' });

    const restarted = new BotMeshRuntime({ workspaceRoot: workspace });
    const restored = await restarted.getTeam(team.id);
    assert.equal(restored.artifacts[0].localPath, artifactPath);
    assert.equal(restored.approvals[0].status, APPROVAL_STATUS.APPROVED);
    const events = await restarted.getAudit(team.id);
    assert.ok(events.some(event => event.eventType === 'artifact.registered'));
    assert.ok(events.some(event => event.eventType === 'approval.decided'));
  });
});

test('moves a failed task back to ready only within its retry budget', async () => {
  await withWorkspace(async workspace => {
    const runtime = new BotMeshRuntime({ workspaceRoot: workspace });
    const team = await runtime.createTeam({ name: 'retry-team' });
    const bot = await runtime.addBot(team.id, { name: 'worker', capabilities: ['work'] });
    const task = await runtime.createTask(team.id, { subject: 'retryable work', requiredCapabilities: ['work'], maxRetries: 1 });
    await runtime.claimNextTask(team.id, bot.id);
    await runtime.startTask(team.id, task.id, bot.id);
    const retried = await runtime.failTask(team.id, task.id, bot.id, 'transient failure');
    assert.equal(retried.status, TASK_STATUS.READY);
    await runtime.claimNextTask(team.id, bot.id);
    await runtime.startTask(team.id, task.id, bot.id);
    const blocked = await runtime.failTask(team.id, task.id, bot.id, 'second failure');
    assert.equal(blocked.status, TASK_STATUS.BLOCKED);
  });
});

