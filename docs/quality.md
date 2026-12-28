# Quality dashboard

Which quality signals appbox has, where each one lives, and how to read it.
There is no hosted dashboard: the signals are GitHub Actions runs, issues
opened by scheduled workflows, and committed files. This page is the index.
Runs are at <https://github.com/Danathar/appbox/actions>.

**Why these signals carry weight.** Agent pull requests merge once the
required checks `test`, `Coverage gate` and `policy-check` pass,
on every tier, with no human reading them first
([risk tiers](risk-tiers.md)). So three green checks are the decision, not
a hint. A signal that is missing or flaky is a hole in the gate, not just a
noisy dashboard.

**State when written (2026-11-07).** On `main` only `build-appbox.yml`
existed. The other workflows below arrive in the ACMM onboarding pull
requests, which were opened together; each workflow's own header is the
source of truth for what it does once it is on `main`. This page does not
copy their job lists, so it cannot drift from them.

## Signals

| Signal             | Where it lives                                                                                           | What it tells you                                                                                                                                                                                                                               | Blocks merge                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `test`             | `.github/workflows/ci.yml`, the aggregate job named `test`                                               | every CI job passed: shellcheck on the shell scripts, the bats unit tests, `node --test` over the tooling and hook tests (and no more lines of the Bash guard untested than its ceiling), the e2e image build                                   | yes, required check `test`                                     |
| e2e image build    | a job in `ci.yml`, tests in `tests/e2e/`                                                                 | the image still builds and its smoke checks pass, before anything is pushed                                                                                                                                                                     | yes, through `test`                                            |
| coverage gate      | `.github/workflows/coverage-gate.yml`, floors and ceilings in `.coverage-thresholds.json`                | shell line coverage under the bats tests has not dropped below the floor, and no more lines go untested than the ceiling allows                                                                                                                 | yes, required check `Coverage gate`                            |
| policy check       | `.github/workflows/policy-check.yml`, `scripts/check-policies.mjs`, [`policies/`](../policies/README.md) | workflow hygiene, the image and updater invariants, repository target, no committed secrets, risk-tier drift                                                                                                                                    | yes, required check `policy-check`, and through `test` (below) |
| image build        | `.github/workflows/build-appbox.yml`                                                                     | on a pull request: the image builds (no push, no signing). On `main` and daily: built, pushed, signed and verified                                                                                                                              | no (not required); red is serious                              |
| nightly compliance | `.github/workflows/nightly-compliance.yml`                                                               | the checks re-run every night against `main`, so drift in a base image or vendor repo shows up without a pull request                                                                                                                           | no, opens or updates one issue                                 |
| auto issues        | `.github/workflows/auto-issues.yml`                                                                      | a red run on `main`, or a scheduled run that ends cancelled (a time limit does that), becomes a tracking issue                                                                                                                                  | no, notification                                               |
| agent audit        | `.github/workflows/agent-audit.yml`, `scripts/ai-audit-report.mjs`                                       | audit findings on merged agent pull requests: `dco` (a commit without sign-off), `signature` (a Hive App pull request without its signature line), `required-check` (a required check not green at merge), `hold` (merged while labeled `hold`) | no, report                                                     |
| agent PR signature | `.github/workflows/agent-signature.yml`, `scripts/pr-signature-check.mjs`                                | an open agent pull request has the hive signature line, by the same test the agent audit uses                                                                                                                                                   | no, advisory (not yet required)                                |
| auto-QA            | `.github/workflows/auto-qa.yml`, `.github/auto-qa-tuning.json`, `scripts/auto-qa-tuner.mjs`              | proposes raising coverage floors when the tests allow it; never lowers one                                                                                                                                                                      | no, report                                                     |
| PR metrics         | `.github/workflows/pr-metrics.yml`, `scripts/pr-metrics.mjs`, [`metrics.md`](metrics.md)                 | acceptance rate and time to merge, by author                                                                                                                                                                                                    | no, report                                                     |
| Codex review       | `chatgpt-codex-connector[bot]` comments, `P0`-`P3`                                                       | an outside review of a pull request ([review rubric](review-rubric.md))                                                                                                                                                                         | no, advisory; may not post at all                              |

**Why the policies block through `test`.** `ci.yml` runs `node --test` over
`scripts/tests/`, and `scripts/tests/check-policies.test.mjs` includes a test
that the whole tree passes every policy. So a policy violation turns `test`
red even though `policy-check.yml` is a separate workflow. `policy-check`, a
required check of its own, reports the same violations with a plainer message.

`build-appbox.yml` is not part of `test`, because it already runs on its own
schedule and on every push that changes the image. Its pull request run is
still the real proof that an image change builds; read it on any Tier 2
image change.

## How to read them

- **Start with `test` on the pull request.** If it is red, the failing job
  says which layer: shellcheck, bats, node tests, or the image build.
- **For an image change, also read the `build-appbox` run** on the pull
  request, and after merge the push run on `main`: that is the one that
  signs and verifies. A machine only picks the new image up at its next
  recreate.
