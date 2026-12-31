# Batuta Bridge

See the Claude Code and Codex sessions running in your terminals, read their last answer, and send a
prompt to one of them. Sessions start as usual; no wrapper is needed.

Requires macOS or Linux, and Claude Code or Codex. Checked with live sessions on macOS with
Node.js 24.15.0, Claude Code 2.1.358 and Codex 0.180.0; on Linux only the tests with fake agents ran.

## Install

If you have the internal `session-bridge`, or `sb --version` already prints 0.0.2, read
[Moving from session-bridge](#moving-from-session-bridge) first: an install over it may replace it
without a message.

### With Homebrew

The formula brings its own Node.js and leaves yours alone:

```bash
brew tap ihororlovskyi/tap
brew trust --formula ihororlovskyi/tap/batuta-bridge
brew install ihororlovskyi/tap/batuta-bridge
batuta-bridge --version
```

Update with `brew upgrade batuta-bridge`, remove with `brew uninstall batuta-bridge`.

The formula also installs `sb` and `session-bridge`, the names from before the first public release.
`ast-bro` has its own `sb`, so Homebrew refuses to install the two side by side.

### From a clone

Needs Node.js 22.18 or later. It runs the TypeScript sources directly, so install with `npm link`. A
package made with `npm pack` does not work: Node.js does not run TypeScript from `node_modules`.

```bash
git clone https://github.com/ihororlovskyi/batuta-bridge.git
cd batuta-bridge
npm ci
npm link
```

`npm link` stops with `EEXIST` when another program owns one of the names; do not add `--force`, it
would overwrite that program.

`npm link` puts the commands into the `bin` folder of the active Node.js version and points them at
this clone, so keep the clone in place. They run on whatever `node` is first in `PATH`. With an
older one, such as the Node.js 18 of a service shell, they stop with `ERR_UNKNOWN_FILE_EXTENSION`.
There, put the right version first for one command:

```bash
PATH="$HOME/.nvm/versions/node/v24.15.0/bin:$PATH" batuta-bridge ls
```

Update with `git pull --ff-only && npm ci`. To run another clone or worktree, repeat `npm ci` and
`npm link` in it, before deleting the one that is linked now. Remove with `npm rm -g batuta-bridge`.

The journal, if you turned it on, stays after either removal. Delete `~/.local/state/batuta-bridge`, or
the folder you set in `BATUTA_BRIDGE_HOME`.

## Moving from session-bridge

Skip this unless you have `session-bridge`, the internal tool from before the first public release. It had
its own versions 0.0.1 and 0.0.2. Public versions are counted from 0.0.1 again, so the numbers do not
compare: the public 0.0.1 has everything the internal 0.0.2 had.

The internal copy never turns into a public one by itself: `git pull` in its clone brings no public
version, and Homebrew does not know about it. Switch by hand; running agent sessions are not touched:

1. Look at what you have: `which -a sb batuta-bridge` and `npm ls -g --depth 0 --link`.
2. Remove the old link, with the Node.js version that has it: `npm rm -g session-bridge`. If the list
   shows `batuta-bridge` linked to the old clone, run `npm rm -g batuta-bridge` too.
3. Install as above, with Homebrew or from a new clone. Do not pull this repository into the old clone.
4. Open a new terminal. `which -a batuta-bridge` shows one copy, and `batuta-bridge --version` prints
   the public version.

To go back, remove the new copy and run `npm link` in the old clone.

Do not skip step 2:

1. `npm link` replaces a link already named `batuta-bridge` without a message, and `--version` then goes
   from 0.0.2 to 0.0.1.
2. If the old link is in the same folder under the name `session-bridge`, `npm link` stops with an error
   and leaves the old command as it is. So does `brew install` for either name when your Node.js is from
   Homebrew; then remove the old link and run `brew link batuta-bridge`.
3. If the folders differ, both copies stay and the first one in `PATH` runs.

An old journal stays in `~/.local/state/session-bridge`; delete that folder when you no longer need it.

| Before                          | Now                            | The old one                       |
| ------------------------------- | ------------------------------ | --------------------------------- |
| `session-bridge`, `sb`          | `batuta-bridge`                | works for now                     |
| `SESSION_BRIDGE_JOURNAL`        | `BATUTA_BRIDGE_JOURNAL`        | works for now                     |
| `SESSION_BRIDGE_HOME`           | `BATUTA_BRIDGE_HOME`           | works for now                     |
| `~/.local/state/session-bridge` | `~/.local/state/batuta-bridge` | used while the new one is absent  |
| `Від session-bridge:` in Codex  | `Від Batuta Bridge:`           | `cancel` still finds such prompts |

## Use

```bash
batuta-bridge ls           # sessions, state, repository, branch
batuta-bridge status <id>
batuta-bridge read <id>    # last answer
batuta-bridge pending      # what waiting sessions ask, and where to answer
echo "Run the tests" | batuta-bridge send <id>
batuta-bridge cancel <id>  # Codex only: prompts it has not started
```

`<id>` is a session id or at least its first four characters. `ls` and `status` take `--json`.

In a terminal `ls` colors `working` and `waiting` (`NO_COLOR=1` turns this off) and ends with a
summary such as `Total: 19 | Working: 2 | Waiting: 1 | Idle: 16`. A pipe and `--json` get the
sessions only. States: `working`, `waiting` (an approval or a question is open), `idle`, `finished`,
`unknown`.

## Pending decisions

`batuta-bridge pending` shows every session that waits for you: the reason, the open tool call when the agent
reveals it, and the terminal or command that takes you there. It never answers. A question asked in
plain text leaves the session `idle`: see it with `batuta-bridge read <id>`. Why an approval cannot be passed on
is in [docs/owner-approval.md](docs/owner-approval.md).

## What to expect

1. `send` works only in `idle` and `working`. A busy session gets the prompt after its current turn.
2. Claude Code shows the prompt as a message from another session. Codex shows it as yours, under
   the line `Від Batuta Bridge:`.
3. `queued` means the agent accepted the prompt. `unconfirmed` (exit code 3) means it was sent, but
   the agent did not show that it took it; check the session before sending again.
4. A Codex session may look `idle` after `/quit` and still counts in the summary of `ls`. One started
   with `--no-daemon` is not listed.
5. Prompts and answers are not stored. `BATUTA_BRIDGE_JOURNAL=1` keeps up to 500 last sends,
   without their text, in `~/.local/state/batuta-bridge/journal.jsonl`. `BATUTA_BRIDGE_HOME` sets
   another folder. Two sends at the same moment may lose a line when the file is shortened.
6. `read` prints what the agent wrote, including a secret if the answer has one. It shows at most the
   last 65,536 characters, and it looks for an answer in the last five turns of a Codex session or the
   last 16 MiB of a Claude Code transcript.
7. `send` asks for no confirmation. Whoever runs commands as your user can send to your sessions, so
   let agents use it only for tasks you gave them.

Changes by version are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
