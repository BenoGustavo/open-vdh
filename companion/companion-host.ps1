# companion/companion-host.ps1
# Optional Native Messaging host for OpenVDH (Windows, zero external runtime needed).
# Bridges the Chrome/Edge extension to locally installed yt-dlp and ffmpeg.

$ErrorActionPreference = 'Stop'

$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-NativeMessage {
  $lenBuf = New-Object byte[] 4
  $read = 0
  while ($read -lt 4) {
    $n = $stdin.Read($lenBuf, $read, 4 - $read)
    if ($n -le 0) { return $null }
    $read += $n
  }
  $length = [BitConverter]::ToInt32($lenBuf, 0)
  if ($length -le 0 -or $length -gt 1048576) { return $null }

  $msgBuf = New-Object byte[] $length
  $read = 0
  while ($read -lt $length) {
    $n = $stdin.Read($msgBuf, $read, $length - $read)
    if ($n -le 0) { return $null }
    $read += $n
  }
  $json = [System.Text.Encoding]::UTF8.GetString($msgBuf)
  return ($json | ConvertFrom-Json)
}

function Write-NativeMessage($obj) {
  $json = ($obj | ConvertTo-Json -Compress -Depth 6)
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $lenBytes = [BitConverter]::GetBytes([Int32]$bytes.Length)
  $stdout.Write($lenBytes, 0, 4)
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Find-Binary($name) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

try {
  $msg = Read-NativeMessage
  if (-not $msg) { exit 0 }

  $ytdlpPath = Find-Binary 'yt-dlp'
  $ffmpegPath = Find-Binary 'ffmpeg'

  if ($msg.action -eq 'ping') {
    Write-NativeMessage @{
      ok      = $true
      version = '2.0.0'
      ytdlp   = [bool]$ytdlpPath
      ffmpeg  = [bool]$ffmpegPath
    }
    exit 0
  }

  if ($msg.action -eq 'download') {
    $url = [string]($msg.url)
    if ($url -notmatch '^https?://') {
      Write-NativeMessage @{ ok = $false; error = 'URL inválida (apenas http/https permitido).' }
      exit 0
    }

    if (-not $ytdlpPath) {
      Write-NativeMessage @{ ok = $false; error = 'yt-dlp não encontrado no PATH. Instale com: winget install yt-dlp.yt-dlp' }
      exit 0
    }

    $downloadsDir = Join-Path $env:USERPROFILE 'Downloads'
    if (-not (Test-Path $downloadsDir)) { New-Item -ItemType Directory -Force -Path $downloadsDir | Out-Null }

    $argsList = New-Object System.Collections.Generic.List[string]
    $argsList.Add('-P')
    $argsList.Add($downloadsDir)
    $argsList.Add('--merge-output-format')
    $argsList.Add('mp4')
    $argsList.Add('--no-playlist')

    if ($msg.referer -and ([string]$msg.referer) -match '^https?://') {
      $argsList.Add('--referer')
      $argsList.Add(([string]$msg.referer) -replace '[\r\n]', '')
    }

    if ($msg.origin -and ([string]$msg.origin) -match '^https?://') {
      $argsList.Add('--add-header')
      $argsList.Add("Origin:$(([string]$msg.origin) -replace '[\r\n]', '')")
    }

    $argsList.Add('--')
    $argsList.Add($url)

    $proc = Start-Process -FilePath $ytdlpPath -ArgumentList $argsList.ToArray() -WindowStyle Minimized -PassThru
    Write-NativeMessage @{
      ok        = $true
      pid       = $proc.Id
      outputDir = $downloadsDir
    }
    exit 0
  }

  Write-NativeMessage @{ ok = $false; error = "Ação desconhecida: $($msg.action)" }
} catch {
  Write-NativeMessage @{ ok = $false; error = $_.Exception.Message }
}
