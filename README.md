# Reddit History Manager

Back up, mass-edit and mass-delete your own Reddit posts and comments.

It comes in two versions:

| | **Chrome extension** (recommended) | **Self-hosted web app** |
|---|---|---|
| Needs Reddit API keys | No, it uses your normal reddit.com login | Yes |
| Needs Node.js / a terminal | No | Yes |
| Folder | [`extension/`](extension) | repo root |

## Chrome extension

### Install

1. Download this repo: green **Code** button, then **Download ZIP**. Unzip it.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `extension` folder inside the unzipped repo.
5. Optional: pin it with the puzzle-piece icon in the toolbar.

It also works in Edge, Brave and other Chromium browsers.

### Use

1. Log in on [reddit.com](https://www.reddit.com) as usual.
2. Click the extension icon. The app opens in a tab.
3. **Scan**, filter, select, then **Back up** and/or **Edit / Delete**.

Keep the tab open while a job runs; closing it stops the job.

### Backups

Each backup is one `.zip` in `Downloads/reddit-backups/`. Unzip it and open **`index.html`** to read everything offline. You choose what goes in:

- **Images & videos.** The actual files go in `media/`: your image posts, galleries, images in comments, and the images and videos in posts you commented on. Reddit videos are saved without sound, because Reddit stores the audio separately. Media hosted outside Reddit and Imgur is kept as a link only.
- **What each comment replied to.** The post and the parent comment are shown above each of your comments.
- **Whole threads.** Every comment on each post goes in `threads/`, nested like on Reddit, with your comments highlighted. Very large threads are capped at about 2000 comments.
- **Save any thread by link.** Paste any Reddit post URL to archive that post and its comments, even if it isn't yours.

Every zip also has `backup.json` (all data) and `backup.csv` (for spreadsheets).

Before every edit or delete, a backup of the affected items is saved automatically with the options you picked. If that backup fails, nothing is changed.

The extension only talks to Reddit (and Imgur, to download images). Nothing is sent anywhere else, and nothing is stored after you close the tab except your backup files.

---

## Self-hosted web app

A self-hosted version that logs into Reddit with API keys and lets you:

- **Back up** all your posts and comments to JSON (every field Reddit returns) or CSV
- **Mass-edit**: overwrite the text with your own message (`{random}` puts in random characters)
- **Mass-delete**, or **edit then delete**. Overwriting first means archive sites that copy the latest version only see the placeholder.

Filters: type, age ("older than N days"), max score, only these subreddits, never-touch subreddits, and keyword. Before any edit or delete it always saves a backup of the affected items to `backups/`.

It has no dependencies. All you need is Node.js 18 or newer.

### 1. Get Reddit API credentials

1. Go to <https://www.reddit.com/prefs/apps> → **create another app…**
2. Pick a type:
   - **web app**: lets you use the "Log in with Reddit" button (recommended). Set the **redirect uri** to `http://localhost:8080/auth/callback`
   - **script**: lets you log in with username and password (only works for the account that owns the app)
3. Copy the client ID (the string under the app name) and the secret.

> **Heads-up:** Since Reddit's *Responsible Builder Policy* (Nov 2025), new API credentials may need Reddit's manual approval. If the create-app page sends you to a policy page, submit the access request it links to and describe this as a personal tool for managing your own content. Existing app credentials still work.

### 2. Configure and run

```bash
git clone https://github.com/hivle/reddit-history-manager.git
cd reddit-history-manager
cp .env.example .env
```

Edit `.env` and fill in `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and your username in `REDDIT_USER_AGENT`. Then:

```bash
npm start
```

Open <http://localhost:8080>.

### 3. Use it

1. **Log in**, either with the button (OAuth) or with username, password and an optional 2FA code.
2. **Scan.** Reddit only lists your newest ~1000 posts and ~1000 comments. *Deep scan* merges several sort orders (new, top, controversial, hot, and several time ranges) to find many older items beyond that limit. Content Reddit no longer lists at all can't be reached through the API. If you need everything, request your full data export at <https://www.reddit.com/settings/data-request>.
3. **Filter** and select items. "Select all filtered" picks every match, not just the current page.
4. **Back up** (download), then **Edit**, **Edit then delete**, or **Delete**. You must type a confirmation word first. Progress and a log appear at the bottom, and **Stop** cancels.

To be thorough, run *Edit then delete* and then scan again. Older items often show up once newer ones are gone.

## Notes and limits

- **Rate limit:** Reddit allows about 100 requests per minute. The app reads Reddit's rate-limit headers and waits when needed. The default pause of 1000 ms between items is gentle. Lower it to go faster.
- **Can't be edited:** link and image posts (they have no text body) and *archived* items (usually older than 6 months, depending on the subreddit). They can still be deleted. *Edit then delete* deletes them even when the edit fails.
- **Password login with 2FA:** the token lasts about an hour and a 2FA code can't be reused, so long jobs work better with the OAuth button, which refreshes automatically.
- **Security:** the server only listens on `127.0.0.1`. Tokens and passwords stay in server memory and are never written to disk. Backups in `backups/` contain your full content, so keep that folder private.
- **Testing:** `REDDIT_WWW_BASE` and `REDDIT_OAUTH_BASE` can point the app at a fake Reddit API.

## Files

```
extension/       the Chrome extension (load this folder unpacked)
server.js        HTTP server, Reddit OAuth, scan/edit/delete jobs, backups
public/          the web UI (index.html, app.js, style.css)
.env.example     configuration template
backups/         created automatically; safety backups before each edit/delete
```
