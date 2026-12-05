# pls

Release automation that works with any language. See [RATIONALE.md](RATIONALE.md) for why.

## Usage

```bash
# Dry run (default)
pls

# Create local release
pls --execute

# Push tags after release
pls --execute --push
```

## Getting Started

### Option 1: Local initialization

```bash
# Initialize pls in your repository
pls init                           # Dry run
pls init --execute                 # Create .pls/versions.json and tag

# Create your first release
pls --execute
```

### Option 2: Bootstrap via PR (CI)

If you run `pls prep` without an existing `.pls/versions.json`, it automatically creates a bootstrap
PR:

```bash
pls prep --execute
# Creates PR that adds .pls/versions.json with your current version
```

This is useful for CI-first workflows where you want all changes to go through pull requests.

## Version Transitions

Move through pre-release stages without analyzing commits:

```bash
# Start an alpha cycle (bumps minor by default)
pls transition alpha --execute

# Progress through stages
pls transition beta --execute      # 1.2.0-alpha.5 -> 1.2.0-beta.0
pls transition rc --execute        # 1.2.0-beta.2 -> 1.2.0-rc.0
pls transition stable --execute    # 1.2.0-rc.1 -> 1.2.0

# Control the version bump when starting a new cycle
pls transition alpha --major --execute    # 1.2.3 -> 2.0.0-alpha.0
pls transition alpha --minor --execute    # 1.2.3 -> 1.3.0-alpha.0 (default)
pls transition alpha --patch --execute    # 1.2.3 -> 1.2.4-alpha.0
```

### Transition Flow

```
stable (1.2.3)
    |
    v  [transition alpha --minor]
alpha (1.3.0-alpha.0) --> alpha.1 --> alpha.2 ...
    |
    v  [transition beta]
beta (1.3.0-beta.0) --> beta.1 --> beta.2 ...
    |
    v  [transition rc]
rc (1.3.0-rc.0) --> rc.1 ...
    |
    v  [transition stable]
stable (1.3.0)
```

Within any pre-release stage, regular `pls --execute` increments the build number (e.g., alpha.0 ->
alpha.1).

## Pull Request Workflow

Create release PRs with selectable version options:

```bash
# Create/update a release PR (dry run)
pls prep

# Create the PR
pls prep --execute

# Sync PR when user changes selection (triggered by workflow)
pls sync --pr=123

# Create GitHub release after PR merge
pls release
```

### How It Works

1. `pls prep --execute` creates a PR with version options in the description
2. User selects desired version by checking a checkbox
3. GitHub workflow runs `pls sync --pr=123` to apply the selection
4. On merge, `pls release` creates the tag and GitHub Release

### Publishing

To publish a package as part of the release, give `pls release` the command:

```bash
pls release --publish "npm publish"
```

pls creates the tag, runs the command with `PLS_VERSION` and `PLS_TAG` set, and creates the GitHub
Release once the command succeeds. A tag without its GitHub Release is completed by the next run, so
a publish that failed (a registry outage, an expired token) runs again on the next push to main.
Publishing in a later step guarded by `released: true` would not run again: the tag exists by then.

The command runs until the GitHub Release exists: also again when it succeeded and creating the
GitHub Release then failed. It has to accept a version that is already published. The version a
project had when it adopted pls is not published.

### PR Description Format

The PR description includes a version selection block in a collapsible section:

```markdown
<details>
<summary>Version Selection</summary>

<!-- pls:options -->

**Current: 1.3.0** (minor) <!-- pls:v:1.3.0:minor:current -->

Switch to:

- [ ] 1.3.0-alpha.0 (alpha) <!-- pls:v:1.3.0-alpha.0:transition -->
- [ ] 1.3.0-beta.0 (beta) <!-- pls:v:1.3.0-beta.0:transition -->
- [ ] 1.3.0-rc.0 (rc) <!-- pls:v:1.3.0-rc.0:transition -->

<!-- pls:options:end -->

</details>
```

The current selection is displayed as text (no checkbox to avoid double-click issues). Alternatives
have checkboxes - checking one triggers a sync workflow.

### Single Commit Principle

The release PR always has exactly ONE commit. When the selection changes:

1. Branch is reset to base
2. Fresh commit is created with new version
3. Branch is force-pushed
4. PR title and description are updated

