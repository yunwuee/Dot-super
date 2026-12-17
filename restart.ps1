param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$uiPort = if ($env:UI_PORT) { [int]$env:UI_PORT } else { 8790 }
$dotPort = if ($env:DOT_PORT) { [int]$env:DOT_PORT } else { 8802 }
$bridge = if ($env:DOT_SERVER_SCRIPT) { $env:DOT_SERVER_SCRIPT } else { Join-Path $PSScriptRoot 'dot_subagent_server.cjs' }
$bridge = (Resolve-Path -LiteralPath $bridge).Path
if ($uiPort -eq $dotPort -or $uiPort -lt 1 -or $uiPort -gt 65535 -or $dotPort -lt 1 -or $dotPort -gt 65535) {
  throw '请指定不同且有效的 UI_PORT、DOT_PORT。'
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
function Get-DotListener([int]$Port) {
  $rows = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  if (!$rows.Count) { return }
  if ($rows.Count -ne 1 -or $rows[0].LocalAddress -ne '127.0.0.1') { throw "端口 $Port 存在其他监听程序，未关闭。" }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($rows[0].OwningProcess)"
  if ($proc.Name -ne 'node.exe') { throw "端口 $Port 不属于 Dot-super，未关闭。" }
  return $proc
}
function Read-DotApi([int]$Port,[string]$Path) {
  Invoke-RestMethod -Uri "http://127.0.0.1:$Port/$Path" -TimeoutSec 5 -MaximumRedirection 0
}
function Stop-DotListener($Owner,[int]$Port) {
  if (!$Owner) { return }
  $live = Get-DotListener $Port
  if (!$live) { return }
  if ($live.ProcessId -ne $Owner.ProcessId -or $live.CreationDate -ne $Owner.CreationDate) { throw "端口 $Port 的进程已变化，停止重启。" }
  Write-Host "关闭 Dot-super 端口 $Port (PID $($live.ProcessId))"
  Stop-Process -Id $live.ProcessId -ErrorAction Stop
  for ($i=0; $i -lt 25; $i++) {
    if (!(Get-DotListener $Port)) { return }
    Start-Sleep -Milliseconds 200
  }
  throw "端口 $Port 未释放。"
}
$guard = New-Object System.Threading.Mutex($false,"Local\DotSuperStart-$uiPort")
if (!$guard.WaitOne(0)) { Write-Host '正在重启，请稍候。'; exit 0 }
$lease = Join-Path $PSScriptRoot 'logs\restart.lock'
$holding = $false
try {
  Write-Host '[1/3] 检查 Dot-super 文件和端口...'
  & $node -e "if(Number(process.versions.node.split('.')[0])<18) process.exit(1)"
  if ($LASTEXITCODE) { throw '请先安装 Node.js 18 或更高版本。' }
  foreach ($file in @('server.mjs','memory.mjs','catalog.mjs','updates.mjs','public/context.js','public/app.js','public/updates.js',$bridge)) {
    & $node --check $file
    if ($LASTEXITCODE) { throw "文件检查失败：$file" }
  }
  foreach ($file in @('package.json','public/index.html','public/styles.css','public/favicon.svg')) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "缺少 $file，旧服务保持不变。" }
  }
  & $node --input-type=module -e "import './updates.mjs';import './catalog.mjs';import './memory.mjs';import c from './public/context.js';if(typeof c.historyContext !== 'function')process.exit(1)"
  if ($LASTEXITCODE) { throw '模块加载失败，旧服务保持不变。' }
  $ui = Get-DotListener $uiPort
  if ($ui) {
    $health = Read-DotApi $uiPort 'api/health'
    if ($health.service -ne 'subagent-room') { throw "端口 $uiPort 属于其他服务，未关闭。" }
    if (!$env:DOT_PORT -and $health.dotPort -eq 8803) { $dotPort = 8803 }
  }
  $dot = Get-DotListener $dotPort
  if ($dot) {
    $bridgePattern = '(?i)(?:^|[\s"])' + [regex]::Escape($bridge) + '(?:$|[\s"])'
    # Allow a legacy bridge only if it belongs to this exact UI process.
    $legacy = Join-Path (Split-Path $PSScriptRoot) 'dot_subagent_server.cjs'
    $legacyPattern = '(?i)(?:^|[\s"])' + [regex]::Escape($legacy) + '(?:$|[\s"])'
    $exactUi = '(?i)(?:^|[\s"])' + [regex]::Escape((Join-Path $PSScriptRoot 'server.mjs')) + '(?:$|[\s"])'
    $oldChild = $ui -and $ui.CommandLine -match $exactUi -and $dot.ParentProcessId -eq $ui.ProcessId -and $dot.CommandLine -match $legacyPattern
    if (!$dot.CommandLine -or (!$oldChild -and $dot.CommandLine -notmatch $bridgePattern) -or (Read-DotApi $dotPort 'health').service -ne 'dot-subagent-server') { throw "端口 $dotPort 不是此项目的 Dot 后端，未关闭。" }
  }
  if ($ui) {
    $full = Join-Path $PSScriptRoot 'server.mjs'
    $uiPattern = '(?i)(?:^|[\s"])' + [regex]::Escape($full) + '(?:$|[\s"])'
    $known = ($ui.CommandLine -and $ui.CommandLine -match $uiPattern) -or ($dot -and $dot.ParentProcessId -eq $ui.ProcessId -and $ui.CommandLine -match 'server\.mjs"?\s*$')
    if (!$known -or (Read-DotApi $uiPort 'api/health').service -ne 'subagent-room') { throw "端口 $uiPort 无法确认为当前项目，未关闭。" }
    if ($health.jobs -or (!$health.revision -and (Read-DotApi $uiPort 'api/sessions').sessions.pending -contains $true)) { throw '当前对话仍在生成，未中断。请等回复完成后再启动。' }
  }
  if ($dot -and $ui -and $dot.ParentProcessId -ne $ui.ProcessId) {
    throw '该 Dot 后端由其他进程独立启动，未关闭。请确认端口配置。'
  }
  if ($CheckOnly) { Write-Host '检查通过，未更改进程。'; exit 0 }
  New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'logs') | Out-Null
  Write-Host '[2/3] 释放旧端口...'
  Set-Content -LiteralPath $lease -Value $PID -Encoding ascii
  $holding = $true
  if ($ui -and (Read-DotApi $uiPort 'api/health').jobs) { throw '刚收到新任务，已取消重启。' }
  Stop-DotListener $ui $uiPort
  Stop-DotListener $dot $dotPort
  Remove-Item -LiteralPath $lease -ErrorAction Stop
  $holding = $false
  Write-Host '[3/3] 启动新版 Dot-super...'
  $process = Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $PSScriptRoot 'server.mjs') + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput "$PSScriptRoot\logs\ui.log" -RedirectStandardError "$PSScriptRoot\logs\ui-error.log" -PassThru
  for ($i=0; $i -lt 55; $i++) {
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) { throw '启动失败，请查看 logs\ui-error.log。' }
    try {
      $status = Read-DotApi $uiPort 'api/health'
      if ($status.service -eq 'subagent-room' -and $status.reason) {
        Write-Host "本地模式 http://127.0.0.1:$uiPort  $($status.reason)"
        exit 0
      }
      if ($status.ready -and $status.nestedMain) {
        Write-Host "Dot-super 已就绪，嵌套模式不保证复用原代理。http://127.0.0.1:$uiPort"
        exit 0
      }
      if ($status.ready -and $status.handoff -and (Read-DotApi $uiPort 'api/config').handoffVersion) {
        Write-Host "Dot-super 已就绪，长期记忆已启用。http://127.0.0.1:$uiPort"
        exit 0
      }
    } catch { continue }
  }
  throw '服务未就绪，请查看 logs\ui-error.log 和 logs\dot-subagent.log。'
} finally {
  if ($holding) { Remove-Item -LiteralPath $lease -ErrorAction SilentlyContinue }
  $guard.ReleaseMutex()
  $guard.Dispose()
}
