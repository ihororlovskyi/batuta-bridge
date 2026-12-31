import { claude } from './claude.ts';
import { cancel as cancelCodex, codex } from './codex.ts';
import { journal } from './journal.ts';
import { hasControl, isSessionId } from './text.ts';
import {
  type Adapter,
  type Agent,
  BridgeError,
  checkSendable,
  type Pending,
  type SendResult,
  type Session,
} from './types.ts';

const adapters: Record<Agent, Adapter> = { claude, codex };
const PROMPT_LIMIT = 32 * 1024;
const PREFIX_MIN = 4;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Live sessions of both agents. */
export async function overview(): Promise<{ sessions: Session[]; problems: string[] }> {
  const sessions: Session[] = [];
  const problems: string[] = [];
  await Promise.all(
    Object.values(adapters).map(async (adapter) => {
      try {
        sessions.push(...(await adapter.list()));
      } catch (error) {
        problems.push(reason(error));
      }
    }),
  );
  sessions.sort((a, b) => a.cwd.localeCompare(b.cwd) || a.id.localeCompare(b.id));
  return { sessions, problems };
}

/** Finds exactly one session by its full id or by an unambiguous prefix. */
export async function resolve(ref: string): Promise<Session> {
  if (isSessionId(ref)) {
    const found = await Promise.allSettled(Object.values(adapters).map((a) => a.find(ref)));
    const sessions = found.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
    if (sessions.length === 1 && sessions[0]) return sessions[0];
    const failed = found.find((r) => r.status === 'rejected');
    throw new BridgeError(failed ? reason(failed.reason) : `no session ${ref}`);
  }
  if (ref.length < PREFIX_MIN || !/^[0-9a-f-]+$/.test(ref)) {
    throw new BridgeError(`give a session id or at least ${PREFIX_MIN} first characters of it`);
  }
  const { sessions, problems } = await overview();
  const matches = sessions.filter((session) => session.id.startsWith(ref));
  // With one agent unreadable, a prefix that looks unique may not be.
  if (problems.length > 0) {
    throw new BridgeError(
      `use the full id: some sessions are not visible (${problems.join('; ')})`,
    );
  }
  if (matches.length > 1) throw new BridgeError(`${ref} matches ${matches.length} sessions`);
  if (!matches[0]) throw new BridgeError(`no session ${ref}`);
  return matches[0];
}

export function checkPrompt(text: string): void {
  if (!text.trim()) throw new BridgeError('the prompt is empty');
  if (Buffer.byteLength(text) > PROMPT_LIMIT) {
    throw new BridgeError(`the prompt is longer than ${PROMPT_LIMIT} bytes`);
  }
  if (hasControl(text)) throw new BridgeError('the prompt has control characters');
}

export async function send(ref: string, text: string): Promise<SendResult> {
  checkPrompt(text);
  const session = await resolve(ref);
  const log = (result: string) => journal(session.agent, session.id, text.length, result);
  let result: SendResult;
  try {
    checkSendable(session);
    result = await adapters[session.agent].send(session.id, text);
  } catch (error) {
    await log('failed').catch(() => {});
    throw error;
  }
  // The prompt is out: a journal failure must not look like a failed send and invite a repeat.
  await log(result).catch(() => process.stderr.write('batuta-bridge: the journal failed\n'));
  return result;
}

export async function read(ref: string): Promise<string> {
  const session = await resolve(ref);
  const text = await adapters[session.agent].read(session.id);
  if (!text) throw new BridgeError('the session has no answer yet');
  return text;
}

/** Waiting sessions with their open question, or only the one that `ref` names. */
export async function pending(
  ref?: string,
): Promise<{ found: { session: Session; question: Pending }[]; problems: string[] }> {
  const all = ref ? { sessions: [await resolve(ref)], problems: [] } : await overview();
  const found: { session: Session; question: Pending }[] = [];
  const problems = [...all.problems];
  for (const session of all.sessions.filter((one) => one.state === 'waiting')) {
    try {
      const question = await adapters[session.agent].pending(session.id);
      // Undefined: the user has answered in the meantime.
      if (question) found.push({ session, question });
    } catch (error) {
      problems.push(`${session.id}: ${reason(error)}`);
    }
  }
  return { found, problems };
}

export async function cancel(ref: string): Promise<number> {
  const session = await resolve(ref);
  if (session.agent !== 'codex') throw new BridgeError('only Codex prompts can be cancelled');
  return cancelCodex(session.id);
}
