# companion/uninstall-windows.ps1
# Remove os registros do Companion App opcional do OpenVDH no Chrome, Edge e Brave.

$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.openvdh.companion',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.openvdh.companion',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.openvdh.companion'
)

foreach ($rp in $regPaths) {
  if (Test-Path $rp) {
    Remove-Item -Path $rp -Recurse -Force
    Write-Host "Removido: $rp"
  }
}

Write-Host "OpenVDH Companion App desinstalado." -ForegroundColor Yellow
