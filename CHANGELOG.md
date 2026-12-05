# Changelog

## 0.10.1

### Bug Fixes

- declare Node 22.21 as the oldest Node the npm package supports (#91)
- give npm's lockfile the release version, as npm install would (#90)

### Code Refactoring

- **sim:** run the simulator on Node (#94)
- **sim:** stop a step at its time limit with node:child_process (#92)

### Tests

- run every test with node:test (#93)
- run the process tests and the simulator on Node (#88)

### Build System

- publish to JSR with the jsr CLI, without Deno in the repository (#97)
- format, lint, type check and test pls on Node (#96)
- bundle and build pls on Node with esbuild, without Deno (#95)

## 0.10.0

### Features

- ship the binaries as Node 26 single executable applications (#87)

### Bug Fixes

- give workspace members the release version (lockstep) (#85)

## 0.9.0

### Features

- **sim:** add tagpr and knope
- **sim:** land a change through a pull request when only a label marks it
- **sim:** answer for github.com and api.github.com through an HTTPS proxy
- publish with pls release --publish, and retry a failed publish
- write the error of a failed command to the --json-output file

### Bug Fixes

- **sim:** read v-prefixed changelog headings and rebased release pull requests
- **sim:** accept refs/heads/<branch> in the pull request API
- **sim:** count the calls a run makes with a PAT secret as the run's
- **sim:** check out the merge commit in runs for a merged pull request
- **sim:** no contents from 1 MiB on, as on api.github.com
- decide a concurrent tag from the tag, not the error's wording
- tell GitHub API refusals apart, and say what to do
- stop the release when a manifest is not valid JSON

### Documentation

- **sim:** the refs/heads/ head filter is checked against api.github.com
- **sim:** note that refs/heads/ branch names are inferred from knope

### Tests

- the --json-output files of prep, sync and release

## 0.8.1

### Features

- report the bump that pls sync commits

### Tests

- release commits with non-ASCII text, no type and a breaking footer

## 0.8.0

### ⚠️ Breaking Changes

- do not let an older prep run overwrite a newer release PR

  `pls prep` prepares the release for the base branch's\
  current commit on GitHub, not for the local checkout. A local run no\
  longer includes unpushed commits, and it fetches the remote commit when\
  the clone is older.

- refuse a version tag that already points at another commit

  `pls release` fails when the tag of the version being\
  released already exists on a commit other than the release commit. It\
  used to exit successfully. Delete the tag, or pick another version.

- stop the release when the configured version file cannot be updated

  a version file configured in .pls/versions.json must\
  exist and have an @pls-version marker on the line above the version.\
  Releases that used to skip such a file now fail until the file is marked\
  or "versionFile" is removed.

- detect breaking changes from the footer, not from words in the body

  a commit is breaking only when its header has "!" or a\
  line of its body starts with "BREAKING CHANGE: " or "BREAKING-CHANGE: "\
  followed by a description. Text that merely contains the words, such as\
  "BREAKING CHANGE" without a colon, no longer causes a major release.

### Features

- read the GitHub API base URL from GITHUB_API_URL

### Bug Fixes

- give the GitHub Release the CHANGELOG.md entry, and mark breaking changes in\
  tags
- put BREAKING CHANGE descriptions in the changelog, wrapped to stay as written
- say what merging the release PR does without naming a host
- keep the release PR within the host's limit, and link to the rest
- show the CHANGELOG.md entry in the release PR, with a link to each commit
- write a plain-text tag message in a local release
- list commits without a known type under "Other Changes", and say so
- state the offending value in the .pls/config.json errors
- print an error once
- tell a file that cannot be read from one that is not there
- name the file and its shape when .pls/versions.json is malformed
- refuse a local release whose tag already exists, before the commit
- say that the release exists when the push after it fails
- create the directory of the --json-output file
- work from any directory of the repository, and say so outside one
- keep a gitignored release file out of the commit, as before
- commit only the release files in a local release
- name the missing value when an option is written as --base=
- stop on a command or option pls does not know
- the GitHub API host is fixed, not configurable
- start git with scoped Deno permissions; never read a failed start as "nothing\
  found"
- send the GitHub token only to a checked API URL
- say on the release PR when commits pushed to its branch are discarded
- end release notes at the release commit when completing a release later
- give every GitHub request a time limit
- keep the mode of files that a release commit rewrites
- change only the version value in JSON manifests
- keep a changelog's introduction above new entries
- **sim:** kill a hung step's processes without relying on `timeout`
- make a version chosen in the release PR hold, and accept only real choices
- fetch missing history in a shallow clone instead of finding no changes
- release what .pls/versions.json says, not what a commit message claims
- fail the run when the GitHub Release cannot be created
- read files from GitHub as UTF-8, and above 1 MB

### Code Refactoring

- route process, file and subprocess access through lib/runtime.ts

### Documentation

- repair the CHANGELOG.md lines that releases 0.7.0 to 0.7.3 corrupted
- show the new commit signature in CLAUDE.md
- bring CLAUDE.md in line with the CLI as it is
- list release-branch.ts in the architecture overview
- add the simulation report

### Tests

- assert the masked API URL exactly
- add release scenarios for pls and three other release tools
- add a simulated GitHub and GitHub Actions

### CI

- move the workflows to action versions that run on Node 24
- publish to npm on Node 24; npm 12 refuses Node 20
- build, test and publish on Deno 2.9; install Deno from GitHub releases
- do not run the simulation on pls's own release PR
- build the simulation report in CI instead of committing it

## 0.7.3

### Bug Fixes

- self-heal missing GitHub Releases when tag already exists

## 0.7.2

### Bug Fixes

- strip commit bodies from CHANGELOG.md to avoid deno fmt conflicts
- pre-1.0 breaking changes bump minor, not major

### Code Refactoring

- make workflows VCS-agnostic with LocalRepo/CodeHost interfaces
- extract manifest logic into domain/manifest.ts

### Tests

- add second release step to all e2e tests

## 0.7.1

### Bug Fixes

- **sync:** detect prerelease-to-stable as transition <details><summary>Details</summary>
  determineBumpType returned 'patch' when going from prerelease to stable
    (e.g., 1.3.0-rc.0 to 1.3.0). Now correctly returns 'transition' when
    either version contains a prerelease suffix.
</details>

- more github quirks
- **release:** get commits since previous tag, not all history

Version changed from 0.7.0-alpha.3 to 0.7.0

## 0.7.0-alpha.3

#### ⚠️ Breaking Changes

- test breaking change

This is the body of the breaking change commit.
It explains why this is breaking and what users need to do.<br>
Migration steps:
1. Update your config file
2. Run the migration script
3. Verify everything works

#### Features

- **changelog:** show commit body in PR changelog <details><summary>Details</summary>
  Breaking changes show body directly since they're important.
  Non-breaking commits use collapsible &lt;details&gt; section.<br>
  GitHub markdown quirks:
  - &lt;details&gt; must be on same line as list item
  - No empty lines inside - use &lt;br&gt; instead
  </details>

- **changelog:** show commit body in PR changelog <details><summary>Details</summary>
  Breaking changes show body directly since they're important.
  Non-breaking commits use collapsible &lt;details&gt; section.<br>
  GitHub markdown quirks:
  - &lt;details&gt; must be on same line as list item
  - No empty lines inside - use &lt;br&gt; instead
  </details>

- **changelog:** show commit body in PR changelog <details><summary>Details</summary>
  Breaking changes show body directly since they're important.
  Non-breaking commits use collapsible &lt;details&gt; section.
  </details>


#### Bug Fixes

- more github quirks
- github markdown is annoying
- correct heading for changeset labels

#### CI

- pin Deno to 2.5.x for publish workflow <details><summary>Details</summary>
  Deno 2.6.0 has a bug that causes x86_64-apple-darwin cross-compilation
  to fail with "Writing binary bytes: No such file or directory".<br>
  Fix is merged in https://github.com/denoland/deno/pull/31575 and will
  ship in 2.6.1.
  </details>


## 0.7.0-alpha.2

### Chores

- **ci:** update workflows
- **ci:** update workflows
- **ci:** update workflows
- **ci:** update workflows

## 0.7.0-alpha.1

### Features

- json output
- manifest bootstrap via PR

Version changed from 0.6.1 to 0.7.0-alpha.0

## 0.6.1

### Bug Fixes

- preserve quote style when updating @pls-version files

## 0.6.0

### ⚠️ Breaking Changes

- ⚠️ BREAKING: complete rewrite following design.md architecture

### Features

- complete implementation with tests and missing features
- add backend abstraction and fix versionFile preservation
- export VERSION constant from main module
- add version_info.ts with pls-version magic comment
- add version.ts file sync with magic comment detection

### Bug Fixes

- sync version to 0.5.2 across all manifests
- align CI workflows with new pls CLI design
- update CI workflow paths after codebase restructure
- address code review issues
- add version file sync to PR creation flow
- improve version file sync feature

### Code Refactoring

- clean up dead code and fix duplicated logic
- add dependency injection for GitHubBackend in ReleasePullRequest
- unify release file operations with backend abstraction

### Documentation

- fix inconsistencies in design.md
- add implementation details to design
- comprehensive system design
- add self-healing model for pls release
- add Release Tags section with annotated tag metadata format
- comprehensive system design
- rename ARCHITECTURE.md to design.md
- add target architecture design

### Tests

- add integration tests for LocalGit client and workflows
- add git traversal benchmark script

### wip

- dependency injection refactoring for ReleasePullRequest

### Styles

- format CLAUDE.md
