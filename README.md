# Readnest

Readnest is a private ebook reader for your own PC. It keeps your EPUB, PDF and text books, your reading positions, bookmarks, highlights, notes and collections in a folder on your computer, and you read them in Chrome or Edge. There is no account, no cloud and no telemetry: after installation it needs no internet connection.

**[Try the demo](https://app.readnestdemo.dev)**: a read-only copy of Readnest with three sample books. You can open and read them, search and change reading themes; importing, editing, highlights, notes and bookmarks are turned off. The first visit can take up to a minute while the demo server wakes up.

![The Readnest library in a desktop browser: a sidebar with shelves and a collection, a Continue Reading row, and a grid of five books](docs/screenshots/library-desktop.png)

## What you can do

- Read **EPUB, PDF and plain-text (.txt)** books, with a table of contents, chapter navigation and a choice of text size, font, line spacing, page width and light, sepia or dark reading themes.
- Pick up where you left off: Readnest keeps your place in every book and shows how far you have read.
- Keep **bookmarks** in any book; in EPUB and TXT books, also **highlights** in three colours and **notes**, listed in a Notes panel you can search.
- **Search** inside a book, and search your library by title or author, with filters by format and reading status.
- Find books by shelf (Favorites, To Read, Reading, Finished) and group them into your own **collections**.
- **Back up** the whole library to one file and **restore** it later.
- **Export** one book's highlights and notes as Markdown (.md) or JSON.
- Read **offline**: after installation Readnest needs no internet connection.

![The Lantern Walk open in the reader, with a yellow highlight, a green highlight and the Notes panel showing a note](docs/screenshots/reader-highlights-and-notes.png)

## How it works

Readnest is a program that runs on your PC (the *runtime*) and a set of pages your browser shows. The runtime is a small local web server that listens only on this PC (`127.0.0.1`), so other computers cannot reach it, and it keeps everything in one data folder (see [Where your library is](#where-your-library-is)). The browser pages work only while the runtime is running. Your library lives in Readnest's data folder, not in the browser: clearing the browser's cache or cookies does not touch it.

The pages also adapt to a narrow browser window (here 390 pixels wide):

<p>
  <img src="docs/screenshots/library-mobile.png" alt="The library at phone width: a Menu button, Add books, and the Continue Reading row with two books" width="260">
  <img src="docs/screenshots/reader-mobile.png" alt="The reader at phone width, showing a yellow and a green highlight in chapter 1" width="260">
</p>

The screenshots show made-up test books from `web/tests/fixtures`, not real titles.

## What works, and where

- **Windows 10, 64-bit, with a current Chrome or Edge** is the only supported system. Readnest's automated checks also run on Linux (Chrome and Edge, headless) and on a Windows Server machine on GitHub, but Linux, macOS and other Windows versions are not supported or claimed.
- **Formats**: DRM-free reflowable EPUB 2 and 3 (up to 100 MiB), unencrypted PDF (up to 100 MiB) and UTF-8 text files (.txt, up to 32 MiB). Search, highlights and notes work in EPUB and TXT books; in a PDF you can search text and add bookmarks (PDF highlights and notes are not available yet), and a scanned PDF (pictures of pages) can be read and bookmarked but not searched.

## Before you install

You need, on the Windows PC:

1. **Node.js 24 LTS**, 64-bit, from [nodejs.org](https://nodejs.org/). Readnest needs Node 24.11 or a later 24.x release (not 25 or later). Check with `node --version` in a new Command Prompt.
2. **Git for Windows**, from [git-scm.com](https://git-scm.com/).
3. **Google Chrome or Microsoft Edge**, kept up to date.
4. Free disk space for your books, and about twice your library's size again while you restore a backup.

## Install

Open a Command Prompt (or PowerShell) in the folder where you want the program, then:

```
git clone https://github.com/Mohad009/ReadNest.git
cd ReadNest
git tag --list
git checkout <tag>
cd web
npm ci
npm run build
```

`git tag --list` shows the releases; check out the newest one in place of `<tag>`. Use a release tag, not the `main` branch: `main` holds work that is not released yet.

`npm ci` installs the exact package versions Readnest was tested with, and `npm run build` makes the production build. Both need an internet connection; nothing after them does.

## Start and stop

In the `web` folder of your copy:

```
npm start
```

Readnest prints two lines, its address (`http://127.0.0.1:47110/`) and a launch link, and opens your default browser with that link. The launch link signs this browser in; it works once and only within 10 minutes. The browser then stays signed in for up to 30 days. Readnest only listens on this PC (127.0.0.1): other computers cannot reach it.

To start without opening a browser, run `npm start -- --no-open` and open the printed launch link yourself.

To stop Readnest, press **Ctrl+C** in the window where it runs, or close that window. Anything Readnest has shown as *Saved to this PC* is already on disk.

### Getting back in: `npm run open`

If the browser is signed out (you cleared cookies, used another browser, or the 30 days passed), open a second Command Prompt in the `web` folder while Readnest is running and run:

```
npm run open
```

It gives the running Readnest a new one-use launch link and opens the browser with it. It does not restart anything. If Readnest is not running it says so; start it with `npm start`.

### Settings

Two environment variables change where Readnest keeps its data and which port it uses. Set them in the same window before `npm start` (and before `npm run open`, which must find the same data folder):

| Variable | Default | Meaning |
| --- | --- | --- |
| `READNEST_DATA_DIR` | `%LOCALAPPDATA%\Readnest` | The data folder. It must be a plain folder on a local drive, empty or already Readnest's. |
| `READNEST_PORT` | `47110` | The port on 127.0.0.1. `0` picks a free port. |

In Command Prompt: `set READNEST_DATA_DIR=D:\Readnest`. In PowerShell: `$env:READNEST_DATA_DIR = "D:\Readnest"`.

## Where your library is

Everything is in the data folder, by default `%LOCALAPPDATA%\Readnest` (for example `C:\Users\you\AppData\Local\Readnest`):

- `library.sqlite` (with `library.sqlite-wal` and `library.sqlite-shm` while Readnest runs): your library's database: books' details, positions, bookmarks, highlights, notes, collections and settings.
- `books\`: each book's original file, unchanged, and the pages Readnest prepared from it.
- `migration-copies\`: copies of the database made before an update changed it (see [Updating](#updating)).
- `staging\`, `work\` and `archives\`: Readnest's working folders for imports, backups and restores.
- `owner.lock` and `runtime.json`, while Readnest runs: how `npm run open` finds the running Readnest.

Windows account permissions protect this folder. Do not edit or move files in it while Readnest runs, and do not put it in a synced folder (OneDrive, Dropbox) or on a network drive.

## Back up and restore

A backup is one `.tar` file holding every book's original, its details, your positions, bookmarks, highlights, notes, collections and settings. It holds no password, session or sign-in.

**Make a backup**: in the library's sidebar, choose **Backup and restore**, then **Make a backup**. When it is ready, choose **Download backup**; your browser saves the file (named like `readnest-backup-2026-12-05-1430.tar`) where it saves downloads. Readnest keeps no copy once it is downloaded, and deletes a backup not downloaded within 24 hours. Readnest counts the backup as downloaded once it has sent the whole file, so if your browser did not save it (for example you cancelled choosing where to save it), make the backup again. **The backup is not encrypted**: anyone with the file can read your books and notes, so keep it somewhere safe, for example on a USB drive you keep at home.

**Restore a backup**: on the same page choose **Restore from a backup…** and pick the file. Readnest checks every file in it and prepares every book again, which takes about as long as importing the same books; your library is not changed meanwhile. It then shows what the backup holds beside your library now. **Replace library…** asks you to confirm: the whole library is replaced by the backup's, so books, notes, positions and settings added or changed since the backup are lost, and books deleted since then come back. A restore that fails its checks, or that stops part-way (Readnest stopped, the PC turned off), leaves your library as it was.

**Check a backup**: start a restore and choose **Cancel** at the confirmation. Getting that far means every file in the backup was read, checked against its recorded hash and prepared. Do this with a fresh backup before you update Readnest.

**Export one book's notes**: in a book's **Details**, **Export notes…** saves its highlights and notes as Markdown (.md) or JSON (.json), and **Download original** saves the book's original file. A note export is for reading or using elsewhere; it is not a backup and cannot be restored.

## Updating

Update by moving to a newer release tag, never by following `main`. Your data folder stays where it is.

1. Make a backup and download it (see above).
2. Stop Readnest (Ctrl+C).
3. In the `ReadNest` folder:

   ```
   git fetch --tags
   git tag --list
   git checkout <newer tag>
   cd web
   npm ci
   npm run build
   npm start
   ```

If the new release changes how the library is stored, Readnest first copies `library.sqlite` into `migration-copies\` (named `library-v<old version>-<date and time in UTC>.sqlite`), keeps the 3 newest copies, and then updates the database. If the update fails, Readnest does not start, changes nothing, and says what happened; follow the next section.

## Going back to an earlier release

Readnest's start-up messages point here when an update could not be applied, or when the library was made by a newer release than the one you started.

1. Stop Readnest (Ctrl+C).
2. Go back to the release you used before, in the `ReadNest` folder:

   ```
   git checkout <earlier tag>
   cd web
   npm ci
   npm run build
   ```

3. If the message said **"Readnest could not update your library's database … Nothing was changed"**, your library is as it was: run `npm start` and you are done.
4. If the message said **"This library was made by a newer version of Readnest"** (the newer release already updated it and you want to go back), put the copy made before that update back, with Readnest stopped. In a Command Prompt:

   ```
   cd /d "%LOCALAPPDATA%\Readnest"
   copy library.sqlite "%USERPROFILE%\Documents\library-before-going-back.sqlite"
   dir migration-copies
   del library.sqlite-wal library.sqlite-shm
   copy /y "migration-copies\<newest copy>.sqlite" library.sqlite
   ```

   The first `copy` keeps the newer library in your Documents folder in case you want it again. `dir` lists the copies: take the newest, which the message also names (the date and time in its name are UTC; if the PC clock was behind when a copy was made, the copy is named just after the one before it, so the newest name is always the copy made last). `del` may say a file is not found; that is fine. If you set `READNEST_DATA_DIR`, use that folder in place of `%LOCALAPPDATA%\Readnest`.
5. Run `npm start`. The library is as it was just before the update: notes, positions and settings changed with the newer release are not in it, and books added with it need adding again (or restore a backup made with the earlier release).

   Books you deleted with the newer release come back in the list, but their files went with the delete, so they do not open ("The stored copy of this book no longer matches what was imported") and **Download original** does not download them. Delete them again, or restore a backup made with the earlier release.

## Uninstall

1. Stop Readnest.
2. Delete the `ReadNest` folder you cloned. This removes the program only; your library stays.
3. To delete your library too, delete the data folder (`%LOCALAPPDATA%\Readnest`, or your `READNEST_DATA_DIR`). This deletes every book, note and position Readnest holds and cannot be undone.
4. Backups you downloaded are wherever you saved them; Readnest never deletes them. Delete them yourself if you no longer want them.
5. Node.js and Git are separate programs; uninstall them from Windows Settings if nothing else uses them.

## Troubleshooting

- **The page does not load**: Readnest is not running. Start it with `npm start` in the `web` folder; the browser pages need the runtime.
- **Signed out, or a launch link that was already used or has expired**: run `npm run open` while Readnest is running.
- **"Readnest could not start: There is no production build yet"**: run `npm run build` in the `web` folder, then `npm start`.
- **"Port 47110 is already in use"**: another program (or another Readnest) uses the port. Stop it, or set `READNEST_PORT` to another port.
- **A message about the data folder** (a link, a file where a folder should be, a folder that is not Readnest's): set `READNEST_DATA_DIR` to a plain folder on a local drive that is empty or already Readnest's.
- **A book is refused**: the message says why. Readnest refuses DRM-protected or password-protected books, fixed-layout EPUBs, damaged files and files over the size limits above.
- **An update did not start**: see [Going back to an earlier release](#going-back-to-an-earlier-release).

Report problems in the repository's GitHub issues.

## Known limitations

- Windows 10 64-bit with current Chrome or Edge is the only supported system; nothing else has been tested for release.
- The runtime must be running to use Readnest; there is no installer, tray icon or start-at-login.
- One library per data folder, one profile, no sync between computers.
- Backups are not encrypted, and a restore replaces the whole library (there is no merge).
- A restore prepares every book again: a library of hundreds of books can take many minutes.
- PDFs cannot be highlighted or annotated yet; scanned PDFs cannot be searched (no OCR); fixed-layout EPUB, DOCX, MOBI, FB2 and comic formats are not supported.
- The browser's own storage is not the library: clearing it is safe, but nothing is kept by the browser alone.
- A note export is not a backup and cannot be restored.
- Exported notes are written for CommonMark and GFM Markdown viewers; GitHub's own website still turns some text (links, `@mentions`, `:emoji:`, `$math$`) into links or formatting, so a notes file may not look exact there.

## Licence

See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
