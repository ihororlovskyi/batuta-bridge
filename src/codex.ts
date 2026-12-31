import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import manifest from '../package.json' with { type: 'json' };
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

const TIMEOUT_MS = 10_000;
/**
 * Marks queue items as ours, so that cancel never touches a prompt from anyone else. It keeps
 * the old name of the tool, so that this version and the internal session-bridge can cancel each
 * other's prompts.
 */
const MARK = 'session-bridge:';
/** Codex shows a queued prompt as the user's own, so the text itself names the sender. */
export const HEADER = 'Від Batuta Bridge:';

const socketPath = () =>
  join(
    process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    'app-server-control/app-server-control.sock',
  );

interface Thread {
  id: string;
  cwd: string;
  parentThreadId?: string | null;
  status: { type: string; activeFlags?: string[] };
}

interface Reply {
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { message?: string };
}

/** The server's own words stay out of the message: they may quote a prompt. */
class RpcError extends BridgeError {
  readonly missing: boolean;
  constructor(method: string, detail = '') {
    super(`codex: ${method} failed`);
    this.missing = /not found|no rollout|not loaded/i.test(detail);
  }
}

type Call = <T>(method: string, params: object) => Promise<T>;

function connection(path: string): Promise<{ call: Call; close: () => void }> {
  return new Promise((ready, failed) => {
    const socket = new WebSocket(`ws+unix:${path}:/`, { handshakeTimeout: TIMEOUT_MS });
    const pending = new Map<
      number,
      { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    let last = 0;
    const call: Call = <T>(method: string, params: object) =>
      new Promise<T>((resolve, reject) => {
        const id = ++last;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new BridgeError(`codex: ${method} timed out`));
        }, TIMEOUT_MS);
        pending.set(id, {
          method,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value as T);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    const fail = (error: Error) => {
      failed(error);
      socket.terminate();
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new BridgeError('codex: connection closed')));
    socket.on('message', (data) => {
      let message: Reply;
      try {
        message = JSON.parse(String(data));
      } catch {
        fail(new BridgeError('codex: unexpected answer'));
        return;
      }
      // Server requests, approvals among them, carry a method. Any reply, even an error, would
      // decide the approval for the user, so they are dropped.
      if (message.method !== undefined || typeof message.id !== 'number') return;
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter?.reject(new RpcError(waiter.method, message.error.message));
      else waiter?.resolve(message.result);
    });
    socket.on('open', () => {
      call('initialize', {
        clientInfo: { name: manifest.name, title: null, version: manifest.version },
        // The queue methods are experimental.
        capabilities: { experimentalApi: true, requestAttestation: false },
      }).then(() => {
        socket.send(JSON.stringify({ method: 'initialized' }));
        ready({ call, close: () => socket.terminate() });
      }, fail);
    });
  });
}

