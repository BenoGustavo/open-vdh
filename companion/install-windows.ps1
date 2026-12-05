# companion/install-windows.ps1
# Registra o Companion App opcional do OpenVDH para Chrome e Edge (sem precisar de Admin).

param(
  [Parameter(Mandatory = $true, HelpMessage = "ID da extensão exibido em chrome://extensions (ex: abcdefghijklmnopqrstuvwxyzabcdef)")]
  [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  Write-Warning "O ExtensionId normalmente possui 32 letras minúsculas (a-p). Verifique em chrome://extensions."
}

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostCmd = Join-Path $dir 'companion-host.cmd'
$manifestPath = Join-Path $dir 'com.openvdh.companion.json'

$manifest = [ordered]@{
  name            = 'com.openvdh.companion'
  description     = 'OpenVDH Optional Companion Host (yt-dlp + ffmpeg)'
  path            = $hostCmd
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}

$manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8

$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.openvdh.companion',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.openvdh.companion',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.openvdh.companion'
)

foreach ($rp in $regPaths) {
  New-Item -Path $rp -Force | Out-Null
  Set-ItemProperty -Path $rp -Name '(Default)' -Value $manifestPath
}

Write-Host "OpenVDH Companion App instalado com sucesso!" -ForegroundColor Green
Write-Host "Manifesto: $manifestPath"
Write-Host "Dica: instale yt-dlp e ffmpeg via winget se ainda não tiver:"
Write-Host "  winget install yt-dlp.yt-dlp"
Write-Host "  winget install Gyan.FFmpeg"
