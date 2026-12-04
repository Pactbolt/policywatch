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

/** One line per change, such as `- Removed from 'ask': "Read(./.env)"`. */
export function formatDriftReport(findings: readonly Change[]): string {
  return findings.map(formatFinding).join('\n');
}

/** Entries of `source` that `target` lacks, each listed once, in `source` order. */
function missingFrom(source: readonly string[] = [], target: readonly string[] = []): string[] {
  const present = new Set(target);
  return [...new Set(source)].filter((value) => !present.has(value));
}

function formatFinding(finding: Change): string {
  switch (finding.kind) {
    case 'removed':
      return `- Removed from '${finding.field}': ${quote(finding.value)}`;
    case 'added':
      return `- Added to '${finding.field}': ${quote(finding.value)}`;
    case 'changed':
      return `- Changed '${finding.field}': ${quote(finding.from)} → ${quote(finding.to)}`;
  }
}

function quote(value: string | undefined): string {
  return value === undefined ? '(unset)' : escapeForTerminal(JSON.stringify(value));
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
