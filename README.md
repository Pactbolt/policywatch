# policywatch

**A history and an undo button for your Claude Code permission rules.**

Claude Code keeps the rules for what it may do without asking you in `.claude/settings.local.json`,
and they change more often than you might think: you approve a command and Claude Code saves a rule,
or a hook or script edits the file. policywatch keeps track of those rules for you:

- **Watch:** `policywatch watch` alerts you as soon as the rules get looser, such as a `deny` or
  `ask` rule removed or an `allow` rule added.
- **Undo:** `policywatch revert` puts your saved rules back and leaves the rest of the file alone.
  `policywatch accept` approves the change instead.
- **History:** `policywatch history` shows each change to the rules that policywatch has seen, and
  when it happened, from a hash-chained log.
- **Scan:** `policywatch scan` finds passwords and tokens saved in your settings files without
  printing them, and warns you when git, a Docker build or `npm publish` could carry a file off
  your machine. `policywatch scan --remove` takes the `allow` rules among them out of your settings
  and the baseline.

Everything runs on your machine, with no network requests and no telemetry: see [Privacy](#privacy).

**Status:** early development. It works and has a full test suite, but it isn't on npm yet, and its
commands may still change before 1.0. What changed in each version is in the
[changelog](CHANGELOG.md).

When the rules get looser, `watch` shows an alert like this:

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

Requires Node.js 22.22 or newer. policywatch isn't on npm yet, so if you find a package with this
name there, it isn't this one. Install it from source:

```bash
git clone https://github.com/Pactbolt/cli.git policywatch && cd policywatch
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
`ask` rules it starts protecting, and then saves exactly those permissions. If there are none, for
example because you only removed an `allow` rule, it says so and still saves. A running `policywatch watch` keeps using the baseline it already has, and
flags the change. Press `l` there to review the new baseline and `y` to load it, or press `a` in
the watcher in the first place.

**4. Look back at what changed, and when.**

```bash
policywatch history
```

```
History for /path/to/project

2026-12-04 15:02:11 +01:00  History started
2026-12-04 15:02:11 +01:00  Baseline saved by init
    - Added to 'deny': "Read(./.env)"
2026-12-04 15:03:40 +01:00  watch started
2026-12-04 15:03:40 +01:00  Settings checked: they match the baseline
2026-12-04 15:20:05 +01:00  Settings checked: they drift from the baseline
    - Removed from 'deny': "Read(./.env)"
2026-12-04 15:20:09 +01:00  Settings restored by r in watch
    - Added to 'deny': "Read(./.env)"
2026-12-04 15:40:00 +01:00  watch stopped by q
```

It lists every entry in the project's history log, oldest first, in your local time. Under each
entry that records the settings file's permissions, it lists what changed in them since the last
one, tightening included, so you can see when a rule appeared or went. If the log has been damaged
or edited, it shows the entries it can still read, then lists the problems in red and exits 1.

For scripts, `policywatch history --json` prints the same history as JSON: the project path, every
entry exactly as the log stores it (times in UTC), and the list of problems. Any problems are still
listed in red on stderr, and it still exits 1, so piping the JSON into another tool can't hide them.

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

## Secrets in your settings

When you let Claude Code always allow a command, the `allow` rule it saves holds the whole command,
including any password or token typed into it. A settings file can also hold API keys in `env`. To
check a project's settings files for them:

```bash
policywatch scan
```

```
✖ Possible secrets in /path/to/project/.claude/settings.local.json:
- Rule 4 in 'allow': credential assignment
- Entry "ANTHROPIC_API_KEY" in 'env': known token prefix, credential assignment
  Tracked by git, so a push sends it. If it has been pushed, treat these secrets as leaked.
  In the Docker build context, as .dockerignore doesn't leave it out. Add it there.
✔ No secrets found in /path/to/project/.claude/settings.json

To remove the allow rules listed under /path/to/project/.claude/settings.local.json: policywatch scan --remove
```

It checks every rule in `allow`, `deny` and `ask`, and every `env` entry, in the project's
`.claude/settings.local.json` and `.claude/settings.json`. It looks for tokens with a known prefix
(such as `ghp_` or `sk-`), passwords, tokens and keys set in a command or passed as a flag,
`Bearer` and `Basic` credentials, URLs with a password, and long random strings. It names each one by where it
is and what it looks like, never printing the secret itself, and exits 1 if it finds any, or if a
file can't be checked. It only reads: it changes nothing and records nothing. If the local file has
`allow` rules it could take out, it ends by saying so: see [Removing them](#removing-them).

It also asks git whether each file could leave this machine, and says so under the file.
`settings.local.json` is meant to stay on this machine, so the scan says so whenever git tracks it,
doesn't ignore it, or ignores it only through this machine's own git settings (such as your global
ignore file) rather than the repository's `.gitignore`. `settings.json` is meant to be shared, so
the scan says so only when that file holds possible secrets. What git says doesn't change the exit
code, but if git can't answer about a file, the scan exits 1, since it can't vouch for that file.

It also checks whether a Docker build of the project's top folder would send each file to the
builder, and whether `npm publish` would put it in the package, and says so by the same rule. For
Docker it follows `.dockerignore`, and the ignore file of any Dockerfile at the top that has its own
(such as `app.Dockerfile.dockerignore`), which builds with that Dockerfile use instead. For npm it
follows `package.json` (`private`, `files`, `main`, `bin`, `browser` and `directories.bin`) and the
`.npmignore` and `.gitignore` files npm reads, as npm 11 does. It never runs Docker or npm, so none
of the project's scripts run. If it can't tell, for example because an ignore file has a line Docker
or npm would refuse, `package.json` isn't valid JSON, or a `.dockerignore` pattern uses something
policywatch doesn't follow, it says why under the file and exits 1.

What these checks don't cover:

- **Docker:** only a build of the project's top folder, and only when there is a Dockerfile, a
  compose file or a `.dockerignore` at the top. A Dockerfile kept elsewhere may have its own ignore
  file next to it, which policywatch doesn't look for. It tells whether a build sends the file to the
  builder, not whether a Dockerfile copies it into an image.
- **npm:** only `npm publish` from the project's top folder, without workspaces. It reads npm's
  ignore files only in the folders on the way to each settings file, though npm stops at a broken
  one anywhere.

It is a quick check, not a guarantee: it can miss a secret, and flag something that isn't one. If it
finds a real secret, remove it, by hand or with `scan --remove`, then rotate it. If the file has ever
left this machine (committed, pushed, shared or synced), treat the secret as leaked. The history log
may hold copies of the rule too: see [Privacy](#privacy).

### Removing them

```bash
policywatch scan --remove
```

```
✖ Possible secrets in /path/to/project/.claude/settings.local.json:
- Rule 2 in 'allow': credential assignment
- Rule 3 in 'allow': URL with password
- Entry "DB_PASSWORD" in 'env': credential assignment
✔ No secrets found in /path/to/project/.claude/settings.json

✔ Removed 2 allow rules from /path/to/project/.claude/settings.local.json.
✔ Removed 2 allow rules from the baseline.
If 'policywatch watch' is running, press [l] there to load the new baseline.
The history log still holds copies of the removed rules in 1 entry. It is only on this machine: deleting /Users/you/.policywatch/history/5fc0f6e748c5bc1be151c234beaa1dd8e52fec437ce2681151019e2648ee50c7.jsonl removes them, along with this project's history.
Rotate the secrets in the removed rules, so that any copy left anywhere is useless.
Left for you: 1 possible secret listed above. Remove it by hand, then rotate it.
policywatch removes only allow rules from /path/to/project/.claude/settings.local.json: removing a deny or ask rule would loosen your rules, and your setup may need an env entry.
```

It runs the scan, then takes every `allow` rule the scan flagged out of
`.claude/settings.local.json`. It also takes every such rule out of the project's baseline, even
one you already removed from the file by hand, so `revert` can't put it back. Nothing else in either
file changes. It records the removal in the history log, so
`policywatch history` shows when the rules went, without showing the rules.

It leaves the rest to you, and says how many possible secrets that is:

- **`deny` and `ask` rules:** removing one would loosen your rules.
- **`env` entries:** your setup may need them.
- **Anything in `.claude/settings.json`:** it is shared, and policywatch changes only the file it
  watches.

The history log keeps its copies of the removed rules, so its chain of hashes stays intact. The
report says how many entries hold them, and how to delete them: see [Privacy](#privacy).

It exits 0 when every possible secret the scan found was removed and recorded. It exits 1 when
anything is left to you: a possible secret it doesn't remove, a file or a baseline it couldn't
check, a question git, Docker or npm couldn't answer, or a history log it couldn't read or write.
If the local file can't be checked, it changes nothing.

## How it works

- `init` and `accept` save the `permissions` block to
  `~/.policywatch/baselines/<SHA-256 of the project path>.json`, one file per project, readable only
  by you. The file holds a SHA-256 hash of the permissions, so a damaged or hand-edited baseline is
  refused rather than trusted. `scan --remove` saves it again without the rules it removes.
- `watch` loads the baseline once at startup and keeps it in memory. A process that rewrites the
  baseline file while `watch` is running can't change what it checks against, and triggers an alert
  of its own. Pressing `l` shows what the new file would change, and `watch` loads it only after
  you press `y`.
- `init`, `accept`, `revert` and `scan --remove` also add an entry to the project's history log,
  `~/.policywatch/history/<SHA-256 of the project path>.jsonl`, readable only by you. Each entry is
  one line of JSON holding a full copy of the permissions at that moment. A `revert` entry also
  holds the `permissions` block it replaced. A `scan --remove` entry also holds how many rules it
  removed, and the baseline's new permissions if it changed them. `policywatch history` shows the
  log, and only reads it.
- `watch` adds entries as well: when it starts and stops, for `r`, `a` and `l` then `y`, and the
  permissions it finds each time it checks the settings file, unless nothing changed since the last
  check. That includes changes that raise no alert, such as a removed `allow` rule. When the
  baseline file changes under it, `watch` records each new version: the permissions in it if it is
  still a valid baseline, or that it was deleted or no longer passes its checks.
- Each entry includes the SHA-256 hash of the entry before it, so editing, reordering or removing
  entries in the middle of the log breaks the chain. Entries are only ever appended, one writer at a
  time. If the last line is damaged, say by a crash, it is kept and a new chain starts after it,
  noting which line was damaged.
- If the log can't be written, the action still happens, but the command prints an error and exits 1.
  `watch` keeps watching, and exits 1 when you stop it.
- Baselines and settings are written to a temporary file that is then renamed into place, so
  nothing ever reads a half-written file.
- Rule text in alerts is escaped, so a crafted rule can't use terminal escape codes to clear the
  screen or disguise the alert.

## Limitations

policywatch makes a quiet change loud. It does not make a determined attacker powerless.

- **It runs as you, like the hooks it watches.** A hook that knows about policywatch can stop the
  watcher, rewrite the baseline and its hash before `watch` starts, or rewrite the history log with
  a fresh chain. The hashes detect damage and careless edits. They are not signatures.
- **It only catches what happens while `watch` is running**, plus anything still different when it
  starts. A rule removed and put back while it was stopped goes unnoticed.
- **It watches one file:** `.claude/settings.local.json`. Claude Code also reads permissions from
  `.claude/settings.json`, `~/.claude/settings.json` and managed policy files. A hook could loosen
  those instead.
- **It alerts; it doesn't block.** Between a change and your `revert`, the looser rules are in force.

## Privacy

policywatch runs 100% locally. It has zero network requests, zero telemetry, and never reads your
source code. It only watches Claude's configuration files.

To be precise: the only files it opens are `.claude/settings.local.json`, `.claude/settings.json`
(read only by `policywatch scan`), the Docker and npm files below (also read only by the scan), and
its own baselines, history logs and lock files in `~/.policywatch/`. To notice the `.claude` folder
being deleted and recreated, it also watches your project folder's top-level entries for changes,
but it never opens them.

`policywatch scan` also runs `git` on this machine, to ask whether each settings file is tracked or
ignored. Git reads the repository's list of tracked files, its ignore files and your git config, but
not your source code. policywatch turns off the repository's `core.fsmonitor` setting, which could
otherwise make git start another program.

To tell what a Docker build or `npm publish` would take, the scan reads `package.json`,
`.dockerignore` and the ignore files of Dockerfiles at the project's top, and `.npmignore` and
`.gitignore` at the top and in `.claude`. To find them, it lists the names in the project's top
folder and in `.claude`, and checks whether each entry in `package.json`'s `files` is a file or a
folder. When `package.json` names a `directories.bin` folder and no `bin`, it lists the names in that
folder and every folder under it, as npm does. It never opens a Dockerfile or any other file, and
never runs Docker or npm.

The history log keeps every set of permissions policywatch saves, restores or finds, with no expiry. Nothing
else from your settings file, such as `env`, is ever written to it. But permission rules can hold
secrets themselves: when you let Claude Code always allow a command, the `allow` rule it saves can
contain the command itself, including any token typed into it. The log then keeps that token too,
even after `scan --remove` takes the rule out of your settings. To remove it, delete the project's
file in `~/.policywatch/history/`, which deletes its history as well.

`policywatch history`, the alerts in `watch` and the list `accept` prints never show such a rule.
They show a rule, directory or value that looks like it holds a secret, by the same checks as
`scan`, only as what it seems to hold:

```
- Added to 'allow': a rule that looks like it holds a secret (credential assignment)
```

`policywatch history --json` is the exception: it prints every entry exactly as the log stores it,
rules included, for scripts that need them.

## License

[MIT](LICENSE)
