/** The kinds of secret that text from a settings file can hold. */
export type SecretKind =
  | 'known token prefix'
  | 'credential assignment'
  | 'credential flag'
  | 'auth header'
  | 'URL with password'
  | 'long random string';

interface SecretDetector {
  kind: SecretKind;
  found: (text: string) => boolean;
}

/**
 * One detector per kind, in the order kinds are reported, so one can be added
 * or dropped without touching the rest. Ported from the policy-integrity
 * experiment's scan_settings.py. A value that starts with `$` is a variable,
 * not a secret.
 */
const DETECTORS: readonly SecretDetector[] = [
  {
    kind: 'known token prefix',
    // Not inside a word: `task-runner-for-everything` holds no `sk-` token.
    found: matches(
      /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|-----BEGIN [A-Z ]*PRIVATE KEY)/,
    ),
  },
  {
    kind: 'credential assignment',
    // The name may end a longer one, as in DB_PASSWORD. The value must follow it, so PASSWORD_FILE isn't one.
    found: matches(
      /(?<![A-Za-z0-9])(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth)["']?\s*[=:]\s*["']?[^\s"'$<>{}]{6,}/i,
    ),
  },
  {
    kind: 'credential flag',
    found: matches(/--(password|passwd|token|api-key|apikey|secret|auth-token)[= ]+["']?[^\s"'$-][^\s"']{5,}/i),
  },
  { kind: 'auth header', found: matches(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/i) },
  { kind: 'URL with password', found: matches(/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{3,}@/) },
  { kind: 'long random string', found: (text) => (text.match(/[A-Za-z0-9+_=-]{32,}/g) ?? []).some(looksRandom) },
];

/** The kinds of secret `text` looks like it holds, each once, in a fixed order. Empty if none. */
export function secretKinds(text: string): SecretKind[] {
  return DETECTORS.filter((detector) => detector.found(text)).map((detector) => detector.kind);
}

function matches(pattern: RegExp): (text: string) => boolean {
  return (text) => pattern.test(text);
}

/** Whether a long token looks generated: not hex, mixed case with digits, and varied enough. */
function looksRandom(token: string): boolean {
  if (/^[0-9a-fA-F-]+$/.test(token)) {
    return false;
  }
  if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/\d/.test(token)) {
    return false;
  }
  return entropyBits(token) >= 4;
}

/** How varied `text` is: its Shannon entropy, in bits per character. */
function entropyBits(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / text.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}
