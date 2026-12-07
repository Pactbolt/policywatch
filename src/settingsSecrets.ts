import { secretKinds, type SecretKind } from './secrets.js';
import type { Permissions } from './types.js';

const RULE_LISTS = ['allow', 'deny', 'ask'] as const;

/**
 * A rule or env entry that looks like it holds a secret: where it is (a rule's
 * list and position, or an env entry's name) and what kinds. Never a rule's
 * text or an env value.
 */
export type SecretFinding =
  | { field: (typeof RULE_LISTS)[number]; index: number; kinds: SecretKind[] }
  | { field: 'env'; name: string; kinds: SecretKind[] };

/** The parts of a settings file that are checked for secrets. `env` must already be checked to hold only strings. */
export interface SettingsToCheck {
  permissions?: Permissions | undefined;
  env?: Readonly<Record<string, string>> | undefined;
}

/** Every rule and env entry that looks like it holds a secret: allow, deny, ask, then env, each in file order. */
export function findSecrets(settings: SettingsToCheck): SecretFinding[] {
  return [...ruleSecrets(settings.permissions ?? {}), ...envSecrets(settings.env ?? {})];
}

function ruleSecrets(permissions: Permissions): SecretFinding[] {
  return RULE_LISTS.flatMap((field) =>
    (permissions[field] ?? []).flatMap((rule, index): SecretFinding[] => {
      const kinds = secretKinds(rule);
      return kinds.length > 0 ? [{ field, index, kinds }] : [];
    }),
  );
}

/**
 * Each entry is judged as the shell line that sets it, `NAME="VALUE"`, so
 * DB_PASSWORD given a literal value is a credential assignment and
 * MAX_THINKING_TOKENS isn't. The quotes keep the name and value from reading
 * as one long random string.
 */
function envSecrets(env: Readonly<Record<string, string>>): SecretFinding[] {
  return Object.entries(env).flatMap(([name, value]): SecretFinding[] => {
    const kinds = secretKinds(`${name}="${value}"`);
    return kinds.length > 0 ? [{ field: 'env', name, kinds }] : [];
  });
}
