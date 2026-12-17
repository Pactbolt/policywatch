# Changelog

Every release of policywatch, newest first. Versions follow [semantic versioning](https://semver.org/):
until 1.0, a minor version may change how a command works.

## 0.1.0 (2026-12-17)

The first release. Requires Node.js 22.22 or newer.

- **`policywatch init`** saves the `permissions` block of `.claude/settings.local.json` as the
  project's baseline, and warns when it has no `deny` or `ask` rules to protect.
- **`policywatch watch`** alerts as soon as the rules get looser: a `deny` or `ask` rule removed, an
  `allow` rule added, a change to `defaultMode`, `disableBypassPermissionsMode` or
  `additionalDirectories`, or the file deleted or no longer valid JSON. It also alerts when the
  baseline file changes under it. Press `r` to revert, `a` to accept, `l` then `y` to load a new
  baseline, or `q` to quit.
- **`policywatch revert`** puts the baseline's permissions back and leaves the rest of the file
  alone. **`policywatch accept`** lists the changes it approves, then saves them as the baseline.
- **`policywatch history`** shows every change to the rules policywatch has seen, from a
  hash-chained log, and reports any damage to it. `--json` prints the log as stored, for scripts.
- **`policywatch scan`** looks for passwords, tokens and keys in the rules and `env` of
  `.claude/settings.local.json` and `.claude/settings.json`, without printing them, and says
  whether git, a Docker build or `npm publish` could carry each file off the machine.
  **`--remove`** takes the `allow` rules among them out of the local file and the baseline.
- `history`, `watch` and `accept` never show a rule that looks like it holds a secret, only what
  it seems to hold.
- Runs entirely on your machine, with no network requests and no telemetry.
