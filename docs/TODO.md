# To do

Follow-ups noted while setting up appbox (2026-11-07), roughly in priority
order within each section. Tick items off or delete them as they are done.

## Security

- [x] **Protect `main`.** Done 2026-11-07: a ruleset (no bypass, the owner
  included) blocks force pushes and deletion, requires a pull request, and
  requires the `test`, `Coverage gate` and `policy-check` checks with `main`
  up to date. `test` includes an E2E build of the image, so a broken image
  definition cannot merge. Details: `docs/branch-protection.md`.

- [ ] **Require and verify signed commits.** Branch protection stops other
  people; this stops a stolen GitHub token too. Sign commits (SSH signing is
  simplest: `git config --global gpg.format ssh`, `user.signingkey`,
  `commit.gpgsign true`), require signed commits on `main`, and have
  `appbox-update` refuse to fast-forward to an unsigned or unknown-signer
  commit (`git merge --ff-only --verify-signatures`, or
  `git verify-commit` with `gpg.ssh.allowedSignersFile`). The allowed-signers
  file must live **outside** the repo on each machine, or a malicious commit
  could just replace it.

- [ ] **Back up the cosign private key.** It exists only at
  `~/.config/appbox-signing/cosign.key` on aurora-think (and in the
  write-only `SIGNING_SECRET` of the `production-signing` environment). Put
  a copy in a password manager. If it is lost or leaked: generate a new pair,
  `gh secret set SIGNING_SECRET --env production-signing -R Danathar/appbox < cosign.key`,
  commit the new `cosign.pub`, and let CI re-sign. Machines pick up the new
  public key through self-update.

- [ ] **Consider keyless signing instead.** cosign can sign with the
  workflow's GitHub OIDC identity, so there is no private key to store, back
  up, or leak. Verification then uses
  `--certificate-identity-regexp` and `--certificate-oidc-issuer` instead of
  `--key`. Would replace `cosign.pub`, `SIGNING_SECRET`, and the verify steps
  in the workflow and `host/appbox-update`.

- [ ] **Make podman enforce the signature too.** Today only
  `host/appbox-update` checks it. A manual `distrobox assemble create`
  pulls `:latest` unchecked. Adding a sigstore policy for
  `ghcr.io/danathar/appbox` (`policy.json` plus a `registries.d` entry with
  `use-sigstore-attachments: true`) makes every pull verify. Careful: a user
  `~/.config/containers/policy.json` replaces the system one entirely, so it
  has to start as a copy of `/etc/containers/policy.json`.

- [ ] **aurora-think: rebase the OS to a signed image ref.** It boots
  `ostree-unverified-registry:ghcr.io/ublue-os/aurora-dx:stable`, so OS updates
  are not signature-checked. Not part of this repo, but found during setup.
  Check what ublue currently recommends (likely
  `rpm-ostree rebase ostree-image-signed:docker://ghcr.io/ublue-os/aurora-dx:stable`
  or the `bootc switch --enforce-container-sigpolicy` equivalent). Check the
  desktop too.

## Maintenance

- [x] **Pick one dependency bot.** Done 2026-11-07: Renovate (`renovate.json`,
  Dependency Dashboard in issue #8). Dependabot's config was removed; its
  security-update PRs and alerts were already off.

- [x] **Merge or close the open bot PRs.** Done 2026-11-07: merged #2
  (`actions/checkout` v7.0.1) and #6 (`docker/login-action` v4.7.0); closed
  #9 and #10 in favor of the v3 upgrade below.

- [x] **Node 20 deprecation: move the redhat actions to v3.** Done
  2026-11-07 in #13: `buildah-build` v3.1.0 and `push-to-registry` v3.0.0,
  both on Node 24, pinned by SHA. The post-merge build passed every step,
  including push and signing, with no Node 20 warnings. (It waited a few
  hours on a sigstore Rekor outage, during which CI could not install cosign;
  host-side `cosign verify` kept working because it checks offline.)

- [ ] **Shrink the weekly download.** The whole app layer (Signal, Claude's
  dependencies, qemu) is one `RUN`, so every daily build changes about 1 GB
  and each weekly recreate downloads all of it. Options: split stable
  dependencies and Signal into separate layers, push with
  `--compression-format=zstd:chunked` (ubuntu-toolbox does), or rechunk with
  `chunkah` like ublue.

- [x] **Remove leftover template files.** Done 2026-11-07: the licence is
  GPL-3.0-only (#75), with the template's Apache-2.0 text kept in
  `LICENSE.Apache-2.0` for the parts that came from boxkit, and the template's
  `CODE_OF_CONDUCT.md`, which named Universal Blue's maintainers as the
  contact, is removed. The README credits boxkit.

## Reliability and testing

- [x] **Smoke-test the image in CI before pushing.** Done 2026-12-22 (#284):
  `build-appbox.yml` runs `tests/e2e/run.sh` on the built image before it
  pushes, on the daily run too. It checks the packages, vendor keys and
  exported launchers, and installs Claude Desktop in a throwaway container
  that is never pushed. It checks that Signal is installed but does not start
  it.

- [ ] **Notify on update failure.** A failed signature check now sends a
  critical notification, once a day (a failed rebuild, a missing launcher and
  a box waiting on an open app already had one). Still silent: a failed pull
  (on purpose: it fails on every lid-open while the network comes up) and a
  failed in-place app download or install, which only the journal records. An
  `OnFailure=` unit would also fire on those expected offline failures, so it
  is not planned.

- [ ] **Back up Signal data.** Recreates keep `~/.config/Signal`, but a lost
  or wiped disk means re-linking with no history. Decide whether it belongs
  in your normal backups (it is about 5 GB and holds the database key's
  ciphertext; the key itself is in KWallet).

- [ ] **Box name prefix gotcha.** `distrobox rm apps` removes every launcher
  in `~/.local/share/applications/` whose name starts with `apps`, not just
  `apps-*`. Harmless today; worth knowing before naming other boxes or
  launchers `apps...`, or rename the box to something more distinctive.

## Rollout

- [ ] **Migrate the desktop** with
  [`new-machine-prompt.md`](new-machine-prompt.md), which follows
  [`install.md`](install.md). It is always on and Signal probably never quits
  there, so watch whether the 14-day notification becomes routine.

- [ ] **Try Cowork once (optional).** Its host prerequisites are verified, but
  a real task has never run, so the VM bundle has never been downloaded.
  Only matters if you start using it.
