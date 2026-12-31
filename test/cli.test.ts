import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLAUDE_ID, CODEX_ID, OTHER_ID, world } from './fakes.ts';

const IDLE = { type: 'idle' };
const active = (...activeFlags: string[]) => ({ type: 'active', activeFlags });

test('ls shows both agents with repository, branch and state', async (t) => {
  const w = await world(t);
  execFileSync('git', ['init', '-q', '-b', 'topic', w.root]);
  await w.claudeRows(w.claudeRow('busy'));
  await w.codex(IDLE);
  const { code, stdout } = await w.cli(['ls', '--json']);
  assert.equal(code, 0);
  const rows = JSON.parse(stdout);
  assert.deepEqual(
    rows.map((r: Record<string, string>) => [r.agent, r.id, r.state, r.branch]),
    [
      ['claude', CLAUDE_ID, 'working', 'topic'],
      ['codex', CODEX_ID, 'idle', 'topic'],
    ],
  );
  assert.ok(w.root.endsWith(rows[0].repo));
});

test('claude states', async (t) => {
  const w = await world(t);
  const cases = [
    [{ status: 'waiting' }, 'waiting'],
    [{ status: undefined, state: 'blocked' }, 'waiting'],
    [{ status: undefined, state: 'done' }, 'finished'],
    [{ status: 'something-new' }, 'unknown'],
  ] as const;
  for (const [row, expected] of cases) {
    await w.claudeRows(w.claudeRow('idle', row));
    const { stdout } = await w.cli(['status', CLAUDE_ID, '--json']);
    assert.equal(JSON.parse(stdout).state, expected);
  }
});

for (const [status, expected] of [
  [active(), 'working'],
  [active('waitingOnApproval'), 'waiting'],
  [active('waitingOnUserInput'), 'waiting'],
  [active('somethingNew'), 'unknown'],
  [{ type: 'notLoaded' }, 'finished'],
  [{ type: 'systemError' }, 'unknown'],
] as const) {
  test(`codex state ${JSON.stringify(status)} is ${expected}`, async (t) => {
    const w = await world(t);
    await w.codex(status);
    const { stdout } = await w.cli(['status', CODEX_ID, '--json']);
    assert.equal(JSON.parse(stdout).state, expected);
  });
}

test('an ended claude session is finished', async (t) => {
  const w = await world(t);
  await writeFile(w.transcript, `${JSON.stringify({ type: 'user', cwd: w.root })}\n`);
  const { stdout } = await w.cli(['status', CLAUDE_ID]);
  assert.match(stdout, /state: finished/);
});

test('read prints the last answer without escape sequences', async (t) => {
  const w = await world(t);
  const say = (text: string, extra = {}) =>
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...extra })}\n`;
  await w.claudeRows(w.claudeRow('idle'));
  await writeFile(
    w.transcript,
    `${say('old')}${say('new \u001b]0;x\u0007text')}${say('subagent', { isSidechain: true })}{"type":"assis`,
  );
  assert.equal((await w.cli(['read', CLAUDE_ID])).stdout, 'new ]0;xtext\n');
  await w.codex(IDLE);
  assert.equal((await w.cli(['read', CODEX_ID])).stdout, 'codex [31manswer\n');
});

test('send delivers a prompt to claude exactly once', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  for (const status of ['idle', 'busy']) {
    lines.length = 0;
    await w.claudeRows(w.claudeRow(status));
    const { code, stdout } = await w.cli(['send', 'aaaaaaaa'], 'two\nlines\n');
    assert.deepEqual([code, stdout], [0, 'queued\n']);
    assert.deepEqual(
      lines.map((line) => JSON.parse(line)),
      [{ type: 'user', message: { role: 'user', content: 'two\nlines' } }],
    );
  }
});

test('send reports a prompt that claude did not record', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle'));
  await w.inbox({ accept: false });
  const { code, stdout } = await w.cli(['send', CLAUDE_ID], 'hi');
  assert.deepEqual([code, stdout], [3, 'unconfirmed\n']);
});

