# AGENTS.md

Batuta Bridge (`batuta-bridge`) is a local CLI that shows Claude Code and Codex sessions running in
ordinary terminals, reads their last answer, and sends a prompt to one session named by its id. It is a
thin layer over interfaces both agents already have.

## Boundaries

1. Out of scope until the owner decides otherwise: a daemon or socket of our own, a PTY wrapper, a
   UI, network access, starting sessions, answering approvals, stored session output.
2. Herdr is not a dependency. The only runtime dependency is `ws`; ask before adding another.
3. Do not publish the package to npm: a packed copy does not run.
4. Commit, push, open a PR, or tag only when the user asks.

## Git and replies

1. The signs §1-§9 are permanent identifiers of the rules, not their order in this document. §4 covers
   only the local checkout and branch: the limits on commits, pushes and tags hold after a squash too.
2. §3 One task, one worktree: make a new branch only together with its worktree from the fresh
   `origin/main` (`git fetch origin`, then
   `git worktree add --no-track -b <branch> <path> refs/remotes/origin/main`). The main checkout (the
   first path of `git worktree list`) always stays on the fresh `main`: make no branch and do no task
   in it. Update it (`git merge --ff-only refs/remotes/origin/main`) only when it has no uncommitted
   changes. Do not switch a worktree to `main`: a branch checked out in a worktree blocks
   `git switch main` in the main checkout.
3. §4 After a squash merge bring the main checkout to the fresh `main` (`git fetch origin`, on another
   branch also `git switch main`, then `git merge --ff-only refs/remotes/origin/main`), remove the
   worktree of the merged branch (`git worktree remove <path>`; it deletes the ignored files in it
   without a message: first copy to the main checkout those whose content no command can bring back (a
   filled `.env/` file, say), overwrite nothing there, and when a file there differs or a copy fails,
   keep the worktree and report it) and delete the merged local branch with `git branch -D <branch>`: Git
   does not see a squashed branch as merged, so `git branch -d` may refuse it. Leave a main checkout with
   uncommitted changes, or on the branch of another open PR, as it is and report it. Remove the worktree
   and the branch only when both checks hold: `git rev-parse --verify refs/heads/<branch>` prints the
   merged head of the PR (`gh pr view <n> --json headRefOid`), and merging the branch into `origin/main`
   would change nothing: `git merge-tree --write-tree refs/remotes/origin/main refs/heads/<branch>`
   succeeds and prints the same tree as `git rev-parse --verify "refs/remotes/origin/main^{tree}"`. On an
   error or a difference keep both and tell the user which check failed.
4. §6 Name a new branch `YYMMDDtHHMM-dev-session` by the current local date and time (a lowercase `t`,
   `date +%y%m%dt%H%M`), without a topic or a version number.
5. §7 Uncommitted changes you did not make (the user's or another session's) are valid: work on top of
   them, do not revert them, and do not include them in your commits unless asked.
6. §2 In replies to the user, give every mention of an issue, pull request or merge request as a
   Markdown link to it (`[#247](https://github.com/<owner>/<repo>/pull/247)`, from another
   repository `[<owner>/<repo>#66](...)`), in lists and tables too: the Claude Code terminal
   makes a link clickable, and a bare number is not.
7. §8 The user's personal preferences are in the gitignored `AGENTS.local.md` beside this file: when it
   exists, read it before the first reply. In a worktree without it, read the one in the main checkout
   (the first path of `git worktree list`). Where the two files disagree, this one wins.
   @AGENTS.local.md
8. §9 Before a commit, merge or PR open the skill `git-gotchas`; before a shell script or a scripted text
   edit, `shell-gotchas`; before running a subagent or an agent CLI, and before writing a brief for one,
   `agent-cli-gotchas`; before editing a workflow, `actions-gotchas`. When the one you need is not
   installed, name it in one line of the final reply and go on without it.

## Architecture

1. `src/cli.ts` parses arguments and prints (`ls`, `status`, `read`, `pending`, `send`, `cancel`);
   `src/bridge.ts` finds the session and holds every rule about whether a prompt may be sent. New
   callers go through `bridge.ts`, never to an adapter. The names from before the first
   public release (`sb`, `session-bridge`, `SESSION_BRIDGE_*`, the old journal folder) stay until the
   owner decides to drop them.
