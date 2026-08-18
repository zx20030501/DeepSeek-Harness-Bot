import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

function safeSegment(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`${field} contains an unsafe path segment`);
  }
  return value;
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true });
  return directory;
}

export async function atomicWriteText(filePath, text) {
  await ensureDirectory(dirname(filePath));
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, text, 'utf8');
  await rename(temporaryPath, filePath);
}

export async function atomicWriteJson(filePath, value) {
  await atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

export async function readJsonLines(filePath) {
  if (!(await exists(filePath))) return [];
  const text = await readFile(filePath, 'utf8');
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

export async function writeJsonLines(filePath, values) {
  const content = values.length === 0 ? '' : `${values.map(value => JSON.stringify(value)).join('\n')}\n`;
  await atomicWriteText(filePath, content);
}

export async function appendJsonLine(filePath, value) {
  await ensureDirectory(dirname(filePath));
  await appendFile(filePath, `${JSON.stringify(value)}\n`, 'utf8');
}

export class KeyedLock {
  #tails = new Map();

  async run(key, operation) {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolveRelease => {
      release = resolveRelease;
    });
    const tail = previous.then(() => current);
    this.#tails.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

export class LocalFileStore {
  constructor(rootDir) {
    this.rootDir = resolve(rootDir);
  }

  teamDir(teamId) {
    return join(this.rootDir, 'teams', safeSegment(teamId, 'teamId'));
  }

  teamFile(teamId) {
    return join(this.teamDir(teamId), 'team.json');
  }

  mailboxDir(teamId) {
    return join(this.teamDir(teamId), 'mailbox');
  }

  mailboxFile(teamId, botId) {
    return join(this.mailboxDir(teamId), `${safeSegment(botId, 'botId')}.jsonl`);
  }

  eventsFile(teamId) {
    return join(this.teamDir(teamId), 'events', 'events.jsonl');
  }

  async ensureTeamLayout(teamId) {
    await Promise.all([
      ensureDirectory(this.teamDir(teamId)),
      ensureDirectory(this.mailboxDir(teamId)),
      ensureDirectory(join(this.teamDir(teamId), 'events')),
      ensureDirectory(join(this.teamDir(teamId), 'artifacts'))
    ]);
  }

  async loadTeam(teamId) {
    const filePath = this.teamFile(teamId);
    if (!(await exists(filePath))) return null;
    return readJson(filePath);
  }

  async saveTeam(team) {
    await this.ensureTeamLayout(team.id);
    await atomicWriteJson(this.teamFile(team.id), team);
  }

  async appendAudit(teamId, event) {
    await appendJsonLine(this.eventsFile(teamId), event);
  }

  async readAudit(teamId) {
    return readJsonLines(this.eventsFile(teamId));
  }

  async appendMailboxMessage(teamId, botId, message) {
    await appendJsonLine(this.mailboxFile(teamId, botId), message);
  }

  async readMailbox(teamId, botId) {
    return readJsonLines(this.mailboxFile(teamId, botId));
  }

  async replaceMailbox(teamId, botId, messages) {
    await writeJsonLines(this.mailboxFile(teamId, botId), messages);
  }
}
