import { realpath, stat } from 'node:fs/promises';
import { BridgeError } from './types.ts';

/** Resolves links and refuses a socket that another user owns or can open. */
export async function ownSocket(path: string): Promise<string> {
  const real = await realpath(path);
  const info = await stat(real);
  if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new BridgeError(`refusing ${path}: not a socket private to the current user`);
  }
  return real;
}

export const isAbsent = (error: unknown): boolean =>
  ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException)?.code ?? '');
