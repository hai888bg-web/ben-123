param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$WorkerDir = $PSScriptRoot
Write-Host "HT-GROUP Worker - Windows / Kiri"
$archCode = @(Get-CimInstance Win32_Processor | Select-Object -ExpandProperty Architecture)[0]
if ($archCode -eq 12) {
    $arch = 'arm64'
    $expected = 'ea0429774511c8076e73836203a08db44ea03c6a850482b2e54298b4aa4b0451'
} elseif ($archCode -eq 9) {
    $arch = 'x86_64'
    $expected = '54a4908b9d8818cf6d5c6d9d4e4574513bf67e04463794c4587c68d6a83c5de7'
} else { throw 'Windows architecture not supported' }
if (-not [Environment]::Is64BitOperatingSystem) { throw 'Windows 64-bit required' }
$installer = Join-Path $PSScriptRoot "kiri\Kiri-0.3.0-$arch.msi"
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'Thieu bo cai Kiri. Hay giai nen lai ZIP.' }
$actual = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw 'Kiri SHA-256 khong khop. Khong cai dat.' }
Write-Host "KIRI_INSTALLER_OK $arch $actual"
function Test-KiriReady {
    $ErrorActionPreference = 'Continue'
    $kiriBin = Join-Path $env:LOCALAPPDATA 'Kiri\bin'
    $env:Path = "$kiriBin;$([Environment]::GetEnvironmentVariable('Path','User'));$env:Path"
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return $false }
    & docker --context kiri info *> $null
    if ($LASTEXITCODE -ne 0) { return $false }
    & docker --context kiri compose version *> $null
    return ($LASTEXITCODE -eq 0)
}
function Register-WorkerAutoStart {
    $autoDir = Join-Path $env:LOCALAPPDATA 'HTGroupWorker'
    New-Item -ItemType Directory -Force -Path $autoDir | Out-Null
    $autoScript = Join-Path $autoDir 'autostart.ps1'
    $escapedWorkerDir = $WorkerDir.Replace("'", "''")
    $scriptBody = @"
`$ErrorActionPreference = 'Continue'
`$WorkerDir = '$escapedWorkerDir'
`$LogFile = Join-Path `$env:LOCALAPPDATA 'HTGroupWorker\autostart.log'
function Write-AutoLog([string]`$msg) {
    Add-Content -LiteralPath `$LogFile -Value ("{0} {1}" -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), `$msg) -Encoding UTF8
}
function Test-KiriEngine {
    `$kiriBin = Join-Path `$env:LOCALAPPDATA 'Kiri\bin'
    `$env:Path = "`$kiriBin;`$([Environment]::GetEnvironmentVariable('Path','User'));`$env:Path"
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return `$false }
    & docker --context kiri info *> `$null
    if (`$LASTEXITCODE -ne 0) { return `$false }
    & docker --context kiri compose version *> `$null
    return (`$LASTEXITCODE -eq 0)
}
if (-not (Test-KiriEngine)) {
    `$candidates = @(
        (Join-Path `$env:LOCALAPPDATA 'Kiri\Kiri.exe'),
        (Join-Path `$env:LOCALAPPDATA 'Programs\Kiri\Kiri.exe'),
        (Join-Path `$env:ProgramFiles 'Kiri\Kiri.exe')
    )
    `$kiriExe = `$candidates | Where-Object { Test-Path -LiteralPath `$_ -PathType Leaf } | Select-Object -First 1
    if (`$kiriExe -and -not (Get-Process -Name 'Kiri' -ErrorAction SilentlyContinue)) {
        Start-Process -FilePath `$kiriExe -WindowStyle Minimized | Out-Null
    }
    for (`$i = 0; `$i -lt 40; `$i++) {
        if (Test-KiriEngine) { break }
        Start-Sleep -Seconds 3
    }
}
if (-not (Test-KiriEngine)) {
    Write-AutoLog 'AUTOSTART_KIRI_NOT_READY'
    exit 1
}
`$composeFile = Join-Path `$WorkerDir 'compose.yml'
if (Test-Path -LiteralPath `$composeFile -PathType Leaf) {
    Set-Location -LiteralPath `$WorkerDir
    & docker --context kiri compose -p htg-worker up -d worker *> `$null
    if (`$LASTEXITCODE -eq 0) {
        Write-AutoLog 'AUTOSTART_WORKER_UP_OK'
        exit 0
    }
}
`$cid = @(& docker --context kiri ps -aq --filter label=com.docker.compose.project=htg-worker --filter label=com.docker.compose.service=worker 2>`$null)[0]
if (`$cid) {
    & docker --context kiri start `$cid *> `$null
    if (`$LASTEXITCODE -eq 0) {
        Write-AutoLog 'AUTOSTART_WORKER_START_OK'
        exit 0
    }
}
Write-AutoLog 'AUTOSTART_WORKER_MISSING'
exit 1
"@
    Set-Content -LiteralPath $autoScript -Value $scriptBody -Encoding UTF8

    $taskName = 'HTGroupWorkerAutoStart'
    $psArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$autoScript`""
    $startupDir = [Environment]::GetFolderPath('Startup')
    $startupCmd = Join-Path $startupDir 'HTGroupWorkerAutoStart.cmd'
    try {
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $psArgs
        $currentUser = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Auto-start Kiri and HT-GROUP Worker at user logon' -Force | Out-Null
        if (Test-Path -LiteralPath $startupCmd) {
            Remove-Item -LiteralPath $startupCmd -Force -ErrorAction SilentlyContinue
        }
        Write-Host "AUTOSTART_OK ScheduledTask $taskName"
    } catch {
        New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
        $cmdContent = "@echo off`r`nstart `"`" /min powershell.exe $psArgs`r`n"
        Set-Content -LiteralPath $startupCmd -Value $cmdContent -Encoding ASCII
        Write-Host "AUTOSTART_OK StartupScript $startupCmd"
    }
}
if ($CheckOnly) {
    if (-not (Test-KiriReady)) { throw 'Kiri chua san sang' }
    & docker --context kiri compose -p htg-worker config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Compose config failed' }
    Write-Host 'KIRI_ENGINE_AND_COMPOSE_OK'
    exit 0
}
if (-not (Test-KiriReady)) {
    if (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Kiri'))) {
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -eq 'HashMismatch') { throw 'Chu ky Kiri bi loi' }
        Write-Host "Signature: $($signature.Status). SHA256 da doi chieu voi ban phat hanh chinh thuc."
        Write-Host 'Cai Kiri tu MSI; khong bo qua canh bao bao mat cua Windows.'
        Read-Host 'Nhan Enter de mo bo cai Kiri, Ctrl+C de huy'
        $process = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"{0}"' -f $installer)) -PassThru -Wait
        if ($process.ExitCode -eq 3010 -or $process.ExitCode -eq 1641) {
            Write-Host 'Khoi dong lai Windows, mo Kiri hoan tat setup, sau do chay lai file nay.'
            exit 0
        }
        if ($process.ExitCode -ne 0) { throw "Kiri install failed: $($process.ExitCode)" }
    }
    Write-Host 'Mo Kiri tu Start menu, chon Kiri Linux va hoan tat setup WSL2. Neu Windows can restart, chay lai file nay sau khi restart.'
    Read-Host 'Khi Kiri bao Ready, nhan Enter'
    if (-not (Test-KiriReady)) { throw 'Kiri chua san sang. Hay hoan tat setup va chay lai.' }
}
Read-Host "Chi cap nhat khi Worker khong dang xu ly video. Nhan Enter de tiep tuc"
& docker --context kiri compose -p htg-worker build --builder kiri-build worker
if ($LASTEXITCODE -ne 0) { throw "Build failed" }
& docker --context kiri compose -p htg-worker run --rm worker preflight
if ($LASTEXITCODE -ne 0) { throw "Runtime preflight failed" }
$pairArgs = @('--context', 'kiri', 'compose', '-p', 'htg-worker', 'run', '--rm')
if ($env:HTG_PAIR_CODE) { $pairArgs += @('-e', 'HTG_PAIR_CODE') }
if ($env:HTG_PAIR_EMAIL) { $pairArgs += @('-e', 'HTG_PAIR_EMAIL') }
if ($env:HTG_PAIR_PASSWORD) { $pairArgs += @('-e', 'HTG_PAIR_PASSWORD') }
if ($env:HTG_WORKER_SERVER) { $pairArgs += @('-e', 'HTG_WORKER_SERVER') }
$pairArgs += @('worker', 'pair', '--platform', 'win32', '--name', $env:COMPUTERNAME)
if ($env:HTG_PAIR_FORCE -eq '1') { $pairArgs += @('--force') }
& docker @pairArgs
if ($LASTEXITCODE -ne 0) { throw "Pair failed" }
& docker --context kiri compose -p htg-worker up -d worker
if ($LASTEXITCODE -ne 0) { throw "Start failed" }
Register-WorkerAutoStart
& docker --context kiri compose -p htg-worker ps
if ($LASTEXITCODE -ne 0) { throw "Status failed" }
Write-Host "Worker va AI Gateway cuc bo da duoc cau hinh tu khoi dong cung Windows."
Write-Host "Kiem tra trang thai Online tren cong nhan vien hoac Admin > Chi tiet nhan vien > HT-GROUP Worker."
Write-Host "Giong doc duoc xu ly qua API giong doc rieng ben ngoai (khong can cai Voicebox tren may nay)."
Read-Host "Nhan Enter de dong"
