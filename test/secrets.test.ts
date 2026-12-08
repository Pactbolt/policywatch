import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secretKinds, type SecretKind } from '../src/secrets.js';

// Every secret here is fake. Tokens with a known prefix are joined at run time,
// so no secret scanner mistakes this file for a leak.

const NOT_SECRETS: [what: string, text: string][] = [
  ['nothing', ''],
  ['a command', 'Bash(npm test)'],
  ['a path', 'Read(./src/**)'],
  ['a command with a wildcard', 'Bash(python3 scripts/build.py:*)'],
  ['a git commit hash', 'Bash(git show 3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a)'],
  ['a UUID', 'Bash(open-ticket 123e4567-e89b-12d3-a456-426614174000)'],
  ['a long hex string in mixed case', 'Bash(echo 0123456789abcdefABCDEF0123456789abcdefABCDEF)'],
  ['a long name in lower case', 'Bash(npm run build-and-deploy-everything-to-staging)'],
  ['a long mixed-case string with no digits', 'Bash(echo aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH)'],
  ['a long mixed-case string of few characters', 'Bash(echo AAAAAAAAAAAAAAAAaaaaaaaaaaaaaaaa11)'],
  // 3.89 bits per character, just under the 4 a random string needs.
  ['a long mixed-case string just short of random', 'Bash(echo aB3dE5gH7jK9mN1aB3dE5gH7jK9mN1aB)'],
  // Varied enough, but generated IDs are often one case, so only mixed case counts.
  ['a long string in lower case and digits', 'Bash(echo a3f9k2m8q1z7x4c6v5b0n9l2j8h3g7d1)'],
  ['a long string in upper case and digits', 'Bash(echo A3F9K2M8Q1Z7X4C6V5B0N9L2J8H3G7D1)'],
  ['a word that holds a token prefix', 'Bash(npm run task-runner-for-everything)'],
  ['a token prefix in another case', 'Bash(deploy SK-NOTAREALKEY0000000000)'],
  ['a password too short to be one', 'Bash(login password=abc)'],
  ['a token flag too short to be one', 'Bash(tool --token abc)'],
  ['an auth header too short to be one', "Bash(curl -H 'Authorization: Bearer abc')"],
  ['a URL password too short to be one', 'Bash(psql postgres://dev:ab@localhost/db)'],
  ['a token flag given a variable', 'Bash(tool --token $GH_TOKEN)'],
  ['a quoted token flag given a variable', 'Bash(tool --token "$GH_TOKEN")'],
  ['a key set from a variable', 'Bash(export API_KEY=$ANTHROPIC_API_KEY)'],
  ['a password set from a braced variable', 'Bash(login password=${PW})'],
  ['a password set from a template', 'Bash(login password={{db_password}})'],
  ['a password placeholder', 'Bash(login password=<your-password>)'],
  ['a flag naming a password file', 'Bash(tool --password-file=/run/secrets/pw)'],
  ['a variable naming a password file', 'Bash(PASSWORD_FILE=/run/pw npm start)'],
  ['a variable whose name ends in a secret name', 'Bash(OLDPWD=/tmp/project make)'],
];

for (const [what, text] of NOT_SECRETS) {
  test(`no secret in ${what}`, () => {
    assert.deepEqual(secretKinds(text), []);
  });
}

const SECRETS: [what: string, text: string, kind: SecretKind][] = [
  ['a Bearer header', "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://example.test)", 'auth header'],
  ['a Basic header', "Bash(curl -H 'Authorization: Basic bm90LWEtcmVhbC1wYXNzd29yZA==' https://example.test)", 'auth header'],
  ['a URL with a password', 'Bash(psql postgres://dev:not-a-real-pass@localhost/db)', 'URL with password'],
  ['a key assigned', 'Bash(export API_KEY=not-a-real-key-000)', 'credential assignment'],
  ['a password assigned to a longer name', 'Bash(DB_PASSWORD=not-a-real-pass-1 npm start)', 'credential assignment'],
  ['a quoted password assigned', 'Bash(login password="not-a-real-pass-1")', 'credential assignment'],
  ['a token flag', 'Bash(tool --token not-a-real-token-1)', 'credential flag'],
  ['a quoted token flag', 'Bash(tool --token "not-a-real-token-1")', 'credential flag'],
  ['a long random string', 'Bash(echo aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3kM5)', 'long random string'],
  // Exactly 4 bits per character.
  ['a long string just random enough', 'Bash(echo aB3dE5gH7jK9mN1paB3dE5gH7jK9mN1p)', 'long random string'],
  ['a password in upper case', 'Bash(login PASSWORD=not-a-real-pass-1)', 'credential assignment'],
  ['a token flag in mixed case', 'Bash(tool --Token not-a-real-token-1)', 'credential flag'],
  ['an auth header in lower case', "Bash(curl -H 'authorization: bearer notarealtoken0000000000')", 'auth header'],
  ['a password on the second line of a rule', 'Bash(login <<EOF\npassword=not-a-real-pass-1\nEOF)', 'credential assignment'],
];

const PREFIXED: [prefix: string, rest: string][] = [
  ['sk-', 'notarealkey0000000000'],
  ...[...'pousr'].map((letter): [string, string] => [`gh${letter}_`, 'notarealtoken00000000']),
  ['github_pat_', 'notarealtoken00000000'],
  ['AKIA', 'NOTAREALKEY00000'],
  ['xoxb-', '0000000000-notarealtoken'],
  ['AIza', `notarealkey${'0'.repeat(24)}`],
  ['glpat-', 'notarealtoken0000000'],
  ['npm_', `notarealtoken${'0'.repeat(23)}`],
  ['-----BEGIN ', 'RSA PRIVATE KEY-----'],
  ['-----BEGIN ', 'PRIVATE KEY-----'],
];

for (const [prefix, rest] of PREFIXED) {
  SECRETS.push([`a token starting ${prefix}`, `Bash(deploy ${prefix}${rest})`, 'known token prefix']);
}

for (const [what, text, kind] of SECRETS) {
  test(`${what} is a ${kind}`, () => {
    assert.deepEqual(secretKinds(text), [kind]);
  });
}

test('text with several kinds of secret lists each kind once, in a fixed order', () => {
  const text =
    "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' -H 'Authorization: Bearer notarealtoken1111111111'" +
    ' https://dev:not-a-real-pass@example.test --token not-a-real-token-1)';
  assert.deepEqual(secretKinds(text), ['credential flag', 'auth header', 'URL with password']);
});
