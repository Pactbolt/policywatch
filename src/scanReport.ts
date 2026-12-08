import { escapeForTerminal } from './diff.js';
import type { FileScan } from './scan.js';
import { secretKinds } from './secrets.js';
import type { SecretFinding } from './settingsSecrets.js';

/**
 * The scan's results as text, a file at a time, in the order scanned. Never a
 * secret: a rule is named by its list and position, counted from 1, and an env
 * entry by its name, unless the name itself looks like a secret. Paths, names
 * and reasons are escaped, so they can't act on the terminal.
 */
export function formatScan(scans: readonly FileScan[]): string {
  return scans.flatMap(fileLines).join('\n');
}

function fileLines(scan: FileScan): string[] {
  const file = escapeForTerminal(scan.file);
  switch (scan.result) {
    case 'missing':
      return [`No file at ${file}`];
    case 'unchecked': {
      // A reason may run over several lines. Each is escaped on its own, so the breaks stay.
      const [first = '', ...rest] = scan.reason.split('\n').map(escapeForTerminal);
      return [`⚠ Could not check ${file}: ${first}`, ...rest];
    }
    case 'checked':
      if (scan.findings.length === 0) {
        return [`✔ No secrets found in ${file}`];
      }
      return [`✖ Possible secrets in ${file}:`, ...scan.findings.map((finding) => `- ${place(finding)}: ${finding.kinds.join(', ')}`)];
  }
}

function place(finding: SecretFinding): string {
  if (finding.field !== 'env') {
    return `Rule ${finding.index + 1} in '${finding.field}'`;
  }
  // A name that looks like a secret may be one, pasted into the wrong place.
  if (secretKinds(finding.name).length > 0) {
    return "An entry in 'env' whose name looks like a secret";
  }
  return `Entry ${escapeForTerminal(JSON.stringify(finding.name))} in 'env'`;
}
