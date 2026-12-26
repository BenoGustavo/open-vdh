// companion/setup.mjs
// Cross-platform installer & uninstaller for OpenVDH Native Messaging host.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule, detectBinaries } from './ytdlp.mjs';

export const HOST_NAME = 'com.openvdh.companion';

const EXTENSION_ID_RE = /^[a-p]{32}$/;

/**
 * Validates a Chromium Extension ID (32 lowercase letters in a-p).
 */
export function validateExtensionId(id) {
  const clean = String(id ?? '').trim();
  if (!EXTENSION_ID_RE.test(clean)) {
    throw new Error('Extension ID inválido. Esperado 32 letras minúsculas (a-p) de chrome://extensions.');
  }
  return clean;
}

/**
 * Returns Native Messaging registration targets for Chrome, Edge, Brave, and Chromium.
 */
export function getBrowserHostTargets(platform, homeDir, env = process.env) {
  if (platform === 'win32') {
    return [
      { browser: 'Chrome', type: 'registry', key: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}` },
      { browser: 'Edge', type: 'registry', key: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}` },
      { browser: 'Brave', type: 'registry', key: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}` },
      { browser: 'Chromium', type: 'registry', key: `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}` }
    ];
  }
  if (platform === 'darwin') {
    const base = path.posix.join(homeDir, 'Library', 'Application Support');
    return [
      { browser: 'Chrome', type: 'file', path: path.posix.join(base, 'Google', 'Chrome', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
      { browser: 'Edge', type: 'file', path: path.posix.join(base, 'Microsoft Edge', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
      { browser: 'Brave', type: 'file', path: path.posix.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
      { browser: 'Chromium', type: 'file', path: path.posix.join(base, 'Chromium', 'NativeMessagingHosts', `${HOST_NAME}.json`) }
    ];
  }
  const xdg = env.XDG_CONFIG_HOME || path.posix.join(homeDir, '.config');
  return [
    { browser: 'Chrome', type: 'file', path: path.posix.join(xdg, 'google-chrome', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
    { browser: 'Edge', type: 'file', path: path.posix.join(xdg, 'microsoft-edge', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
    { browser: 'Brave', type: 'file', path: path.posix.join(xdg, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', `${HOST_NAME}.json`) },
    { browser: 'Chromium', type: 'file', path: path.posix.join(xdg, 'chromium', 'NativeMessagingHosts', `${HOST_NAME}.json`) }
  ];
}

/**
 * Merges a new extension origin into an existing host manifest (or replaces when `replace: true`).
 */
export function mergeHostManifest(existing, extensionId, launcherPath, { replace = false } = {}) {
  const validId = validateExtensionId(extensionId);
  const origin = `chrome-extension://${validId}/`;
  const prior = !replace && existing && Array.isArray(existing.allowed_origins)
    ? existing.allowed_origins.filter((o) => typeof o === 'string' && o.trim())
    : [];
  const allowedOrigins = [...new Set([...prior, origin])];

  return {
    name: HOST_NAME,
    description: 'OpenVDH Optional Companion Host (yt-dlp + ffmpeg)',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: allowedOrigins
  };
}

function escapePosixSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Generates platform-specific Native Messaging launcher content.
 * Windows `.cmd` is UTF-8 without BOM; POSIX `.sh` uses LF and single-quote escaping.
 */
export function renderLauncherContent(platform, nodePath, hostPath) {
  if (platform === 'win32') {
    const escapedNode = String(nodePath).replace(/%/g, '%%');
    const content = [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'chcp 65001 >nul 2>&1',
      `"${escapedNode}" "%~dp0host.mjs" %*`
    ].join('\r\n') + '\r\n';
    return { filename: 'companion-host.cmd', content, mode: 0o644 };
  }

  const content = [
    '#!/bin/sh',
    `exec ${escapePosixSingleQuoted(nodePath)} ${escapePosixSingleQuoted(hostPath)} "$@"`
  ].join('\n') + '\n';
  return { filename: 'companion-host.sh', content, mode: 0o755 };
}

function printMissingBinaryHints(platform, bins) {
  if (bins.ytdlp.installed && bins.ffmpeg.installed) return;
  console.log('\nDicas para instalar dependências ausentes:');
  if (platform === 'win32') {
    if (!bins.ytdlp.installed) console.log('  winget install yt-dlp.yt-dlp');
    if (!bins.ffmpeg.installed) console.log('  winget install Gyan.FFmpeg');
  } else if (platform === 'darwin') {
    if (!bins.ytdlp.installed) console.log('  brew install yt-dlp');
    if (!bins.ffmpeg.installed) console.log('  brew install ffmpeg');
  } else {
    if (!bins.ytdlp.installed) console.log('  pipx install yt-dlp   (ou: sudo apt install yt-dlp)');
    if (!bins.ffmpeg.installed) console.log('  sudo apt install ffmpeg');
  }
}

