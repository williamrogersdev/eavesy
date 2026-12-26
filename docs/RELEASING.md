# Releasing the desktop app

A release is one button and one approval:

1. **Actions → Release desktop → Run workflow**, pick `patch` or `minor`.
2. When the draft GitHub Release appears, test its DMG, then approve the
   `publish` job.

Everything between those two steps is automatic. Three workflows do it:

| Workflow | Trigger | What it does |
| --- | --- | --- |
| [`release-desktop.yml`](../.github/workflows/release-desktop.yml) | Manual (`patch`, `minor`, `major` or an exact `X.Y.Z`) | Runs `scripts/bump-desktop.mjs`: bumps `tauri.conf.json`, `Cargo.toml` and `Cargo.lock`, and moves `[Unreleased]` in `CHANGELOG.md` under `## [X.Y.Z] - date - desktop`. If `[Unreleased]` is empty, the section is written from the titles of PRs that touched `desktop/` since the last `desktop-v` tag (`feat` → Added, `fix` → Fixed, the rest → Changed; `chore`, `ci`, `docs`, `test` are left out). Opens `chore(release): desktop X.Y.Z` with auto-merge on. |
| [`tag-desktop-release.yml`](../.github/workflows/tag-desktop-release.yml) | A push to `main` that changes `tauri.conf.json` | If `desktop-vX.Y.Z` doesn't exist yet, checks `Cargo.toml` and the CHANGELOG section, then pushes the annotated tag. |
| [`macos-release.yml`](../.github/workflows/macos-release.yml) | Tag push `desktop-vX.Y.Z` | Build, sign, notarize, draft release, **publish (approval)**, Homebrew cask PR. Details below. |

To reword the release notes, edit `CHANGELOG.md` on the `release/desktop-vX.Y.Z`
branch before the PR merges (or write them under `[Unreleased]` before you
run the workflow; those are used as they are). The version-bump PR only
touches `desktop/` and `CHANGELOG.md`, so it doesn't redeploy eavesy.com.

The same bump works locally: `node scripts/bump-desktop.mjs minor --dry-run`
prints the next version and CHANGELOG section without changing anything.

The local scripts (`desktop/scripts/build-macos-release.sh` and
`release-macos.sh`) are what the workflow runs, so a laptop release still works
as a fallback (see [desktop/BUILD.md](../desktop/BUILD.md)).

## What the workflow does

| Trigger | Jobs |
| --- | --- |
| Push tag `desktop-vX.Y.Z` | prepare → build beside the checks → draft GitHub Release → **publish (approval)** → Homebrew cask PR |
| Manual run (Actions → macOS release → Run workflow) | prepare → build and checks only. Leaves a notarized release candidate as a CI artifact and publishes nothing. |

1. **prepare** fails fast, before the 90-minute build, if the tag isn't
   `desktop-v` + the `version` in `desktop/src-tauri/tauri.conf.json`, if
   `desktop/src-tauri/Cargo.toml` disagrees with it, or if `CHANGELOG.md` has
   no `## [X.Y.Z]` section. That section becomes the release notes.
2. **build** (environment `macos-signing`, `macos-26` arm64) imports the
   Developer ID certificate into a temporary keychain, runs
   `build-macos-release.sh`, then `release-macos.sh` to notarize, staple and
   Gatekeeper-check the exact DMG. **verify-web** and **verify-rust** run the
   web, Worker and Rust checks at the same time, in jobs with no secrets. A
   build can finish while a check fails: don't hand out its artifact unless
   both are green.
3. **github-release** waits for the build and both checks, then creates a
   **draft** release `desktop-vX.Y.Z` with `Eavesy_X.Y.Z_aarch64.dmg`,
   `Eavesy_X.Y.Z_aarch64.app.tar.gz`, its `.sig` and `SHA256SUMS`.
   Download the DMG from the draft and acceptance-test it before you approve
   the next job.
