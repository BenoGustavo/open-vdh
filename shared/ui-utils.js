// shared/ui-utils.js
// Shared lightweight UI helpers used across popup, batch, and downloader extension views.

export function sendMessage(payload) {
  return new Promise((resolve) => {
    if (!chrome?.runtime?.sendMessage) {
      resolve({ ok: false });
      return;
    }
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false });
    });
  });
}

export function createToast(toastEl, durationMs = 2800) {
  let timer = null;
  return (message) => {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.remove('hidden');
    clearTimeout(timer);
    timer = setTimeout(() => toastEl.classList.add('hidden'), durationMs);
  };
}

export async function copyText(text, label, showToast) {
  try {
    await navigator.clipboard.writeText(text);
    if (showToast) showToast(`${label} copiado!`);
    return true;
  } catch {
    if (showToast) showToast('Não foi possível copiar para a área de transferência.');
    return false;
  }
}

export function badgeClassFor(item) {
  if (item.source === 'companion') return 'badge-yt';
  if (item.type === 'hls') return 'badge-hls';
  if (item.type === 'dash') return 'badge-dash';
  if (item.category === 'audio') return 'badge-audio';
  if (item.category === 'subtitle') return 'badge-subtitle';
  if (item.category === 'image') return 'badge-image';
  return 'badge-video';
}
