# VanFlow client upgrade (API + dashboard) -- Windows PowerShell 5.1, ASCII only.
#
# Put this script next to:
#   images\cashvan-api-prod.tar.gz
#   images\cashvan-dashboard-prod.tar.gz
# and run it from an elevated PowerShell:
#   powershell -ExecutionPolicy Bypass -File .\update-client.ps1
#
# It follows deploy/UPGRADE-A-CLIENT.md and closes its three silent traps:
#   1. the loaded image is retagged to whatever tag the running container uses,
#      so compose really recreates it;
#   2. the migrations are run, and the run is checked;
#   3. nothing is redirected with ">" (pg_dump writes inside the container and
#      the dump is copied out with docker cp).
# Compose project, folder, files and service names are read from the running
# containers' labels, so the script works wherever VanFlow was installed.

param(
    [string]$ApiContainer = "cashvan-api",
    [string]$DashboardContainer = "vanflow-dashboard",
    [string]$DbContainer = "cashvan-db",
    [switch]$SkipDashboard
)

$ErrorActionPreference = "Continue"   # docker writes progress to stderr
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

function Say($m)  { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    OK  $m" -ForegroundColor Green }
function Fail($m) { Write-Host ""; Write-Host "STOPPED: $m" -ForegroundColor Red; exit 1 }

# PS 5.1 mangles double quotes inside native-command arguments, so the labels
# are read as JSON instead of with an index template.
function Get-Label($container, $label) {
    $raw = docker inspect -f '{{json .Config.Labels}}' $container 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return "" }
    $obj = ("" + $raw) | ConvertFrom-Json
    $v = $obj.$label
    if ($null -eq $v) { return "" }
    return ("" + $v).Trim()
}

function Get-ComposeArgs($container) {
    $proj = Get-Label $container "com.docker.compose.project"
    $dir  = Get-Label $container "com.docker.compose.project.working_dir"
    $files = Get-Label $container "com.docker.compose.project.config_files"
    $svc  = Get-Label $container "com.docker.compose.service"
    if (-not $proj -or -not $svc) { Fail "$container was not started by docker compose; cannot recreate it safely." }
    $a = @("compose", "-p", $proj)
    if ($dir) { $a += @("--project-directory", $dir) }
    foreach ($f in ($files -split ",")) { if ($f.Trim()) { $a += @("-f", $f.Trim()) } }
    return @{ Args = $a; Service = $svc; Dir = $dir; Project = $proj }
}

function Wait-Running($container, $seconds) {
    for ($i = 0; $i -lt $seconds; $i += 2) {
        $s = docker inspect -f '{{.State.Status}}' $container 2>$null
        if (("" + $s).Trim() -eq "running") { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Api-Status($path) {
    $port = "3000"
    foreach ($l in (docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $ApiContainer 2>$null)) {
        if ($l -like "PORT=*") { $port = $l.Substring(5).Trim() }
    }
    $js = "fetch('http://127.0.0.1:" + $port + $path + "').then(r=>console.log(r.status)).catch(e=>console.log('ERR '+e.message))"
    $out = docker exec $ApiContainer node -e $js 2>$null
    return ("" + $out).Trim()
}

function Wait-Healthy($seconds) {
    for ($i = 0; $i -lt $seconds; $i += 3) {
        if ((Api-Status "/api/v1/health") -eq "200") { return $true }
        Start-Sleep -Seconds 3
    }
    return $false
}

# ---------------------------------------------------------------- preflight
Say "Checking files and containers"
$apiTar = Join-Path $here "images\cashvan-api-prod.tar.gz"
$dashTar = Join-Path $here "images\cashvan-dashboard-prod.tar.gz"
if (-not (Test-Path $apiTar)) { Fail "missing $apiTar" }
if (-not $SkipDashboard -and -not (Test-Path $dashTar)) { Fail "missing $dashTar" }
docker version --format '{{.Server.Os}}' 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "Docker is not running." }
docker inspect $ApiContainer 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "container '$ApiContainer' not found (docker ps to see the names)." }
# Client servers name things differently (vanflow-dashboard / cashvan-dashboard, cashvan-db / ...).
# The database is the one the API itself points at (its DB_HOST), never a guess by image:
# the ERP's own postgres can sit in the same compose project.
docker inspect $DbContainer 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    $dbHost = ""
    foreach ($l in (docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $ApiContainer)) {
        if ($l -like "DB_HOST=*") { $dbHost = $l.Substring(8).Trim() }
    }
    $found = ""
    if ($dbHost) {
        docker inspect $dbHost 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $found = $dbHost }
        else {
            $proj = Get-Label $ApiContainer "com.docker.compose.project"
            $ids = docker ps -a -q --filter "label=com.docker.compose.project=$proj" --filter "label=com.docker.compose.service=$dbHost"
            $ids = @($ids | Where-Object { $_ })
            if ($ids.Count -eq 1) { $found = ("" + (docker inspect -f '{{.Name}}' $ids[0])).Trim().TrimStart("/") }
        }
    }
    if (-not $found) { Fail "database container '$DbContainer' not found (API DB_HOST='$dbHost'). Pass -DbContainer <name>." }
    $DbContainer = $found
}
if (-not $SkipDashboard) {
    docker inspect $DashboardContainer 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        foreach ($alt in @("vanflow-dashboard", "cashvan-dashboard")) {
            docker inspect $alt 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { $DashboardContainer = $alt; break }
        }
        docker inspect $DashboardContainer 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { Fail "dashboard container not found. Pass -DashboardContainer <name>." }
    }
}
Ok "Database: $DbContainer"
$api = Get-ComposeArgs $ApiContainer
$apiImage = ("" + (docker inspect -f '{{.Config.Image}}' $ApiContainer)).Trim()
Ok "API: $ApiContainer  service=$($api.Service)  image=$apiImage  folder=$($api.Dir)"
if (-not $SkipDashboard) {
    $dash = Get-ComposeArgs $DashboardContainer
    $dashImage = ("" + (docker inspect -f '{{.Config.Image}}' $DashboardContainer)).Trim()
    Ok "Dashboard: $DashboardContainer  service=$($dash.Service)  image=$dashImage"
}
if ($apiImage -match "^sha256:") { Fail "the API container runs an untagged image; retag by hand (see UPGRADE-A-CLIENT.md step 4)." }

