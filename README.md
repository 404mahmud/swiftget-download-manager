# SwiftGet Download Manager (Chrome extension)

An IDM-style download manager that runs entirely inside Chrome (Manifest V3, no native helper app).

## Features

- **Automatic download capture.** When you click a download link whose file type is on the list (ZIP, EXE, MP4, PDF, ISO…), SwiftGet cancels Chrome's download and takes it over. Hold **Alt** while clicking to let Chrome download it normally.
- **"Download file info" dialog** before each download. It shows the URL, a category, the file name, the size, whether the download can be resumed, and how many connections to use. It has **Start download**, **Download later** and **Cancel** buttons.
- **Multi-connection, dynamically segmented downloads.** The file is split across up to 32 parallel connections. When a connection finishes its part, the largest remaining part is split in half and picked up by that connection, so every connection stays busy until the end.
- **Pause / resume.** This also works after closing Chrome, as long as the server supports range requests.
- **Progress window** for each download. It has a live segment map, a per-connection table, the transfer rate and the time left. A "Download complete" window follows, with Open and Open folder buttons.
- **Manager window** (Alt+Shift+D) with:
  - categories: Compressed, Documents, Music, Video, Programs, Unfinished, Finished and Queued
  - sortable columns, search, multi-select and a right-click menu
  - Start queue and Stop all
- **Queue.** You can set the maximum number of downloads that run at once. The rest wait their turn.
- **Live stream recording** (HLS, and DASH in MP4). The dialog shows **Start recording** when a stream is live.
  - Record from now, or include the part that is still available. Record until you stop it, or for a set time.
  - **Stop and save** ends the recording and gives you a normal file. It also saves itself when the stream ends, the time limit is reached, or the connection stays lost for about 10 minutes.
  - Pause works too, but what is broadcast meanwhile is usually lost; the recording continues right after it, sometimes with a still picture for a few seconds.
  - After a crash the recording is listed as paused. Click **Save recording** to keep what you have, or **Resume** to go on.
  - With the scheduler: choose **Download later** in the dialog. The recording starts at the start time, and is saved at the stop time.
  - A recording doesn't use up one of the simultaneous downloads, and keeps the computer awake.
- **Scheduler** (Options → Scheduler, or the button in the manager). It starts the queue at a set time on the days you pick, and can stop it again at another time.
  - The queue is everything added with **Download later**, or right-clicked and **Move to queue**.
  - At the stop time, unfinished scheduled downloads go back to the queue and continue next time. Downloads you started or paused yourself are left alone.
  - If Chrome was closed at the start time, the queue starts when you open it, up to the stop time (or within 12 hours if there is none). A scheduled download interrupted by a crash continues by itself.
  - Chrome must be open. SwiftGet can keep the computer awake while scheduled downloads run, but it cannot wake a sleeping computer.
- **Speed limiter** shared by all downloads, and automatic retries with back-off.
- **Video grabber.** It detects video and audio files, **HLS (`.m3u8`)** streams and **DASH (`.mpd`)** streams while they play. A **"Download video"** button appears over the player, and the toolbar badge shows how many items were found. For streams you pick the quality and the audio track.
  - Playlists are recognised by their content, so streams still show up when the server gives them a misleading type or a URL with no `.m3u8`/`.mpd` ending (for example `/api/stream?id=7`).
  - Video players embedded from another site are handled. Requests send the player frame's address as the Referer, which many video hosts require.
- **Audio + video joining, with no ffmpeg needed.** Streams that keep sound in a separate track are joined into one file as they download:
  - DASH and fMP4 HLS become a single `.mp4` with both tracks.
  - Older TS-based HLS gets its audio track (AAC, MP3, AC-3 or E-AC-3) added into the `.ts` file.
  - AES-128 encrypted HLS is decrypted.
