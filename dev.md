This file is mostly aimed to developers.

# Building instructions

0. Install [Node.js](https://nodejs.org/) 22
1. Launch `npm run build-all` in the root

At this stage you have a javascript output. For binary files you'll also have to `npm run dist-bin`.

To run the built server with Bun, use `bun dist/src/start.js`. This entry point keeps Bun from calling `Bun.serve()` on the server exports.

## Standalone executables

Bun is the default packager for `npm run dist` and `npm run dist-bin`. Install Bun 1.5.0 to match the release workflow. To build and test the current platform, run these commands after `npm run build-all`.

```sh
npm run dist-modules
npm run dist-bin-bun
npm run test-bun-bin
```

The test runs a temporary copy of `dist/bun/<target>`. Set `HFS_PACKAGE_DIR` to test a package extracted elsewhere. Keep the editable `plugins` folder and notices beside the executable.

Use `npm run dist-bin-bun -- linux-x64` to select a target. The other targets are `linux-arm64`, `windows-x64`, `mac-x64` and `mac-arm64`. Build both Mac targets on macOS for ad hoc signing.

Bun trims the runtime for every target. Native builds also use ahead-of-time compilation (AOT). Bun cannot cross-compile AOT code, so builds for a different OS or architecture use JIT. The release workflow builds each target on a matching runner for AOT.

On a Mac, `npm run dist` builds all five ZIPs in `dist/` with the usual checks. To fall back to `pkg`, run `HFS_PACKAGER=pkg npm run dist` or `HFS_PACKAGER=pkg npm run dist-bin`. Both packagers use the same ZIP names. Save the previous ZIP elsewhere before rebuilding the same version.

`npm run dist` stashes tracked changes before building. If you already edited `SOURCE.txt` and the build generates a different list, the script restores your local file and saves the new list in `dist/SOURCE.txt`. Use the new list for the release.

The `release-assets` workflow defaults to Windows with Bun. It tests HFS before signing and verifies Authenticode and startup again after signing. To fall back to `pkg`, select it under **Executable packager**. Enable `include_unix` to add four Linux and macOS jobs to the draft release. Local Windows builds are unsigned.

To test upgrades, run `node scripts/test-binary-update.mjs previous.zip new.zip` with two trusted archives for the same platform. The test serves the new ZIP on loopback, requests the update and rollback through the Admin API, and checks the executable hashes and HTTP responses. It restarts HFS like a service supervisor.

## Troubleshooting

- If you get error "Rollup failed to resolve import "@mui/icons-material/..."
  - edit `admin/src/vite.config.ts` and remove the `vitePluginImport` part

# Dev environment

0. `npm install`
1. `npm run watch-server-full` and leave it running. It will serve server stuff plus will proxy frontend and admin files.

If you don't want this proxying version, you can use `npm run watch-server` but after both frontend and admin have
been built, so their files are available in `dist` folder.

# Tests

To run tests
- `npm run build-all`
- `npm run test-with-server` (backend tests)
- `npm run test-bun` (after `npm run build-all`, with Bun on PATH) runs the backend suite and the WebSocket integration test against the compiled server. Node runs the tests and any server fixtures that require Node preloads. The Bun compatibility workflow runs weekly on Linux and can also be started manually.
- `node --import tsx --test tests/acme-dns.test.ts tests/acme-dns-providers.test.ts tests/acme-config.test.ts` (DNS recipes, local DNS propagation and persisted settings/plugin lifecycle; compile the server and copy `central.json` to `dist/` first).
- For the ACME Admin form, run `npx playwright test admin-acme --project=chromium`. The test exercises the real form with API and progress-stream fixtures.
- `node --import tsx --test tests/api-websocket.test.ts tests/api-websocket-server.test.ts` (Origin validation, session authorization, stream cleanup and SSE compatibility; compile the server first).
- `node --import tsx --test tests/plugin-catalog.test.ts` (persistent plugin catalog, no server needed)
- `node --import tsx --test tests/shutdown.test.ts` (shutdown tests, no server needed)
- `node --import tsx --test tests/plugin-server-cleanup.test.ts` (after compiling the server; starts isolated HTTP and HTTPS servers)
- Docker bootstrap: build with `docker build --build-arg HFS_VERSION=3.3.0 -t hfs:bootstrap-test .`, then run `HFS_DOCKER_TEST_IMAGE=hfs:bootstrap-test node --import tsx --test tests/docker-bootstrap.test.ts` (requires Docker; uses temporary containers and configuration directories).
- `npm run test-ui` (all UI tests; Playwright starts the HFS and Admin Vite fixture servers)
- To run a specific UI regression, pass its filename to Playwright, for example `npx playwright test admin-data-table --workers=1 --project=chromium`.

`./scripts/local-ci.sh watch` checks new commits in isolated worktrees; use
`./scripts/local-ci.sh <commit> [--force]` for a single commit. It runs `build-all`,
`test-with-server`, then the complete `test-ui` sequence, stopping on the first failed stage.
Its servers use ports 18081, 18082 and 13112 to stay separate from manual test runs.
The HFS suite uses local plugin fixtures and requires no external plugin repositories.
Plugin-specific browser tests live in the respective plugin repositories and run with `npm run test-ui`.
Previously validated commits require `--force` to run again after changing the pipeline.
Run `node --import tsx --test tests/local-ci.test.ts` to check the orchestration with temporary Git repositories.

# File organization

The project is roughly divided in Server + Frontend + Admin, where Frontend is a web interface intended to access
shared files, while Admin is the web interface for configuration/administration.  
Server resides in the project's root, with its "src" folder, while Frontend and Admin are inside folders "frontend"
and "admin" respectively, each with its own "src" folder within. 

Additionally, you have the following folders:
- mui-grid-form: a lib used by Admin to easily build forms  
- plugins: a collection of plugins that are pre-installed 
- shared: code shared between Frontend and Admin
- tests: automated tests with related resources
- e2e: automated UI tests (first execution will give an error because it's creating screenshots)

# Search ranges

`get_file_list` and `?get=zip` accept `searchCreationMin`, `searchCreationMax`, `searchMtimeMin`, `searchMtimeMax`,
`searchSizeMin`, and `searchSizeMax`. Date bounds use ISO timestamps with a timezone; size bounds are
non-negative integer bytes. Bounds are inclusive and combine with name/comment filters. The previous names without `search` remain accepted.
A metadata filter alone searches subfolders too. Entries without the requested metadata
are excluded; size filters apply to files, not folder totals.
Name and comment filters use `search` and `searchComment`; `searchWild=no` disables wildcards.
File name filters match the base name. Comment filters search the full text, where `*` and `?` can also match `/`.
For example, `foto?.jpg` finds both `album/foto1.jpg` and `album-foto1.jpg` in comments.
Wildcard searches use Picomatch syntax. `?` matches one Unicode code point, `|` separates
alternatives, and an initial `!` in a pattern with `*` negates the entire pattern. Wildcard patterns are limited to 4,096 characters.
The search matcher uses RE2 syntax for regular-expression constructs and returns an error for unsupported ones,
such as lookaround and backreferences.

# Event subscriptions

The shared `apiEvents()` and `getNotifications()` abstractions use WebSockets on the existing API URLs.
If the initial WebSocket handshake fails, the client falls back to Server-Sent Events on the same endpoint.
Each subscription has its own connection and reconnects after interruption. HTTP JSON snapshots and explicit
`Accept: text/event-stream` requests remain supported. To use WebSockets, reverse proxies must forward upgrades and
preserve the public Host, or supply `X-Forwarded-Host` and `X-Forwarded-Proto` with HFS's `proxies` setting enabled.
Upgrades require an Origin matching the public request URL; missing, opaque (`null`) and cross-origin values are rejected.
The Vite proxies preserve Host for this check.

# Known problems
- vite's proxying server (but also CRA's) doesn't play nicely with SSE, leaving sockets open
- automatic tests 'upload.interrupted' is subject to race conditions and may occasionally fail

# Guidelines

- For strings, I'm using double-quotes for text that's read by the user, and single-quotes elsewhere. Backticks can be any. 
- All keys that go in yaml should use snake_case.
  - Reason: we want something that is both easy for the user and maps directly in our code.
    Spaces and kebab-case don't play well with javascript and camel is less readable for the user.
- API names should start with get_ if and only if they provide information without making changes.
- All parameters that contain a *uri* should have a name that starts with `uri`.
- React parts don't use JSX. I used JSX for a couple of years before deciding that it is not good enough to pay the
  price of using an extra language that is also necessary to switched in and out multiple times when stuff is nested.  
- All calls to async functions that don't want/need to "await" should be using the "void" operator to clarify it's 
  intentional and not that you just forgot to await. Don't confuse the void operator with the void type.

# Project design

- At the moment the admin-panel was designed to be completely separated from the "user" frontend 
  to keep the latter smaller and to allow alternative frontends creation without having to deal with
  the complexity of the admin-panel.

  Of course this comes with a price to pay on the programmer's side, more work to do.
