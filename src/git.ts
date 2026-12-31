import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Repo {
  repo: string | null;
  branch: string | null;
}

/** The repository is named by its folder: a linked worktree shows its own name. */
export async function repoOf(cwd: string): Promise<Repo> {
  const git = async (...args: string[]) => {
    try {
      return (await run('git', ['-C', cwd, ...args], { timeout: 2000 })).stdout.trim() || null;
    } catch {
      return null;
    }
  };
  if (!cwd) return { repo: null, branch: null };
  const [top, branch] = await Promise.all([
    git('rev-parse', '--show-toplevel'),
    git('branch', '--show-current'),
  ]);
  return { repo: top && basename(top), branch };
}
