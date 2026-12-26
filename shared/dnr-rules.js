// shared/dnr-rules.js
// Manages temporary declarativeNetRequest session rules to attach Referer / Origin / Authorization
// headers and strip chrome-extension:// Origin leaks when fetching protected streams & media.

const TAB_RULE_ID_BASE = 20000;
const TAB_RULE_ID_MOD = 50000;
const DYNAMIC_RULE_ID_BASE = 100000;
const DYNAMIC_RULE_ID_MOD = 800000;
// Random starting offset avoids colliding with live session rules after MV3 SW restarts.
let nextDynamicCounter = Math.floor(Math.random() * 700000) + 1;
let dynamicCounterSeeded = false;

function sanitizeHeaderValue(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/[\r\n]/g, '').trim();
}

function isAscii(str) {
  return /^[\x20-\x7E]+$/.test(str);
}

export function extractHostname(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function collectUniqueDomains(urls) {
  const domains = new Set();
  for (const u of urls || []) {
    const h = extractHostname(u);
    if (h && isAscii(h)) domains.add(h);
  }
  return Array.from(domains);
}

/**
 * Generates a positive integer DNR rule ID from disjoint tab-seeded (20000..69999)
 * and dynamic (100001..900000) ranges so tab rules never collide with background rules.
 */
export function allocateRuleId(seed) {
  if (Number.isInteger(seed) && seed > 0) {
    return TAB_RULE_ID_BASE + (seed % TAB_RULE_ID_MOD);
  }
  nextDynamicCounter = (nextDynamicCounter % DYNAMIC_RULE_ID_MOD) + 1;
  return DYNAMIC_RULE_ID_BASE + nextDynamicCounter;
}

async function seedDynamicCounterFromSession() {
  if (dynamicCounterSeeded) return;
  dynamicCounterSeeded = true;
  if (typeof chrome?.declarativeNetRequest?.getSessionRules !== 'function') return;
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    let maxOffset = 0;
    for (const rule of existing || []) {
      if (rule.id > DYNAMIC_RULE_ID_BASE && rule.id <= DYNAMIC_RULE_ID_BASE + DYNAMIC_RULE_ID_MOD) {
        maxOffset = Math.max(maxOffset, rule.id - DYNAMIC_RULE_ID_BASE);
      }
    }
    if (maxOffset >= nextDynamicCounter) {
      nextDynamicCounter = maxOffset;
    }
  } catch {
    // Ignore query failures and rely on random starting offset
  }
}

/**
 * Builds an ASCII urlFilter prefix (origin + pathname) when targeting a single URL so
 * concurrent requests to different paths on the same domain don't overwrite each other's Referer.
 */
function buildSingleUrlFilter(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    const prefix = `${parsed.origin}${parsed.pathname}`;
    // DNR urlFilter matches ASCII substrings cleanly; fall back to requestDomains if huge/non-ASCII or contains regex-like chars
    if (prefix.length <= 220 && isAscii(prefix) && !/[|^*]/.test(prefix)) {
      return `|${prefix}`;
    }
  } catch {
    // fallback
  }
  return '';
}

/**
 * Builds header operations:
 * - Sets Referer when provided
 * - Sets Origin ONLY when explicitly captured; otherwise REMOVES Origin so Chrome never leaks
 *   `Origin: chrome-extension://<id>` (a primary cause of HTTP 403 on CDNs!).
 * - Sets Authorization when captured from authenticated player requests.
 */
