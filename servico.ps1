# MCP Local — liga, reinicia ou para o proxy (porta 3006) e o chat/monitor (porta 3007)
# SEM janelas de prompt abertas. Antes de ligar, fecha a versão antiga (processo e janela).
# Uso: servico.ps1 -Acao tudo|proxy|monitor|parar [-Abrir]
param(
  [ValidateSet('tudo', 'proxy', 'monitor', 'parar')] [string]$Acao = 'tudo',
  [switch]$Abrir
)
$ErrorActionPreference = 'SilentlyContinue'
$pasta = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $pasta
$logs = Join-Path $pasta 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Todos { Get-CimInstance Win32_Process }

# Sobe pela árvore enquanto o pai for cmd/node (a janela de prompt que hospeda o processo)
function Topo($p, $lista) {
  $atual = $p
  while ($true) {
    $pai = $lista | Where-Object { $_.ProcessId -eq $atual.ParentProcessId } | Select-Object -First 1
    if (-not $pai -or $pai.Name -notin @('cmd.exe', 'node.exe')) { return $atual }
    if ($pai.CommandLine -like '*Claude-NativeHost*') { return $atual }
    $atual = $pai
  }
}

function Parar([string[]]$padroes, [string[]]$janelas) {
  $lista = Todos
  $matar = @{}
  foreach ($p in $lista) {
    if ($p.Name -ne 'node.exe') { continue }
    foreach ($pad in $padroes) {
      if ($p.CommandLine -like $pad) {
        $matar[$p.ProcessId] = $true
        $t = Topo $p $lista
        $matar[$t.ProcessId] = $true
        # cadeia até o topo (cmd/npx intermediários)
        $atual = $p
        while ($atual.ProcessId -ne $t.ProcessId) {
          $atual = $lista | Where-Object { $_.ProcessId -eq $atual.ParentProcessId } | Select-Object -First 1
          if (-not $atual) { break }
          $matar[$atual.ProcessId] = $true
        }
      }
    }
  }
  # janelas antigas dos .bat (mesmo se o node já tiver morrido)
  foreach ($p in $lista) {
    if ($p.Name -ne 'cmd.exe') { continue }
    foreach ($j in $janelas) { if ($p.CommandLine -like $j) { $matar[$p.ProcessId] = $true } }
  }
  foreach ($id in $matar.Keys) { if ($id -ne $PID) { Stop-Process -Id $id -Force } }
  Start-Sleep -Milliseconds 800
}

function PararProxy { Parar @('*mcp-superassistant-proxy*') @('*iniciar-proxy.bat*') }
function PararMonitor { Parar @('*monitor.js*') @('*iniciar-monitor.bat*') }

function LigarProxy {
  PararProxy
  $cmd = '/c npx -y @srbhptl39/mcp-superassistant-proxy@latest --config ./config.json --port 3006 --outputTransport sse --healthEndpoint /health > "' + (Join-Path $logs 'proxy.log') + '" 2>&1'
  Start-Process -FilePath 'cmd.exe' -ArgumentList $cmd -WorkingDirectory $pasta -WindowStyle Hidden
}
function LigarMonitor {
  PararMonitor
  $cmd = '/c node monitor.js > "' + (Join-Path $logs 'monitor.log') + '" 2>&1'
  Start-Process -FilePath 'cmd.exe' -ArgumentList $cmd -WorkingDirectory $pasta -WindowStyle Hidden
}

switch ($Acao) {
  'tudo' {
    LigarProxy
    # espera o proxy responder (até ~40 s na 1ª vez, que baixa pacotes)
    for ($i = 0; $i -lt 40; $i++) {
      try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:3006/health | Out-Null; break } catch { Start-Sleep -Seconds 1 }
    }
    LigarMonitor
  }
  'proxy' { LigarProxy }
  'monitor' { LigarMonitor }
  'parar' { PararMonitor; PararProxy }
}

if ($Abrir -and $Acao -ne 'parar') {
  Start-Sleep -Seconds 2
  Start-Process 'http://localhost:3007'
}