test('send names itself in codex, and cancel removes only its own prompts', async (t) => {
  const w = await world(t);
  const { queue, calls } = await w.codex(IDLE);
  assert.equal((await w.cli(['send', CODEX_ID], 'hi')).stdout, 'queued\n');
  assert.deepEqual(
    queue.map((item) => item.input[0]?.text),
    ['Від Batuta Bridge:\nhi'],
  );
  // The internal session-bridge looks for the same mark.
  assert.match(queue[0]?.clientUserMessageId ?? '', /^session-bridge:/);
  queue.unshift({ id: 'other', clientUserMessageId: null, input: [] });
  queue.push({ id: 'old', clientUserMessageId: 'session-bridge:from-internal', input: [] });
  queue.push({ id: 'user', clientUserMessageId: 'typed-by-the-user', input: [] });
  assert.equal((await w.cli(['cancel', CODEX_ID])).stdout, 'cancelled: 2\n');
  assert.deepEqual(
    queue.map((item) => item.id),
    ['other', 'user'],
  );
  assert.ok(!calls.includes('thread/resume') && !calls.includes('turn/start'));
});

test('an approval request from codex is never answered', async (t) => {
  const w = await world(t);
  const { replies, queue } = await w.codex(active('waitingOnApproval'));
  for (const command of ['ls', 'status', 'read', 'send', 'cancel']) {
    await w.cli(command === 'ls' ? ['ls'] : [command, CODEX_ID], 'yes');
  }
  assert.deepEqual([replies, queue], [[], []]);
});

test('send refuses an id that is not exactly one session', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  await w.claudeRows(w.claudeRow('idle'), w.claudeRow('idle', { sessionId: OTHER_ID }));
  for (const [ref, message] of [
    ['aaaaaaaa', /matches 2 sessions/],
    ['aaa', /at least 4/],
    ['bbbbbbbb', /no session/],
    [CODEX_ID, /no session/],
  ] as const) {
    const { code, stderr } = await w.cli(['send', ref], 'hi');
    assert.equal(code, 1);
    assert.match(stderr, message);
  }
  assert.deepEqual(lines, []);
});

test('send refuses in states where the prompt is unsafe', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  for (const [rows, message] of [
    [[w.claudeRow('waiting')], /is waiting/],
    [[w.claudeRow('something-new')], /is unknown/],
    [[], /is finished/],
    [[w.claudeRow('idle'), w.claudeRow('idle', { pid: 4243 })], /open in 2 terminals/],
    [[w.claudeRow('idle'), w.claudeRow('waiting', { pid: 4243 })], /is waiting/],
  ] as const) {
    await w.claudeRows(...rows);
    const { code, stderr } = await w.cli(['send', CLAUDE_ID], 'hi');
    assert.equal(code, 1);
    assert.match(stderr, message);
  }
  assert.deepEqual(lines, []);
});

test('send refuses an unusable prompt', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  await w.claudeRows(w.claudeRow('idle'));
  for (const text of ['', ' \n', 'a\u001b[2J', 'x'.repeat(32 * 1024 + 1)]) {
    assert.equal((await w.cli(['send', CLAUDE_ID], text)).code, 1);
  }
  assert.deepEqual(lines, []);
});

test('a socket that others can open is refused', async (t) => {
  const w = await world(t);
  const lines = await w.inbox({ mode: 0o666 });
  await w.claudeRows(w.claudeRow('idle'));
  assert.match((await w.cli(['send', CLAUDE_ID], 'hi')).stderr, /not a socket private/);
  assert.deepEqual(lines, []);
});

test('only send sends', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  await w.claudeRows(w.claudeRow('idle'));
  for (const args of [['ls'], ['status', CLAUDE_ID], ['read', CLAUDE_ID], ['cancel', CLAUDE_ID]]) {
    await w.cli(args, 'hi');
  }
  assert.deepEqual(lines, []);
  assert.equal(existsSync(w.state), false);
});

