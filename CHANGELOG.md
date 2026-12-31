# Changelog

Versions follow the `version` field of `package.json`. Tags have no `v` prefix.

## 0.0.1

First public release. A local CLI, `batuta-bridge`, for the Claude Code and Codex sessions that run in
ordinary terminals.

### Added

1. `ls` lists the sessions of both agents with their state, repository and branch. In a terminal it
   colors `working` and `waiting` and ends with a count of sessions by state. `status` shows one
   session. Both take `--json`.
2. `read` prints the last answer of a session, at most its last 64 Ki characters.
3. `send` passes a prompt from stdin to one session named by its id. It refuses an ambiguous or
   unknown id and a session that is waiting, finished, unknown or open in several Claude Code
   processes.
4. `cancel` removes prompts sent from here that Codex has not started.
5. `pending` shows which sessions wait for the user, why, and where to answer. When available, it
   adds the open tool call of Claude Code or the last message of Codex. It never answers.
6. An optional journal of sends, off by default, that never holds a prompt or an answer.

### For users of the internal session-bridge

It had its own versions 0.0.1 and 0.0.2. This release has everything the internal 0.0.2 had, and the
numbers do not compare. `sb`, `session-bridge`, the `SESSION_BRIDGE_*` settings and an existing
journal keep working. The README says how to switch.

### Known limits

1. The adapters are checked with Claude Code 2.1.358 and Codex 0.180.0. Both use interfaces that may
   change with an update of the agent.
2. A Codex session may stay in the list as `idle` after its terminal is closed, because the shared
   daemon keeps it loaded. The count of sessions includes it.
3. A package made with `npm pack` does not run, because Node.js does not run TypeScript from
   `node_modules`.
