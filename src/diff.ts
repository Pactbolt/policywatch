import { isDeepStrictEqual } from 'node:util';
import { secretKinds, type SecretKind } from './secrets.js';
import type { Permissions } from './types.js';

/** One way the current permissions have loosened or moved away from the baseline. */
export type DriftFinding =
  | { kind: 'removed'; field: 'deny' | 'ask' | 'additionalDirectories'; value: string }
  | { kind: 'added'; field: 'allow' | 'additionalDirectories'; value: string }
  | {
      kind: 'changed';
      field: 'defaultMode' | 'disableBypassPermissionsMode';
      from: string | undefined;
      to: string | undefined;
    };

/** A deny or ask rule the baseline lacks, so its removal wouldn't be reported as drift. */
export type UnprotectedRule = { kind: 'added'; field: 'deny' | 'ask'; value: string };

/** A difference from the baseline that accept shows before saving. */
export type Change = DriftFinding | UnprotectedRule;

/** The permissions that hold lists of rules or directories, in the order changes to them are listed. */
const LIST_FIELDS = ['deny', 'ask', 'allow', 'additionalDirectories'] as const;

/** The permissions that hold one value, listed after the lists. */
const MODE_FIELDS = ['defaultMode', 'disableBypassPermissionsMode'];

/**
 * Any difference between two sets of permissions, whether it loosens them or
 * not. A `changed` field may be a key policywatch doesn't check yet, so its
 * values can be any JSON.
 */
export type PermissionChange =
  | { kind: 'removed' | 'added'; field: (typeof LIST_FIELDS)[number]; value: string }
  | { kind: 'changed'; field: string; from: unknown; to: unknown };

/**
 * Every difference between two sets of permissions, loosening or not: the
 * rules and directories removed from and added to each list, then each mode
 * that changed, then any other key that changed, by name. The order of rules
 * and of keys is ignored, and a rule listed twice counts once.
 */
export function comparePermissions(before: Permissions, after: Permissions): PermissionChange[] {
  const changes: PermissionChange[] = [];
  for (const field of LIST_FIELDS) {
    for (const value of missingFrom(before[field], after[field])) {
      changes.push({ kind: 'removed', field, value });
    }
    for (const value of missingFrom(after[field], before[field])) {
      changes.push({ kind: 'added', field, value });
    }
  }
  const known = new Set<string>([...LIST_FIELDS, ...MODE_FIELDS]);
  const others = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !known.has(key))
    .sort();
  for (const field of [...MODE_FIELDS, ...others]) {
    if (!isDeepStrictEqual(before[field], after[field])) {
      changes.push({ kind: 'changed', field, from: before[field], to: after[field] });
    }
  }
  return changes;
}

/**
 * Compares the current permissions with the baseline. Reports deny and ask
 * rules that were removed, allow rules that were added, and any change to
 * `additionalDirectories`, `defaultMode` or `disableBypassPermissionsMode`.
 * Tightening (a new deny rule, a removed allow rule) is not drift. Rule order
 * is ignored.
 */
export function findDrift(baseline: Permissions, current: Permissions): DriftFinding[] {
  const findings: DriftFinding[] = [];
  for (const field of ['deny', 'ask'] as const) {
    for (const value of missingFrom(baseline[field], current[field])) {
      findings.push({ kind: 'removed', field, value });
    }
  }
  for (const value of missingFrom(current.allow, baseline.allow)) {
    findings.push({ kind: 'added', field: 'allow', value });
  }
  for (const value of missingFrom(current.additionalDirectories, baseline.additionalDirectories)) {
    findings.push({ kind: 'added', field: 'additionalDirectories', value });
  }
  for (const value of missingFrom(baseline.additionalDirectories, current.additionalDirectories)) {
    findings.push({ kind: 'removed', field: 'additionalDirectories', value });
  }
  for (const field of ['defaultMode', 'disableBypassPermissionsMode'] as const) {
    if (baseline[field] !== current[field]) {
      findings.push({ kind: 'changed', field, from: baseline[field], to: current[field] });
    }
  }
  return findings;
}

/**
 * Deny and ask rules in the current permissions that the baseline lacks. They
 * make the rules stricter, so they aren't drift, but until the baseline holds
 * them, removing them again goes unnoticed.
 */
export function findUnprotectedRules(baseline: Permissions, current: Permissions): UnprotectedRule[] {
  const rules: UnprotectedRule[] = [];
  for (const field of ['deny', 'ask'] as const) {
    for (const value of missingFrom(current[field], baseline[field])) {
      rules.push({ kind: 'added', field, value });
    }
  }
  return rules;
}

/** What accepting `current` changes in the baseline: the drift, then the rules it starts protecting. */
export function findChanges(baseline: Permissions, current: Permissions): Change[] {
  return [...findDrift(baseline, current), ...findUnprotectedRules(baseline, current)];
}

/**
 * One line per change, such as `- Removed from 'ask': "Read(./.env)"`. A rule,
 * directory or value that looks like it holds a secret is never shown, only
 * the kinds of secret it seems to hold.
 */
export function formatDriftReport(findings: readonly PermissionChange[]): string {
  return findings.map(formatFinding).join('\n');
}

/** Entries of `source` that `target` lacks, each listed once, in `source` order. */
function missingFrom(source: readonly string[] = [], target: readonly string[] = []): string[] {
  const present = new Set(target);
  return [...new Set(source)].filter((value) => !present.has(value));
}

function formatFinding(finding: PermissionChange): string {
  switch (finding.kind) {
    case 'removed':
      return `- Removed from '${finding.field}': ${listed(finding.field, finding.value)}`;
    case 'added':
      return `- Added to '${finding.field}': ${listed(finding.field, finding.value)}`;
    case 'changed':
      return `- Changed '${escapeForTerminal(finding.field)}': ${quote(finding.from)} → ${quote(finding.to)}`;
  }
}

/** A rule or directory as JSON, made safe for a terminal, judged for secrets as the scan judges it. */
function listed(field: (typeof LIST_FIELDS)[number], value: string): string {
  const kinds = secretKinds(value);
  if (kinds.length > 0) {
    return `${field === 'additionalDirectories' ? 'a directory' : 'a rule'} ${seemsSecret(kinds)}`;
  }
  return escapeForTerminal(JSON.stringify(value));
}

/** A value as JSON, made safe for a terminal, or `(unset)`. Its JSON is judged for secrets, as it may be any value. */
function quote(value: unknown): string {
  if (value === undefined) {
    return '(unset)';
  }
  const json = JSON.stringify(value);
  const kinds = secretKinds(json);
  return kinds.length > 0 ? `a value ${seemsSecret(kinds)}` : escapeForTerminal(json);
}

function seemsSecret(kinds: readonly SecretKind[]): string {
  return `that looks like it holds a secret (${kinds.join(', ')})`;
}

// Text in an alert can come from a file a hook wrote. These characters could
// rewrite or hide the alert in a terminal: C0 and C1 controls (including ESC),
// DEL, zero-width and bidi-override characters, and line separators.
const TERMINAL_UNSAFE = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}\u{feff}]/gu;

/** Replaces characters a terminal could act on with visible `\uXXXX` codes. */
export function escapeForTerminal(text: string): string {
  return text.replace(
    TERMINAL_UNSAFE,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