function checkLinuxSandboxNotice(homeDir) {
  const indicators = [
    path.join(homeDir, 'snap', 'chromium'),
    path.join(homeDir, '.var', 'app', 'org.chromium.Chromium'),
    path.join(homeDir, '.var', 'app', 'com.google.Chrome')
  ];
  if (indicators.some((p) => fs.existsSync(p))) {
    console.log(
      '\nAviso Linux: foi detectado navegador Snap/Flatpak. Navegadores em sandbox ' +
      'podem bloquear Native Messaging local; prefira instalação nativa (.deb/.rpm) se a conexão falhar.'
    );
  }
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function install(extensionId, { replace = false } = {}) {
  const validId = validateExtensionId(extensionId);
  const companionDir = path.dirname(fileURLToPath(import.meta.url));
  const hostPath = path.join(companionDir, 'host.mjs');
  const manifestPath = path.join(companionDir, `${HOST_NAME}.json`);
  const platform = process.platform;
  const homeDir = os.homedir();

  const launcher = renderLauncherContent(platform, process.execPath, hostPath);
  const launcherPath = path.join(companionDir, launcher.filename);
  fs.writeFileSync(launcherPath, launcher.content, { encoding: 'utf8' });
  if (platform !== 'win32') {
    fs.chmodSync(launcherPath, launcher.mode);
  }

  const existing = replace ? null : readJsonIfExists(manifestPath);
  const manifest = mergeHostManifest(existing, validId, launcherPath, { replace });
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(manifestPath, manifestJson, { encoding: 'utf8' });

  const targets = getBrowserHostTargets(platform, homeDir, process.env);
  for (const target of targets) {
    if (target.type === 'registry') {
      execFileSync('reg.exe', ['add', target.key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], {
        windowsHide: true,
        stdio: 'pipe'
      });
    } else {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.writeFileSync(target.path, manifestJson, { encoding: 'utf8' });
    }
  }

  console.log(`OpenVDH Companion App instalado com sucesso (${HOST_NAME}).`);
  console.log(`Launcher: ${launcherPath}`);
  console.log(`Manifesto: ${manifestPath}`);
  console.log(`Origens permitidas: ${manifest.allowed_origins.join(', ')}`);

  if (platform === 'linux') {
    checkLinuxSandboxNotice(homeDir);
  }
  const bins = await detectBinaries({ refresh: true });
  console.log(`yt-dlp: ${bins.ytdlp.installed ? bins.ytdlp.version || 'OK' : 'NÃO ENCONTRADO'}`);
  console.log(`ffmpeg: ${bins.ffmpeg.installed ? bins.ffmpeg.version || 'OK' : 'NÃO ENCONTRADO'}`);
  printMissingBinaryHints(platform, bins);
}

function uninstall() {
  const companionDir = path.dirname(fileURLToPath(import.meta.url));
  const platform = process.platform;
  const homeDir = os.homedir();
  const targets = getBrowserHostTargets(platform, homeDir, process.env);

  for (const target of targets) {
    if (target.type === 'registry') {
      try {
        execFileSync('reg.exe', ['delete', target.key, '/f'], {
          windowsHide: true,
          stdio: 'ignore'
        });
      } catch {
        // Key did not exist
      }
    } else {
      fs.rmSync(target.path, { force: true });
    }
  }

  for (const fname of [`${HOST_NAME}.json`, 'companion-host.cmd', 'companion-host.sh']) {
    fs.rmSync(path.join(companionDir, fname), { force: true });
  }
  console.log(`OpenVDH Companion App removido (${HOST_NAME}).`);
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  try {
    if (cmd === 'install') {
      const replace = args.includes('--replace');
      const id = args.slice(1).find((a) => !a.startsWith('--'));
      if (!id) throw new Error('Uso: node companion/setup.mjs install <EXTENSION_ID> [--replace]');
      await install(id, { replace });
    } else if (cmd === 'uninstall') {
      uninstall();
    } else {
      console.error('Uso:');
      console.error('  node companion/setup.mjs install <EXTENSION_ID> [--replace]');
      console.error('  node companion/setup.mjs uninstall');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Erro: ${err?.message || err}`);
    process.exitCode = 1;
  }
}
