// shared/settings.js
// Persistent extension preferences stored in chrome.storage.local.

const SETTINGS_KEY = 'openvdh_settings';

export const DEFAULT_SETTINGS = Object.freeze({
  autoRemuxMp4: true,
  autoMergeAudio: true,
  defaultThreads: 5,
  filenameTemplate: '{title} - {quality}',
  minGalleryImagePx: 200,
  companionEnabled: false,
  downloadDestination: 'local', // 'local' | 'gdrive' | 'both'
  gdriveClientId: '',
  gdriveFolderName: 'OpenVDH',
  gdriveFolderId: ''
});

export async function getSettings() {
  if (!chrome?.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const res = await chrome.storage.local.get(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS, ...(res[SETTINGS_KEY] || {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  if (chrome?.storage?.local) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  }
  return next;
}
