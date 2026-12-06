# Reddit History Manager

Back up, mass-edit and mass-delete your own Reddit posts and comments.

It comes in two versions:

| | **Chrome extension** (recommended) | **Self-hosted web app** (being phased out) |
|---|---|---|
| Needs Reddit API keys | No, it uses your normal reddit.com login | Yes, and Reddit no longer gives out new ones |
| Needs Node.js / a terminal | No | Yes |
| Keeps working after March 2027 | Yes | No: Reddit is closing the API it uses ([details](#self-hosted-web-app-being-phased-out)) |
| Folder | [`extension/`](extension) | repo root |

## Chrome extension

### Install

1. Download this repo: green **Code** button, then **Download ZIP**. Unzip it.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `extension` folder inside the unzipped repo.
5. Optional: pin it with the puzzle-piece icon in the toolbar.

It also works in Edge, Brave and other Chromium browsers. If a browser doesn't let the extension use your Reddit login (Brave Shields or strict tracking prevention can do that), the extension opens a reddit.com tab in the background and talks to Reddit through it. Leave that tab open while a job runs; it closes when you close the extension's tab.

To update, download the ZIP again, replace the old folder, and click the reload arrow on the extension's card in `chrome://extensions`.

### Use

1. Log in on [reddit.com](https://www.reddit.com) as usual.
2. Click the extension icon. The app opens in a tab.
3. **Scan**, filter, select, then **Back up** and/or **Edit / Delete**.

You can use other tabs while a job runs, but keep the app's tab open: closing it stops the job. A bar at the bottom of the window shows the progress, with a **Stop** button.

### More than 1000 posts or comments?

Reddit only lists your newest 1000 or so posts and 1000 or so comments, and deleting some doesn't make older ones appear. Two ways past that:

- **Deep scan** (on by default) also looks through other sort orders (top, controversial and so on), which usually finds many older items.
- **Your Reddit data export** lists everything. Ask for it at [reddit.com/settings/data-request](https://www.reddit.com/settings/data-request); Reddit emails you a link to a `.zip` file, which can take a few days. In step 1 of the app, open **"More than 1000 posts or comments? Add your Reddit data export"** and pick that file (no need to unzip it). Every item in it is looked up on Reddit again, so only what's still there and still yours is added. The extension remembers the export, so later scans include those items too, until you click **Forget it**.

### Backups

Backups are saved in `Downloads/reddit-backups/`. Pick a format:

- **Web page** (the default, easiest): one `.html` file. Double-click it to open it in any browser, even offline. It has a search box, filters, the images and videos built in, and every thread you saved.
- **ZIP archive**: the same web page as `index.html`, with the images and videos as separate files in `media/`, plus `backup.csv` and `backup.json`. Best for very large backups; the app switches to it by itself when a web page would get too big.
- **Spreadsheet** (`.csv`): text only. Opens in Excel, Numbers or Google Sheets.
- **Data** (`.json`): text only, with everything Reddit sends. For programmers.

You also choose what goes in:

- **Images & videos.** Your image posts, galleries, images in comments and Reddit videos, with their sound. Optionally also the images and videos in the posts and comments you replied to. Media hosted outside Reddit and Imgur is kept as a link only.
- **What each comment replied to.** The post and the parent comment, shown above each of your comments.
- **Whole threads.** Every comment on each post, nested like on Reddit, with your comments highlighted. Very large threads are saved up to a few thousand comments, and the backup says when a thread was cut short.
- **Save any thread by link.** Paste any Reddit post link (including the short `reddit.com/r/…/s/…` share links) to save that post and its comments, even if it isn't yours.

Before every edit or delete, a backup of the affected items is saved automatically, in the format and with the options you picked. If that backup can't be saved, nothing is changed.

### Good to know

- **Speed.** The app reads Reddit's rate-limit information and spreads its requests out, so Reddit doesn't have to tell it to slow down. There is always at least half a second between two changes. The default pause of 1 second is gentle; raise it if Reddit says you're going too fast.
- **Checked afterwards.** After editing or deleting, the app asks Reddit whether each change really went through (and looks again a few seconds later for any that didn't show yet). Anything that didn't stick goes back into the list, so you can try again.
- **What can't be edited.** Link and image posts (they have no text) and *archived* items (usually older than 6 months, depending on the subreddit) can only be deleted. *Edit, then delete* deletes these without the overwrite. If an edit fails for some other reason, such as a network problem, the item is *not* deleted, so you can run *Edit, then delete* on it again later.
- **"Blocked by network security".** Reddit blocks some VPNs, proxies, iCloud Private Relay and some work or school networks. The app says so when that happens: turn those off for reddit.com, or try another network.
- **Privacy.** The extension only talks to Reddit, and to Imgur and Giphy to download images. Nothing is sent anywhere else. It keeps nothing after you close its tab except your backup files, your backup choices, and the list of item ids from your data export if you added one.

---

## Self-hosted web app (being phased out)

> **Reddit is closing the API this version needs.** On September 30, 2026 Reddit announced that it stopped taking new requests for API access on October 31, 2026, will start removing access from January 12, 2027 for apps that haven't registered with it, and will end the remaining public API access in March 2027 ([TechCrunch](https://techcrunch.com/2026/09/30/reddit-is-killing-rss-feeds-ending-public-api-access-because-of-ai-bots/), [Decrypt](https://decrypt.co/379892/reddit-killing-rss-feeds-public-api-access-ai-scrapers), [PPC Land](https://ppc.land/reddit-to-halt-public-data-api-access-in-march-2027-as-14-000-apps-register/)).
>
> So this version only works if you already have Reddit API keys, and only until Reddit switches them off. **Use the Chrome extension instead**: it does everything this version does without API keys. When Reddit refuses the app's keys, the web app says so.

The web app runs on your own computer and logs into Reddit with API keys. It has the same scan, filters, backups (web page, ZIP, spreadsheet or data file, with images, videos, reply context and whole threads), edits and deletes as the extension, except for the data-export import. Jobs run on the server, so they keep going if you close the browser tab. Backups are saved in the `backups/` folder and listed in the app for download.

It has no dependencies. All you need is Node.js 18 or newer.

### 1. Reddit API credentials

You need the client ID and secret of a Reddit app you already have (on <https://www.reddit.com/prefs/apps>). Reddit no longer approves new ones.

- A **web app** type lets you use the "Log in with Reddit" button. Its **redirect uri** must be `http://localhost:8080/auth/callback`.
- A **script** type lets you log in with username and password (only for the account that owns the app).

### 2. Configure and run

```bash
git clone https://github.com/hivle/reddit-history-manager.git
```

```bash
cd reddit-history-manager
```

```bash
cp .env.example .env
```

Edit `.env` and fill in `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and your username in `REDDIT_USER_AGENT`. Then:

```bash
npm start
```

Open <http://localhost:8080>.

### 3. Use it

1. **Log in**, either with the button (OAuth) or with username, password and an optional 2FA code.
2. **Scan**, **filter** and select items. "Select all filtered" picks every match, not just the current page.
3. **Back up**, then **Edit**, **Edit, then delete**, or **Delete**. You must type a confirmation word first. Progress and a log appear at the bottom, and **Stop** cancels.

Notes:

- **Password login with 2FA:** the login lasts about an hour and a 2FA code can't be reused, so long jobs work better with the OAuth button, which renews itself.
- **Security:** the server only listens on `127.0.0.1` and only answers requests addressed to `localhost`. Tokens and passwords stay in the server's memory and are never written to disk. Backups in `backups/` contain your full content, so keep that folder private.
- **Testing:** `REDDIT_WWW_BASE` and `REDDIT_OAUTH_BASE` can point the app at a fake Reddit.

## Tests

The tests run both versions in a real Chromium against a fake Reddit served over HTTPS. They need [Playwright](https://playwright.dev) with Chromium, `python3` and `openssl`.

```bash
npm test
```

## Files

```
extension/       the Chrome extension (load this folder unpacked)
  app.html/js    the app page
  backup.js      builds backups (shared with the web app)
  export-reader.js reads Reddit's data export
server.js        the web app's server: Reddit login, scan/edit/delete jobs, backups
public/          the web app's page
.env.example     the web app's configuration template
tests/           end-to-end tests and the fake Reddit
backups/         the web app's backups (created automatically)
```
