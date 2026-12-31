export type Agent = 'claude' | 'codex';
export type State = 'working' | 'waiting' | 'idle' | 'finished' | 'unknown';

export interface Session {
  agent: Agent;
  id: string;
  cwd: string;
  state: State;
  /**
   * More than one when Claude Code runs the same session in several processes: each has its own inbox,
   * so a prompt has no one target. Codex terminals share one thread in the daemon and count as one.
   */
  processes: number;
}

/** queued: the agent accepted the prompt; unconfirmed: sent, but no trace of acceptance. */
export type SendResult = 'queued' | 'unconfirmed';

/** What a waiting session asks its user, as far as the agent tells it without being answered. */
export interface Pending {
  reason: string;
  /** Tool calls without a result. The open question is about one of them. */
  calls: { tool: string; input: Record<string, unknown> }[];
  /** The last words of the agent, when it does not show the call itself. */
  message?: string;
  /** Where the user answers. More than one when several processes of the session wait. */
  places: string[];
  /** Several processes write to one transcript, so an open call may belong to another of them. */
  shared: boolean;
}

export interface Adapter {
  /** Live sessions. An agent that is not installed or not running has none. */
  list(): Promise<Session[]>;
  /** One session by full id, also one that has ended; undefined when the agent does not know it. */
  find(id: string): Promise<Session | undefined>;
  /** Text of the last assistant message. */
  read(id: string): Promise<string | undefined>;
  /** Undefined when the session does not wait for a decision. Only looks, never answers. */
  pending(id: string): Promise<Pending | undefined>;
  send(id: string, text: string): Promise<SendResult>;
}

/** States in which a prompt may be sent. Checked by the bridge and again right before sending. */
export function checkSendable({ state, processes }: Session): void {
  // A prompt queued behind an open approval would run as soon as the user rejects it.
  if (state !== 'idle' && state !== 'working') {
    throw new BridgeError(`the session is ${state}; nothing was sent`);
  }
  if (processes > 1) {
    throw new BridgeError(`the session is open in ${processes} terminals; nothing was sent`);
  }
}

/** An expected failure. The message is shown as is, so it never quotes data from an agent. */
export class BridgeError extends Error {}
