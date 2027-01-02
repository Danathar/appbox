# Policies as code

JSON policies that `node scripts/check-policies.mjs` evaluates against the
repository tree. The `policy-check` workflow
([`.github/workflows/policy-check.yml`](../.github/workflows/policy-check.yml))
runs it on every pull request and every push to `main`. Its tests are in
[`scripts/tests/check-policies.test.mjs`](../scripts/tests/check-policies.test.mjs)
(`node --test scripts/tests/check-policies.test.mjs`). Node built-ins only.

**Why this matters more here than usual.** appbox has no human merge gate:
agent pull requests merge once the required checks pass, Tier 2 included
([risk tiers](../docs/risk-tiers.md)). Nobody reads a change to the image or
the updater before it reaches the machines. The rules below are how the
Tier 2 invariants are actually enforced. If an invariant is not here, or in
a test, nothing enforces it.

Changing a policy is a Tier 1 change. A change that loosens one is raised to
Tier 2 by the reviewer (risk-tiers.md, "How to apply it"), and some rules
cannot be loosened by editing JSON alone (see [the floor](#the-floor)).

To run it:

```sh
node scripts/check-policies.mjs                         # check this tree
node scripts/check-policies.mjs --classify host/install # print a path's tier
node --test scripts/tests/check-policies.test.mjs       # the checker's tests
```

## workflow-permissions.json

For every `.github/workflows/*.yml`:

- **Top-level `permissions:`** is present and grants no write: `{}`,
  `read-all` or `<scope>: read` only. Write scopes go on the job that needs
  them. Without a top-level block the token gets the repository default.
- **One exception, `build-appbox.yml`.** It predates this policy and has no
  top-level block; its only job declares `contents: read`,
  `packages: write`, `id-token: write`. `jobPermissionsSuffice` accepts that
  only while every job in the file declares its own `permissions:`, so a new
  job without one fails. The fix (add `permissions: {}` at the top) is a
  Tier 2 change to the build workflow; once it lands, remove the entry. The
  floor allows no other file in this list.
- **Every `uses:` is pinned** to a 40-character commit SHA with the tag in a
  trailing comment (`uses: actions/checkout@<sha> # v7.0.1`), including
  `actions/*`. Local `./` and `docker://` references are skipped.
- **`pull_request_target`** may be used (no workflow here does today:
  `labeler.yml` runs on `pull_request`, because GitHub blocks
  `pull_request_target` in public repositories by default from 2026-12-02),
  but such a workflow must not reference the pull request head:
  no `github.event.pull_request.head.sha|ref|repo`, `github.head_ref`,
  `refs/pull/` or `merge_commit_sha`, in any casing and with bracket access
  (`github['event']['pull_request']['head']['sha']`) normalized first. It runs with a write token, so checking
  out or running fork code there hands that token to the fork.
- **No event text in `run:`.** Expressions such as
  `${{ github.event.issue.title }}`, `github.head_ref`, `github.ref`,
  `toJSON(github.event)` or `inputs.*` inside a `run:` script are rejected, also
  inside a function such as `format()` or over several lines; pass them through `env:` and read `"$VAR"`.
  Numbers, SHAs and the repository name are allowed
  (`forbiddenRunExpressions`).

## check-policies-corpus.json

Not a rule: the fleet's shared regression corpus for this checker. Each row
is one workflow and the run-expression violations the checker must report
for it, one row per bypass fixed in any copy of the checker. The canonical
copy is in
[Danathar/dns-failover](https://github.com/Danathar/dns-failover/blob/main/policies/check-policies-corpus.json);
this file is a byte copy, pinned by SHA-256 and replayed through
`checkWorkflows` in `scripts/tests/check-policies.test.mjs` on every pull
request ([Danathar/akmods#245](https://github.com/Danathar/akmods/issues/245)).
Never edit it here: change the canonical copy, then copy it again and update
the pin.

## image-safety.json

The Tier 2 invariants of the image and of `host/appbox-update`.

- **No proprietary package in the public image.** `claude-desktop` must not
  appear in `packages/appbox.packages`, and no `apt-get`/`apt`/`aptitude`
  install or `dpkg -i` in `scripts/appbox.sh` or `ContainerFiles/appbox` may
  name it. A simulated install (`apt-get install -s`, used to list Claude's
  dependencies) is allowed. A longer name such as `claude-desktop-sync` is
  not the package; a version pin, arch suffix or `.deb` file name is.
  Quoting the name (`install -y "claude-desktop"`) does not hide it, while
  quoted text in a log message (`echo "..."`) is not read as a command.
- **The build-time guard stays.** In `scripts/appbox.sh`, after the last
  `apt-get install`, the `dpkg-query ... claude-desktop` check and its
  `exit 1` must remain (sequence `image-no-proprietary`).
- **The signing chain stays, in order** (sequence `build-signing`, in
  `build-appbox.yml`): `podman pull` the base image once, verify that pulled
  digest (`image@${digest}`) with
  `cosign verify --key keys/ublue-os-toolboxes.pub`, build with
  `--pull=never` so the build uses that verified copy and cannot fetch a
  different one, push, `cosign sign`, `cosign verify --key cosign.pub`, then
  `skopeo copy --preserve-digests` from that digest (`@${DIGEST}`) to
  `:latest`. That the push itself leaves `latest` alone is checked by
  `scripts/tests/build-workflow.test.mjs`.
- **The updater verifies before it replaces** (sequence `host-rebuild`, in
  `host/appbox-update`): `podman pull`, `verify --key`, the second
  `app_running_in_box` check, `image=${pinned}` and `pull=false` in the temp
  ini, then `assemble create --replace`. Sequence `host-main` requires the
  is-an-app-open check before `rebuild_box` is called, and `host-upgrade`
  requires `app_running_in_box "${pkg}"` before `--only-upgrade`.
- **No verification bypass** in the image, hook, updater, installer or build
  workflow: `trusted=yes`, `--allow-unauthenticated`,
  `AllowInsecureRepositories`, `--insecure` (curl, and cosign's
  `--insecure-ignore-tlog`/`-sct`), `--allow-insecure-registry`,
  `--tls-verify=false`, `--no-check-certificate`, `curl -k`.
- **The init hook installs only and never fails** (`scripts/claude-desktop-sync`,
  and `scripts/appbox-make-launchers`, which it runs):
  no `upgrade`, `dist-upgrade`, `full-upgrade` or `--only-upgrade` outside
  comments and quoted text; no `set -e`; the last command is `exit 0`.
  distrobox-init runs with errexit, so a failing hook stops the box and every
  app in it.
- **The public keys exist and are public keys**: `cosign.pub` and
  `keys/ublue-os-toolboxes.pub` contain `-----BEGIN PUBLIC KEY-----`.

Sequences are line based: each pattern must appear on a code line (comments
ignored) on or after the line of the previous one. They prove the steps are
present and ordered. They do not prove the steps are correct; the tests and
the reviewer agent do that. When a file is rewritten so a step is spelled
differently, update the pattern in the same pull request and say so.

## repo-target.json

Keeps `gh` write commands on `Danathar/appbox`.

- In the governance docs listed in `requireFlagGlobs` (this file, the
  runbook, multi-agent, quality, review rubric, risk tiers, strategy,
  SECURITY-AI and reflections), every `gh pr|issue|release|workflow|label|secret|variable`
  write and `gh run rerun|cancel|delete` carries `-R Danathar/appbox` or
  `--repo Danathar/appbox` on the same logical line (a trailing backslash
  continues a line).
- In every scanned Markdown file and workflow, no write command may name
  another repository with `-R`/`--repo`, no `GH_REPO` may point at another
  repository, and no `gh repo set-default` may name one. Read-only commands
  and links to other repositories are fine.

Other Markdown (README, CONTRIBUTING, agent directions) is not held to the
`-R` rule yet; the README's command for starting a build by hand is written
for a person in a clone. A file can be added to `requireFlagGlobs` once it
complies.

## no-secrets.json

No private key or secret file in the tree. Fails on files named like
`cosign.key`, `*.key`, `.env`, `.env.*`, `id_rsa`, `id_ed25519`, `*.p12`,
`.netrc` and similar, and on any file containing a PEM private key header
(including cosign's `ENCRYPTED SIGSTORE PRIVATE KEY`) or a GitHub or
Anthropic token pattern. The message names the path only, never the content.
`hosts/example.env` and other `hosts/*.env` files are settings, not secrets,
and are not matched. If this fails on a real key: remove it, then rotate the
key (see [the runbook](../docs/ai-ops-runbook.md#a-leaked-secret)). An
encrypted cosign key with an empty password is not protected.

## secret-argv.json

No secret on a command line. A program's arguments are readable by every
process on the runner (`/proc/<pid>/cmdline`) while it runs, so a token
handed over as an argument leaks to anything else running there. For every
`.github/workflows/*.yml`:

- **No credential flag with a secret in a `run:` script.** A value that
  references a variable named `*TOKEN*`, `*PASSWORD*`, `*PASSWD*` or
  `*SECRET*` (any case), or a `${{ }}` expression that does
  (`secrets.*`, `github.token`), must not follow `-p`, `--password`,
  `--creds` (`--src-creds`, `--dest-creds`) or `--registry-password`.
  Backslash continuations are joined first; comment lines are skipped.
- **No secret in a URL** in a `run:` script: `https://user:$TOKEN@host` or
  `https://$TOKEN@host`.
- **No secret in an action input that becomes a flag** (`actionInputs`):
  `redhat-actions/push-to-registry` turns its `password:` input into
  `podman push --creds=<user>:<password>`. Log in first with
  `docker/login-action` (it reads the password on stdin) and give the push
  step no `username:` or `password:`, as `build-appbox.yml` does
  ([#84](https://github.com/Danathar/appbox/issues/84)).

Pipe the secret in instead (`printf '%s' "$TOKEN" | podman login ...
--password-stdin`) or write it to a file (`printf '%s' "$TOKEN" > file`);
`printf` is a shell builtin, so neither puts the value in any program's
arguments. A secret passed through `env:` is fine. The rule reads names, not
values: a secret in a variable named like `$CREDS` is not seen.

## Risk tiers

Not a JSON policy: the checker compares the tier table in
[docs/risk-tiers.md](../docs/risk-tiers.md) with
[`risk-config.json`](../risk-config.json) and fails when tier numbers, names,
paths, required commands or scrutiny differ. A path takes the highest tier it
matches; an unlisted path is Tier 1.

## The floor

Every agent pull request merges once checks pass, so a pull request that
edits only a policy JSON file could quietly switch a rule off. The checker
hard-codes a minimum (`FLOOR` in `scripts/check-policies.mjs`) and fails when
a policy drops below it:

- `requireTopLevelPermissions` stays true, `pinPattern` stays 40-hex,
  `trustedActionOwners` stays empty, `forbiddenRunExpressions` stays set, and
  `jobPermissionsSuffice` lists nothing but `build-appbox.yml`;
- `claude-desktop` stays a proprietary package, both image build files and
  the package list stay checked, the `build-signing`, `host-rebuild` and
  `image-no-proprietary` sequences, both init hook rules and both public keys
  stay;
- every Tier 2 path named in the brief (`host/**`, `hosts/**`,
  `distrobox.ini`, `ContainerFiles/**`, `scripts/appbox.sh`,
  `scripts/claude-desktop-sync`, `scripts/appbox-launch`,
  `scripts/appbox-make-launchers`, `packages/**`, `keys/**`, `cosign.pub`,
  `.github/workflows/build-appbox.yml`, `.claude/settings.json`,
  `.claude/hooks/**`) stays in the highest tier of `risk-config.json`.

Lowering the floor means changing the script and its tests, which is a
visible change a reviewer can see. It is not a lock: an agent that edits the
script, the tests and the JSON together can still do it. That is what the
reviewer agent, the owner's `hold` label and the agent audit are for.

## What the checker does not defend against

It catches accidental omissions: a forgotten `permissions:` block, an
unpinned action, a refactor that drops `cosign sign` or moves the install of
a proprietary app into the image, an init hook that starts upgrading. It is
not a shell or YAML parser. It does not see through variables built at run
time, `eval`, generated scripts, or a package name assembled from parts. The
other layers are the tests (bats, e2e image build), the `test` required
check, the repository-scoped `GITHUB_TOKEN`, and the reviewer agent.
