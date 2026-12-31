# Passing the owner's approval to a session

The question: the owner has approved an action elsewhere, can this tool hand that approval to the
session that asks for it?

Decision: no. The tool shows which session waits, for what, and where to answer. The owner answers in
the session. Checked on 2026-12-29 with Claude Code 2.1.358 and Codex 0.180.0.

## Three different things

1. **A message from an agent.** What `send` delivers. Claude Code marks it as coming from another
   session, and its documentation says that such a message never counts as the user's consent and
   cannot answer a permission prompt. Codex shows it as an ordinary prompt, with no proof of its
   author.
2. **The owner's confirmation in the conversation**, such as "yes, commit". It counts because the
   owner typed it in that session. No documented interface lets a local program supply it.
3. **The native permission dialog.** It belongs to one tool call, and a person answers it.

## Interfaces that were considered

| Interface                                                                                                      | What it does                                     | Why it is not used                                           |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------ |
| Claude [cross-session messages](https://code.claude.com/docs/en/cross-session-messaging)                       | Deliver text                                     | Never consent, by design                                     |
| Claude [channel permission relay](https://code.claude.com/docs/en/channels-reference#relay-permission-prompts) | Answers one tool dialog by its request id        | See below                                                    |
| Claude [`PermissionRequest` hook](https://code.claude.com/docs/en/hooks#permissionrequest)                     | A program allows or denies on behalf of the user | Automatic approval                                           |
| Codex [app-server approvals](https://developers.openai.com/codex/app-server)                                   | A subscribed client answers a request            | Any local client may answer; nothing shows that a person did |
| Codex [`PermissionRequest` hook](https://developers.openai.com/codex/hooks)                                    | A program allows or denies                       | Automatic approval                                           |

The relay comes closest: a verdict is bound to one request and does not affect later calls. It is a
research preview, a channel of our own needs a development flag at the start of every session, and it
covers tool dialogs only, so it would not help with a confirmation in the conversation. It also asks
the channel to authenticate the sender. A local program cannot: every process of the same user looks
alike, and an agent could write the "yes" itself. It could be reconsidered with a separate device or
a system prompt such as Touch ID that proves a person is there. That is the owner's decision.

## What already works away from the terminal

Claude Code [Remote Control](https://code.claude.com/docs/en/remote-control) forwards permission
prompts and questions to the owner's own signed-in Claude app, and `/config` has a push notification
for them ("Push when actions required"). The owner answers there in person, so nothing has to be
passed on. This tool does not turn it on. It was read in the documentation, not tried.

## What `pending` shows

1. Claude: the reason from `claude agents --json`, and the tool calls without a result from the
   transcript. With several open calls it cannot tell which one the dialog is about, and says so.
   The same holds when the session is open in several processes.
2. Codex: that an approval or an answer is awaited, and the last message of the current turn. The
   daemon gives the exact request only to a client that subscribes, and such a client could answer
   it.
3. Where to answer: the terminal and process, `claude attach` for a background session, or
   `codex resume`, which opens the same thread and the same open request in another terminal.
4. A question the agent asked in plain text leaves the session `idle`, so it is not listed. `read`
   shows it.
5. Tokens with a well-known prefix are masked. Other secrets in a command stay visible, as they are
   in the dialog itself.