- **Subtitles.** WebVTT subtitle tracks from HLS and DASH streams are saved as `.vtt` files next to the video, for example `Movie.en.vtt`. Segmented subtitles are joined into one file with their timing kept. The dialog lets you pick one track, all of them or none. By default it picks your browser's language.
- **Save directly to a folder** (Options → Saving). Pick a folder once and files are written straight into it, so a download only needs its own size in free space.
- **Falls back to Chrome when needed.** If a server refuses SwiftGet's request for a download it captured, Chrome's own downloader takes it over. You can still pause, resume and cancel it from SwiftGet. Examples are an expired one-time link or a login page sent instead of the file. Downloads that come from submitting a form (POST) are always left to Chrome, because repeating them could repeat the submission.
- **Right-click menu:** "Download with SwiftGet" on links and media, and "Download all links" on a page. "Download all links" opens a list of the page's links that you can filter and choose from.
- **Category folders.** Files are saved to `Downloads/Video`, `Downloads/Compressed`, and so on (optional).
- **Light and dark themes** that follow your system setting.

## Install (developer mode)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin SwiftGet to the toolbar. Then open **Options** to tune the file types, the number of connections, and the other settings.

## How it works

| Piece | File | Role |
|---|---|---|
| Service worker | `background.js` | Capture (`downloads.onDeterminingFilename`), queue/scheduler, persistence, video detection (`webRequest`), context menus, Referer rules (`declarativeNetRequest`) |
| Engine | `offscreen.js` | Runs in an offscreen document: ranged `fetch` connections, dynamic segmentation, the HLS/DASH segment pipeline, AES decryption, speed limiter |
| Writer | `writer.js` | Worker that writes each connection's bytes to the right offset, either in browser storage (OPFS) or straight into your chosen folder |
| Stream parsers | `lib/hls.js`, `lib/dash.js` | Read `.m3u8` playlists and `.mpd` manifests (SegmentTemplate/Timeline, SegmentList, SegmentBase with `sidx`) |
| Joiners | `lib/mp4.js`, `lib/ts.js` | Merge the video and audio tracks into one file without re-encoding |
| Saving | — | Default mode: the finished file is handed to `chrome.downloads`, then the temp copy is deleted. Direct mode: the file is already in place when the download finishes |

## Choosing a save mode

- **Default (Chrome's Downloads folder).** Files show up in Chrome's download list, and Open / Open folder work. While a file is being finished it needs about twice its size in free space.
- **Direct to a folder.** No second copy is made. The trade-offs:
  - Chrome may ask you to grant folder access again after a restart. The manager shows a **Grant access** button for this.
  - These files don't appear in Chrome's download list, so open them from your file manager.
  - Resuming a paused download briefly copies the partial file.
  - Progress is saved to disk about once a minute (less often for large files, because each save copies the file). If Chrome crashes mid-download, it continues from the last save.

## When a video isn't detected

Open the SwiftGet popup and click **Detection log**. It lists every media-like request on the current tab and what happened to it, for example:
- added
- too small (lower the minimum size in Options)
- content check limit reached (raise it in Options → Video grabber, or check larger responses)
- checked, but not a playlist
- HTTP error
- YouTube is not supported

The log is kept until you close the tab or the browser.

Start the video, then look again: many players only request the stream once playback begins.

## Tests

These need Node.js and Google Chrome on Windows. They use a temporary Chrome profile, not yours.

- `node tests/run-all.mjs` runs every offline test against local servers.
- `node tests/live-sites.mjs <this folder> <temp folder>` downloads about 150 MB from real servers: open-source files and public test streams.

## Limitations

- **Not supported:**
  - YouTube
  - DRM-protected streams (Widevine, PlayReady, FairPlay, SAMPLE-AES). These are detected and refused with a clear message.
- **WebM DASH:** video and audio tracks in WebM can't be joined. A single WebM track still downloads.
- **Multi-period DASH manifests:** only the first period is downloaded.
- **Dolby sound.** When a stream offers the same picture with AAC and Dolby sound, AAC is the default because more players support it. Dolby versions are labelled in the Quality menu.
- **Handed-over downloads** run in Chrome's own downloader. They get no multi-connection speed-up and are saved to Chrome's Downloads folder, even in direct-folder mode.
- **Live recording:**
  - Subtitles are not saved.
  - Adverts encoded differently from the programme can't be stored in the same MP4, so their picture is left out.
  - Recordings of TS streams keep the stream's own clock, so some players show a wrong length or seek badly after a pause or an advert.
  - With direct-to-folder saving, a crash can lose the part since the last save. In a long recording that can be many minutes.
- **Subtitles:** only WebVTT text tracks are saved. Subtitles packed inside MP4 segments (TTML/IMSC, `wvtt` in MP4) and burned-in subtitles are not.
- **Incognito downloads are never captured.**
