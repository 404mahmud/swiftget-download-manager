<p align="center">
  <img src="icons/icon128.png" width="96" alt="SwiftGet icon">
</p>

<h1 align="center">SwiftGet Download Manager</h1>

<p align="center">
  A free download manager for Google Chrome, in the style of IDM.<br>
  Faster downloads, pause and resume, a video grabber, a scheduler and live stream recording.
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> ·
  <a href="#your-first-download"><b>Your first download</b></a> ·
  <a href="#how-to"><b>How to…</b></a> ·
  <a href="#troubleshooting"><b>Troubleshooting</b></a> ·
  <a href="#for-developers"><b>For developers</b></a>
</p>

---

## Contents

- [What it does](#what-it-does)
- [Install](#install)
- [Your first download](#your-first-download)
- [How to…](#how-to)
  - [Download a video from a page](#download-a-video-from-a-page)
  - [Record a live stream](#record-a-live-stream)
  - [Download many links at once](#download-many-links-at-once)
  - [Schedule downloads](#schedule-downloads)
  - [Pause, resume and organise downloads](#pause-resume-and-organise-downloads)
  - [Choose where files are saved](#choose-where-files-are-saved)
  - [Let Chrome handle a download instead](#let-chrome-handle-a-download-instead)
- [Useful settings](#useful-settings)
- [Troubleshooting](#troubleshooting)
- [What it can't do](#what-it-cant-do)
- [Privacy and permissions](#privacy-and-permissions)
- [For developers](#for-developers)
- [Licence](#licence)

## What it does

| | |
|---|---|
| **Faster downloads** | Splits a file into parts and downloads them at the same time (8 by default, up to 32) |
| **Pause and resume** | Works even after you close Chrome, if the website supports it |
| **Video grabber** | Finds video and audio while they play, and lets you pick the quality, sound track and subtitles |
| **Live recording** | Records live streams to a normal video file |
| **Queue and scheduler** | Lines up downloads and runs them at the times you choose |
| **Speed limit** | Keeps downloads from using your whole connection |
| **Sorted files** | Puts files into folders such as Video, Music and Documents |

Everything runs inside Chrome. There is no separate program to install.

## Install

You need Google Chrome 116 or newer on a computer. SwiftGet isn't in the Chrome Web Store, so you add it by hand. It takes about a minute.

1. **Download it:** [**SwiftGet.zip**](https://github.com/404mahmud/swiftget-download-manager/releases/latest/download/SwiftGet.zip) (latest version). Older versions are on the [Releases page](https://github.com/404mahmud/swiftget-download-manager/releases).
2. **Unzip it** into a folder you will keep, for example `Documents\SwiftGet`. Chrome runs the extension from this folder, so don't move or delete it later.
3. **Open the extensions page.** Type `chrome://extensions` in Chrome's address bar and press Enter.
4. **Turn on Developer mode** with the switch at the top right.
5. **Click Load unpacked** and select the unzipped `SwiftGet` folder: the one with the file `manifest.json` in it.
6. **Pin it.** Click the puzzle-piece icon next to the address bar, then the pin next to SwiftGet.

<details>
<summary><b>How to update or remove it</b></summary>

- **Update:** download the latest [SwiftGet.zip](https://github.com/404mahmud/swiftget-download-manager/releases/latest/download/SwiftGet.zip) and copy its files over the ones in your SwiftGet folder. Then open `chrome://extensions` and click the reload arrow on SwiftGet's card.
- **Remove:** open `chrome://extensions` and click **Remove** on SwiftGet's card. Files you have already downloaded stay where they are.

</details>

## Your first download

1. Click a download link on any website, such as a ZIP, PDF or MP4 file.
2. The **Download file info** window opens. Change the file name or category if you want to.
3. Click **Start download**. A progress window shows the speed and the time left.
4. When it finishes, click **Open** or **Open folder**.

You can also click the SwiftGet icon, choose **Add URL** and paste a link.

To see all your downloads, press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>, or click the SwiftGet icon and then **Manager**.

## How to…

### Download a video from a page

1. Start playing the video.
2. Click the **Download video** button that appears over the player. You can also click the SwiftGet icon and look under **Media on this page**. The number on the icon shows how many items were found.
3. Choose the **Quality**, and the **Audio** and **Subtitles** if there are any.
4. Click **Start download**.

If the picture and sound are sent separately, SwiftGet joins them into one file. Subtitles are saved next to the video as a `.vtt` file.

Nothing found? See [Troubleshooting](#troubleshooting).

### Record a live stream

1. Play the live stream and open it in SwiftGet, the same way as a video.
2. Choose where to start (from now, or including the part that is still available) and when to stop.
3. Click **Start recording**.
4. Click **Stop and save** when you have what you need.

Good to know:

- The recording also saves itself when the stream ends, when your time limit is reached, or when the connection stays lost for about 10 minutes.
- If you pause, you usually lose what is broadcast in the meantime.
- If Chrome crashes, the recording is listed as paused. Right-click it in the manager and choose **Save recording** to keep what you have, or **Resume** to continue.

### Download many links at once

1. Right-click an empty part of the page and choose **Download all links with SwiftGet**.
2. Filter the list by text or file type, and tick the links you want.
3. Click **Download selected**. Tick **Add to queue only** first if you want to start them later.

### Schedule downloads

1. In the download window, click **Download later** instead of **Start download**. This adds the file to the queue.
2. Open the manager and click **Scheduler**.
3. Turn on **Start the queue at a set time**. Choose the start time, the days and, if you like, a stop time.
4. Click **Save**.

Chrome must be open and the computer awake at the start time. If Chrome was closed, the queue starts when you next open it, up to the stop time, or within 12 hours if you didn't set one. Unfinished downloads go back to the queue at the stop time and continue next time.

You can schedule a live recording too. It starts at the start time and is saved at the stop time.

### Pause, resume and organise downloads

Everything is in the manager (<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>):

| To do this | Use |
|---|---|
| Pause or continue a download | **Stop** and **Resume** |
| Pause everything | **Stop all** |
| Start everything that is paused or queued | **Start queue** |
| Clear finished downloads from the list | **Delete completed** |
| Find a download | The search box, or the categories on the left |
| Rename, redownload, copy the address or move to the queue | Right-click the download |

### Choose where files are saved

By default, files go to Chrome's Downloads folder, sorted into folders such as `Downloads/Video`. To use another folder, open **Options → Saving**, click **Choose folder…** and turn on **Save directly to a folder**.

| | Downloads folder (default) | Folder you choose |
|---|---|---|
| **Free space needed** | About twice the file size, for a short time | Only the file size |
| **Open and Open folder buttons** | Work | Don't work: open the file from your file manager |
| **In Chrome's own download list** | Yes | No |
| **After restarting Chrome** | Nothing to do | You may need to click **Grant access** in the manager |
| **If Chrome crashes** | You lose very little | You go back to the last save, which can be a minute or more ago |

### Let Chrome handle a download instead

- **Once:** hold <kbd>Alt</kbd> while you click the link.
- **For one website:** add it to **Never capture downloads from these sites** in Options.
- **For everything:** click the SwiftGet icon and turn off **Capture**.

## Useful settings

Click the SwiftGet icon, then **Options**. Click **Save** after making changes.

| Setting | What it changes | Default |
|---|---|---|
| **File types to capture** | Which downloads SwiftGet takes over | Common archives, documents, music, video and programs |
| **Show the "Download file info" dialog before starting** | Turn off to start downloads straight away | On |
| **Connections per download** | More can be faster, but some websites limit it | 8 |
| **Maximum simultaneous downloads** | The rest wait their turn | 4 |
| **Speed limit (KB/s)** | Shared by all downloads; 0 means no limit | 0 |
| **Ignore media files smaller than (KB)** | Lower it if short clips aren't detected | 300 |

## Troubleshooting

<details>
<summary><b>A video isn't detected</b></summary>

1. Reload the page and start the video. Many players only ask for the video once it plays.
2. Click the SwiftGet icon and look under **Media on this page**.
3. Still nothing? Click **Detection log** there. It lists what the page loaded and why each item was added or skipped:

| The log says | What to do |
|---|---|
| skipped: too small | Lower **Ignore media files smaller than (KB)** in Options |
| skipped: content check limit reached | Raise **Check up to this many unlabelled responses per page** in Options |
| skipped: HTTP 403 (or another number) | The website refused the request. Reload the page and try again |
| skipped: YouTube is not supported | YouTube isn't supported |

</details>

<details>
<summary><b>SwiftGet doesn't take over a download</b></summary>

- Check that **Capture** is on: click the SwiftGet icon.
- Check that the file's extension is listed under **Options → File types to capture**.
- Downloads in Incognito windows, and downloads that start by submitting a form, are always left to Chrome.

</details>

<details>
<summary><b>A download is slow, or was handed over to Chrome</b></summary>

- Some websites allow only one connection per file, so splitting it can't help.
- If a website refuses SwiftGet's request, Chrome's own downloader takes over. You can still pause and cancel it from SwiftGet, but it runs at Chrome's normal speed and is saved in Chrome's Downloads folder.

</details>

<details>
<summary><b>A download can't be resumed</b></summary>

The download window shows **Resumable** before you start. If the website doesn't support it, a paused download has to start again. Some links also expire: get a new one from the website.

</details>

<details>
<summary><b>The manager asks for folder access</b></summary>

This happens when you save directly to a folder. Chrome can forget the permission after a restart. Click **Grant access**.

</details>

<details>
<summary><b>The video file won't play, or shows the wrong length</b></summary>

Some streams are saved as `.ts` files, which not every player can open. Try [VLC](https://www.videolan.org/vlc/). Live recordings in this format can show a wrong length after a pause or an advert.

</details>

Something else? [Open an issue](https://github.com/404mahmud/swiftget-download-manager/issues) and say what you did, what happened, and your Chrome version. Leave out private links and passwords.

## What it can't do

- **YouTube** isn't supported.
- **Copy-protected (DRM) video**, as used by most paid streaming services, is refused with a message.
- **Incognito windows:** downloads there are never captured.
- **Live streams:** subtitles aren't saved, and the picture of some adverts may be missing.
- **Some rarer formats:** [see the technical limits](#technical-limits).

Please download only what you have the right to, and follow the rules of the websites you use.

## Privacy and permissions

SwiftGet has no account, no adverts and no tracking. Your download list and settings stay in your browser. It contacts only the websites you visit and download from, never a server of its own.

Chrome shows a broad warning, that it can read and change your data on all websites. This is needed because a download or video can be on any site. SwiftGet uses it to notice downloads, find video, and request files the way the page would.

## For developers

SwiftGet is plain JavaScript (Manifest V3), with no build step and no dependencies. Edit a file, then reload the extension in `chrome://extensions`.

<details>
<summary><b>Project layout</b></summary>

| Path | What it does |
|---|---|
| `manifest.json` | Extension definition and permissions |
| `background.js` | Service worker: capture, queue, scheduler, stored downloads, video detection, menus, Referer rules |
| `content.js` | Runs in web pages: the **Download video** button and the <kbd>Alt</kbd> key |
| `offscreen.js` | Download engine: parallel connections, HLS/DASH, live recording, decryption, speed limit |
| `writer.js` | Worker that writes the data to browser storage or to your chosen folder |
| `lib/hls.js`, `lib/dash.js`, `lib/live.js` | Read `.m3u8` and `.mpd` streams, and follow live ones |
| `lib/mp4.js`, `lib/ts.js` | Join video and audio without re-encoding (no ffmpeg) |
| `lib/subs.js`, `lib/schedule.js`, `lib/idb.js`, `lib/util.js` | Subtitles, schedule times, storage, shared helpers and default settings |
| `*.html`, `ui/` | The popup, manager, options, download, progress and link list windows |
| `tests/` | Automated tests |
| `tools/make_icons.py` | Draws the icons |
| `.github/` | Builds and publishes a release |

</details>

<details>
<summary><b>How a download works</b></summary>

1. `background.js` catches the download (`downloads.onDeterminingFilename`) and cancels Chrome's copy.
2. `offscreen.js` splits the file between connections. When one finishes, the largest remaining part is split in half, so every connection stays busy.
3. `writer.js` writes each piece at its place in the file.
4. The finished file is passed to `chrome.downloads` and the temporary copy is deleted. When saving directly to a folder, the file is already in place.

Streams are recognised by their content, so they are found even without an `.m3u8` or `.mpd` ending. Requests send the player frame's address as the Referer, which many video hosts require.

</details>

<details>
<summary><b>Running the tests</b></summary>

You need Node.js and Google Chrome on Windows. The tests use a temporary Chrome profile, not yours.

```
node tests/run-all.mjs
```

This runs every offline test against local servers. To test against real servers as well (downloads about 150 MB):

```
node tests/live-sites.mjs <this folder> <temp folder>
```

</details>

<details>
<summary><b>Publishing a new version</b></summary>

1. Change `version` in `manifest.json`, for example to `1.1.0`, and commit it.
2. Optionally, write the release notes in `.github/release-notes/v1.1.0.md`. Without that file, GitHub writes a list of changes.
3. Push a tag with the same number:

```
git tag v1.1.0
git push origin main v1.1.0
```

GitHub then builds `SwiftGet.zip` and publishes the release. It stops if the tag and `manifest.json` don't match.

</details>

### Technical limits

- **DRM:** Widevine, PlayReady, FairPlay and SAMPLE-AES streams are refused. Ordinary AES-128 HLS is supported.
- **WebM DASH:** separate video and audio tracks can't be joined. A single track still downloads.
- **On-demand DASH with several periods:** only the first period is downloaded.
- **Subtitles:** only WebVTT tracks are saved, not TTML/IMSC, `wvtt` inside MP4, or subtitles that are part of the picture.
- **Dolby sound:** AAC is chosen by default when both are offered, because more players support it.
- **Live adverts** encoded differently from the programme can't go in the same MP4, so their picture is left out.
- **Live `.ts` recordings** keep the stream's own clock, so length and seeking can be wrong after a pause or an advert.
- **Saving directly to a folder:** progress is saved about once a minute, and less often for large files. A crash in a long recording can lose many minutes.

## Licence

[MIT](LICENSE). You are free to use, change and share this project, as long as you keep the copyright notice.
