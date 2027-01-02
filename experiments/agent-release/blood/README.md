# Test the actual sprite atlas checker

This optional Blood package checks a zero-based frame index against a sprite
sheet's frame count (1–4096). It takes two arguments and reports the result
through its exit code. The checker uses only Blood's standard library.

From this directory, on a host with Blood installed, run the following.
Stop on any failure.

```sh
blood check
blood test
blood build atlas.main -o ./atlas
node ../capture.mjs ./atlas -- ./atlas 7 8
```

On Windows use these last two commands after the same check and tests.

```powershell
blood build atlas.main -o atlas.exe
node ../capture.mjs ./atlas.exe -- ./atlas.exe 7 8
```

The receipt should show a passing test on the binary you just built. Keep the
invocation with the receipt to identify the inputs. Try the binary directly
with these controls before relying on that observation.

| Arguments | Expected exit | Reason |
| --- | --- | --- |
| `7 8` | 0 | Last frame in an eight-frame sheet |
| `8 8` | 1 | One past the end |
| `oops 8` | 1 | Malformed index |
| `7` | 2 | Missing frame count |

Inspect `$?` in a POSIX shell or `$LASTEXITCODE` in PowerShell immediately
after each direct run. The capture command checks one invocation. It cannot
establish that the binary was built from a clean checkout or tested on
another platform.

## Verification status

The package layout and code were checked against Anomaly's
[Blood package guide](https://github.com/anomalyco/blood/blob/656e3638dfc25e3db2f4eb1629eb998863b9366c/docs/guide/packages.md),
[CLI and library signatures](https://github.com/anomalyco/blood/blob/656e3638dfc25e3db2f4eb1629eb998863b9366c/skills/blood/SKILL.md)
and [Windows build guide](https://github.com/anomalyco/blood/blob/656e3638dfc25e3db2f4eb1629eb998863b9366c/docs/windows-bootstrap.md).
These are primary sources (9/10 for documented syntax and commands).
Blood was unavailable on the development host. Compilation, the Blood tests
and native capture remain unverified. The separate Node demo can run without
Blood.