# ---------------------------------------------------------------- 1. backup
Say "1/7 Backing up the VanFlow database"
$envLines = docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $DbContainer
$dbUser = "postgres"; $dbName = ""
foreach ($l in $envLines) {
    if ($l -like "POSTGRES_USER=*") { $dbUser = $l.Substring(14) }
    if ($l -like "POSTGRES_DB=*") { $dbName = $l.Substring(12) }
}
if (-not $dbName) { $dbName = $dbUser }
$backupDir = Join-Path $here "backups"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$dumpName = "vanflow-before-update-$stamp.dump"
docker exec $DbContainer pg_dump -U $dbUser -Fc $dbName -f "/tmp/$dumpName"
if ($LASTEXITCODE -ne 0) { Fail "pg_dump failed; nothing was changed." }
docker cp "${DbContainer}:/tmp/$dumpName" (Join-Path $backupDir $dumpName)
if ($LASTEXITCODE -ne 0) { Fail "could not copy the backup out; nothing was changed." }
docker exec $DbContainer rm -f "/tmp/$dumpName" | Out-Null
$size = (Get-Item (Join-Path $backupDir $dumpName)).Length
if ($size -lt 10240) { Fail "backup is suspiciously small ($size bytes); nothing was changed." }
Ok ("backups\$dumpName  (" + [math]::Round($size / 1MB, 1) + " MB)")

# ---------------------------------------------------------------- 2. load
Say "2/7 Loading the new images (a minute or two)"
docker load -i $apiTar
if ($LASTEXITCODE -ne 0) { Fail "docker load of the API image failed; nothing was changed." }
if (-not $SkipDashboard) {
    docker load -i $dashTar
    if ($LASTEXITCODE -ne 0) { Fail "docker load of the dashboard image failed; nothing was changed." }
}

# ---------------------------------------------------------------- 2b. rehearsal
# The new migrations run first on a throwaway COPY of the backup, in a
# separate Postgres container on a separate network. The live database and
# containers are not touched. Every table's row count is compared before and
# after: if any table loses rows, the script stops here.
Say "2b/7 Rehearsal on a copy of the data (live system untouched)"
$rNet = "vanflow-rehearsal-$stamp"
$rDb = "vanflow-rehearsal-db-$stamp"
$dbImage = ("" + (docker inspect -f '{{.Config.Image}}' $DbContainer)).Trim()
$countSql = "select table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1"

function Remove-Rehearsal {
    docker rm -f $rDb 2>$null | Out-Null
    docker network rm $rNet 2>$null | Out-Null
}
function Get-Counts {
    $h = @{}
    $lines = docker exec $rDb psql -U $dbUser -d $dbName -At -c $countSql
    foreach ($l in $lines) {
        $p = ("" + $l).Split("|")
        if ($p.Length -eq 2) { $h[$p[0]] = [long]$p[1] }
    }
    return $h
}