4. **publish** (environment `macos-release`, required reviewer) runs
   `release-macos.sh --publish`. The DMG is already stapled, so the script
   skips signing and goes straight to validation, the R2 upload of
   `eavesy-latest.dmg`, the byte check against
   `https://eavesy.com/api/downloads/mac/latest`, the updater archive, and
   `latest.json` (written last). It then confirms that
   `/api/updates/darwin/aarch64/0.0.0` offers the new version. Once that
   passes, the draft GitHub Release is published and marked latest.
5. **homebrew-cask** opens a PR on `williamrogersdev/homebrew-eavesy` that
   rewrites the `version` and `sha256` lines of `Casks/eavesy.rb`. It uses the
   same DMG bytes, so the hash matches both R2 and the GitHub Release.

Only Apple Silicon (`aarch64`) is built, which matches the local scripts.

### The Linux packages

The same tag builds Eavesy for Linux (`linux-build.yml`, x86_64, on Ubuntu
22.04): a `.deb` and an AppImage, signed with the same updater key, started once
on a virtual screen, and attached to the draft release. **publish-linux** waits
for the same `macos-release` approval, so approve both at once. It runs
`desktop/scripts/publish-linux.sh`: the versioned files first, then
`downloads/linux/latest.json`, which both the links on `/download/linux` and the
updater go by. If the Linux build fails, the Mac release goes ahead without it.

`gh workflow run linux-build.yml` builds the packages without releasing them.

## Cutting a release

1. Run **Actions → Release desktop** from `main` with `patch` or `minor`
   (`gh workflow run release-desktop.yml -f bump=minor`). It opens the
   version-bump PR with auto-merge on; CI must pass as for any PR.
2. When it merges, the tag is pushed and the macOS release run starts on its
   own.
3. Wait for the draft release. Install its DMG on a clean Mac account and test
   recording, pairing and the update check. Also open Eavesy straight from the
   mounted DMG: it must offer **Move to Applications**, then relaunch from
   `/Applications` with the disk image ejected. Updates only work from there.
   With Eavesy already installed (including through Homebrew), open a second
   downloaded or renamed copy: it should open the installed app without
   replacing it or starting another capture engine. Also test a first install
   from Downloads: the move should create `/Applications/Eavesy.app`, even if
   the source was named `Eavesy 2.app`. Debug and Cargo bundle builds should
   remain usable in their build folders.
4. Approve the `publish` job (Actions run → Review deployments → `macos-release`).
5. Merge the cask PR in `homebrew-eavesy`. The workflow has already checked
   that the cask URL serves the published DMG with the same sha256.

Without `RELEASE_TOKEN` the first two steps are manual: run
`node scripts/bump-desktop.mjs minor`, open the PR, and after it merges push
the tag yourself (`git tag desktop-vX.Y.Z origin/main`, then
`git push origin desktop-vX.Y.Z`).

To retry, use "Re-run failed jobs". Publishing is idempotent: it re-uploads
the same bytes. If the build itself was wrong, delete the draft release and
the tag, fix the problem, and tag again.

## One-time setup

### 1. Environments

**Settings → Environments.** The build and publish secrets go in separate
environments. That way the build runs without waiting, and only publishing
needs approval.

- **`macos-signing`** (new). No reviewers. Deployment branches and tags:
  selected → branch `main` and tag pattern `desktop-v*`. This allows manual
  candidate runs from `main` and tagged releases, and nothing else.
- **`macos-release`** (exists, currently has no protection rules). Add
  yourself under **Required reviewers**, and set Deployment branches and
  tags to the tag pattern `desktop-v*` only.

Also add a tag ruleset (**Settings → Rules → New tag ruleset**, target
`desktop-v*`, restrict creations/updates/deletions to admins). Without it,
anyone with write access can trigger a signed build.

### 2. `macos-signing` secrets

Run these from your Mac in your own terminal. `gh secret set` reads the value
from stdin or a prompt, so nothing ends up in shell history. Never paste
these values into chat.