test('files are private and hold neither the prompt nor the answer', async (t) => {
  const w = await world(t);
  const secret = 'sk-test-SECRET';
  await w.claudeRows(w.claudeRow('idle'));
  await w.inbox();
  const answer = { type: 'assistant', message: { content: [{ type: 'text', text: secret }] } };
  await writeFile(w.transcript, `${JSON.stringify(answer)}\n`);
  const env = { BATUTA_BRIDGE_JOURNAL: '1' };
  assert.match((await w.cli(['read', CLAUDE_ID], '', env)).stdout, /SECRET/);
  assert.equal((await w.cli(['send', CLAUDE_ID], secret, env)).code, 0);
  assert.equal(await w.mode(w.state), '700');
  const files = await readdir(w.state, { recursive: true, withFileTypes: true });
  for (const file of files.filter((entry) => entry.isFile())) {
    const path = join(file.parentPath, file.name);
    assert.equal(await w.mode(path), '600', path);
    assert.doesNotMatch(await readFile(path, 'utf8'), /SECRET/);
  }
  const entry = JSON.parse(await w.journal());
  assert.deepEqual(Object.keys(entry), ['time', 'agent', 'id', 'length', 'result']);
  assert.deepEqual([entry.length, entry.result], [secret.length, 'queued']);
});

test('the journal is off by default and stays within 500 entries', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle'));
  await w.cli(['send', CLAUDE_ID], 'hi');
  await assert.rejects(w.journal());
  await mkdir(w.state, { mode: 0o700 });
  await writeFile(join(w.state, 'journal.jsonl'), '{"old":1}\n'.repeat(600));
  await w.cli(['send', CLAUDE_ID], 'hi', { BATUTA_BRIDGE_JOURNAL: '1' });
  const lines = (await w.journal()).trim().split('\n');
  assert.equal(lines.length, 400);
  assert.match(lines.at(-1) ?? '', /unconfirmed|queued|failed/);
});

test('settings and the journal folder from before the rename keep working', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('waiting'));
  const old = join(w.root, '.local/state/session-bridge');
  const now = join(w.root, '.local/state/batuta-bridge');
  const unset = { BATUTA_BRIDGE_HOME: undefined };
  await w.cli(['send', CLAUDE_ID], 'hi', { ...unset, BATUTA_BRIDGE_JOURNAL: '1' });
  assert.ok(existsSync(join(now, 'journal.jsonl')) && !existsSync(old));
  await rm(now, { recursive: true });
  await mkdir(old, { recursive: true });
  await w.cli(['send', CLAUDE_ID], 'hi', { ...unset, SESSION_BRIDGE_JOURNAL: '1' });
  assert.ok(existsSync(join(old, 'journal.jsonl')) && !existsSync(now));
  const home = join(w.root, 'old-home');
  const env = { ...unset, SESSION_BRIDGE_HOME: home, SESSION_BRIDGE_JOURNAL: '1' };
  await w.cli(['send', CLAUDE_ID], 'hi', env);
  assert.ok(existsSync(join(home, 'journal.jsonl')));
});

test('one broken agent does not hide the other, but blocks short ids', async (t) => {
  const w = await world(t);
  await w.codex(IDLE);
  await writeFile(w.agents, 'not json');
  const { code, stdout, stderr } = await w.cli(['ls']);
  assert.equal(code, 1);
  assert.match(stdout, /codex {2}idle/);
  assert.match(stderr, /claude agents --json failed/);
  assert.doesNotMatch(stderr, /not json/);
  assert.match((await w.cli(['status', 'cccccccc'])).stderr, /use the full id/);
  assert.equal((await w.cli(['status', CODEX_ID])).code, 0);
});

test('wrong usage exits with 2', async (t) => {
  const w = await world(t);
  for (const args of [['nope'], ['read'], ['ls', 'extra'], ['send', 'a', 'text'], ['ls', '--x']]) {
    assert.equal((await w.cli(args)).code, 2, args.join(' '));
  }
  const help = await w.cli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: batuta-bridge <command>/);
});

