import { execFile } from 'node:child_process';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isAbsent, ownSocket } from './socket.ts';
import { isSessionId } from './text.ts';
import {
  type Adapter,
  BridgeError,
  checkSendable,
  type Pending,
  type SendResult,
  type Session,
  type State,
} from './types.ts';

const run = promisify(execFile);
const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const READ_LIMIT = 16 * 1024 * 1024;
const CONFIRM_MS = 5000;

// `status` belongs to interactive sessions, `state` to background ones.
const STATES: Record<string, State> = {
  busy: 'working',
  waiting: 'waiting',
  idle: 'idle',
  working: 'working',
  blocked: 'waiting',
  done: 'finished',
  failed: 'finished',
  stopped: 'finished',
};

interface Row {
  id?: string;
  kind?: string;
  name?: string;
  waitingFor?: string;
  sessionId?: string;
  cwd?: string;
  pid?: number;
  status?: string;
  state?: string;
}

async function rows(): Promise<Row[]> {
  try {
    const { stdout } = await run('claude', ['agents', '--json'], {
      timeout: 10_000,
      maxBuffer: READ_LIMIT,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) throw new Error('not a list');
    return parsed;
  } catch (error) {
    if (isAbsent(error)) return [];
    // The original message quotes the output, which holds session names.
    throw new BridgeError('claude agents --json failed or gave an unexpected answer');
  }
}

const toSession = (row: Row & { sessionId: string }): Session => ({
  agent: 'claude',
  id: row.sessionId,
  cwd: String(row.cwd ?? ''),
  state: STATES[row.status ?? row.state ?? ''] ?? 'unknown',
  processes: 1,
});

/** The state that needs the most care wins when one session runs in several processes. */
const CARE: State[] = ['waiting', 'unknown', 'working', 'idle', 'finished'];

const list = async (): Promise<Session[]> => merge(await rows());

function merge(all: Row[]): Session[] {
  const sessions = new Map<string, Session>();
  for (const row of all) {
    if (!row?.sessionId || !isSessionId(row.sessionId)) continue;
    const next = toSession({ ...row, sessionId: row.sessionId });
    const same = sessions.get(next.id);
    if (same) {
      next.processes = same.processes + 1;
      if (CARE.indexOf(same.state) < CARE.indexOf(next.state)) next.state = same.state;
    }
    sessions.set(next.id, next);
  }
  return [...sessions.values()];
}

async function transcript(id: string): Promise<string | undefined> {
  const root = join(configDir(), 'projects');
  const found: { path: string; mtime: number }[] = [];
  await Promise.all(
    (await readdir(root).catch(() => [])).map(async (project) => {
      const path = join(root, project, `${id}.jsonl`);
      const info = await stat(path).catch(() => undefined);
      if (info) found.push({ path, mtime: info.mtimeMs });
    }),
  );
  return found.sort((a, b) => b.mtime - a.mtime)[0]?.path;
}

/** Complete JSON lines from the byte `from` on; a line still being written is left out. */
async function entries(path: string, from: number): Promise<Record<string, unknown>[]> {
  const handle = await open(path);
  try {
    const { size } = await handle.stat();
    const start = Math.max(from, size - READ_LIMIT);
    const buffer = Buffer.alloc(Math.max(0, size - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const parsed: Record<string, unknown>[] = [];
    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
      try {
        const entry: unknown = JSON.parse(line);
        if (entry && typeof entry === 'object') parsed.push(entry as Record<string, unknown>);
      } catch {
        // The first line may be cut by READ_LIMIT, the last one may be unfinished.
      }
    }
    return parsed;
  } finally {
    await handle.close();
  }
}

async function find(id: string): Promise<Session | undefined> {
  const live = (await list()).find((session) => session.id === id);
  if (live) return live;
  const path = await transcript(id);
  if (!path) return undefined;
  const cwd = (await entries(path, 0)).findLast((entry) => typeof entry.cwd === 'string')?.cwd;
  return { agent: 'claude', id, cwd: String(cwd ?? ''), state: 'finished', processes: 0 };
}

async function read(id: string): Promise<string | undefined> {
  const path = await transcript(id);
  if (!path) return undefined;
  for (const entry of (await entries(path, 0)).reverse()) {
    if (entry.type !== 'assistant' || entry.isSidechain) continue;
    const content = (entry.message as { content?: { type: string; text?: string }[] })?.content;
    if (!Array.isArray(content)) continue;
    const text = content.flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []));
    if (text.join('').trim()) return text.join('\n');
  }
  return undefined;
}