| Secret | What it is | How to get it on your Mac |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | Base64 `.p12` of the **Developer ID Application** certificate **and its private key** | Keychain Access → login → My Certificates → right-click "Developer ID Application: … (TEAMID)" → Export → `devid.p12`, set a password. Then `base64 -i devid.p12 \| gh secret set APPLE_CERTIFICATE --env macos-signing`, and delete `devid.p12`. |
| `APPLE_CERTIFICATE_PASSWORD` | The password you just set on the `.p12` | `gh secret set APPLE_CERTIFICATE_PASSWORD --env macos-signing` (prompts) |
| `KEYCHAIN_PASSWORD` | Any random string; it locks the throwaway CI keychain | `openssl rand -base64 32 \| gh secret set KEYCHAIN_PASSWORD --env macos-signing` |
| `APPLE_ID` | Apple ID email of the developer account | `gh secret set APPLE_ID --env macos-signing` |
| `APPLE_PASSWORD` | An **app-specific password** (not your Apple ID password). The one inside the local `eavesy-notary` profile can't be read back out. | account.apple.com → Sign-In and Security → App-Specific Passwords → "+" → name it `eavesy-ci`. Then `gh secret set APPLE_PASSWORD --env macos-signing`. |
| `APPLE_TEAM_ID` | 10-character team ID | `security find-identity -v -p codesigning` shows it in parentheses after the identity name. Then `gh secret set APPLE_TEAM_ID --env macos-signing`. |
| `TAURI_SIGNING_PRIVATE_KEY` | Contents of the updater Minisign private key. **Use the existing key.** A new key orphans every installed copy. | `gh secret set TAURI_SIGNING_PRIVATE_KEY --env macos-signing < ~/.tauri/eavesy-updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The key's password | Only if the key has one; the local scripts use an empty password. GitHub can't store an empty secret, and an unset secret is passed as an empty string, so skip it in that case. |
| `DESKTOP_POSTHOG_KEY` (variable, optional) | PostHog project API key (`phc_…`), compiled into the app as `EAVESY_POSTHOG_KEY` for error tracking and product events. Without it the build sends nothing. | PostHog → Project settings → Project API key. Then `gh variable set DESKTOP_POSTHOG_KEY --env macos-signing --body phc_…`. |

**Instead of the Apple ID set** you can use an App Store Connect API key. It
doesn't expire with your password and isn't tied to your 2FA. Create it at
App Store Connect → Users and Access → Integrations → Team Keys with the
Developer role. Leave `APPLE_ID` unset, because the workflow uses the Apple ID
set whenever `APPLE_ID` is present.

| Secret | Value |
| --- | --- |
| `APPLE_API_ISSUER` | Issuer ID shown above the keys table |
| `APPLE_API_KEY` | Key ID (e.g. `ABC123DEFG`) |
| `APPLE_API_PRIVATE_KEY` | Contents of `AuthKey_<id>.p8`: `gh secret set APPLE_API_PRIVATE_KEY --env macos-signing < AuthKey_ABC123DEFG.p8` (it can be downloaded only once) |

### 3. `macos-release` secrets and variables

| Name | Kind | Value |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | A **new, narrow** token, `eavesy-release-r2`: account permission *Workers R2 Storage Edit* (add *Account Settings Read* if Wrangler asks), this account only. Don't reuse the broad deploy token from [DEPLOY.md](DEPLOY.md). `gh secret set CLOUDFLARE_API_TOKEN --env macos-release` |
| `CLOUDFLARE_ACCOUNT_ID` | variable | Same account ID as production: `gh variable set CLOUDFLARE_ACCOUNT_ID --env macos-release` |

### 4. Release token (repository secret)

| Name | Value |
| --- | --- |
| `RELEASE_TOKEN` | Fine-grained PAT of a repository **admin**, repository access **only** `williamrogersdev/eavesy`, permissions *Contents: read and write* and *Pull requests: read and write*. `gh secret set RELEASE_TOKEN --repo williamrogersdev/eavesy` |

`release-desktop.yml` and `tag-desktop-release.yml` use it instead of the
default `GITHUB_TOKEN` for three reasons: PRs, merges and tags made with
`GITHUB_TOKEN` start no workflows (so neither CI nor the release run would
start), this repository doesn't let Actions open PRs, and the
`desktop-v*` tag ruleset only lets admins create tags. Give it an expiry and
put a reminder in your calendar; when it lapses, both workflows fail with a
message pointing here.

### 5. Homebrew tap token (repository secret)

| Name | Value |
| --- | --- |
| `HOMEBREW_TAP_TOKEN` | Fine-grained PAT, repository access **only** `williamrogersdev/homebrew-eavesy`, permissions *Contents: read and write* and *Pull requests: read and write*. `gh secret set HOMEBREW_TAP_TOKEN --repo williamrogersdev/eavesy` |

This is a repository secret, not an environment secret, so the cask job
doesn't need a second approval. The tap must exist, with `Casks/eavesy.rb`
containing exactly one `version "…"` line and one `sha256 "…"` line, and a
versioned `url`, for example
`https://github.com/williamrogersdev/eavesy/releases/download/desktop-v#{version}/Eavesy_#{version}_aarch64.dmg`.

