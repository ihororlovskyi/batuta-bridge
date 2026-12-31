import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { summary, table, useColor } from '../src/table.ts';

const ROWS = [
  ['ID', 'AGENT', 'STATE', 'REPO'],
  ...['working', 'waiting', 'idle', 'finished', 'unknown'].map((state) => ['1', 'a', state, state]),
];
const TRUECOLOR = { COLORTERM: 'truecolor', TERM: 'xterm-256color' };

test('only working and waiting are colored, and only in the state column', () => {
  const [header, working, waiting, ...rest] = table(ROWS, true, TRUECOLOR);
  assert.equal(header, 'ID  AGENT  STATE     REPO');
  assert.equal(working, '1   a      \u001b[32mworking\u001b[0m   working');
  assert.equal(waiting, '1   a      \u001b[38;2;255;158;122mwaiting\u001b[0m   waiting');
  assert.ok(rest.every((line) => !line.includes('\u001b')));
});

test('colors do not change the alignment', () => {
  assert.deepEqual(table(ROWS, true, TRUECOLOR).map(stripVTControlCharacters), table(ROWS, false));
});

test('waiting falls back to the colors the terminal has', () => {
  assert.match(table(ROWS, true, { TERM: 'xterm-256color' })[2] ?? '', /\[38;5;216mwaiting/);
  assert.match(table(ROWS, true, { TERM: 'xterm' })[2] ?? '', /\[91mwaiting/);
});

test('color needs a terminal and no NO_COLOR', () => {
  assert.equal(useColor(true, {}), true);
  assert.equal(useColor(undefined, {}), false);
  assert.equal(useColor(true, { NO_COLOR: '1' }), false);
  assert.equal(useColor(true, { TERM: 'dumb' }), false);
});

test('the summary adds finished and unknown only when they occur', () => {
  assert.equal(summary([]), 'Total: 0 | Working: 0 | Waiting: 0 | Idle: 0');
  assert.equal(
    summary(['idle', 'finished', 'idle', 'unknown']),
    'Total: 4 | Working: 0 | Waiting: 0 | Idle: 2 | Finished: 1 | Unknown: 1',
  );
});
