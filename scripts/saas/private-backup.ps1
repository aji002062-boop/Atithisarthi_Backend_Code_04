# Use Windows PowerShell on the authorized operator's workstation. No credentials in arguments.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$profilePath = Join-Path $env:LOCALAPPDATA 'ServeHotels\connected-v1.dat'
$source = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($profilePath),$null,'CurrentUser')))
$pool = [uri]$source.TENANT_DATABASE_URL
$project = 'bshkrtyrykaxaypzntzv'
if ($pool.Host -ne 'aws-1-ap-northeast-1.pooler.supabase.com' -or $pool.Port -ne 5432 -or ([uri]$source.SUPABASE_URL).Host -ne "$project.supabase.co") { throw 'Unexpected backup source' }
$credential = Get-Credential -UserName "postgres.$project" -Message 'Supabase database password for ServeHotels. Read-only application backup to Windows encrypted storage. Cancel if unavailable.'
if (!$credential) { throw 'Database backup cancelled' }
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
@{ password=$credential.GetNetworkCredential().Password; storage=$source.SUPABASE_SERVICE_ROLE_KEY } | ConvertTo-Json -Compress | python (Join-Path $PSScriptRoot 'private-dr.py') backup
exit $LASTEXITCODE