test('the version and every command name come from package.json', async (t) => {
  const w = await world(t);
  const url = new URL('../package.json', import.meta.url);
  const { bin, version } = JSON.parse(await readFile(url, 'utf8'));
  assert.equal((await w.cli(['--version'])).stdout, `${version}\n`);
  assert.deepEqual(Object.keys(bin), ['batuta-bridge', 'sb', 'session-bridge']);
  assert.deepEqual([...new Set(Object.values(bin))], ['src/cli.ts']);
});

test('send checks the state again right before sending', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  const two = [w.claudeRow('idle'), w.claudeRow('idle', { pid: 4243 })];
  for (const later of [[w.claudeRow('waiting')], two, []]) {
    await w.claudeRows(w.claudeRow('idle'));
    await w.claudeRowsLater(...later);
    assert.equal((await w.cli(['send', CLAUDE_ID], 'hi')).code, 1);
  }
  assert.deepEqual(lines, []);
  const { queue } = await w.codex(IDLE, { later: active('waitingOnApproval') });
  assert.match((await w.cli(['send', CODEX_ID], 'hi')).stderr, /is waiting/);
  assert.deepEqual(queue, []);
});

test('a failed or missing answer from codex ends the command and is not quoted', async (t) => {
  const w = await world(t);
  await w.codex(IDLE, { fail: 'initialize' });
  const { code, stdout, stderr } = await w.cli(['status', CODEX_ID]);
  assert.equal(code, 1);
  assert.match(stderr, /codex: initialize failed/);
  assert.doesNotMatch(stdout + stderr, /SECRET/);
});

test('a codex prompt without an answer is unconfirmed', async (t) => {
  const w = await world(t);
  await w.codex(IDLE, { silent: 'thread/queue/add' });
  const { code, stdout } = await w.cli(['send', CODEX_ID], 'hi');
  assert.deepEqual([code, stdout], [3, 'unconfirmed\n']);
});

test('a codex session that cannot be read blocks short ids', async (t) => {
  const w = await world(t);
  await w.codex(IDLE, { extraThread: CODEX_ID.replace(/1$/, '2') });
  assert.match((await w.cli(['status', 'cccccccc'])).stderr, /use the full id/);
  assert.equal((await w.cli(['status', CODEX_ID])).code, 0);
});

test('a codex subagent is not a session', async (t) => {
  const w = await world(t);
  await w.codex(IDLE, { parent: OTHER_ID });
  assert.match((await w.cli(['status', CODEX_ID])).stderr, /no session/);
  assert.equal((await w.cli(['ls', '--json'])).stdout, '[]\n');
});

test('ids that are not UUIDs and rows without a folder are harmless', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle', { sessionId: 'aaaa/../../x' }), { sessionId: CLAUDE_ID });
  const rows = JSON.parse((await w.cli(['ls', '--json'])).stdout);
  assert.deepEqual(
    rows.map((row: { id: string }) => row.id),
    [CLAUDE_ID],
  );
});

test('a journal failure does not hide that the prompt was sent', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle'));
  const lines = await w.inbox();
  await mkdir(join(w.state, 'journal.jsonl'), { recursive: true });
  const { code, stdout, stderr } = await w.cli(['send', CLAUDE_ID], 'a\r\nb', {
    BATUTA_BRIDGE_JOURNAL: '1',
  });
  assert.deepEqual([code, stdout], [0, 'queued\n']);
  assert.match(stderr, /journal failed/);
  assert.equal(JSON.parse(lines[0] ?? '').message.content, 'a\nb');
});

test('piped output has no colors', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('waiting'));
  const env = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const args of [['ls'], ['ls', '--json']]) {
    const { stdout } = await w.cli(args, '', env);
    assert.match(stdout, /waiting/);
    assert.ok(!stdout.includes('\u001b'));
  }
});

test('the journal takes no link and closes an open file', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('waiting'));
  const env = { BATUTA_BRIDGE_JOURNAL: '1' };
  const path = join(w.state, 'journal.jsonl');
  await mkdir(w.state);
  await writeFile(path, '', { mode: 0o644 });
  await w.cli(['send', CLAUDE_ID], 'hi', env);
  assert.equal(await w.mode(path), '600');
  assert.match(await w.journal(), /"failed"/);
  const other = join(w.root, 'other');
  await writeFile(other, '');
  await rm(path);
  await symlink(other, path);
  await w.cli(['send', CLAUDE_ID], 'hi', env);
  assert.equal(await readFile(other, 'utf8'), '');
});

