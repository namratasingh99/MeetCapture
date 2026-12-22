import { MEET_ACTIVE_CODE_REGEX, MEET_URL_REGEX } from './constants.js';

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'devtools://',
  'edge://',
  'about:',
  'view-source:',
  'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com',
];

/**
 * Determine if a URL belongs to Google Meet.
 */
export function isGoogleMeetUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return MEET_URL_REGEX.test(url);
}

/**
 * Determine if a URL looks like an active Google Meet call room (xxx-xxxx-xxx).
 */
export function isActiveGoogleMeetCall(url) {
  if (!url || typeof url !== 'string') return false;
  return MEET_ACTIVE_CODE_REGEX.test(url);
}

/**
 * Check if a tab URL can be captured by Chrome Tab Capture API.
 */
export function isTabCapturable(url) {
  if (!url || typeof url !== 'string') return false;
  return !RESTRICTED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

/**
 * Query open Chrome tabs and return normalized metadata sorted with Meet & active tabs first.
 */
export async function listAvailableTabs() {
  const tabs = await chrome.tabs.query({});
  const mapped = tabs
    .filter((t) => typeof t.id === 'number' && t.id >= 0)
    .map((t) => ({
      id: t.id,
      windowId: t.windowId,
      title: t.title || t.url || 'Untitled Tab',
      url: t.url || '',
      active: Boolean(t.active),
      audible: Boolean(t.audible),
      favIconUrl: t.favIconUrl || '',
      isGoogleMeet: isGoogleMeetUrl(t.url),
      isActiveMeetCall: isActiveGoogleMeetCall(t.url),
      capturable: isTabCapturable(t.url),
    }));

  // Sort: Google Meet tabs first, then currently active tab, then audible tabs
  mapped.sort((a, b) => {
    if (a.isActiveMeetCall !== b.isActiveMeetCall) return a.isActiveMeetCall ? -1 : 1;
    if (a.isGoogleMeet !== b.isGoogleMeet) return a.isGoogleMeet ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.audible !== b.audible) return a.audible ? -1 : 1;
    return 0;
  });

  return mapped;
}
