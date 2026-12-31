# Working on the repo

Read this before changing the repo from any machine. The short version:
**`main` is live.** Every enrolled machine fast-forwards its checkout to
`main` within about an hour while awake (or when a laptop wakes up) and runs
what it finds, once the new timer is loaded. There is no staging step.

## What a push does

| You change                                                                                                                                                                | CI rebuilds the image?          | Reaches machines                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ContainerFiles/`, `scripts/appbox.sh`, `scripts/claude-desktop-sync`, `scripts/appbox-launch`, `scripts/appbox-make-launchers`, `packages/`, `keys/`, the build workflow | Yes, on push (and daily anyway) | New image on each machine's next recreate (weekly by default)                                                                                                              |
| `cosign.pub`                                                                                                                                                              | Yes, on push                    | Next timer run, through self-update: `host/appbox-update` verifies the image with the key in its checkout, so a new key must match what CI signs with before it lands      |
| `host/appbox-update`                                                                                                                                                      | No                              | Next timer run, through self-update                                                                                                                                        |
| `distrobox.ini`, `hosts/*.ini`                                                                                                                                            | No                              | Next timer run; used at the next recreate                                                                                                                                  |
| `hosts/<hostname>.env`                                                                                                                                                    | No                              | That machine's next timer run                                                                                                                                              |
| `host/*.service`, `host/*.timer`                                                                                                                                          | No                              | **Not until each machine runs `systemctl --user daemon-reload`** (re-running `host/install` does it). Self-update pulls the new file but systemd keeps the old one loaded. |
| `*.md`, `docs/`                                                                                                                                                           | No                              | Nothing to deploy                                                                                                                                                          |

Merging a Renovate PR is a push to `main` too. Renovate is the only dependency bot; its Dependency Dashboard is issue #8.

## Before you push

- **Shell changes:** run shellcheck on what you touched
  (`podman run --rm -v "$PWD:/mnt:ro,z" -w /mnt docker.io/koalaman/shellcheck:stable host/appbox-update host/install scripts/appbox.sh scripts/claude-desktop-sync scripts/appbox-launch scripts/appbox-make-launchers`).
  Name the shell files: `scripts/` also holds Node tooling (`*.mjs`).
- **Settings or ini changes:** run `host/appbox-update --show-config` on the
  affected machine, or with `APPBOX_SELF_UPDATE=0` and the variables set by
  hand, to see what it will use.
- **Image changes:** build locally first if you can
  (`podman build -f ContainerFiles/appbox -t localhost/appbox:test .`), then
  push and watch CI with `gh run watch`.
- **Order matters across the image and ini.** If an ini change depends on
  something new in the image (a new app to export), push the image change
  first, wait for CI to go green, and only then push the ini change.
  Otherwise a machine can recreate with the new ini and the old image, and
  the export fails. Open the ini change as a ready pull request, not a
  draft, with a line `Depends-on: #N` naming the image change's pull
  request. The hive keeps it `blocked` until #N merges. Before it merges,
  check that #N's `build-appbox` run on `main` is green; the hive does not
  wait for that run yet (hivecommons/hive#23095).
- Write prose (docs and commit messages) without em dashes.

## Testing changes to the update script safely

`host/appbox-update` deletes and recreates the box, and upgrades apps inside
it. Never test it against the real `apps` box while Signal or Claude is open,
and check that yourself (`pgrep -ax 'claude-desktop|signal-desktop'`) rather
than taking anyone's word for it.

- Use a throwaway ini pointing at an image that doesn't exist:
  `printf '[apps]\nimage=ghcr.io/danathar/does-not-exist:latest\n' > /tmp/t.ini`,
  then `APPBOX_SELF_UPDATE=0 APPBOX_INI=/tmp/t.ini host/appbox-update --force`.
  Anything that gets past the safety checks stops at the failed pull, before
  the box is touched.
- To fake a running app, name a process with `prctl`, not by renaming a
  binary (Ubuntu 26.04's coreutils refuses to run under another name):
  `podman exec -d apps python3 -c 'import ctypes,time; ctypes.CDLL(None).prctl(15, b"signal-desktop", 0, 0, 0); time.sleep(120)'`.
- To test in-place upgrades, install an older version of an app in the box
  while it is closed (both vendor repos keep a few:
  `distrobox enter apps -- apt-cache madison claude-desktop`), for example
  `distrobox enter apps -- sudo apt-get install -y --allow-downgrades claude-desktop=<older>`,
  then run `APPBOX_SELF_UPDATE=0 host/appbox-update`. A box younger than
  `APPBOX_MAX_AGE_DAYS` cannot be rebuilt by that run, so only the in-place
  path runs. Add a fake running app (above) to test the "is ready"
  notification instead. Don't downgrade Signal and then open it: an older
  Signal can't read a database written by a newer one.
- To test the 7-day and 14-day nudges on a young box, run a scratch copy of
  the script with the `age_days=` line replaced by a fixed number, together
  with the throwaway ini and a fake running app.
- To test self-update, use a scratch clone with a local bare remote, not a
  rollback of your real checkout. Rolling back also rolls back the script,
  so you end up testing the old version.
- `--force` skips only the age check. The running-app check always applies.
- Never call a function that must abort on failure as `func && ...` or
  `if func`: bash turns off `errexit` inside it. `rebuild_box` reports a skip
  through a variable for this reason.

## Editing on an enrolled machine

`main` only takes pull requests (see
[`branch-protection.md`](branch-protection.md)), so every change, including a
new machine's `hosts/<hostname>.md`, goes on a branch:
`git switch -c <branch>`, commit with `git commit -s`, `git push -u origin <branch>`,
then `gh pr create -R Danathar/appbox` with a description written from
`.github/pull_request_template.md`. It can merge once the required checks
pass; an agent session never merges its own pull request.

The checkout the timer uses can also be the one you edit, but:

- **Switch back to `main` when you are done.** Self-update runs
  `git pull --ff-only` on whatever branch is checked out. On your branch the
  machine follows that branch instead of `main`, and once the branch is
  deleted after merging, the pull fails. Uncommitted changes to files that
  `main` also changed make it fail too. Either way the run continues with the
  local version and logs "Could not update ..." to
  `journalctl --user -u appbox-update`, so the machine silently stops
  following `main`. After your pull request merges,
  `git switch main && git pull --ff-only` brings the checkout back in line.
- **Start each branch from a fresh `main`** (`git pull --ff-only` first).
- **On a machine you mostly develop on,** set `APPBOX_SELF_UPDATE=0` in its
  `hosts/<hostname>.env` and update it by hand with `git pull`.

## Never rewrite `main`

No force pushes, no rebases of pushed commits. Self-update only
fast-forwards, so after a rewrite every machine stops updating (the pull fails
every night, quietly). If history ever does get rewritten, fix each machine by
hand: `git -C ~/claude/appbox fetch && git -C ~/claude/appbox reset --hard origin/main`
(this discards local changes on that machine).

## Undoing a bad change

- **Script, ini, or settings:** `git revert` the commit and push. Machines
  pick it up on their next run.
- **Bad image:** `git revert` and let CI rebuild. To roll a machine back right
  away, point `image=` at an older dated tag (`ghcr.io/danathar/appbox:YYYYMMDD`)
  in that machine's ini, quit the apps, and run `host/appbox-update --force`.
 If that tag was built before #204 it has no `make-launchers`, so also point
  `exported_apps` back at the vendor launchers in `/usr/share/applications`
  for that machine, or the exported Signal and Claude launchers will not exist.
- **Bad app version:** an older image doesn't pin Signal or Claude, because
  the daily check upgrades closed apps from the vendor repos, and the new
  launcher can install a downloaded update at app start. To hold
  one back on a machine, downgrade it and hold it in the box
  (`sudo apt-get install --allow-downgrades <pkg>=<version>`, then
  `sudo apt-mark hold <pkg>`). The hold lasts until the next rebuild. Signal
  can't be downgraded below the version that last wrote its database.
- **Machine broken right now:** `distrobox assemble create --replace --file ~/claude/appbox/distrobox.ini`
  rebuilds the box directly. App data in `~/.config` is not touched.

## Rules for the image

- Never bake proprietary apps (Claude Desktop) into the image. The image is
  public. Add the vendor repo and install at box start from an init hook,
  like `scripts/claude-desktop-sync`.
- Init hooks install only, never upgrade. A box usually starts because an
  app was just clicked, so an upgrade there replaces files under a starting
  app. Upgrades belong to `host/appbox-update`, which checks first that the
  app is closed. Apps it should protect and upgrade go in `guarded_apps`.
- Init hooks must always exit 0. `distrobox-init` runs with `errexit`, so a
  failing hook keeps the box (and every app in it) from starting.
- Vendor keys go through `fetch_key` with a pinned fingerprint. Follow the
  vendor's current install instructions, not memory.
- Keep the shared `distrobox.ini` GPU-neutral. Per-machine needs go in
  `hosts/<hostname>.ini` and `hosts/<hostname>.env`.
- Use full `.desktop` paths in `exported_apps`, found with
  `dpkg -L <package> | grep '\.desktop$'`.
  Signal and Claude are the exception: their entries point at the copies
  `make-launchers` writes to `/usr/local/share/applications` (same names),
  so they start through `launch` and install a downloaded update.

## Checking on a machine

```sh
~/claude/appbox/host/appbox-update --show-config   # settings in effect, checkout commit
systemctl --user list-timers appbox-update.timer    # next run
journalctl --user -u appbox-update -n 50            # what recent runs did
git -C ~/claude/appbox status -sb                   # is the checkout behind or diverged?
```

## Things you don't need

- The cosign private key. CI signs with `SIGNING_SECRET` from the
  `production-signing` environment, which only `main` can use. The key
  is only needed to rotate it (see `docs/TODO.md`).
- To be on an enrolled machine. Any clone with push access, or GitHub's web
  editor, works.