### 6. Dry run

Run the workflow manually from `main` (Actions → macOS release → Run
workflow). It exercises every signing and notarization secret and publishes
nothing. Download the `eavesy-macos-X.Y.Z` artifact and open the DMG. When
that's green, push the first tag.

## iPhone app

The iPhone app (`mobile/`) is released by the **Release iPhone app** workflow
(`release-mobile.yml`), with nobody trying the build on a phone:

```bash
gh workflow run release-mobile.yml -f bump=patch
```

It runs on `main` and does four things in order, stopping at the first that
fails. The tests run in a job of their own that holds no secrets:

1. **Tests it.** The sync core tests, then the smoke test: the real app on an
   iPhone simulator, driven through its main paths against a stand-in for the
   account. This is the check that replaces a phone.
2. **Uploads it.** Archives the Release build, signs it for distribution and
   uploads it to App Store Connect (`mobile/scripts/release.sh upload`). The
   build reaches the Internal group in TestFlight by itself.
3. **Submits it to App Review** with the listing in `mobile/store` and the
   screenshots the smoke test took (`mobile/scripts/store.sh submit`). Apple
   releases it to the App Store when the review passes. `-f submit=false`
   stops after TestFlight.
4. **Tags it** `mobile-vX.Y.Z`, last, so a run that failed leaves the version
   free to run again. A run with `submit=false` isn't tagged either: run it
   again with the same `version` to send that version for review. The tag is the record of the release: `bump` counts
   from the newest one, and `version` sets an exact one. The first release is
   0.1.0, the `MARKETING_VERSION` in the project, unless `version` says
   otherwise; the App Store shows that number.

Apple's review is done by people on real iPhones. If they reject a build, the
reason is in App Store Connect → Eavesy → Distribution, and by email to the
account holder.

### What the smoke test covers, and what it can't

`mobile/scripts/smoke.sh` builds the app and runs `EavesyUITests` on a
simulator (it makes one named "Eavesy smoke" the first time). The test starts
a small HTTP server that answers the account's routes from memory
(`DemoAccount.swift`) and launches a debug build pointed at it. It checks that
the library fills from the change feed, a recording's page shows its summary
and transcript, a question gets an answer, the to-do list opens, a note is
saved and reaches the account, and settings shows the account with the ways
to sign out and to delete it. It also runs on every pull request that touches
`mobile/`.

A simulator has no microphone hardware, no camera, no lock screen and no real
background limits, and the test runs a debug build against a stand-in server.
So these are **not** covered, and a fault in them would first be seen by App
Review or by a user:

- recording from the microphone, and recording with the screen locked;
- the camera;
- uploads finishing after iOS has suspended or closed the app;
- the share extension reading the sign-in from the shared Keychain;
- sign-in itself (the browser pairing), and the real server's answers.