docker network create $rNet | Out-Null
docker run -d --name $rDb --network $rNet -e "POSTGRES_USER=$dbUser" -e "POSTGRES_PASSWORD=rehearsal" -e "POSTGRES_DB=$dbName" $dbImage | Out-Null
if ($LASTEXITCODE -ne 0) { Remove-Rehearsal; Fail "could not start the rehearsal database." }
$ready = $false
for ($i = 0; $i -lt 60; $i += 2) {
    docker exec $rDb pg_isready -U $dbUser -d $dbName 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Seconds 2
}
Start-Sleep -Seconds 3
if (-not $ready) { Remove-Rehearsal; Fail "rehearsal database did not start." }
docker cp (Join-Path $backupDir $dumpName) "${rDb}:/tmp/copy.dump" | Out-Null
docker exec $rDb pg_restore -U $dbUser -d $dbName --no-owner --no-privileges /tmp/copy.dump 2>&1 | Select-Object -Last 5
$before = Get-Counts
if ($before.Count -lt 5) { Remove-Rehearsal; Fail "the copy has only $($before.Count) tables; the restore did not work." }
Ok "copy restored: $($before.Count) tables"

$rEnv = @("-e", "DB_HOST=$rDb", "-e", "DB_PORT=5432", "-e", "DB_USERNAME=$dbUser", "-e", "DB_PASSWORD=rehearsal", "-e", "DB_NAME=$dbName", "-e", "DB_SSL=false", "-e", "NODE_ENV=production")
Write-Host "    Pending database changes ([ ] = will run now):"
$show = @("run", "--rm", "--network", $rNet) + $rEnv + @("--entrypoint", "node", "cashvan-api:prod", "node_modules/typeorm/cli.js", "migration:show", "-d", "dist/database/data-source.js")
$pending = & docker @show 2>&1 | Where-Object { "$_" -match "\[ \]" }
if ($pending) { $pending | ForEach-Object { Write-Host "      $_" } } else { Write-Host "      (none)" }

$run = @("run", "--rm", "--network", $rNet) + $rEnv + @("--entrypoint", "npm", "cashvan-api:prod", "run", "migration:run:prod")
& docker @run
if ($LASTEXITCODE -ne 0) { Remove-Rehearsal; Fail "the migrations FAILED on the copy. The live system was not touched. Send the output above." }
$after = Get-Counts
$lost = @()
foreach ($k in $before.Keys) {
    if ($after.ContainsKey($k)) {
        if ($after[$k] -lt $before[$k]) { $lost += ("{0}: {1} -> {2}" -f $k, $before[$k], $after[$k]) }
    } else { $lost += ("{0}: table removed ({1} rows)" -f $k, $before[$k]) }
}
Remove-Rehearsal
if ($lost.Count -gt 0) {
    Write-Host ""
    Write-Host "    Tables that LOSE rows in the rehearsal:" -ForegroundColor Yellow
    $lost | ForEach-Object { Write-Host "      $_" -ForegroundColor Yellow }
    Fail "the update would delete data. The live system was not touched. Send this list before going on."
}
Ok "rehearsal passed: migrations ran on the copy, no table lost a row"

Write-Host ""
Write-Host "The live VanFlow will now be stopped for 1-2 minutes and updated." -ForegroundColor Yellow
# Throw away keys pressed or pasted while the steps above ran, so the question waits for a real answer.
try { $Host.UI.RawUI.FlushInputBuffer() } catch {}
$answer = Read-Host "Type YES to update the live system (anything else stops here)"
if ($answer -cne "YES") { Fail "stopped by you. Nothing live was changed. The backup is in backups\$dumpName" }

# ---------------------------------------------------------------- 3. retag
Say "3/7 Tagging the new images with the names compose uses"
# Keep the old images reachable by name first, for a rollback.
$oldApiId = ("" + (docker inspect -f '{{.Image}}' $ApiContainer)).Trim()
docker tag $oldApiId "vanflow-previous/api:$stamp" | Out-Null
if (-not $SkipDashboard) {
    $oldDashId = ("" + (docker inspect -f '{{.Image}}' $DashboardContainer)).Trim()
    docker tag $oldDashId "vanflow-previous/dashboard:$stamp" | Out-Null
}
Ok "old images kept as vanflow-previous/api:$stamp and vanflow-previous/dashboard:$stamp"
if ($apiImage -ne "cashvan-api:prod") {
    docker tag cashvan-api:prod $apiImage
    if ($LASTEXITCODE -ne 0) { Fail "docker tag cashvan-api:prod $apiImage failed." }
}
Ok "API -> $apiImage"
if (-not $SkipDashboard) {
    if ($dashImage -match "^sha256:") { Fail "the dashboard runs an untagged image; retag by hand." }
    if ($dashImage -ne "cashvan-dashboard:prod") {
        docker tag cashvan-dashboard:prod $dashImage
        if ($LASTEXITCODE -ne 0) { Fail "docker tag cashvan-dashboard:prod $dashImage failed." }
    }
    Ok "Dashboard -> $dashImage"
}

