# Packed candidate security gate

The gate checks one tested npm tarball and the Rust dependency lockfile belonging
to its recorded build revision. It separately reports dependencies used by the
site, editor and verification fixtures. A clean npm report alone says nothing
about the Rust crates compiled into the packaged WebAssembly runtime.

## Run the gate

After the regular build and packed-package tests, pass the exact package report:

```sh
node scripts/audit-kit-security.mjs --package-report test-results/kit-package/RUN/report.json
```

Replace `RUN` with the tested run directory. The gate accepts no implicit
"latest" artifact. It requires Node/npm, Git, `tar`, Cargo, the locked crates in
the pinned auditor below, and registry access to fetch the recorded locked crates. It returns 0 only when every
required scope passes, 1 for a recorded failed/incomplete gate, and 2 for invalid
command arguments or inability to create its receipt. It writes a new directory
under `test-results/kit-security/`, including failed runs.

Install the auditor locally; no global tool replacement is needed:

```sh
cargo install cargo-audit --version 0.22.2 --locked --root test-results/security-tools
git clone --depth 1 https://github.com/RustSec/advisory-db.git test-results/security-tools/advisory-db
```

`cargo-audit` 0.22.2 requires Rust 1.88 or later according to its
[crate manifest](https://github.com/RustSec/rustsec/blob/main/cargo-audit/Cargo.toml).
The [RustSec tool documentation](https://github.com/RustSec/rustsec/tree/main/cargo-audit)
describes the auditor. `--audit-bin FILE` and `--advisory-db DIRECTORY` can select
other local locations, but the auditor version and official database origin are
still checked. The database must have no local changes. Each run fetches the
current official HEAD, records its time and commit, and refuses an older checkout.
Update that clean advisory clone to the fetched commit and rerun when needed.

## What is checked

- **Actual packed npm artifact.** The tarball must match the package-test report's
  SHA256, size and exact file list. The gate retains a copy, inspects its manifest
  and runtime, and requires a clean, compiled build with matching revision and
  WASM hash. It installs that exact copy into a fresh consumer with scripts
  disabled. The current artifact contract has no npm runtime, optional, peer or
  bundled dependencies; adding one requires an explicit contract review.
- **Rust dependencies.** `Cargo.toml` and `Cargo.lock` are read from the packaged
  build's Git revision, hashed and retained. RustSec scans the entire lockfile,
  including build dependencies. A separate reactive-only Cargo tree identifies
  normal linked crates without labeling procedural macros as shipped code. An
  isolated project configuration forbids advisory ignores and platform/severity
  filters. The database commit and raw response are retained.
- **Development and site dependencies.** Separate npm audits cover the root
  project (including Playwright), the editor, the CLI collision
  fixture and the official MCP client fixture. All dependency categories are
  included explicitly. Their findings never masquerade as npm dependencies of
  the shipped language package. Fixture overrides appear in the receipt.

The npm scans use the public registry and
[`npm audit --json --audit-level=high`](https://docs.npmjs.com/cli/v11/commands/npm-audit/).
Each report includes every severity; the flag sets the failure threshold.
No dependency is updated automatically by the gate and no package scripts run.

## Declared capabilities

Supply-chain scanners such as Socket report published files that use the
filesystem, subprocesses, the environment or the network. These are the files
of the packed `caveat-lang` tarball that legitimately do so:

| Capability | Files | Why |
| --- | --- | --- |
| filesystem | `bin/caveat.mjs`, `bin/completion.mjs`, `examples/agent-evidence/caller.py`, `examples/agent-evidence/save-text.mjs`, `examples/agent-evidence/test_branching.py`, `examples/agent-evidence/test_caller.py`, `examples/agent-evidence/test_grounds.py`, `examples/agent-evidence/test_lifecycle.py`, `examples/agent-evidence/test_qualification.py`, `examples/handoff/host.mjs`, `examples/intel-betrayal/host.mjs`, `examples/readiness/run.mjs`, `examples/task-runner/run.mjs`, `lib/box-node.mjs`, `lib/demo.mjs`, `lib/doctor.mjs`, `lib/mcp.mjs`, `lib/node.mjs`, `lib/starter-node.mjs` | The completion commands read caller-selected local receipts, suites, programs, artifacts and optional ledgers. The demo writes only temporary examples. The CLI and Node library read programs, events and scenarios and write saves and `init` files; the starter's Node store writes its checkpoint, archive, event log, lock and runner state (`runner.json`) to a directory; `lib/box-node.mjs` loads caller-supplied `.wasm` task components, checks `realpath` exclusions against protected paths, and confines granted directories for boxed tasks; the examples store save text and a starter store, the handoff and intel examples read their programs, their tests use temporary directories, and the task runner example creates a new local store and reads its recorded events. |
| subprocess | `examples/agent-evidence/caller.py`, `examples/agent-evidence/test_caller.py`, `examples/task-runner/run.mjs`, `lib/mcp.d.mts`, `lib/mcp.mjs` | The MCP server runs authoring work in an isolated worker process; the Python example starts `caveat serve`; the task runner example invokes the installed CLI with fixed arguments to verify calculation, restart and replay. The `.d.mts` file only declares the type. |
| environment | `examples/agent-evidence/caller.py`, `lib/doctor.mjs` | `doctor` reports the runtime environment; the Python example reads `CAVEAT_COMMAND`. |
| network | `lib/box-node.mjs`, `lib/serve-http.mjs`, `lib/starter-node.mjs`, `runtime/caveat_runtime.js` | `lib/box-node.mjs` executes outbound HTTP/HTTPS only for origins explicitly listed in a boxed task's `grant.http`, pinning resolved DNS IPs and blocking private, loopback and metadata IP ranges by default; `lib/serve-http.mjs` listens on loopback (`127.0.0.1`) only when started with `caveat serve --http` or `caveat run --http`; `lib/starter-node.mjs` binds an ephemeral loopback (`127.0.0.1`) listener only when a host opens with `{ log: true }`, for the cross-process single-writer store lock (reading no bytes from incoming connections); `runtime/caveat_runtime.js`'s wasm-bindgen loader fetches the `.wasm` file when given a URL, as in a browser, while the kit's Node entry points pass the bytes instead. |

`scripts/kit-capabilities.mjs` holds the same table. The security gate scans
every JavaScript, TypeScript and Python file in the tested tarball (patterns:
`fs`, `fs/promises`, `child_process`, `process.env`, `http`, `https`, `net`,
`tls`, `fetch(`, `WebSocket`, and their Python counterparts) and fails when a
file uses a capability it is not listed for, or a listed file no longer uses
it. The match is textual, like the scanners it anticipates, so comments count.
A new scanner alert outside this table is a regression; a new example or
library file that needs a capability updates the table and this section in the
same change. Run the scan alone with:

```sh
node scripts/kit-capabilities.mjs --tarball test-results/kit-package/RUN/caveat-lang-VERSION.tgz
```

The plan's rc.10 inventory (`docs/releases/rc11-development.md`, 4b) listed
only the JavaScript files and no network use. The first scan of the packed
tarball also found the Python example files above, the type declaration
`lib/mcp.d.mts` and the wasm-bindgen loader's `fetch(`, so they are listed.

## The Python package

`publish-pypi.yml` checks the exact wheels and source distribution it is
about to upload, before it asks for the owner's approval
(`scripts/pypi-publish.mjs`; its receipts are kept in the
`pypi-publish-candidate` artifact):

- **Rust dependencies.** RustSec audits `python/Cargo.lock` from the release
  revision, with the same pinned auditor, freshly fetched official database
  and policy as the npm gate: every vulnerability and every unresolved
  informational warning blocks, and there is no ignore list.
- **Declared capabilities.** Apart from the five files listed in
  `PYTHON_FILE_IMPORTS` (`scripts/pypi-publish.mjs`), the Python files in each
  wheel — including `caveat_lang/run.py`, `caveat_lang/_box_policy.py` and
  `caveat_lang/_box_wasi.py`, the box child's WASI host —
  declare no filesystem, subprocess, environment, dynamic-import or network
  capability: they may import only `__future__`, `collections.abc`,
  `dataclasses`, `hashlib`, `html`, `json`, `math`, `operator`, `re`,
  `threading` and `typing`, the package's own modules and the package itself.
  Per-file capabilities are strictly scoped:
  - `caveat_lang/_store.py`: `errno`, `os`, `pathlib`, `secrets`, `socket` and
    `sys` so `file_store`, `open_host` and `open_runner` can read and write the
    caller's store directory (`checkpoint.json`, `archive.jsonl`,
    `events.jsonl`, `runner.json`, `store.lock`) and hold the loopback-only
    (`127.0.0.1`) single-writer lock compatible with Node's
    `lib/starter-node.mjs`.
  - `caveat_lang/_http.py`: `hmac`, `http.server`, `secrets` and `signal` for
    `python -m caveat_lang run --http` (loopback `127.0.0.1` only, 256-bit
    constant-time bearer token auth).
  - `caveat_lang/_cli.py`: `importlib`, `importlib.util`, `pathlib`, `signal`
    and `sys` for `python -m caveat_lang run` (the sole Python module permitted
    to load caller-supplied `--tasks` modules).
  - `caveat_lang/_box.py`: `base64`, `errno`, `http.client`, `importlib`, `os`,
    `pathlib`, `secrets`, `socket`, `ssl`, `stat`, `subprocess`, `sys`, `time`
    and `urllib.parse` for Step 3 capability-boxed WebAssembly tasks
    (`create_wasmtime_box`, isolated child process `python -m caveat_lang._box`,
    `realpath` protected-path and confined-directory checks, DNS-pinned
    allowlisted HTTP/HTTPS, and on-demand loading of the caller-installed
    `wasmtime` engine).
  - `caveat_lang/__main__.py`: `sys` to invoke `_cli.main()`.
  No file may call `open` other than the package's own (`def open`), or `exec`,
  `eval`, `compile`, `__import__`, `breakpoint` or `input`, or touch
  `subprocess` outside `caveat_lang/_box.py`. As in the npm scan the match is
  textual, so docstrings and comments count. A file that needs more changes
  `PYTHON_IMPORTS` or `PYTHON_FILE_IMPORTS` in `scripts/pypi-publish.mjs` and
  this section in the same change.
- **Contents.** Each wheel holds only the `caveat_lang` package and its
  `.dist-info` metadata, so no `.pth` file can run code when Python starts,
  and exactly one native module. Its metadata names `caveat-lang`, the release
  version, Python 3.9 or later and no dependencies, and its tags match its
  file name. The source distribution holds only its own directory.

The native module is compiled Rust: the RustSec audit and the tests cover it,
the capability scan does not.

## Findings and release decisions

npm High or Critical findings block the gate. Lower severity findings remain in
the receipt for review; passing the threshold does not mean none were reported.
Every Rust vulnerability blocks, including findings without a severity score.
Unresolved Rust informational warnings also block this first gate because they
can include unsoundness without a CVSS score. There are no ignore lists.

For a blocking finding, record the exact advisory, affected locked version and
scope, then update the dependency or remove its use and repeat relevant behavior
tests plus this gate. If a patch is unavailable, keep the candidate blocked and
record the unresolved issue for the owner. Changing this policy is a separate
reviewable decision, not an automatic exception or a successful scan.

The initial inventory found and repaired two development-only issues:

- Playwright 1.55.0 was updated to 1.55.1 for
  [GHSA-7mvr-c777-76hp](https://github.com/advisories/GHSA-7mvr-c777-76hp), which
  affects certificate verification in browser installer scripts.
- The collision fixture keeps the real `caveat-cli@0.19.13` package but overrides
  its exact `smol-toml@1.7.0` dependency with 1.7.1 for
  [GHSA-7w5x-hrqm-74c2](https://github.com/squirrelchat/smol-toml/security/advisories/GHSA-7w5x-hrqm-74c2).
  Its [fixture note](../scripts/fixtures/cli-collision/README.md) records that
  patched dependency tree. The competitor's CLI and scripts are never executed.

## Evidence and limits

The October 20, 2026 follow-up updates the collision fixture's `smol-toml`
override to `1.9.0` for the moderate quadratic-time parser finding
[GHSA-r4xh-jqrq-34v2](https://github.com/advisories/GHSA-r4xh-jqrq-34v2),
which affects versions through `1.8.0`. This supersedes the fixture's earlier
`1.7.1` override; the initial inventory and retained audit receipts above
remain historical observations. Lifecycle scripts and the competing CLI
remain disabled, and the security policy is unchanged.

The October 24, 2026 follow-up clears two development-only scopes after new
advisories. The editor's `@vscode/vsce` packaging tool reaches
`@azure/msal-node` 6.x through `@azure/identity`, inside the range of
[GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5)
(5.0.0-beta.0 through 7.0.2). No `@azure/identity` release accepts a patched
version yet, so the editor overrides it with `7.1.1`. The extension's tests
pass and it still packages. The MCP client fixture's lockfile moves to patched
`body-parser`, `fast-uri`, `ip-address` and `zod` within their existing ranges
([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828),
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and
others the audit lists). The published package is unaffected: it still has no
npm dependencies.

The December 1, 2026 follow-up clears the development-only `mcp-client-fixture`
scope (`scripts/fixtures/mcp-client`) after the critical Windows batch-spawn
advisory [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
against `cross-spawn@7.0.6` (`>=7.0.0 <7.1.0`). The fixture's lockfile moves
within `@modelcontextprotocol/sdk@1.32.1`'s existing ranges to
`cross-spawn@7.1.2`, `@hono/node-server@2.1.11` (from `2.1.3`) and
`hono@4.13.23` (from `4.13.12`), clearing all reported advisories in that
scope. A second December 1, 2026 sweep clears all remaining advisories across
every other development-only lockfile in the repository: `hosted-mcp` overrides
`miniflare`'s transitive `ws@8.21.0` with `8.23.1` for the high-severity
advisory [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
(`>=8.0.0 <8.23.0`), and `editors/vscode` overrides `@vscode/vsce`'s transitive
`minimatch@10.2.6` with `11.0.10` for
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
[GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
updates `qs` from `6.16.0` to `6.17.1` within `typed-rest-client`'s `^6.9.1`
range for [GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw).
Every JavaScript lockfile (root, `hosted-mcp`, `editors/vscode`,
`scripts/fixtures/mcp-client`, `scripts/fixtures/cli-collision`) now audits at
zero vulnerabilities; the published `caveat-lang` packages remain unaffected
and dependency-free.

The receipt records tool versions, command arguments, timestamps and exit codes;
input manifest/lockfile hashes; the artifact and build identity; the RustSec
commit; and the hash of every retained raw command response. npm exposes no
advisory database commit, so its response and timestamp preserve what this run
reported. A future live audit can change when new advisories are published.

RustSec yanked-crate checks are explicitly disabled to keep the advisory scan
tied to its recorded database; yanking is a separate live registry signal, not
a vulnerability advisory. This gate does not inspect application source for
security defects, authenticate supplied evidence, detect all malicious code,
scan the browser executable or Node installation, or prove that unknown
vulnerabilities do not exist. The normal package/runtime tests remain required.
