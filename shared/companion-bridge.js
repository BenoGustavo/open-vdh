// shared/companion-bridge.js
// Optional Native Messaging bridge to the open-source OpenVDH Companion App (yt-dlp + ffmpeg).

export const COMPANION_HOST_NAME = 'com.openvdh.companion';

function sendNative(payload) {
  return new Promise((resolve) => {
    if (!chrome?.runtime?.sendNativeMessage) {
      resolve({ ok: false, installed: false, error: 'Native Messaging indisponível.' });
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(COMPANION_HOST_NAME, payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            installed: false,
            error: chrome.runtime.lastError.message || 'Companion App não instalado.'
          });
          return;
        }
        resolve({ ok: true, installed: true, ...(response || {}) });
      });
    } catch (err) {
      resolve({ ok: false, installed: false, error: err?.message || 'Erro ao conectar ao Companion.' });
    }
  });
}

export async function pingCompanion() {
  return sendNative({ action: 'ping' });
}

export async function sendDownloadToCompanion({ url, referer = '', origin = '', filename = '', tool = 'yt-dlp' }) {
  return sendNative({
    action: 'download',
    url,
    referer,
    origin,
    filename,
    tool
  });
}