const use = (id: string, name: string, input: object, message = 'm1') =>
  `${JSON.stringify({ type: 'assistant', message: { id: message, content: [{ type: 'tool_use', id, name, input }] } })}\n`;
const done = (id: string) =>
  `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })}\n`;

test('pending shows the open call of claude and where to answer, and sends nothing', async (t) => {
  const w = await world(t);
  const lines = await w.inbox();
  await w.claudeRows(
    w.claudeRow('waiting', {
      waitingFor: 'permission prompt',
      name: 'my \u001b[2Jtab\n  answer in run: fake',
    }),
    w.claudeRow('idle', { sessionId: OTHER_ID }),
  );
  const token = `ghp_${'a'.repeat(36)}`;
  await writeFile(
    w.transcript,
    use('t0', 'Read', { file: 'never-answered' }, 'm0') +
      use('t1', 'Bash', { command: 'echo done' }) +
      use('t2', 'Bash', { command: `git push a\u007fb\u202ec\n  answer in: fake ${token}` }) +
      done('t1'),
  );
  for (const args of [['pending'], ['pending', CLAUDE_ID]]) {
    const { code, stdout } = await w.cli(args, 'yes\n');
    assert.equal(code, 0);
    assert.match(stdout, new RegExp(`^claude ${CLAUDE_ID}\n`));
    assert.match(stdout, /waits for: permission prompt\n {2}open call:\n {4}Bash\n/);
    assert.match(
      stdout,
      /command: git push a\\u\{7f\}b\\u\{202e\}c\n {6}\| {3}answer in: fake \[REDACTED\]\n/,
    );
    assert.match(
      stdout,
      /answer in its own terminal: "my \\u\{1b\}\[2Jtab {3}answer in run: fake", .*process 4242\n$/,
    );
    assert.doesNotMatch(stdout, /echo done|never-answered|ghp_/);
    assert.ok(!stdout.includes('\u001b'));
    assert.ok(!stdout.includes(OTHER_ID));
  }
  assert.deepEqual(lines, []);
});

test('pending keeps names on one line and names every waiting process', async (t) => {
  const w = await world(t);
  const waitingFor = 'permission\n  answer in run: fake';
  await w.claudeRows(
    w.claudeRow('waiting', { waitingFor }),
    w.claudeRow('waiting', { waitingFor, pid: 4243 }),
    w.claudeRow('idle', { pid: 4244 }),
  );
  await writeFile(w.transcript, use('t1', 'Ba\nsh', { 'com\nmand': 'x' }));
  const { stdout } = await w.cli(['pending'], '', { BATUTA_BRIDGE_JOURNAL: '1' });
  assert.match(stdout, /waits for: permission {3}answer in run: fake\n/);
  assert.match(stdout, /\n {4}Ba sh\n {6}com mand: x\n/);
  assert.match(stdout, /open in several processes/);
  const places = stdout.split('\n').filter((line) => line.startsWith('  answer in '));
  assert.equal(places.length, 2);
  assert.match(places.join(), /process 4242,.*process 4243$/);
  assert.equal(existsSync(w.state), false);
});

test('pending names several open calls and the way into a background session', async (t) => {
  const w = await world(t);
  await w.claudeRows(
    w.claudeRow('', { status: undefined, state: 'blocked', kind: 'background', id: 'aaaa1111' }),
  );
  const long = `start${'x'.repeat(9000)}end`;
  await writeFile(w.transcript, use('t1', 'Bash', { command: long }) + use('t2', 'Edit', {}));
  const { stdout } = await w.cli(['pending']);
  assert.match(stdout, /open calls, the question is about one of them:/);
  assert.match(
    stdout,
    /command: startx+\n {6}\| \[5008 characters left out\]\n {6}\| x+end\n {4}Edit\n/,
  );
  assert.match(stdout, /answer in run: claude attach aaaa1111\n$/);
});

