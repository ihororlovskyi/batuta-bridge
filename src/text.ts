// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Session text goes to a terminal: without this it could carry escape sequences. */
export const printable = (text: string): string => text.replace(CONTROL, '');

// Everything that is invisible, reorders text or breaks a line, except the ordinary \n and \t.
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const SLASHES = new RegExp(`\\\\+(?=u\\{|${HIDDEN.source})`, 'gu');

/**
 * For text a decision rests on: a hidden character is spelled out as \u{7f}. Backslashes in front of
 * one, or of text that already looks like one, are doubled, so that the two never read the same.
 */
export const visible = (text: string): string =>
  text
    .replace(SLASHES, (run) => run + run)
    .replace(HIDDEN, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);

export const hasControl = (text: string): boolean => text.search(CONTROL) >= 0;

// Tokens with a known prefix. A secret without one stays visible, as it does in the terminal. These
// prefixes are distinctive, so they count anywhere, also right after an escape such as \n in code.
const TOKEN =
  /gh[opsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|(?<=Bearer )[\w.~+/=-]{8,}/g;
// "sk-" also occurs inside words such as "task-list": it needs a word start or an escape before it.
const KEY = /(?:(?<!\w)|(?<=\\(?:[a-z]|[0-7]{1,3}|x[\da-f]{2}|u[\da-f]{4})))sk-[\w-]{16,}/gi;

export const redact = (text: string): string =>
  text.replace(TOKEN, '[REDACTED]').replace(KEY, '[REDACTED]');

/** Both agents use UUIDs. Anything else is not a session and must not become part of a path. */
export const isSessionId = (id: string): boolean =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
