# fatiao-slides launcher (Windows / PowerShell).
# The target machine has NO python on PATH (measured), so the interpreter is resolved
# the same way scripts/runner.py does: the app's own runtimes first, PATH only as a
# last resort. Every subcommand is one call:
#   & "$env:APPDATA\Fatiao\agent\skills\fatiao-slides\deck.ps1" doctor
#   & $env:SKILL\deck.ps1 slots --title "..." --subtitle "..." --out preview/

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$deck = Join-Path $here 'scripts\deck.py'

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
        & $c $deck @args
        exit $LASTEXITCODE
    }
}

foreach ($name in @('python3', 'python')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) {
        & $name $deck @args
        exit $LASTEXITCODE
    }
}

$py = Get-Command 'py' -ErrorAction SilentlyContinue
if ($py) {
    & py -3 $deck @args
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