# ---------------------------------------------------------------- 4. stop API
# The API is stopped BEFORE the migrations run, so nothing else touches the
# schema meanwhile. (A compose file with command start:deploy would otherwise
# run the same migrations at the same moment from inside the new container.)
Say "4/7 Stopping the API (VanFlow is offline from here until step 6)"
docker stop $ApiContainer | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "could not stop $ApiContainer. Nothing was changed." }
Ok "API stopped"

# ---------------------------------------------------------------- 5. migrations
Say "5/7 Running database migrations on the live database"
$m = $api.Args + @("run", "--rm", "--no-deps", "--entrypoint", "npm", $api.Service, "run", "migration:run:prod")
& docker @m
if ($LASTEXITCODE -ne 0) {
    Write-Host "    Migrations failed. They run in one transaction, so the database is unchanged." -ForegroundColor Yellow
    Write-Host "    Putting the OLD version back..." -ForegroundColor Yellow
    docker tag "vanflow-previous/api:$stamp" $apiImage | Out-Null
    $back = $api.Args + @("up", "-d", "--no-deps", "--no-build", "--force-recreate", $api.Service)
    & docker @back
    Fail "migrations failed; the old VanFlow API is running again. Send the output above. Backup: backups\$dumpName"
}
Ok "migrations done"

# ---------------------------------------------------------------- 6. restart + check API
Say "6/7 Starting the API on the new version"
$a = $api.Args + @("up", "-d", "--no-deps", "--no-build", "--force-recreate", $api.Service)
& docker @a
if ($LASTEXITCODE -ne 0) { Fail "compose could not start the new API. Backup: backups\$dumpName" }
if (-not (Wait-Running $ApiContainer 60)) { Fail "the API container is not running. See: docker logs $ApiContainer" }
if (-not (Wait-Healthy 120)) { Fail "API is not healthy after restart. See: docker logs --tail 80 $ApiContainer" }
Ok "API healthy"
$ping = Api-Status "/api/v1/integration/store/ping"
if ($ping -eq "404") { Fail "the API still has no store-app routes -- the old image is running (step 3 did not take)." }
Ok "store-app link present (ping answers $ping without a key, as expected)"

# ---------------------------------------------------------------- 7. dashboard
if (-not $SkipDashboard) {
    Say "7/7 Recreating the dashboard"
    $d = $dash.Args + @("up", "-d", "--no-deps", "--no-build", "--force-recreate", $dash.Service)
    & docker @d
    if ($LASTEXITCODE -ne 0) { Fail "compose could not recreate the dashboard." }
    if (-not (Wait-Running $DashboardContainer 60)) { Fail "the dashboard is not running. See: docker logs $DashboardContainer" }
    Start-Sleep -Seconds 5
    $hit = docker exec $DashboardContainer sh -c 'grep -rl erp-inbox .next/server 2>/dev/null | head -1'
    if (-not ("" + $hit).Trim()) { Fail "the dashboard container still serves the OLD build (retag did not take)." }
    Ok "dashboard is on the new build"
}

Write-Host ""
Write-Host "VanFlow updated." -ForegroundColor Green
Write-Host "Backup kept at: $(Join-Path $backupDir $dumpName)"
Write-Host ""
Write-Host "Rollback, only if something is wrong:"
Write-Host "  docker tag vanflow-previous/api:$stamp $apiImage"
if (-not $SkipDashboard) { Write-Host "  docker tag vanflow-previous/dashboard:$stamp $dashImage" }
Write-Host "  docker cp `"$(Join-Path $backupDir $dumpName)`" ${DbContainer}:/tmp/restore.dump"
Write-Host "  docker exec $DbContainer pg_restore -U $dbUser -d $dbName --clean --if-exists /tmp/restore.dump"
Write-Host "  then: docker compose up -d --force-recreate (in $($api.Dir))"