interface Block {
  type: string;
  id?: string;
  tool_use_id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

/** Calls of the last assistant message that have no result yet. */
async function openCalls(id: string): Promise<Pending['calls']> {
  const path = await transcript(id);
  if (!path) return [];
  let last: unknown;
  const open = new Map<string, Pending['calls'][number]>();
  for (const entry of await entries(path, 0)) {
    if (entry.isSidechain) continue;
    const message = entry.message as { id?: string; content?: Block[] } | undefined;
    if (entry.type === 'assistant' && message?.id !== last) {
      last = message?.id;
      open.clear();
    }
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block.type === 'tool_use' && block.id) {
        open.set(block.id, { tool: block.name ?? 'unknown tool', input: block.input ?? {} });
      } else if (block.type === 'tool_result' && block.tool_use_id) {
        open.delete(block.tool_use_id);
      }
    }
  }
  return [...open.values()];
}

/** The place to answer. Never `claude --resume`: it would start a second process of the session. */
async function placeOf(row: Row): Promise<string> {
  if (row.kind === 'background' && row.id) return `run: claude attach ${row.id}`;
  const tty = await run('ps', ['-o', 'tty=', '-p', String(row.pid)]).catch(() => undefined);
  const terminal = tty?.stdout.trim();
  const name = row.name ? `"${row.name}", ` : '';
  return `its own terminal: ${name}${terminal && terminal !== '??' ? `${terminal}, ` : ''}process ${row.pid}`;
}

async function pending(id: string): Promise<Pending | undefined> {
  const own = (await rows()).filter((row) => row?.sessionId === id);
  const waiting = own.filter((row) => STATES[row.status ?? row.state ?? ''] === 'waiting');
  if (waiting.length === 0) return undefined;
  const reasons = new Set(waiting.map((row) => row.waitingFor ?? 'a decision'));
  return {
    reason: [...reasons].join(', '),
    // Without the details the session still waits, and the user must see that.
    calls: await openCalls(id).catch(() => []),
    places: await Promise.all(waiting.map(placeOf)),
    shared: own.length > 1,
  };
}

async function inbox(id: string): Promise<string> {
  const own = (await rows()).filter((candidate) => candidate.sessionId === id);
  const [session] = merge(own);
  const pid = own[0]?.pid;
  if (!session || !pid) throw new BridgeError('the session has no live process');
  checkSendable(session);
  const file = join(configDir(), 'sessions', `${pid}.json`);
  const info = await readFile(file, 'utf8')
    .then(JSON.parse, () => undefined)
    .catch(() => undefined);
  if (info?.sessionId !== id || !info.messagingSocketPath) {
    throw new BridgeError('the session has no inbox socket');
  }
  return ownSocket(info.messagingSocketPath);
}

/**
 * The line format is not in the docs of Claude Code: it prints the format in its --debug log. The
 * socket answers nothing, not even to a wrong line, so the transcript is the only confirmation.
 */
async function send(id: string, text: string): Promise<SendResult> {
  const before = await transcript(id);
  const offset = before ? (await stat(before)).size : 0;
  const path = await inbox(id);
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  await new Promise<void>((resolve, reject) => {
    const socket = connect(path);
    socket.setTimeout(CONFIRM_MS, () => socket.destroy(new Error('inbox socket timed out')));
    socket.once('error', reject);
    socket.on('connect', () => {
      socket.off('error', reject);
      // From here on the prompt may have arrived, so an error must not look like a failed send.
      socket.on('error', () => resolve());
      socket.end(`${line}\n`, () => {
        // Claude Code may keep its side open; that must not hold this process.
        socket.unref();
        resolve();
      });
    });
  });
  for (const deadline = Date.now() + CONFIRM_MS; Date.now() < deadline; await sleep(100)) {
    const now = before ?? (await transcript(id));
    if (!now) continue;
    // The prompt is out, so a read error only means that it stays unconfirmed.
    const accepted = (await entries(now, offset).catch(() => [])).some(
      (entry) =>
        entry.type === 'queue-operation' && entry.operation === 'enqueue' && entry.content === text,
    );
    if (accepted) return 'queued';
  }
  return 'unconfirmed';
}

export const claude: Adapter = { list, find, read, pending, send };
