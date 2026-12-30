# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| Latest 2.x release | Yes: security fixes ship as a patch or the next minor |
| Earlier 2.x releases | Upgrade to the latest 2.x; the [compatibility promise](docs/COMPATIBILITY.md) keeps that upgrade safe |
| 1.10 | Security fixes ship as 1.10.x patches until June 30, 2027. Then upgrade to 2.x, as [Upgrading to Caveat 2.0](docs/UPGRADING_TO_2.0.md) describes |
| Earlier 1.x releases | Upgrade to 1.10, or to 2.x |
| 2.0.0 release candidates | No: upgrade to 2.0.0 or later |
| 0.1.0 release candidates | No |

The supported packages are `caveat-lang` on npm (the developer kit, CLI, MCP
server and WebAssembly runtime built from `kit/` and `runtime/`) and the hosted
MCP server in `hosted-mcp/`. The browser games and the site are demonstrations;
report problems in them the same way, but they hold no user data.

## What Caveat can access, and why

A Caveat program cannot touch files, start processes, read the environment or
reach the network: the language has no way to say so, and the runtime runs it
in WebAssembly with nothing of the sort given to it. The package around the
runtime does use some of these, each for a feature you start yourself.
Supply-chain scanners such as Socket report them as alerts; here is what each
one is for.

- **Files.** The command line reads the programs, events and scenarios you
  name and writes saves, `init` files and the starter's store in a folder you
  choose. `caveat doctor` checks that its own runtime files are in place, and
  `caveat-lang guide` and `caveat-lang demo` read files from the installed
  package. A boxed task reads only the folders its grant names.
- **Processes.** The MCP server runs each tool call in a separate worker
  process with a time limit, so a hostile program cannot hold the server.
  Nothing else in the package starts a process; two examples start the
  installed command to show it working from another program.
- **Environment.** `caveat doctor` reads `PATH` to report which `caveat`
  commands your shell would find.
- **Network.** Nothing is sent anywhere unless you ask. `caveat serve --http`
  and `caveat run --http` listen on `127.0.0.1` only, behind a secret token.
  A store opened with its event log holds a lock as a listener on
  `127.0.0.1` that reads nothing. A boxed task may call only the HTTPS
  addresses its grant lists, and private and cloud-metadata addresses are
  refused. The WebAssembly loader can fetch the runtime file in a browser.
  The package sends no telemetry and runs no install script.

The [declared capabilities table](docs/PACKAGE_SECURITY.md#declared-capabilities)
names every published file that does one of these. Every release candidate is
scanned against it, so a new use fails the release until it is reviewed and
listed. The [threat model](docs/THREAT_MODEL.md) covers each boundary.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's private
vulnerability reporting:

https://github.com/WSattazahn/caveat-lang/security/advisories/new

Do not open a public issue for a vulnerability. Include the affected version
or revision, a small program, event history or command that shows the problem,
what you expected and what happened. Reports from agents are welcome.

What happens next:

- We acknowledge a report within 14 days, usually much sooner.
- We confirm or decline it and tell you why. A confirmed vulnerability of
  medium severity or higher is fixed within 60 days of the report, and a
  critical one as fast as we can.
- The fix ships in a release whose notes in `docs/releases/` name the
  vulnerability and its advisory. The advisory is published on GitHub, with a
  CVE when one applies, and credits you unless you ask us not to.

A failure that crashes or hangs the runtime on hostile input, lets restore
accept a save that fails a check the [save contract](spec/caveat-save-0.1.md#restore-validation)
promises, makes a decision lose or misstate its recorded basis, or lets the
MCP server reach files or processes it should not, is a security report. The trust boundaries are described in the
[threat model](docs/THREAT_MODEL.md).

## Verifying a release

- Each 1.x and 2.x release is published to npm from GitHub Actions with
  [npm provenance](https://docs.npmjs.com/generating-provenance-statements);
  check it with `npm audit signatures` after installing.
- Each GitHub release attaches the published tarball and its `SHA256SUMS`,
  and `docs/releases/` records the tested tarball's SHA256. Releases from
  1.4.0 also attach a CycloneDX software bill of materials
  (`caveat-lang-VERSION.cdx.json`) listing the package and every Rust crate
  compiled into it, with their SHA-256 checksums.
- The package has no npm dependencies. The Rust crates compiled into its
  WebAssembly runtime are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md),
  and [PACKAGE_SECURITY.md](docs/PACKAGE_SECURITY.md) describes the dependency
  audit every candidate passes.
