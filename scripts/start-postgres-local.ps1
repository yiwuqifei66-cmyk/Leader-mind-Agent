param([switch]$Initialize, [switch]$DatabaseOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Path $PSScriptRoot -Parent
$folder = Join-Path $root '.data\pg-local'
$shortRoot = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($root).ShortPath
$bin = Join-Path $shortRoot '.data\pg17-engine\node_modules\@embedded-postgres\windows-x64\native\bin'
if (!(Test-Path -LiteralPath "$bin\pg_ctl.exe")) { throw 'Local PostgreSQL 17 binaries unavailable.' }
if ($Initialize) {
    if (Test-Path -LiteralPath $folder) { throw 'Cannot initialize over existing application data.' }
    New-Item -Path $folder -ItemType Directory | Out-Null
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $folder /inheritance:r /grant:r "*$($identity):(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot isolate database directory.' }
}
$folder = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($folder).ShortPath
Push-Location -LiteralPath $folder
try {
    if ($Initialize) {
        node --input-type=module -e "import {randomBytes} from 'node:crypto';import {writeFileSync} from 'node:fs';for(const file of ['admin.local','runner.local'])writeFileSync(file,randomBytes(32).toString('hex'),{flag:'wx'})"
        if ($LASTEXITCODE) { throw 'Cannot create local database configuration.' }
        $init = Start-Process -FilePath "$bin\initdb.exe" -WorkingDirectory $folder -WindowStyle Hidden -ArgumentList @('-D','db','-U','postgres','--auth=scram-sha-256','--pwfile=admin.local','--locale=C','--encoding=UTF8','--data-checksums') -RedirectStandardOutput "$folder\init.log" -RedirectStandardError "$folder\init-error.log" -Wait -PassThru
        if ($init.ExitCode) { throw 'PostgreSQL initialization failed. See init.log.' }
        Add-Content -Path db\postgresql.conf -Encoding ascii -Value @(
            "listen_addresses = '127.0.0.1'",
            'port = 56549',
            "password_encryption = 'scram-sha-256'",
            "log_statement = 'none'",
            "log_min_error_statement = 'panic'",
            'log_parameter_max_length_on_error = 0'
        )
    }
    if ((Get-Content db\PG_VERSION -Raw).Trim() -ne '17') { throw 'PostgreSQL 17 required.' }
    & "$bin\pg_ctl.exe" status -D db *> $null
    if ($LASTEXITCODE -eq 3) {
        $start = Start-Process -FilePath "$bin\pg_ctl.exe" -WorkingDirectory $folder -WindowStyle Hidden -ArgumentList @('start','-D','db','-l','server.log','-w','-t','40') -Wait:$false -PassThru
        if (!$start.WaitForExit(45000) -or $start.ExitCode -ne 0) { throw 'PostgreSQL startup failed. See server.log.' }
    } elseif ($LASTEXITCODE) { throw 'Cannot determine PostgreSQL status.' }
    if ($Initialize) {
        node "$root\scripts\init-postgres-local.mjs"
        if ($LASTEXITCODE) { throw 'Cannot initialize application database.' }
    }
    if (!$DatabaseOnly) {
        if (!(Test-Path -LiteralPath active.local)) { throw 'Missing verified local target.' }
        $env:WORKBENCH_STORAGE = 'postgres-local'
        $env:WORKBENCH_HOST = '127.0.0.1'
        $env:WORKBENCH_PORT = '3001'
        Set-Location -LiteralPath $root
        node backend/dist/server.js
        if ($LASTEXITCODE) { throw 'Application startup failed.' }
    }
} finally {
    Pop-Location
}
