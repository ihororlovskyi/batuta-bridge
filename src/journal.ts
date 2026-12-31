import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Agent, BridgeError } from './types.ts';

const LIMIT = 500;
/** Trimming below the limit keeps rewrites rare: between them parallel sends only append. */
const KEEP = 400;

async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) {
    throw new BridgeError(`refusing ${path}: not a folder of the current user`);
  }
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700);
  return path;
}

/** Names from before the rename keep working; an existing journal stays where it is. */
function stateDir(): string {
  const { BATUTA_BRIDGE_HOME, SESSION_BRIDGE_HOME } = process.env;
  const [now, old] = ['batuta-bridge', 'session-bridge'].map((name) =>
    join(homedir(), '.local/state', name),
  ) as [string, string];
  return (
    BATUTA_BRIDGE_HOME ?? SESSION_BRIDGE_HOME ?? (!existsSync(now) && existsSync(old) ? old : now)
  );
}

/** Off unless BATUTA_BRIDGE_JOURNAL=1. Holds metadata only, never the prompt or an answer. */
export async function journal(agent: Agent, id: string, length: number, result: string) {
  const { BATUTA_BRIDGE_JOURNAL, SESSION_BRIDGE_JOURNAL } = process.env;
  if ((BATUTA_BRIDGE_JOURNAL ?? SESSION_BRIDGE_JOURNAL) !== '1') return;
  const path = join(await privateDir(stateDir()), 'journal.jsonl');
  const line = JSON.stringify({ time: new Date().toISOString(), agent, id, length, result });
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_WRONLY } = constants;
  const file = await open(path, O_APPEND | O_CREAT | O_NOFOLLOW | O_WRONLY, 0o600);
  try {
    // The mode above applies only to a new file.
    await file.chmod(0o600);
    await file.appendFile(`${line}\n`);
  } finally {
    await file.close();
  }
  const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
  if (lines.length <= LIMIT) return;
  const temporary = `${path}.${randomUUID()}`;
  const text = `${lines.slice(-KEEP).join('\n')}\n`;
  await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}