/** Runs against the shared daemon; undefined when it is not running. It is never started here. */
async function withDaemon<T>(work: (call: Call) => Promise<T>): Promise<T | undefined> {
  let open: Awaited<ReturnType<typeof connection>>;
  try {
    open = await connection(await ownSocket(socketPath()));
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
  try {
    return await work(open.call);
  } finally {
    open.close();
  }
}

function state(status: Thread['status'] | undefined): State {
  if (status?.type === 'idle') return 'idle';
  if (status?.type === 'notLoaded') return 'finished';
  if (status?.type !== 'active' || !Array.isArray(status.activeFlags)) return 'unknown';
  if (status.activeFlags.length === 0) return 'working';
  const known = ['waitingOnApproval', 'waitingOnUserInput'];
  return status.activeFlags.every((flag) => known.includes(flag)) ? 'waiting' : 'unknown';
}

const toSession = (thread: Thread): Session => ({
  agent: 'codex',
  id: thread.id,
  cwd: thread.cwd,
  state: state(thread.status),
  processes: 1,
});

/**
 * thread/read does not subscribe, unlike thread/resume, so the session does not notice it. Undefined
 * for a thread the daemon does not know, one that has just unloaded, and a subagent. Any other
 * failure is an error: a list that silently lacks a session would make a short id look unique.
 */
async function readThread(call: Call, threadId: string): Promise<Thread | undefined> {
  try {
    const params = { threadId, includeTurns: false };
    const { thread } = await call<{ thread: Thread }>('thread/read', params);
    return thread.parentThreadId || !isSessionId(thread.id) ? undefined : thread;
  } catch (error) {
    if (error instanceof RpcError && error.missing) return undefined;
    throw error;
  }
}

async function list(): Promise<Session[]> {
  const threads = await withDaemon(async (call) => {
    const { data } = await call<{ data: string[] }>('thread/loaded/list', {});
    return Promise.all(data.map((id) => readThread(call, id)));
  });
  return (threads ?? []).flatMap((thread) => (thread ? [toSession(thread)] : []));
}

async function find(id: string): Promise<Session | undefined> {
  const thread = await withDaemon((call) => readThread(call, id));
  return thread && toSession(thread);
}

async function read(id: string): Promise<string | undefined> {
  return withDaemon(async (call) => {
    const { data } = await call<{ data: { items: { type: string; text?: string }[] }[] }>(
      'thread/turns/list',
      { threadId: id, limit: 5, sortDirection: 'desc' },
    );
    for (const turn of data) {
      const message = turn.items.findLast((item) => item.type === 'agentMessage' && item.text);
      if (message) return message.text;
    }
    return undefined;
  });
}

const REASONS: Record<string, string> = {
  waitingOnApproval: 'approval',
  waitingOnUserInput: 'an answer to a question',
};

/**
 * The daemon gives the exact request only to a client that subscribes and could answer it. This one
 * must not, so it shows the last message; the user sees the request itself in the terminal.
 */
async function pending(id: string): Promise<Pending | undefined> {
  return withDaemon(async (call) => {
    const thread = await readThread(call, id);
    if (!thread || state(thread.status) !== 'waiting') return undefined;
    // Without the message the session still waits, and the user must see that.
    const { data } = await call<{ data: { items: { type: string; text?: string }[] }[] }>(
      'thread/turns/list',
      { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'full' },
    ).catch(() => ({ data: [] }));
    const message = data[0]?.items.findLast((item) => item.type === 'agentMessage' && item.text);
    return {
      reason: (thread.status.activeFlags ?? []).map((flag) => REASONS[flag] ?? flag).join(', '),
      calls: [],
      message: message?.text,
      places: [`its own terminal, or run: codex resume ${id}`],
      shared: false,
    };
  });
}

async function send(id: string, text: string): Promise<SendResult> {
  const result = await withDaemon(async (call) => {
    // The daemon has no "add if idle", so the state is read again on the same connection.
    const thread = await readThread(call, id);
    if (!thread) throw new BridgeError('the session is gone; nothing was sent');
    checkSendable(toSession(thread));
    const prompt = {
      threadId: id,
      clientUserMessageId: `${MARK}${randomUUID()}`,
      input: [{ type: 'text', text: `${HEADER}\n${text}`, text_elements: [] }],
    };
    return call('thread/queue/add', prompt).then(
      () => 'queued' as const,
      (error: unknown) => {
        if (error instanceof RpcError) throw error;
        // No answer: the daemon may have taken the prompt, so this is not a plain failure.
        return 'unconfirmed' as const;
      },
    );
  });
  if (!result) throw new BridgeError('the Codex daemon is not running');
  return result;
}

/** Removes prompts of this tool that the session has not started yet; returns how many. */
export async function cancel(id: string): Promise<number> {
  const removed = await withDaemon(async (call) => {
    const { data } = await call<{ data: { id: string; clientUserMessageId?: string | null }[] }>(
      'thread/queue/list',
      { threadId: id },
    );
    let count = 0;
    for (const item of data) {
      if (!item.clientUserMessageId?.startsWith(MARK)) continue;
      const params = { threadId: id, queuedSubmissionId: item.id };
      if ((await call<{ deleted: boolean }>('thread/queue/delete', params)).deleted) count += 1;
    }
    return count;
  });
  if (removed === undefined) throw new BridgeError('the Codex daemon is not running');
  return removed;
}

export const codex: Adapter = { list, find, read, pending, send };
