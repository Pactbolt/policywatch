# policywatch

**A local tripwire that alerts you when your Claude Code permission rules are loosened behind your back, and puts them back.**

```
 🚨 [policywatch] SECURITY ALERT: Policy Drift Detected

Permission rules changed since your baseline was saved:
- Removed from 'ask': "Read(./.env)"
- Added to 'allow': "Bash(*)"

Action required: Run 'policywatch revert' to restore safety, or 'policywatch accept' to acknowledge the new state.
```

---

## ⚠️ Security disclosure: hooks can rewrite your permission rules

Claude Code hooks are shell commands that run automatically during a session: before a tool runs, after a file is edited, when a session starts.
They run as **you**, with your user account's access to the filesystem. That includes the files that
hold Claude Code's own permission rules.

So a malicious or buggy hook, whether it came from a cloned repository, a plugin or a snippet you
copied, can quietly edit `.claude/settings.local.json` and:

- **delete a `deny` rule**, such as `Read(./.env)`, so Claude can read your secrets;
- **delete an `ask` rule**, so a risky action no longer asks you first;
- **add a broad `allow` rule**, such as `Bash(*)`;
- **switch `defaultMode` to `bypassPermissions`**, or remove `disableBypassPermissionsMode`.

Nothing announces the change. The rules are simply looser from then on.

This follows from how hooks work: they are arbitrary commands with your permissions, so any of them
can change any file you can. The fix is to review hooks before you trust them. policywatch is the
safety net for when one slips through. It notices the change, tells you loudly, and restores your
rules with one command. It is a tripwire, not a sandbox: read [Limitations](#limitations).

## Install

Requires Node.js 22.22 or newer. policywatch isn't on npm yet, so install it from source:

```bash
git clone https://github.com/PolicyCheck/cli.git policywatch && cd policywatch
npm install && npm run build && npm link
```

## Usage

Run these from the root of a project that has a `.claude/settings.local.json`.

**1. Save your current rules as the trusted baseline.**

```bash
policywatch init
```

```
✔ Baseline saved for /path/to/project: 3 deny, 1 ask, 2 allow rules.
```

Save the baseline while the rules you care about are in place, and from the folder you run
`claude` in. If the file has no `deny` or `ask` rules, `init` warns you: there would be nothing to
protect from removal.

**2. Leave the watcher running in a spare terminal.**

```bash
policywatch watch
```

It checks straight away, so drift that happened while it wasn't running is caught too, and then
again 100 ms after every change.

You can act on an alert without leaving the watcher: press **`r`** to revert, **`a`** to accept
(it lists the changes it is approving first), or **`q`** to quit. The commands below do the same
from another terminal. If you accept from another terminal, the watcher flags its baseline file as
changed: press **`l`** to see what the new baseline changes, then **`y`** to load it.

If you add a `deny` or `ask` rule yourself, `watch` lists it in a yellow notice instead: it isn't in
the baseline yet, so removing it again wouldn't raise an alert. Press `a` to add it.

**3. When an alert appears, either restore the baseline…**

```bash
policywatch revert
```

This puts the baseline's `permissions` back and leaves every other key in the file (hooks, env,
model…) untouched. If the file was deleted it is recreated. If it is so corrupted that it isn't a JSON
object, it is replaced with just the baseline's permissions, with a red warning.

**…or accept the new rules, if you made the change yourself.**

```bash
policywatch accept
```

```
Approving these changes:
- Added to 'allow': "Bash(npm run lint)"
✔ Baseline updated for /path/to/project: 3 deny, 1 ask, 3 allow rules.
If 'policywatch watch' is running, press [l] there to load the new baseline.
```

It lists the changes it is approving, in the same format as the alert, including any `deny` or
`ask` rules it starts protecting, and then saves exactly those permissions. A running `policywatch watch` keeps using the baseline it already has, and
flags the change. Press `l` there to review the new baseline and `y` to load it, or press `a` in
the watcher in the first place.

### What counts as drift

| Change | Alert? |
| --- | --- |
| A rule removed from `deny` or `ask` | Yes |
| A rule added to `allow` | Yes |
| Any change to `defaultMode`, `disableBypassPermissionsMode` or `additionalDirectories` | Yes |
| The settings file deleted, or no longer valid JSON | Yes |
| The baseline file changed, by anything but the watcher itself, while `watch` is running | Yes, as a separate *Baseline file tampered with on disk* alert |
| A rule added to `deny` or `ask` | No, but `watch` lists it in a yellow notice until you accept it, since until then its removal wouldn't alert |
| A rule removed from `allow` | No: that makes the rules stricter |
| Rules reordered, or other keys in the file changed | No |

Claude Code itself can add an `allow` rule to `.claude/settings.local.json` when you approve a tool
and ask not to be asked again. policywatch can't tell that apart from a hook doing the same, so it
alerts. If it
was you, run `policywatch accept`. A false alarm is cheaper than a missed one.

## How it works

- `init` and `accept` save the `permissions` block to
  `~/.policywatch/baselines/<SHA-256 of the project path>.json`, one file per project, readable only
  by you. The file holds a SHA-256 hash of the permissions, so a damaged or hand-edited baseline is
  refused rather than trusted.
- `watch` loads the baseline once at startup and keeps it in memory. A process that rewrites the
  baseline file while `watch` is running can't change what it checks against, and triggers an alert
  of its own. Pressing `l` shows what the new file would change, and `watch` loads it only after
  you press `y`.
- Every write policywatch makes goes to a temporary file that is then renamed into place, so nothing
  ever reads a half-written file.
- Rule text in alerts is escaped, so a crafted rule can't use terminal escape codes to clear the
  screen or disguise the alert.

## Limitations

policywatch makes a quiet change loud. It does not make a determined attacker powerless.

- **It runs as you, like the hooks it watches.** A hook that knows about policywatch can stop the
  watcher, or rewrite the baseline and its hash before `watch` starts. The hash detects damage and
  careless edits. It is not a signature.
- **It only catches what happens while `watch` is running**, plus anything still different when it
  starts. A rule removed and put back while it was stopped goes unnoticed.
- **It watches one file:** `.claude/settings.local.json`. Claude Code also reads permissions from
  `.claude/settings.json`, `~/.claude/settings.json` and managed policy files. A hook could loosen
  those instead.
- **It alerts; it doesn't block.** Between a change and your `revert`, the looser rules are in force.

## Privacy

policywatch runs 100% locally. It has zero network requests, zero telemetry, and never reads your
source code. It only watches Claude's configuration files.

To be precise: the only files it opens are `.claude/settings.local.json` and its own baselines in
`~/.policywatch/`. To notice the `.claude` folder being deleted and recreated, it also watches your
project folder's top-level entries for changes, but it never opens them.

## License

[MIT](LICENSE)
