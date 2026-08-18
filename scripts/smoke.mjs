import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotMeshRuntime, MESSAGE_KIND } from '../src/index.mjs';

const workspace = await mkdtemp(join(tmpdir(), 'botmesh-smoke-'));
try {
  const runtime = new BotMeshRuntime({ workspaceRoot: workspace });
  const team = await runtime.createTeam({ name: 'smoke-team', description: 'local smoke test' });
  const researcher = await runtime.addBot(team.id, { name: 'researcher', role: 'research', capabilities: ['research'] });
  const reviewer = await runtime.addBot(team.id, { name: 'reviewer', role: 'review', capabilities: ['review'] });
  const task = await runtime.createTask(team.id, {
    subject: 'produce a research note',
    requiredCapabilities: ['research'],
    acceptanceCriteria: ['contains a conclusion']
  });
  await runtime.claimNextTask(team.id, researcher.id);
  await runtime.startTask(team.id, task.id, researcher.id);
  await runtime.sendMessage(team.id, {
    fromBotId: researcher.id,
    toBotId: reviewer.id,
    kind: MESSAGE_KIND.REPORT,
    taskId: task.id,
    payload: { summary: 'smoke result' },
    idempotencyKey: 'smoke-report-1'
  });
  const messages = await runtime.claimMailbox(team.id, reviewer.id);
  await runtime.acknowledgeMessage(team.id, reviewer.id, messages[0].id);
  await runtime.reportTask(team.id, task.id, researcher.id, { output: 'smoke result' });
  await runtime.reviewTask(team.id, task.id, reviewer.id, { accepted: true });
  const finalTeam = await runtime.getTeam(team.id);
  if (finalTeam.tasks[0].status !== 'completed') throw new Error('smoke task did not complete');
  console.log(`BotMesh smoke test passed: ${team.id}`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}

