import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SecretKind } from '../src/secrets.js';
import { findSecrets } from '../src/settingsSecrets.js';

// Every secret here is fake. Tokens with a known prefix are joined at run time,
// so no secret scanner mistakes this file for a leak.
const GITHUB_TOKEN = ['gh', 'p_', 'notarealtoken00000000'].join('');
const API_KEY = ['sk', '-ant-', 'notarealkey00000000'].join('');
const BEARER_RULE = "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://example.test)";
const URL_RULE = 'Bash(psql postgres://dev:not-a-real-pass@localhost/db)';

test('settings with no rules and no env hold no secrets', () => {
  assert.deepEqual(findSecrets({}), []);
  assert.deepEqual(findSecrets({ permissions: { allow: [], deny: [], ask: [] }, env: {} }), []);
});

test('ordinary rules and env entries hold no secrets', () => {
  const settings = {
    permissions: { allow: ['Bash(npm test)', 'Read(./src/**)'], deny: ['Bash(rm -rf *)'], ask: ['Bash(git push:*)'] },
    env: { NODE_ENV: 'development', BASH_DEFAULT_TIMEOUT_MS: '60000' },
  };
  assert.deepEqual(findSecrets(settings), []);
});

test('a secret in an allow rule is found by its list and position', () => {
  assert.deepEqual(findSecrets({ permissions: { allow: ['Bash(npm test)', BEARER_RULE] } }), [
    { field: 'allow', index: 1, kinds: ['auth header'] },
  ]);
});

test('deny and ask rules are checked too', () => {
  assert.deepEqual(findSecrets({ permissions: { deny: [BEARER_RULE], ask: ['Bash(npm test)', URL_RULE] } }), [
    { field: 'deny', index: 0, kinds: ['auth header'] },
    { field: 'ask', index: 1, kinds: ['URL with password'] },
  ]);
});

test('a rule with several kinds of secret lists each kind', () => {
  const rule = "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://dev:not-a-real-pass@example.test)";
  assert.deepEqual(findSecrets({ permissions: { allow: [rule] } }), [
    { field: 'allow', index: 0, kinds: ['auth header', 'URL with password'] },
  ]);
});

test('the same secret in two rules is found twice', () => {
  assert.deepEqual(findSecrets({ permissions: { allow: [URL_RULE, URL_RULE] } }), [
    { field: 'allow', index: 0, kinds: ['URL with password'] },
    { field: 'allow', index: 1, kinds: ['URL with password'] },
  ]);
});

test('findings come in the order allow, deny, ask, env, and by position within each', () => {
  const settings = {
    env: { DB_PASSWORD: 'not-a-real-pass-1', NODE_ENV: 'development', ANTHROPIC_AUTH_TOKEN: 'not-a-real-token-1' },
    permissions: { ask: [URL_RULE], deny: [URL_RULE], allow: [BEARER_RULE, 'Bash(npm test)', URL_RULE] },
  };
  assert.deepEqual(findSecrets(settings), [
    { field: 'allow', index: 0, kinds: ['auth header'] },
    { field: 'allow', index: 2, kinds: ['URL with password'] },
    { field: 'deny', index: 0, kinds: ['URL with password'] },
    { field: 'ask', index: 0, kinds: ['URL with password'] },
    { field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] },
    { field: 'env', name: 'ANTHROPIC_AUTH_TOKEN', kinds: ['credential assignment'] },
  ]);
});

test('a finding never holds the secret', () => {
  const findings = findSecrets({ permissions: { allow: [BEARER_RULE] }, env: { DB_PASSWORD: 'not-a-real-pass-1' } });
  assert.equal(findings.length, 2);
  for (const secret of ['notarealtoken', 'not-a-real-pass']) {
    assert.ok(!JSON.stringify(findings).includes(secret), secret);
  }
});

const ENV_NOT_SECRETS: [what: string, name: string, value: string][] = [
  ['a token count', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', '32000'],
  ['a key helper setting', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', '3600000'],
  ['a switch', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', '1'],
  ['a socket path', 'SSH_AUTH_SOCK', '/private/tmp/agent.sock'],
  ['a path to a credentials file', 'GOOGLE_APPLICATION_CREDENTIALS', '/home/dev/gcloud/key.json'],
  // Written NAME=VALUE without quotes, this would read as one long random string.
  ['a model name', 'ANTHROPIC_SMALL_FAST_MODEL', 'claude-haiku-4-5-20251001'],
  ['a token given a variable', 'GITHUB_TOKEN', '$GH_TOKEN'],
  ['a password given a braced variable', 'DB_PASSWORD', '${PW}'],
  ['an empty key', 'API_KEY', ''],
  ['a password too short to be one', 'DB_PASSWORD', 'abc'],
];

for (const [what, name, value] of ENV_NOT_SECRETS) {
  test(`no secret in an env entry holding ${what}`, () => {
    assert.deepEqual(findSecrets({ env: { [name]: value } }), []);
  });
}

const ENV_SECRETS: [what: string, name: string, value: string, kinds: SecretKind[]][] = [
  ['a password', 'DB_PASSWORD', 'not-a-real-pass-1', ['credential assignment']],
  ['an auth token', 'ANTHROPIC_AUTH_TOKEN', 'not-a-real-token-1', ['credential assignment']],
  ['a cloud key', 'AWS_SECRET_ACCESS_KEY', 'not-a-real-key-000', ['credential assignment']],
  ['an auth header', 'ANTHROPIC_CUSTOM_HEADERS', 'Authorization: Bearer notarealtoken0000000000', ['auth header']],
  ['a URL with a password', 'ANTHROPIC_BASE_URL', 'https://dev:not-a-real-pass@proxy.example.test', ['URL with password']],
  ['a prefixed token under a plain name', 'DEPLOY_CONFIG', GITHUB_TOKEN, ['known token prefix']],
  ['a long random string', 'AWS_BEARER_TOKEN_BEDROCK', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3kM5', ['long random string']],
  ['an API key', 'ANTHROPIC_API_KEY', API_KEY, ['known token prefix', 'credential assignment']],
  ['a name that is itself a token', GITHUB_TOKEN, '1', ['known token prefix']],
];

for (const [what, name, value, kinds] of ENV_SECRETS) {
  test(`an env entry holding ${what} is found by its name`, () => {
    assert.deepEqual(findSecrets({ env: { [name]: value } }), [{ field: 'env', name, kinds }]);
  });
}