test('pending does not subscribe to codex or answer it', async (t) => {
  const w = await world(t);
  const { calls, replies } = await w.codex(active('waitingOnApproval'));
  const { stdout } = await w.cli(['pending', 'cccccccc'], 'yes\n');
  assert.match(stdout, /waits for: approval\n {2}last message: codex \\u\{1b\}\[31manswer\n/);
  assert.match(stdout, /the exact request is visible only in the session\n/);
  assert.ok(stdout.includes(`codex resume ${CODEX_ID}\n`));
  assert.deepEqual(replies, []);
  assert.ok(!calls.some((method) => /resume|turn\/|queue/.test(method)), calls.join());
});

test('pending keeps a waiting codex session when its message cannot be read', async (t) => {
  const w = await world(t);
  await w.codex(active('waitingOnUserInput'), { fail: 'thread/turns/list' });
  const { code, stdout } = await w.cli(['pending']);
  assert.equal(code, 0);
  assert.match(stdout, /waits for: an answer to a question\n/);
  assert.match(stdout, /codex resume/);
  assert.doesNotMatch(stdout, /last message/);
});

test('pending masks a token inside a nested input and works without a transcript', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('waiting', { waitingFor: 'input needed' }));
  const nested = { questions: [{ text: `first\nghp_${'a'.repeat(36)}` }] };
  await writeFile(w.transcript, use('t1', 'Ask', nested));
  assert.match((await w.cli(['pending'])).stdout, /questions: .*first\\n\[REDACTED\]/);
  await rm(w.transcript);
  const { code, stdout } = await w.cli(['pending']);
  assert.equal(code, 0);
  assert.match(stdout, /waits for: input needed\n {2}the exact request is visible only in/);
});

test('pending without a waiting session', async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle'));
  for (const args of [['pending'], ['pending', CLAUDE_ID]]) {
    const { code, stdout } = await w.cli(args);
    assert.deepEqual([code, stdout], [0, 'no session waits for a decision\n']);
  }
  assert.equal((await w.cli(['pending', OTHER_ID])).code, 1);
});

const EXPECT = spawnSync('expect', ['-v']).status === 0;

test('ls ends with a summary in a terminal only', { skip: !EXPECT && 'no expect' }, async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('waiting'), w.claudeRow('idle', { sessionId: OTHER_ID }));
  await w.codex(active());
  const line = '\n\nTotal: 3 | Working: 1 | Waiting: 1 | Idle: 1\n';
  const colored = await w.tty(['ls']);
  assert.ok(colored.endsWith(line), colored);
  assert.ok(colored.includes('\u001b['));
  const plain = await w.tty(['ls'], { NO_COLOR: '1' });
  assert.ok(plain.endsWith(line), plain);
  assert.ok(!plain.includes('\u001b['));
  assert.equal(JSON.parse(await w.tty(['ls', '--json'])).length, 3);
});

test('a pipe and --json get no summary, also without sessions', async (t) => {
  const w = await world(t);
  assert.equal((await w.cli(['ls'])).stdout, 'ID  AGENT  STATE  REPO  BRANCH\n');
  assert.equal((await w.cli(['ls', '--json'])).stdout, '[]\n');
  await w.claudeRows(w.claudeRow('waiting'));
  assert.doesNotMatch((await w.cli(['ls'])).stdout, /Total/);
  assert.equal(JSON.parse((await w.cli(['ls', '--json'])).stdout).length, 1);
});

test('the summary counts a session with several processes once', { skip: !EXPECT }, async (t) => {
  const w = await world(t);
  await w.claudeRows(w.claudeRow('idle'), w.claudeRow('idle', { pid: 4243 }));
  assert.match(await w.tty(['ls']), /Total: 1 \| Working: 0 \| Waiting: 0 \| Idle: 1\n$/);
});

test('ls without sessions in a terminal', { skip: !EXPECT }, async (t) => {
  const w = await world(t);
  assert.match(await w.tty(['ls']), /BRANCH\n\nTotal: 0 \| Working: 0 \| Waiting: 0 \| Idle: 0\n$/);
});