- **A green `main` is not the same as healthy machines.** Machines report to
  their own journal, not to GitHub. The only way to know a machine applied
  an update is on the machine
  (`journalctl --user -u appbox-update`, `host/appbox-update --show-config`).
- **Green on a stale branch says little.** Check the branch is current with
  `main` before trusting it.
- **Scheduled reports open issues, they do not fix anything.** An open
  nightly or auto-issues tracking issue means `main` or its inputs changed
  under it; see the [runbook](ai-ops-runbook.md#a-red-main).

Commands:

```sh
gh run list -R Danathar/appbox --branch main --limit 10
gh run list -R Danathar/appbox --workflow build-appbox.yml --limit 5
gh run view <run-id> -R Danathar/appbox --log-failed
gh pr checks <N> -R Danathar/appbox
```

## Mutation check on changed lines

A guard-hook fix can merge with every test green and still have changed lines the tests do not notice when
they are broken. Until now a later hand mutation audit found those, and each needed a separate test-only pull
request (#117, #154). `scripts/mutation-check.mjs` does that audit for the changed lines of a pull request
(#154).

- **State:** the script, its tests, `stryker.config.mjs` and `.mutation-survivors.json` are in the tree and
  can be run by hand. `.github/workflows/mutation-check.yml` runs it on each pull request as an advisory job
  (`continue-on-error`, 45 minute timeout, 35 minute budget). It is its own workflow, never in `ci.yml`'s
  `test` needs and never a required check.
- **What it mutates:** only the added and changed lines (`git diff -U0 <base>...HEAD`) of
  `.claude/hooks/*.mjs` and `scripts/*.mjs`. Tests are never mutated.
- **Which tests it runs:** [StrykerJS](https://stryker-mutator.io/) `@stryker-mutator/core` 10.3.0 with its
  built-in `command` test runner, so the tests stay plain `node --test` files. Hook files run against
  `node --test` on the files listed in `HOOK_TESTS` in `scripts/mutation-check.mjs`; a
  script `scripts/<name>.mjs` runs against `scripts/tests/<name>.test.mjs`, and a changed script without one
  is reported. `.claude/hooks/tests/shell-reader.test.mjs` is never in a command: it pins the reader's sha256,
  so it fails for every mutant and would count each one as killed.
- **No dependency:** install the pinned Stryker with `npm install --prefix <dir> --no-save --ignore-scripts
  --no-audit --no-fund @stryker-mutator/core@10.3.0`, outside the checkout; the repository has no
  `package.json`. `scripts/mutation-check.mjs` is dependency-free and `stryker.config.mjs` holds the Stryker
  settings.
- **Result:** exit 0 means no new survivor, 1 a new survivor (each listed, and in the step summary when
  `GITHUB_STEP_SUMMARY` is set, with a ready-to-fill ledger entry), 2 the check could not run.
- **Time budget:** `--budget-minutes <n>` ends the whole run after n minutes, so a large change cannot run
  into a CI job timeout, which would end the job as `cancelled` and block the merge even for an advisory job.
  At the budget the Stryker run in progress is killed with its test processes, the remaining groups are
  skipped, and the output says the results are incomplete; survivors found in the groups that finished, and
  among the mutants the cut-off group finished, are still reported. Stryker writes its JSON report only at the
  end, so the cut-off group's finished mutants come from the files its built-in `event-recorder` reporter
  writes as each mutant finishes (`reports/mutation/<group>-events/`). Without the option there is no limit.
- **What to do with a survivor:** add a test that fails on it. If it is equivalent (behaves the same) or
  harmless over-refusal (the guard refuses more, never less), add the printed entry to
  `.mutation-survivors.json` with a real reason. Entries match on file, mutator, original and replacement
  text, not on line numbers, so they survive edits elsewhere in the file. A survivor that lets the guard
  allow a command it should refuse is never accepted.
- **By hand:** `node scripts/mutation-check.mjs --base origin/main --stryker <dir>/node_modules/.bin/stryker`.
  `--dry-run` prints the Stryker runs without starting them; `--report <file>` checks existing Stryker JSON
  reports against the ledger.

## Known weak spots

- **Machines are not observed.** Nothing reports a failed update on a
  machine back to the repository. The user gets a notification for most
  failures; `docs/TODO.md` ("Notify on update failure") lists the ones that
  still only reach the journal.
- **The e2e build cannot open an app.** It can check that packages, launchers
  and the init hook are in place; it cannot click Signal. Behaviour with a
  real open app is pinned by the bats tests with stubs and by the manual
  methods in working-on-the-repo.md.
- **Vendor repos change under us.** Signal and Anthropic publish new
  versions daily, and the daily image build picks them up without a pull
  request. A broken vendor package shows up as a red scheduled build, not in
  review.
- **Policies check presence and order, not correctness**
  ([policies/README.md](../policies/README.md#what-the-checker-does-not-defend-against)).
- **Acceptance rate needs an independent decider.** While agents author and
  the hive merges, the rate says more about the checks than about quality
  ([metrics.md](metrics.md)).
