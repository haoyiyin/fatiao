# ── DEV/CI ORACLE ONLY ─────────────────────────────────────────────────────────
# The fatiao-slides product path does NOT call this launcher. The agent uses the
# host tools deck.status / deck.scaffold / deck.check / deck.render / deck.finalize,
# which run in the app process with no shell, no Python and no system browser.
# This script and the scripts tree are kept so the Python implementation can be run
# as the reference and gate oracle in dev/CI.
# ───────────────────────────────────────────────────────────────────────────────
# fatiao-slides launcher (Windows / PowerShell).
# The target machine has NO python on PATH (measured), so the interpreter is resolved
# the same way scripts/runner.py does: the app's own runtimes first, PATH only as a
# last resort. Every subcommand is one call:
#   & "$env:APPDATA\Fatiao\agent\skills\fatiao-slides\deck.ps1" doctor
#   & $env:SKILL\deck.ps1 scaffold --audience tech-share --out slides.html

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$deck = Join-Path $here 'scripts\deck.py'
$deckArgs = $args

# The child writes UTF-8 out of deck.py; pin the codec so neither the caller's code page
# nor the child's locale decides how its output is decoded (issue #7 S1 on cp936/GBK).
# `& deck.ps1` shares this session's environment, so restore the caller's value on the
# way out instead of leaking the pin for the rest of their shell.
function Invoke-DeckPython([scriptblock] $Body) {
    $previous = $env:PYTHONIOENCODING
    $env:PYTHONIOENCODING = 'utf-8'
    try { & $Body } finally { $env:PYTHONIOENCODING = $previous }
}

# The interpreter probe table. The "no python" diagnostic below lists these SAME four
# candidates, one line each, and `scripts/check_consistency.py` fails if the two ever
# diverge (issue #7 D-NEW9: the message used to fold two of them into the impossible
# `knowledge|pyruntime\pbs\extracted\python\python.exe` and drop the fourth).
$candidates = @()
if ($env:APPDATA) {
    $root = Join-Path $env:APPDATA 'Fatiao'
    $candidates += @(
        (Join-Path $root 'knowledge\runtime\venv\Scripts\python.exe'),
        (Join-Path $root 'pyruntime\venv\Scripts\python.exe'),
        (Join-Path $root 'knowledge\runtime\pbs\extracted\python\python.exe'),
        (Join-Path $root 'pyruntime\pbs\extracted\python\python.exe')
    )
}
foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) {
        Invoke-DeckPython { & $c $deck @deckArgs }
        exit $LASTEXITCODE
    }
}

foreach ($name in @('python3', 'python')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) {
        Invoke-DeckPython { & $name $deck @deckArgs }
        exit $LASTEXITCODE
    }
}

$py = Get-Command 'py' -ErrorAction SilentlyContinue
if ($py) {
    Invoke-DeckPython { & py -3 $deck @deckArgs }
    exit $LASTEXITCODE
}

# One line per path the loop above actually probes, in the same order (issue #7 D-NEW9).
Write-Error @"
fatiao-slides: no python interpreter found. Looked at:
  `$env:APPDATA\Fatiao\knowledge\runtime\venv\Scripts\python.exe
  `$env:APPDATA\Fatiao\pyruntime\venv\Scripts\python.exe
  `$env:APPDATA\Fatiao\knowledge\runtime\pbs\extracted\python\python.exe
  `$env:APPDATA\Fatiao\pyruntime\pbs\extracted\python\python.exe
  PATH: python3, python, py -3
"@
exit 127