2. `src/claude.ts` uses `claude agents --json`, the session transcript, and the inbox socket.
3. `src/codex.ts` talks to the shared `codex app-server` daemon over its Unix socket. It never
   starts or restarts the daemon: other sessions live in it.
4. `src/journal.ts` keeps the optional journal in `~/.local/state/batuta-bridge`, or in
   `~/.local/state/session-bridge` when only that one exists.
5. Node 22.18 or later runs the TypeScript sources directly, with no build step. Use only erasable
   syntax and `.ts` import paths. Install with `npm link` or the Homebrew formula in
   `ihororlovskyi/homebrew-tap`: Node refuses `.ts` in `node_modules`, so a packed copy does not run.

## Security rules

1. `send` is the only command that delivers a prompt, and only to the one session its id names: a
   short id that fits several sessions, or none, is refused. Do not add broadcast, automatic, or
   scheduled sending.
2. The session must be `idle` or `working`. Anything unrecognised maps to `unknown`, which refuses,
   and so does a Claude session open in several processes. Codex terminals share one thread in the
   daemon, so they are one target. The adapter checks this again right before sending; a short race
   remains, since neither agent has an atomic check and send.
3. Never reply to a request from the Codex server, not even with an error: any reply decides the
   user's approval. Never call `thread/resume`, `turn/start`, or `turn/steer`.
   `pending` only shows a question; why it cannot pass on an approval is in
   `docs/owner-approval.md`, to read before any work on approvals.
4. Prompts and answers never reach files, logs, error messages, or process arguments. Do not print
   an agent's own error text: it may quote them. A failure after sending is `unconfirmed`. The
   journal holds time, agent, id, length, and result.
5. Files are 0600 and folders 0700. Refuse a socket that is not private to the current user.
6. Strip control characters from everything that comes from a session before printing it.
7. There is no permission per session, by decision of the owner (2026-12-29): these are the user's
   own local sessions. The tool does not judge who calls it, so an agent runs `send` only for a task
   the user has asked for.

## Known traps

1. Claude Code does not document the inbox line format; it prints it in its `--debug` log. The
   socket is silent even about a wrong line, so `send` looks for the prompt in the transcript.
2. A prompt queued during an open approval runs once the user rejects it in Claude, and stays queued
   in Codex. This is why `waiting` refuses.
3. After `/quit` a Codex thread may stay loaded in the daemon and look `idle`. Codex started with
   `--no-daemon` is not visible.
4. A service shell may have an older Node first in `PATH`; the CLI then fails with
   `ERR_UNKNOWN_FILE_EXTENSION`. Check `node -v` before looking for a bug.
5. The Codex queue methods are experimental. After an update of either agent, repeat the live check.

## Releases

1. A release only at the user's request. The tag is the bare version, `0.0.1`, never `v0.0.1`, on the
   commit of `main` whose `package.json` has that version.
2. Before the tag, `version` in `package.json` and `package-lock.json` and the top entry of
   `CHANGELOG.md` agree. The GitHub Release repeats that entry.
3. Attach the source archive of the tagged commit to the release:
   `git archive --format=tar.gz --prefix=batuta-bridge-0.0.1/ -o batuta-bridge-0.0.1.tar.gz <commit>`.
   The `url` and `sha256` of the Homebrew formula are those of this file. The archive GitHub makes by
   itself changes its checksum when the repository is renamed.

## Checks

1. `npm run check` runs lint, types, and tests; all must pass. `npm run format` fixes formatting.
   Tests use fake agents in a temporary folder and never touch real sessions. Those that need a
   terminal run through `expect` and are skipped without it: a skipped test is not a passed one.
2. A change in an adapter also needs a live check on new throwaway sessions: `idle`, `working`, and
   an open approval that must still be open afterwards. Never test on the user's sessions.
3. A new rule about sending comes with a test that shows nothing was delivered.
4. `.github/workflows/ci.yml` runs `npm run check` on Linux with Node.js 22.18.0 and 24, and on macOS
   with 24. It has no live agents.