function buildHeaderOps({
  referer = '',
  origin = '',
  authorization = '',
  removeOriginIfMissing = true,
  removeRefererIfMissing = false,
  mediaAccept = false
}) {
  const ops = [];
  const cleanReferer = sanitizeHeaderValue(referer);
  const cleanOrigin = sanitizeHeaderValue(origin);
  const cleanAuth = sanitizeHeaderValue(authorization);

  if (cleanReferer && isAscii(cleanReferer)) {
    ops.push({ header: 'Referer', operation: 'set', value: cleanReferer });
  } else if (removeRefererIfMissing) {
    ops.push({ header: 'Referer', operation: 'remove' });
  }
  if (cleanOrigin && isAscii(cleanOrigin)) {
    ops.push({ header: 'Origin', operation: 'set', value: cleanOrigin });
  } else if (removeOriginIfMissing) {
    ops.push({ header: 'Origin', operation: 'remove' });
  }
  if (cleanAuth && isAscii(cleanAuth)) {
    ops.push({ header: 'Authorization', operation: 'set', value: cleanAuth });
  }
  if (mediaAccept) {
    // Only use Chrome DNR-legal headers (NOTE: Sec-Fetch-* headers are forbidden in Chrome DNR
    // and would cause updateSessionRules to reject the entire rule including Referer!).
    ops.push({ header: 'Accept', operation: 'set', value: '*/*' });
  }
  return ops;
}

const ALL_MEDIA_RESOURCE_TYPES = [
  'xmlhttprequest',
  'other',
  'media',
  'main_frame',
  'sub_frame'
];

/**
 * Applies a session DNR rule scoped ONLY to requests initiated from a specific extension tab
 * (e.g., downloader.html).
 */
export async function applyTabHeaderRule(tabId, { referer = '', origin = '', authorization = '', urls = [] } = {}) {
  if (!chrome?.declarativeNetRequest?.updateSessionRules) return null;
  if (!Number.isInteger(tabId) || tabId < 0) return null;

  const requestHeaders = buildHeaderOps({ referer, origin, authorization, removeOriginIfMissing: true });
  if (requestHeaders.length === 0) return null;

  const ruleId = allocateRuleId(tabId);
  const condition = {
    tabIds: [tabId],
    resourceTypes: ALL_MEDIA_RESOURCE_TYPES
  };

  const domains = collectUniqueDomains(urls);
  if (domains.length > 0) {
    condition.requestDomains = domains;
  }

  const rule = {
    id: ruleId,
    priority: 2,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule]
    });
    return ruleId;
  } catch (err) {
    console.warn('[OpenVDH] Falha ao aplicar regra DNR na aba:', err);
    return null;
  }
}

/**
 * Applies a temporary session DNR rule for background/offscreen/download requests (tabIds: [-1])
 * scoped by requestDomains (reliable across redirects, long signed URLs, and special query chars).
 */
export async function applyBackgroundHeaderRule(
  urlsOrUrl,
  { referer = '', origin = '', authorization = '', mediaAccept = false, removeRefererIfMissing = false } = {}
) {
  if (!chrome?.declarativeNetRequest?.updateSessionRules) return null;

  const urlList = Array.isArray(urlsOrUrl) ? urlsOrUrl.filter(Boolean) : [urlsOrUrl].filter(Boolean);
  const domains = collectUniqueDomains(urlList);
  if (domains.length === 0) return null;

  const requestHeaders = buildHeaderOps({
    referer,
    origin,
    authorization,
    removeOriginIfMissing: true,
    removeRefererIfMissing,
    mediaAccept
  });
  if (requestHeaders.length === 0) return null;

  const uniqueUrls = Array.from(new Set(urlList));
  const singleFilter = uniqueUrls.length === 1 ? buildSingleUrlFilter(uniqueUrls[0]) : '';

  const condition = {
    tabIds: [-1],
    resourceTypes: ALL_MEDIA_RESOURCE_TYPES
  };
  if (singleFilter) {
    condition.urlFilter = singleFilter;
  } else {
    condition.requestDomains = domains;
  }

  await seedDynamicCounterFromSession();
  const ruleId = allocateRuleId();
  const rule = {
    id: ruleId,
    priority: singleFilter ? 3 : 2,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule]
    });
    return ruleId;
  } catch (err) {
    console.warn('[OpenVDH] Falha ao aplicar regra DNR em background:', err);
    return null;
  }
}

/**
 * Alias kept for compatibility with existing callers/tests.
 */
export async function applyDownloadUrlHeaderRule(url, opts = {}) {
  return applyBackgroundHeaderRule(url, opts);
}

/**
 * Removes a previously added session DNR rule.
 */
export async function removeHeaderRule(ruleId) {
  if (!ruleId || !chrome?.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId]
    });
  } catch {
    // Ignore cleanup errors
  }
}
