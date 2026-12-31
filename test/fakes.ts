import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { type WebSocket, WebSocketServer } from 'ws';

const CLI = join(import.meta.dirname, '../src/cli.ts');

export const CLAUDE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
export const OTHER_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
export const CODEX_ID = 'cccccccc-0000-7000-8000-000000000001';

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** An isolated world: a fake claude binary, inbox socket and Codex daemon in a temporary folder. */
export async function world(t: TestContext) {
  // /tmp keeps the socket paths under the macOS limit of 104 bytes.
  const root = await mkdtemp('/tmp/sb-');
  const cleanup: (() => unknown)[] = [];
  t.after(async () => {
    for (const step of cleanup) await step();
    await rm(root, { recursive: true, force: true });
  });
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const project = join(root, 'claude/projects/demo');
  const transcript = join(project, `${CLAUDE_ID}.jsonl`);
  for (const dir of [bin, project, join(root, 'claude/sessions'), join(root, 'codex')]) {
    await mkdir(dir, { recursive: true });
  }
  const agents = join(root, 'agents.json');
  // A prepared agents.json.next takes over after the first call.
  const script = `#!/bin/sh\ncat '${agents}'\n[ ! -f '${agents}.next' ] || mv '${agents}.next' '${agents}'\n`;
  await writeFile(join(bin, 'claude'), script, { mode: 0o755 });
  await writeFile(transcript, '');

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    BATUTA_BRIDGE_HOME: state,
  };

  const claudeRows = (...rows: object[]) => writeFile(agents, JSON.stringify(rows));
  const claudeRow = (status: string, extra = {}) => ({
    sessionId: CLAUDE_ID,
    cwd: root,
    pid: 4242,
    kind: 'interactive',
    status,
    ...extra,
  });
  const claudeRowsLater = (...rows: object[]) => writeFile(`${agents}.next`, JSON.stringify(rows));
  await claudeRows();

  /** Accepts prompts like Claude Code: silently, with an enqueue entry in the transcript. */
  const inbox = async ({ accept = true, mode = 0o600 } = {}) => {
    const lines: string[] = [];
    const path = join(root, 'inbox.sock');
    const server = createServer((socket) => {
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk;
      });
      socket.on('end', async () => {
        for (const line of data.split('\n').filter(Boolean)) {
          lines.push(line);
          const { content } = JSON.parse(line).message;
          const entry = { type: 'queue-operation', operation: 'enqueue', content };
          if (accept) await writeFile(transcript, `${JSON.stringify(entry)}\n`, { flag: 'a' });
        }
      });
    });
    await new Promise<void>((done) => server.listen(path, done));
    await chmod(path, mode);
    cleanup.push(() => server.close());
    const info = { sessionId: CLAUDE_ID, messagingSocketPath: path };
    await writeFile(join(root, 'claude/sessions/4242.json'), JSON.stringify(info));
    return lines;
  };

  const codex = async (
    status: object,
    options: {
      later?: object;
      parent?: string;
      extraThread?: string;
      fail?: string;
      silent?: string;
    } = {},
  ) => {
    const dir = join(root, 'codex/app-server-control');
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'app-server-control.sock');
    const thread = { id: CODEX_ID, cwd: root, parentThreadId: options.parent ?? null, status };
    const queue: { id: string; clientUserMessageId?: string | null; input: { text: string }[] }[] =
      [];
    const calls: string[] = [];
    const replies: unknown[] = [];
    const answer = (method: string, params: Record<string, never>): unknown => {
      switch (method) {
        case 'initialize':
          return {};
        case 'thread/loaded/list':
          return { data: [CODEX_ID, ...(options.extraThread ? [options.extraThread] : [])] };
        case 'thread/read': {
          if (params.threadId !== CODEX_ID) return undefined;
          const now = { ...thread };
          if (options.later) thread.status = options.later;
          return { thread: now };
        }
        case 'thread/turns/list':
          return { data: [{ items: [{ type: 'agentMessage', text: 'codex \u001b[31manswer' }] }] };
        case 'thread/queue/list':
          return { data: queue };
        case 'thread/queue/add':
          queue.push({ id: `q${queue.length}`, ...params } as never);
          return {};
        case 'thread/queue/delete': {
          const at = queue.findIndex((item) => item.id === params.queuedSubmissionId);
          queue.splice(at, 1);
          return { deleted: true };
        }
      }
    };
    const http = createHttp();
    const server = new WebSocketServer({ server: http });
    server.on('connection', (socket: WebSocket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (!message.method) {
          replies.push(message);
          return;
        }
        calls.push(message.method);
        if (message.method === 'initialized') {
          // A pending approval is offered to every client; its id collides with ours on purpose.
          const method = 'item/commandExecution/requestApproval';
          socket.send(JSON.stringify({ id: 2, method, params: {} }));
          return;
        }
        if (message.method === options.silent) return;
        const { threadId } = message.params;
        const broken =
          message.method === options.fail || (threadId && threadId === options.extraThread);
        const result = broken ? undefined : answer(message.method, message.params);
        const error = { code: -32600, message: broken ? 'sk-test-SECRET' : 'thread not found' };
        socket.send(JSON.stringify({ id: message.id, ...(result ? { result } : { error }) }));
      });
    });
    await new Promise<void>((done) => http.listen(path, done));
    await chmod(path, 0o600);
    cleanup.push(() => {
      for (const client of server.clients) client.terminate();
      http.close();
    });
    return { queue, calls, replies };
  };

  const cli = (args: string[], input = '', extra = {}): Promise<Result> =>
    new Promise((done) => {
      const child = execFile(
        process.execPath,
        [CLI, ...args],
        { env: { ...env, ...extra } },
        (error, stdout, stderr) => done({ code: Number(error?.code ?? 0), stdout, stderr }),
      );
      child.stdin?.end(input);
    });

  /** Runs the CLI in a real terminal, with the line ends of a terminal turned back into \n. */
  const tty = async (args: string[], extra = {}): Promise<string> => {
    const script = join(root, 'tty.exp');
    await writeFile(script, 'set timeout 20\nspawn -noecho {*}$argv\nexpect eof\n');
    const terminal = { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...extra };
    return new Promise((done, failed) => {
      execFile(
        'expect',
        ['-f', script, process.execPath, CLI, ...args],
        { env: terminal },
        (error, stdout) => (error ? failed(error) : done(stdout.replaceAll('\r\n', '\n'))),
      );
    });
  };

  const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);
  const journal = () => readFile(join(state, 'journal.jsonl'), 'utf8');
  return {
    ...{ root, state, transcript, agents },
    ...{ cli, claudeRow, claudeRows, claudeRowsLater, codex, inbox, tty, journal, mode },
  };
}
