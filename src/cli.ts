#!/usr/bin/env node
import { parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { cancel, overview, pending, read, resolve, send } from './bridge.ts';
import { repoOf } from './git.ts';
import { summary, table, useColor } from './table.ts';
import { printable, redact, visible } from './text.ts';
import type { Pending, Session } from './types.ts';

const USAGE = `Batuta Bridge: read and prompt Claude Code and Codex sessions

Usage: batuta-bridge <command>

  ls [--json]           list Claude Code and Codex sessions
  status <id> [--json]  show one session
  read <id>             print the last answer of a session
  pending [<id>]        show what waiting sessions ask and where to answer; answers nothing
  send <id>             send the prompt from stdin to this one session
  cancel <id>           remove prompts sent from here that Codex has not started
  --version             print the version

<id> is a session id or its first characters. Exit codes: 0 done, 1 refused or failed,
2 wrong usage, 3 sent but not confirmed. BATUTA_BRIDGE_JOURNAL=1 keeps a journal without texts.
The old names sb and session-bridge still work.
`;
const READ_LIMIT = 64 * 1024;
const VALUE_LIMIT = 4000;

class UsageError extends Error {}

const out = (text: string) => process.stdout.write(`${text}\n`);

function describe(sessions: Session[]) {
  return Promise.all(
    sessions.map(async (session) => {
      const { repo, branch } = await repoOf(session.cwd);
      return {
        ...session,
        cwd: printable(session.cwd),
        repo: repo && printable(repo),
        branch: branch && printable(branch),
      };
    }),
  );
}

/** Codex ids start with a timestamp, so eight characters are not always enough. */
function shortIds(ids: string[]): Map<string, string> {
  const unique = (id: string, length: number) =>
    ids.filter((other) => other.startsWith(id.slice(0, length))).length === 1;
  return new Map(
    ids.map((id) => {
      let length = 8;
      while (length < id.length && !unique(id, length)) length += 1;
      return [id, id.slice(0, length)];
    }),
  );
}

async function ls(json: boolean): Promise<void> {
  const { sessions, problems } = await overview();
  const rows = await describe(sessions);
  for (const problem of problems) process.stderr.write(`batuta-bridge: ${printable(problem)}\n`);
  if (json) {
    out(JSON.stringify(rows, null, 2));
  } else {
    const short = shortIds(rows.map((row) => row.id));
    const cells = [
      ['ID', 'AGENT', 'STATE', 'REPO', 'BRANCH'],
      ...rows.map((row) => [
        short.get(row.id) ?? row.id,
        row.agent,
        row.state,
        row.repo ?? row.cwd,
        row.branch ?? '-',
      ]),
    ].map((line) => line.map((cell) => cell.replace(/[\t\n]/g, ' ')));
    for (const line of table(cells, useColor(process.stdout.isTTY))) out(line);
    // For a person only: a script that reads the table gets sessions and nothing else.
    if (process.stdout.isTTY) out(`\n${summary(rows.map((row) => row.state))}`);
  }
  if (problems.length > 0) process.exitCode = 1;
}

async function status(ref: string, json: boolean): Promise<void> {
  const [row] = await describe([await resolve(ref)]);
  if (json) out(JSON.stringify(row, null, 2));
  else
    for (const [key, value] of Object.entries(row ?? {}))
      out(`${key}: ${printable(String(value ?? '-'))}`);
}

async function print(ref: string): Promise<void> {
  const text = await read(ref);
  if (text.length > READ_LIMIT) process.stderr.write('batuta-bridge: only the end is shown\n');
  out(printable(text.slice(-READ_LIMIT)));
}

/** Text for one line: a line break in it could pass for a line of ours, such as where to answer. */
const oneLine = (text: string) => redact(visible(text).replace(/[\n\t]/g, ' '));

/**
 * One input of a call. The start and the end stay visible: a command must not hide its tail. The bar
 * marks every further line, so that text in a value cannot pass for another input or a line of ours.
 */
function value(input: unknown): string {
  const text = redact(visible(typeof input === 'string' ? input : JSON.stringify(input)));
  const half = VALUE_LIMIT / 2;
  const cut = text.length - VALUE_LIMIT;
  const shown =
    cut > 0 ? `${text.slice(0, half)}\n[${cut} characters left out]\n${text.slice(-half)}` : text;
  return shown.replaceAll('\n', '\n      | ');
}

function describeQuestion({ reason, calls, message, places, shared }: Pending): string[] {
  return [
    `  waits for: ${oneLine(reason)}`,
    ...(calls.length === 1 ? ['  open call:'] : []),
    ...(calls.length > 1 ? ['  open calls, the question is about one of them:'] : []),
    ...calls.flatMap(({ tool, input }) => [
      `    ${oneLine(tool)}`,
      ...Object.entries(input).map(([key, item]) => `      ${oneLine(key)}: ${value(item)}`),
    ]),
    ...(message ? [`  last message: ${value(message)}`] : []),
    ...(calls.length === 0 ? ['  the exact request is visible only in the session'] : []),
    ...(shared
      ? ['  the session is open in several processes: the open call may belong to another one']
      : []),
    ...places.map((place) => `  answer in ${oneLine(place)}`),
  ];
}

async function showPending(ref?: string): Promise<void> {
  const { found, problems } = await pending(ref);
  for (const problem of problems) process.stderr.write(`batuta-bridge: ${printable(problem)}\n`);
  const rows = await describe(found.map(({ session }) => session));
  for (const [i, { question }] of found.entries()) {
    const row = rows[i];
    out(`${row?.agent} ${row?.id}`);
    out(`  ${oneLine(`${row?.repo ?? row?.cwd} (${row?.branch ?? '-'})`)}`);
    for (const line of describeQuestion(question)) out(line);
  }
  if (found.length === 0) out('no session waits for a decision');
  if (problems.length > 0) process.exitCode = 1;
}

async function sendStdin(ref: string): Promise<void> {
  if (process.stdin.isTTY) throw new UsageError('send reads the prompt from stdin');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').replaceAll('\r\n', '\n');
  const result = await send(ref, text.trimEnd());
  out(result);
  if (result === 'unconfirmed') process.exitCode = 3;
}

async function cancelQueued(ref: string): Promise<void> {
  out(`cancelled: ${await cancel(ref)}`);
}

async function main(): Promise<void> {
  let parsed: {
    values: { json?: boolean; help?: boolean; version?: boolean };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, ref, ...rest] = positionals;
  if (values.version) {
    out(manifest.version);
    return;
  }
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return;
  }
  const json = values.json ?? false;
  if (rest.length > 0 || (json && command !== 'ls' && command !== 'status')) {
    throw new UsageError(`wrong arguments for ${command}`);
  }
  if (command === 'ls' && ref === undefined) return ls(json);
  if (command === 'pending') return showPending(ref);
  const commands = { read: print, send: sendStdin, cancel: cancelQueued };
  if (ref && command === 'status') return status(ref, json);
  if (ref && Object.hasOwn(commands, command)) {
    return commands[command as keyof typeof commands](ref);
  }
  throw new UsageError(`wrong command: ${positionals.join(' ')}`);
}

main().catch((error: unknown) => {
  const usage = error instanceof UsageError;
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`batuta-bridge: ${printable(message)}\n${usage ? `\n${USAGE}` : ''}`);
  process.exitCode = usage ? 2 : 1;
});
