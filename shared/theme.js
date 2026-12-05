// shared/theme.js
// Synchronized Obsidian Dark / Studio Daylight Light theme controller shared across
// Popup, Batch Explorer, and Stream Downloader pages.

const THEME_KEY = 'openvdh_theme';

export function resolveTheme(pref) {
  if (pref === 'light' || pref === 'dark') return pref;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function applyThemeToDocument(theme) {
  const resolved = resolveTheme(theme);
  document.documentElement.setAttribute('data-theme', resolved);
  return resolved;
}

export async function initTheme(toggleBtn = null) {
  let saved = 'dark';
  try {
    if (chrome?.storage?.local) {
      const res = await chrome.storage.local.get(THEME_KEY);
      if (res?.[THEME_KEY] === 'light' || res?.[THEME_KEY] === 'dark') {
        saved = res[THEME_KEY];
      }
    } else if (typeof localStorage !== 'undefined') {
      const ls = localStorage.getItem(THEME_KEY);
      if (ls === 'light' || ls === 'dark') saved = ls;
    }
  } catch {
    // default dark
  }

  let current = applyThemeToDocument(saved);
  updateToggleButton(toggleBtn, current);

  if (toggleBtn) {
    toggleBtn.addEventListener('click', async () => {
      current = current === 'dark' ? 'light' : 'dark';
      applyThemeToDocument(current);
      updateToggleButton(toggleBtn, current);
      try {
        if (chrome?.storage?.local) {
          await chrome.storage.local.set({ [THEME_KEY]: current });
        } else if (typeof localStorage !== 'undefined') {
          localStorage.setItem(THEME_KEY, current);
        }
      } catch {
        // ignore
      }
    });
  }

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[THEME_KEY]?.newValue) {
        current = applyThemeToDocument(changes[THEME_KEY].newValue);
        updateToggleButton(toggleBtn, current);
      }
    });
  }

  return current;
}

function updateToggleButton(btn, theme) {
  if (!btn) return;
  const isDark = theme === 'dark';
  btn.title = isDark ? 'Alternar para tema claro' : 'Alternar para tema escuro';
  btn.setAttribute('aria-label', btn.title);
  btn.innerHTML = isDark
    ? '<svg class="ui-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
    : '<svg class="ui-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
}
