<#
.SYNOPSIS
  Controlled production import of a resolved catalog artifact: backup, read-only pre-checks, dry-run, apply, post-checks.
.EXAMPLE
  .\scripts\catalog-prod-import.ps1 -Artifact scripts\catalog-cache\tester-coverage\tester-extra.json -ExpectedBefore 2000 -ExpectedCreated 331
.NOTES
  The production DATABASE_URL is read from an encrypted per-user file (Windows DPAPI, outside the repo) or typed into a hidden prompt.
  -SaveCredential stores it once. -ForgetCredential deletes it. It is never printed or written to the repo.
  Nothing is written to the database unless every check before the apply step passes.
#>
param(
  [string]$Artifact,
  [int]$ExpectedBefore,
  [int]$ExpectedCreated,
  [string]$PgImage = 'postgres:18',
  [string]$CredentialPath = (Join-Path $env:USERPROFILE '.bookish\prod-db.xml'),
  [switch]$SaveCredential,
  [switch]$ForgetCredential
)
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if ($ForgetCredential) { Remove-Item $CredentialPath -ErrorAction SilentlyContinue; Write-Host 'Stored credential removed.'; return }

function Read-Url {
  if ((Test-Path $CredentialPath) -and -not $SaveCredential) { return Import-Clixml $CredentialPath }
  $secure = Read-Host 'Paste production DATABASE_URL (hidden)' -AsSecureString
  if ($SaveCredential) {
    New-Item -ItemType Directory -Force (Split-Path $CredentialPath) | Out-Null
    $secure | Export-Clixml $CredentialPath
    Write-Host "Credential stored encrypted for this Windows user at $CredentialPath"
  }
  return $secure
}
if ($SaveCredential -and -not $Artifact) { [void](Read-Url); return }
if (-not $Artifact -or $ExpectedBefore -le 0 -or $ExpectedCreated -le 0) { throw 'Usage: -Artifact <file> -ExpectedBefore <n> -ExpectedCreated <n>' }

$artifactPath = (Resolve-Path $Artifact).Path
$outDir = Split-Path -Parent $artifactPath
$stamp = Get-Date -Format yyyyMMdd-HHmmss
$dump = "prod-backup-$stamp.dump"
$snapshot = Join-Path $outDir "prod-before-$stamp.json"

$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Url))
$env:DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
$env:PGOPTIONS = '-c default_transaction_read_only=on'
function Stop-Clean($message) {
  Remove-Item Env:DATABASE_URL, Env:PGOPTIONS -ErrorAction SilentlyContinue
  Write-Host "STOP: $message (nothing written)" -ForegroundColor Red
  exit 1
}

Write-Host '== 1. Backup =='
docker run --rm -e DATABASE_URL -e PGOPTIONS -v "${outDir}:/backup" $PgImage sh -c "pg_dump `"`$DATABASE_URL`" -Fc --table=books --table=genres --table=book_genres --file=/backup/$dump"
if ($LASTEXITCODE -ne 0) { Stop-Clean 'pg_dump failed (server newer than the client image? use -PgImage)' }
$list = docker run --rm -v "${outDir}:/backup" $PgImage pg_restore --list "/backup/$dump"
foreach ($entry in 'TABLE public books', 'TABLE public genres', 'TABLE public book_genres', 'TABLE DATA public books') {
  if (-not ($list | Select-String -SimpleMatch $entry)) { Stop-Clean "backup is missing: $entry" }
}
Write-Host ("backup verified: $dump, " + (Get-Item (Join-Path $outDir $dump)).Length + ' bytes')

Write-Host '== 2. Pre-check (read-only): count and conflicts =='
node scripts\catalog-prod-snapshot.js before $artifactPath $ExpectedBefore $ExpectedCreated $snapshot
if ($LASTEXITCODE -ne 0) { Stop-Clean 'pre-check failed (count differs or ISBN/title+author conflict)' }

Write-Host '== 3. Dry-run (read-only) =='
$dry = node scripts\import-catalog.js --dry-run --artifact $artifactPath 2>$null
$dry
if (-not ($dry | Select-String -SimpleMatch "`"created`":$ExpectedCreated,`"updated`":0,`"unchanged`":0,`"skipped`":0,`"failed`":0")) { Stop-Clean 'dry-run differs from the expected result' }

Write-Host '== 4. APPLY =='
Remove-Item Env:PGOPTIONS
node scripts\import-catalog.js --apply --artifact $artifactPath 2>$null
Write-Host "apply exit code: $LASTEXITCODE"

Write-Host '== 5. Post-check (read-only) =='
$env:PGOPTIONS = '-c default_transaction_read_only=on'
node scripts\catalog-prod-snapshot.js after $artifactPath $ExpectedBefore $ExpectedCreated $snapshot
Write-Host "post-check exit code: $LASTEXITCODE (0 = counts match, existing books unchanged, all new present)"
Remove-Item Env:DATABASE_URL, Env:PGOPTIONS
Write-Host '== DONE =='