`EavesyKit`'s tests cover the sync logic behind several of these. When a
change touches one of them, say so in the pull request: it is the part nobody
will have seen working.

### Screenshots and the listing

`mobile/scripts/smoke.sh <folder>` writes the App Store screenshots: the demo
account's library, a meeting, Ask, To do and a note, at the 6.9-inch size.
The name, subtitle, description, keywords, URLs and categories are text files
in `mobile/store/metadata/en-US`; the age rating answers are
`mobile/store/age_rating.json`; what App Review is told is
`mobile/store/review_notes.txt`. Edit them in a pull request; the next release
sends them. `mobile/scripts/store.sh listing <version>` sends them without a
release.

Two things in App Store Connect have no API and are set by hand, once, and
again only if they change: **App Privacy** (what data the app collects) and
**Pricing and Availability**.

### By hand, from a Mac

```bash
mobile/scripts/release.sh check
```

archives the Release build without signing. It needs no Apple account and
prints the app's size.

```bash
mobile/scripts/release.sh upload
```

signs that archive for distribution and uploads the build to App Store
Connect. `ipa` does the same but leaves the `.ipa` in `mobile/build/export`
instead of uploading it. The build number is the UTC time unless
`BUILD_NUMBER` is set; the version is `VERSION`, or `MARKETING_VERSION` in the
project.

The archive is built unsigned and signed only at export. Signing the archive
itself would make Xcode create a development profile, which Apple refuses
until the team has a registered device; distribution signing has no such
need. The script gives the unsigned app a local ad-hoc signature first so the
export can read its entitlements (the App Group).

The team is read from `APPLE_TEAM_ID`, or from the distribution identities in
the keychain. The team ID is not kept in the project file. Xcode signs in to
Apple as the account under Xcode → Settings → Accounts, or with an App Store
Connect API key when `APPLE_API_KEY` (key ID) and `APPLE_API_ISSUER` are set;
the `.p8` is looked for in `~/.appstoreconnect/private_keys/`, or at
`APPLE_API_KEY_PATH`.

### One-time setup

1. **The app record.** App Store Connect → Apps → "+" → New App, platform iOS,
   bundle ID `com.eavesy.mobile`. Apple has no API for this step. (Done.)
2. **The identifiers and certificate.** `com.eavesy.mobile`,
   `com.eavesy.mobile.share`, the App Group `group.com.eavesy.mobile`, an
   Apple Distribution certificate and the App Store profiles. Xcode makes
   them on the first export (`-allowProvisioningUpdates`, which the script
   passes). (Done.)
3. **An App Store Connect API key** with the Admin role (Users and Access →
   Integrations → Team Keys). Admin, because signing in the cloud needs it; a
   Developer key can neither sign nor submit.
4. **The `ios-release` environment** in the repository's settings, limited to
   `main`, with the secrets below. It has no required reviewers, so anyone who
   can run workflows on `main` can release; add reviewers there if that ever
   stops being only the owner.

   | Secret | What it is |
   | --- | --- |
   | `APPLE_TEAM_ID` | the 10-character team ID |
   | `APPLE_API_KEY` | the key's ID |
   | `APPLE_API_ISSUER` | the issuer ID shown above the keys |
   | `APPLE_API_PRIVATE_KEY` | the contents of the `.p8` file |
   | `REVIEW_FIRST_NAME`, `REVIEW_LAST_NAME`, `REVIEW_PHONE`, `REVIEW_EMAIL` | who App Review contacts |
   | `REVIEW_DEMO_USER`, `REVIEW_DEMO_PASSWORD` | the account App Review signs in with |

5. **The review account.** An Eavesy account with an email and a password
   that App Review can sign in with at eavesy.com, holding a few meetings,
   notes and pictures. Sign-in codes sent by email won't do: the reviewer
   can't read that inbox.
6. **App Privacy and pricing** in App Store Connect, as above.

The app declares that it uses no encryption beyond what iOS provides
(`ITSAppUsesNonExemptEncryption` is false), so neither TestFlight nor App
Review asks about export compliance for each build.
