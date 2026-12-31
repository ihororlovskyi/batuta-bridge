import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact, visible } from '../src/text.ts';

test('visible spells out hidden characters and keeps ordinary text', () => {
  assert.equal(visible('a\u007fb\u202ec\u200b'), 'a\\u{7f}b\\u{202e}c\\u{200b}');
  for (const hidden of ['\u061c', '\u00ad', '\u2028', '\ufe0f', '\ufeff', '\u{e0041}']) {
    assert.match(visible(`a${hidden}b`), /^a\\u\{[0-9a-f]+\}b$/);
  }
  const plain = 'printf "a\\n" | grep \\d\n\tще один рядок';
  assert.equal(visible(plain), plain);
});

test('visible never shows two different texts alike', () => {
  const texts = ['\u007f', '\\u{7f}', '\\\u007f', '\\\\u{7f}', '\\\\\u007f', '\\\\\\u{7f}'];
  assert.equal(new Set(texts.map(visible)).size, texts.length);
});

test('redact masks a token after any escape and leaves ordinary words', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const key = `sk-${'b'.repeat(24)}`;
  for (const text of [
    token,
    JSON.stringify({ env: `A=1\n${token}\t${key}` }),
    `echo "x\\n${key}"`,
    ...['\0', '\b', '\f', '\u0001', '\r'].flatMap((char) => [
      JSON.stringify([`${char}${token}`]),
      JSON.stringify([`${char}${key}`]),
    ]),
    `\\x1b${key} \\033${key} prefix${token}`,
  ]) {
    assert.doesNotMatch(redact(text), /a{20}|b{20}/, text);
  }
  assert.equal(redact('Bearer abcdefgh1234'), 'Bearer [REDACTED]');
  const plain = 'git switch task-implement-the-new-feature';
  assert.equal(redact(plain), plain);
});