## Version File

The `@pls-version` marker keeps a version constant in your source code in sync with releases. It
works with any language -- pls finds the marker comment and replaces the semver on the next line:

```typescript
// @pls-version
export const VERSION = '1.2.3';
```

```go
// @pls-version
var Version = "1.2.3"
```

```python
# @pls-version
__version__ = "1.2.3"
```

Configure during init or add to `.pls/versions.json`:

```json
{
  ".": {
    "version": "1.2.3",
    "versionFile": "src/version_info.ts"
  }
}
```

## Workspaces

A workspace is released in lockstep: one version for the whole repository. Every release gives each
member the new version, in its `deno.json` and `package.json` (whichever it has), the same way as
the manifests at the root. npm's lockfile at the root (`package-lock.json`, `npm-shrinkwrap.json`)
gets the new version of the root package and of each member, as `npm install` would write it.

pls reads the members from the root manifests:

```jsonc
// deno.json (or "workspace": { "members": [...] })
{ "workspace": ["./packages/core", "./packages/cli"] }

// package.json (or "workspaces": { "packages": [...] })
{ "workspaces": ["packages/*"] }
```

An entry is a member directory, or `<dir>/*` for every directory directly inside `<dir>`. A
directory that `<dir>/*` matches and that has neither manifest is skipped; a member listed by name
must have one. Other patterns (`**`, `?`, `[...]`, `{...}`, `!` negations) stop the release: list
the members by name, or use `<dir>/*`.

The version stays under `"."` in `.pls/versions.json`. Entries for members, which earlier versions
of pls wrote, get the new version too.

## JSON Output

All commands support `--json-output <path>` to write structured results to a file:

```bash
pls prep --execute --json-output result.json
```

The JSON includes all workflow data, including URLs when available:

```json
{
  "pr": {
    "number": 42,
    "title": "chore: release v1.2.3",
    "url": "https://github.com/owner/repo/pull/42"
  },
  "bump": {
    "from": "1.2.2",
    "to": "1.2.3",
    "type": "patch"
  },
  "dryRun": false
}
```

When the command fails, it exits with code 1 and the file holds the error instead:

```json
{
  "error": {
    "code": "GITHUB_FORBIDDEN",
    "message": "The token may not do POST /repos/owner/repo/pulls (403): Resource not accessible by integration\n…",
    "details": {
      "status": 403,
      "method": "POST",
      "path": "/repos/owner/repo/pulls",
      "message": "Resource not accessible by integration",
      "body": "…"
    }
  }
}
```

`code` names the kind of failure and does not change with the wording of `message`.

Human-readable output still goes to stdout.

## What It Does

1. Detects commits since last release
2. Calculates version bump from conventional commits
3. Updates version files (manifests, `@pls-version` source files, CHANGELOG.md)
4. Creates git tags
5. Creates GitHub Releases (with `pls release`)

## Installation

```bash
# npm
npm install -g @dgellow/pls

# npx (no install)
npx @dgellow/pls

# Deno
deno install -gAn pls jsr:@dgellow/pls

# deno run (no install)
deno run -A jsr:@dgellow/pls
```

The npm package installs pls as a single executable for Linux (x64, arm64), macOS on Apple Silicon
and Windows (x64): a Node.js 26 single executable application. npm and the small wrapper that starts
it need Node 22.21 or later, as `engines` in the package says.

- **Linux:** the executable needs `libatomic.so.1`. GitHub's Ubuntu runners have it; slim container
  images may not (`apt-get install libatomic1`, `apk add libatomic`, `dnf install libatomic`).
- **macOS on Intel:** Node does not support single executables there, so pls runs on the Node that
  npm runs on, which has to be Node 22.21 or later.
- **Proxies:** pls follows `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`.
- **Certificate authorities:** extra ones go in `NODE_EXTRA_CA_CERTS` (a PEM file). The Deno-built
  binaries of pls 0.9 and earlier read `DENO_CERT` instead.

## Development

Node 22.21 or later.

```bash
scripts/bootstrap            # npm ci
node src/cli/main.ts         # Run the CLI from source
scripts/test                 # Run the tests
scripts/format               # Format code (dprint)
scripts/lint                 # Check formatting, lint (oxlint), type check (tsc)
```

## License

Elastic License 2.0
