// Clicking the toolbar icon opens the app in a tab, or switches to it if it's already open.
const APP_URL = chrome.runtime.getURL('app.html');

async function findAppTab() {
  // tabs.query finds our own pages without the "tabs" permission, also tabs Chrome put to sleep.
  try {
    const tabs = await chrome.tabs.query({ url: APP_URL });
    if (tabs.length) return tabs.find((t) => t.active) || tabs[0];
  } catch {}
  // getContexts (Chrome 116+) finds pages that are awake.
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [APP_URL] });
    const ctx = contexts.find((c) => c.tabId >= 0);
    if (ctx) return chrome.tabs.get(ctx.tabId);
  }
  return null;
}

chrome.action.onClicked.addListener(async () => {
  try {
    const tab = await findAppTab();
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return;
    }
  } catch {
    // fall through and open a new tab
  }
  await chrome.tabs.create({ url: APP_URL });
});

// When the browser doesn't let the app use the Reddit login directly, the app talks to Reddit
// through a reddit.com tab in the background (see app.js). The app remembers that tab in session
// storage under "routeTab:<app tab id>". When the app's tab closes, that tab is closed too, but
// only if it still shows the page the app opened in it.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const key = 'routeTab:' + tabId;
    const info = (await chrome.storage.session.get(key))[key];
    if (!info) return;
    await chrome.storage.session.remove(key);
    const tab = await chrome.tabs.get(info.tabId).catch(() => null);
    if (tab && tab.url === info.url) await chrome.tabs.remove(tab.id);
  } catch {}
});

// Chrome gives a tab a new id when it puts it to sleep and wakes it up again: keep the link.
chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  try {
    const from = 'routeTab:' + removedTabId;
    const info = (await chrome.storage.session.get(from))[from];
    if (!info) return;
    await chrome.storage.session.set({ ['routeTab:' + addedTabId]: info });
    await chrome.storage.session.remove(from);
  } catch {}
});
