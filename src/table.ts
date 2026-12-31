import type { State } from './types.ts';

const STATE_COLUMN = 2;

type Env = Record<string, string | undefined>;

export const useColor = (tty: boolean | undefined, env: Env = process.env): boolean =>
  Boolean(tty) && !env.NO_COLOR && env.TERM !== 'dumb';

/** Coral #FF9E7A, or the nearest color of a terminal that has fewer. */
function coral(env: Env): string {
  if (/^(truecolor|24bit)$/.test(env.COLORTERM ?? '')) return '38;2;255;158;122';
  return env.TERM?.includes('256color') ? '38;5;216' : '91';
}

/** Only the states that need a look stand out; the others keep the color of the terminal. */
function stateColor(state: string, env: Env): string | undefined {
  if (state === 'working') return '32';
  if (state === 'waiting') return coral(env);
}

/** Aligned lines, the first row being the header. Only the text of the state gets a color. */
export function table(rows: string[][], color: boolean, env: Env = process.env): string[] {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0)));
  return rows.map((row, line) =>
    row
      .map((cell, i) => {
        const padding = i === row.length - 1 ? '' : ' '.repeat((widths[i] ?? 0) - cell.length);
        const code = color && line > 0 && i === STATE_COLUMN && stateColor(cell, env);
        return `${code ? `\u001b[${code}m${cell}\u001b[0m` : cell}${padding}`;
      })
      .join('  '),
  );
}

/** One line of counts. A state that is rare shows up only when a session is in it. */
export function summary(states: State[]): string {
  const count = (state: State) => states.filter((other) => other === state).length;
  const rare = (['finished', 'unknown'] as const).filter((state) => count(state) > 0);
  const parts = (['working', 'waiting', 'idle', ...rare] as const).map(
    (state) => `${state.charAt(0).toUpperCase()}${state.slice(1)}: ${count(state)}`,
  );
  return [`Total: ${states.length}`, ...parts].join(' | ');
}
