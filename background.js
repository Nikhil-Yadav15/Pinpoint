/**
 * Pinpoint — Manifest V3 Background Service Worker
 * Relays toolbar extension icon clicks to the active ChatGPT tab to toggle the Pinpoint sidebar.
 */
const SUPPORTED_ORIGINS = ['https://chatgpt.com/', 'https://gemini.google.com/'];

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id || !tab.url || !SUPPORTED_ORIGINS.some((origin) => tab.url.startsWith(origin))) {
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'CGPT_BM_TOGGLE_SIDEBAR' });
  } catch {
    // Content script may still be initializing on a freshly opened tab
  }
});
