// Clicking the toolbar icon opens the app in a tab, or switches to it if it's already open.
const APP_URL = chrome.runtime.getURL('app.html');

async function findAppTab() {
  // getContexts finds our own pages without needing the "tabs" permission (Chrome 116+).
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
