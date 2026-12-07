# M-0002 trial steps

The trial steps of M-0002's acceptance package (the acceptance pull request's description links here). Walk them once in Chrome and once in Edge, before you merge that pull request.

Do these yourself, in `D:\ReadNest`, once in Chrome and once in Edge. Allow about 60 minutes. Where a step says "say so", tell me which step number and what you saw; a screenshot helps. Words in quotation marks are the exact words on the screen.

Parts of AC-002-9 used below: **S1** start signed in; **S2** import an English EPUB, an Arabic EPUB and a PDF; **S3** cancel one import and retry another; **S4** contents; **S5** appearance (sepia, larger text); **S6** PDF zoom and page entry; **S7** Arabic reads right to left; **S8** "Saved to this PC"; **S9** stop and start, each book reopens at the same passage; **S10** keyboard; **S11** 360 px and 200% zoom; **S12** a scanned PDF page is not white. **M** is the milestone's measure: import an EPUB, an Arabic EPUB and a PDF, read each with contents and appearance or zoom, close everything, start again, and each book opens where you stopped.

### A. Get ready (once)
1. Open Windows PowerShell. Type `node -v` and press Enter. It should print `v24.` and a number of 11 or more, for example `v24.22.1`. If it does not, say so; nothing else will work.
2. Type `cd D:\ReadNest`, Enter, then `git status` and `git log -1 --format=%H`. It must say the working tree is clean and print `837cd41270100641ba0fb64de5f18ce68ec1263f` while this pull request is open (a later hash once it is merged: records only).
3. Type `cd web`, then `npm ci`, Enter, and then `npm run build`, Enter. The build ends with a table of routes that includes `/r/[grant]`. Say so if it fails. (This is the production build the trial uses; it is never `next dev`.)
4. Make the extra trial files. Two things cannot be committed as sample books: a book slow enough to Cancel by hand, and a scanned PDF whose page image is fax-coded. Paste this into the same PowerShell window and press Enter. It writes a small script and runs it; it creates `readnest-trial` on your Desktop with four files (`slow-lantern-1.epub`, `slow-lantern-2.epub`, `slow-lantern-3.epub`, each about 92 MB, and `scanned-ccitt-g4.pdf`) and writes nothing inside `D:\ReadNest`.

```
$script = @'
// Writes the extra files for the M-0002 trial (three slow EPUBs for Cancel and Retry, one scanned PDF) into the folder named as the first argument.
// It only reads the repository corpus generator; it writes nothing inside the repository.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const out = path.resolve(process.argv[2] ?? '.');
mkdirSync(out, { recursive: true });
const corpus = await import(pathToFileURL('D:/ReadNest/web/tests/fixtures/corpus.mjs').href);

// Slow EPUBs: 9,000 chapters each (about 92 MB, under the 100 MiB limit), the book AC-002-4 uses. Each seed is a different book.
for (const seed of [11, 12, 13]) writeFileSync(path.join(out, `slow-lantern-${seed - 10}.epub`), corpus.heavyEpub(9000, seed));

// A scanned PDF with a CCITT Group 4 page image: one page, no text, a black bar down the middle of a white page.
const SIZE = 16;
const bits = '001' + '1011' + '000101' + '1' + '111'.repeat(SIZE - 1); // every row: 4 white, 8 black, 4 white
const image = new Uint8Array(Math.ceil(bits.length / 8));
for (let i = 0; i < bits.length; i += 1) if (bits[i] === '1') image[i >> 3] |= 0x80 >> (i & 7);
const content = 'q 468 0 0 648 72 72 cm /Im0 Do Q';
const dict = `<< /Type /XObject /Subtype /Image /Width ${SIZE} /Height ${SIZE} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${SIZE} /Rows ${SIZE} >> /Length ${image.length} >>`;
const enc = new TextEncoder();
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
  `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  image,
];
const parts = [enc.encode('%PDF-1.7\n')];
let length = parts[0].length;
const offsets = [];
objects.forEach((object, index) => {
  offsets.push(length);
  const chunks = typeof object === 'string' ? [enc.encode(`${index + 1} 0 obj\n${object}\nendobj\n`)] : [enc.encode(`${index + 1} 0 obj\n${dict}\nstream\n`), object, enc.encode('\nendstream\nendobj\n')];
  for (const chunk of chunks) { parts.push(chunk); length += chunk.length; }
});
const xref = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
parts.push(enc.encode(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
writeFileSync(path.join(out, 'scanned-ccitt-g4.pdf'), Buffer.concat(parts));
console.log('wrote slow-lantern-1.epub, slow-lantern-2.epub, slow-lantern-3.epub and scanned-ccitt-g4.pdf to ' + out);
'@
[IO.File]::WriteAllText("$env:USERPROFILE/Desktop/make-trial-files.mjs", $script, (New-Object Text.UTF8Encoding $false))
node "$env:USERPROFILE/Desktop/make-trial-files.mjs" "$env:USERPROFILE/Desktop/readnest-trial"
```
   Check that the four files are in `Desktop\readnest-trial`.
5. Choose the trial data folder, so your own library is not used. In this PowerShell window (it must be in `D:\ReadNest\web`) type:
```
$env:READNEST_DATA_DIR = "$env:USERPROFILE\Desktop\readnest-trial-data"
```
   and press Enter. It prints nothing. **Every PowerShell window you open for the trial needs this line again** (the runtime window and the second window used for `npm run open`). The folder does not exist yet; Readnest makes it. To start over from nothing at any time, stop Readnest and delete that folder.

The sample books used below are in `D:\ReadNest\web\tests\fixtures\`:
- English EPUB: `epub\the-lantern-walk.epub` ("The Lantern Walk", three chapters)
- Arabic EPUB: `epub\arabic-lantern.epub` (title "رحلة المصباح", two chapters)
- PDF: `pdf\the-river-notebook.pdf` ("The River Notebook", three pages, with contents)
- PDF with no text: `pdf\pictures-of-the-weir.pdf`
- refused book: `epub\rejected\drm-protected.epub`

### B. Chrome: start, import (S1, S2)
Make Chrome your default browser for this pass (Windows Settings, Apps, Default apps), because `npm start` opens the default browser. Close all Chrome windows first so you can see it open.

6. In the PowerShell window (in `D:\ReadNest\web`, with step 5 done) type `npm start` and press Enter. Leave this window open and visible; it is the runtime. It prints `Readnest is running at http://127.0.0.1:47110/` and `Launch link (works once): ...`. Chrome opens on the library by itself, with no sign-in page. The page heading is "Library", it says "Saved on this PC. No account, no ads, no fuss.", and under it "Import limits: EPUB and PDF books up to 100 MiB each, UTF-8 text (.txt) files up to 32 MiB." The list says "Your library is empty" with a second `Add books` button in the middle (the other is at the top right). If the runtime says another Readnest or program uses the port, say so. (S1.)
7. Click the `Add books` button at the top right. In the Windows file dialog, click the File name box, type `D:\ReadNest\web\tests\fixtures\epub\the-lantern-walk.epub` and press Enter. Under "Imports" a row for `the-lantern-walk.epub` passes through "Adding to your library…", "Checking the file…" and "Preparing to read…" (these can be too quick to see) and ends with a green "Added". A card "The Lantern Walk", author "Readnest fixture authors", with a green cover, appears under "All books", marked `EPUB · Not started`. (S2: English EPUB.)
8. Click `Add books` again and add `D:\ReadNest\web\tests\fixtures\epub\arabic-lantern.epub` the same way (type the full path). Its row ends "Added". A card with the Arabic title "رحلة المصباح" and a brown cover appears, marked `EPUB · Not started`. (S2: Arabic EPUB.)
9. Add `D:\ReadNest\web\tests\fixtures\pdf\the-river-notebook.pdf` the same way. It ends "Added". A card "The River Notebook", author "Readnest fixture authors", marked `PDF · Not started`, with a generated cover (a PDF has no picture cover in this milestone). (S2: PDF.)
10. Add `D:\ReadNest\web\tests\fixtures\pdf\pictures-of-the-weir.pdf` and then `D:\ReadNest\web\tests\fixtures\epub\rejected\drm-protected.epub`. The PDF ends "Added" as "Pictures of the Weir". The refused book's row says "Could not be added." followed by "This book is protected with DRM or encryption. Readnest reads DRM-free books only." and has no button; no card appears. (S2; AC-002-3.) Click `Clear finished` to remove the rows.
11. Add `D:\ReadNest\web\tests\fixtures\epub\the-lantern-walk.epub` a second time. Its row says "Already in your library" with an `Open book` button, and no second card appears. (S2: no duplicates.)

### C. Chrome: cancel one import and retry another (S3)
The slow books are 92 MB each (shown in the app as 87.9 MiB) and took about 25 to 33 seconds to prepare on the PC where this package was prepared; a Retry takes about as long again, sometimes longer (yours may be faster or slower). Stay on this tab for the whole of part C: do not reload or close it, because Retry is offered only on the page that started the import.

12. Click `Add books` and open `slow-lantern-1.epub`: in the File name box type `%USERPROFILE%\Desktop\readnest-trial\slow-lantern-1.epub` and press Enter. Its row shows the file size (for example "87.9 MiB"), goes to "Adding to your library…", "Checking the file…" and then "Preparing to read…", and shows a `Cancel` button. While it says "Preparing to read…" click `Cancel`. The button changes to "Canceling…" and the row ends "Canceled. Nothing was added to your library." with an `Import again` button. No "The Long Lantern Walk 11" card appears under "All books", now or later. (S3: cancel. If the row reached "Added" before you could click, the book was too fast for your hands: say so, and repeat with `slow-lantern-3.epub`.)
13. Add `%USERPROFILE%\Desktop\readnest-trial\slow-lantern-2.epub` the same way. Wait until its row says "Preparing to read…". Now switch to the runtime PowerShell window and press Ctrl+C. The prompt comes back. In the browser tab the row keeps saying "Preparing to read…" and the notice "Imports are waiting" appears, with the line "Readnest isn't running. Start it with npm start." under it. (S3: interrupt.)
14. In the runtime window type `npm start -- --no-open` and press Enter (this keeps Chrome from opening a second tab; your open tab stays signed in). It prints `Readnest removed work/<id>, left over from an import that did not finish.` (expected; it is the clean-up of the stopped import) and then `Readnest will finish 1 import(s) that a stop interrupted.`, and the book resumes. The notice goes away and the row says "Preparing to read…" again.
15. While it is still "Preparing to read…" (you have about 25 seconds), press Ctrl+C in the runtime window again, then type `npm start -- --no-open` again, as in steps 13 and 14. Do this a third time: stop it while it prepares, start it once more. After the third start the runtime prints `Readnest gave up on 1 import(s) that kept being interrupted; import those files again.` (that is the runtime's wording; it is not what the page says). In the browser tab the row for `slow-lantern-2.epub` now says "Could not be added. Readnest could not prepare this file. Retry it, or discard it." with two buttons, `Retry` and `Discard`. (S3: the failure Retry is for.)
16. Click `Retry`. The row goes back to "Preparing to read…" and, after about half a minute or more (wait until the row says "Added"), ends "Added". One card "The Long Lantern Walk 12" appears under "All books", marked `EPUB · Not started`, and no second one. (S3: retry.) Open the card and check that it opens: the title is in the toolbar and the text starts "Chapter 1". Press `Back to library`. If the page lost the Retry button at any point (for example you reloaded it), say so; that is a known limit (see Limitations).

### D. Chrome: read the English EPUB (S4, S5, S8)
17. Click the "The Lantern Walk" card. The reader opens: the toolbar has `Back to library`, the title, `Contents`, `Appearance`, `Previous chapter` and `Next chapter`; the book fills the area below; the bar at the bottom shows a progress line and a percentage. The first screen shows "Chapter 1. The harbour steps" and paragraphs beginning "Passage 1.". (S2/S4.)
18. Click `Contents`. A panel opens on the right listing "Chapter 1. The harbour steps", "Chapter 2. The lettered stones" and "Chapter 3. The hilltop". Click the list item `Chapter 2. The lettered stones`: the book jumps to that chapter, which begins "Passage 61.". Click `Previous chapter`, then `Next chapter`: each moves one chapter. Click `Contents` again to close the panel. (S4.)
19. Click `Appearance`. A panel opens with "Page colour" (Follow app, Light, Sepia, Dark), "Text size" (22 px), "Font" (Original, Serif, Sans), "Line spacing" (1.65), "Page width" (Narrow, Comfortable, Wide) and "Direction" (Book, Left to right, Right to left). First scroll the book a little so a paragraph is at the top, and note its number (for example "Passage 70"). Choose "Sepia": the page turns a warm cream with dark brown text. Move the "Text size" slider to the right (click it and press the Right arrow key about 8 times) until it says about "30 px": the text gets larger. The paragraph you noted is still at (or within a line or two of) the top. Close the panel with `Close appearance`. (S5.)
20. Scroll slowly down chapter 2 with the mouse wheel until a paragraph around "Passage 80" is at the top, and stop. After a few seconds the bottom right says "Saving…" and then "Saved to this PC" with a tick. Write down the number of the first paragraph under the toolbar. Wait for "Saved to this PC" before going on. (S8.)

### E. Chrome: read the Arabic EPUB (S7)
21. Press `Back to library` and open the Arabic card "رحلة المصباح". The text starts at the right edge and runs right to left; the chapter heading "الفصل الأول. درجات الميناء" is at the right. The page colour and text size you chose in step 19 are the same (appearance is kept for every book). Click `Contents`: the two entries are in Arabic; click the second one, "الفصل الثاني. الحجارة المنقوشة". (S7, S4.)
22. Click `Appearance`, and under "Direction" choose "Left to right": the lines now start at the left. Choose "Right to left" and then "Book": it returns to right to left. The paragraph at the top stays the same each time. Close the panel. (S7: the direction override.)
23. Scroll down about a third of the chapter, stop, and wait for "Saved to this PC". Write down the first words of the paragraph at the top (they start "المقطع" and a number). (S8.)

### F. Chrome: read the PDF (S6, S8)
24. Press `Back to library` and open "The River Notebook". The toolbar has `Back to library`, the title and `Contents`, and a second row with "Page" and a number box, "of 3", `Zoom out`, a percentage, `Zoom in`, `Fit width` and `Fit page`. There is no `Appearance` button and no text size or font control: a PDF keeps its own pages. The pages are white sheets with a heading and text. (S6.)
25. Click in the page number box, type `2` and press Enter: page 2 is on screen. Click `Zoom in` three times: the page gets larger and the zoom percentage rises, by about 25 points a click (125% at the start, 200% after three clicks). Click `Zoom out` once (175%), then `Fit width` and `Fit page`: each changes the size (for example 153% and 59% at 1280 px). The other percentage you see, 67% on the library card for page 2 of 3, is reading progress, not zoom. Click `Contents`: the panel lists "Chapter 1. The reeds", "Chapter 2. The ferry" and "Chapter 3. The bend"; click "Chapter 3. The bend" and the box says 3. Then type `2` in the box and press Enter again. (S6.)
26. Scroll down a little within page 2 so a line of text is at the top, and wait for "Saved to this PC". Write down the page number and the heading or first line at the top. (S6, S8.)

### G. Chrome: stop, start, reopen at the same place (S9, M)
27. Press `Back to library`. The cards show how far you got: for example "The Lantern Walk" `EPUB · N% read` and "The River Notebook" `PDF · 67% read`. Under "Continue reading" the book you read last is offered.
28. Close every Chrome window. (Closing everything.)
29. In the runtime window press Ctrl+C. The prompt comes back without an error. Type `npm start` and press Enter. Chrome opens on the library, signed in, with every card still there and the same percentages. (S9.)
30. Open "The Lantern Walk". The book opens at the paragraph you noted in step 20 (or within one or two paragraphs of it), in Sepia and at the larger text size. Open "رحلة المصباح": it opens at the paragraph you noted in step 23, right to left. Open "The River Notebook": it opens on the page you noted in step 26, near the same line. (S9, M: this is the pass mark.)

### H. Chrome: a scanned PDF (S12)
31. Add `%USERPROFILE%\Desktop\readnest-trial\scanned-ccitt-g4.pdf` and open its card ("Scanned ccitt g4"). One page opens: a white sheet with a large black bar down the middle (the page image). It is not an all-white page. Under the toolbar a note says "This PDF has no selectable text." and there is no `Contents` button. Also open "Pictures of the Weir": two pages of grey shading, with the same note. (S12: a fax-coded scanned page is drawn, not left white.)

### I. Chrome: keyboard (S10)
32. Open "The Lantern Walk". Click on empty toolbar space, then press Tab repeatedly. A visible focus ring moves in a sensible order: `Back to library`, `Contents`, `Appearance`, `Previous chapter`, `Next chapter`, then the book itself. Shift+Tab goes back. (S10.)
33. Tab to `Contents` and press Enter: the panel opens and focus moves into it (first to `Close contents`, then to the entries). Press Tab to an entry and Enter: the book jumps there. Press Escape: the panel closes and the focus ring is back on `Contents`. Do the same with `Appearance` (its close button is `Close appearance`): Tab to a "Page colour" option and use the Left and Right arrow keys to change it; Tab to "Text size" and use the arrow keys; Escape closes it. (S10.)
34. Click once inside the book text, then use Space, Page Down, Page Up and the arrow keys: the text scrolls. (S10.)
35. Open "The River Notebook". Tab to the "Page number" box, type a page, press Enter; Tab to `Zoom in`, `Zoom out`, `Fit width` and `Fit page` and press Enter or Space on each. Each works with a visible focus ring. (S10.)

### J. Chrome: 360 px and 200% zoom (S11)
36. Open "The Lantern Walk". Press F12 (DevTools), then Ctrl+Shift+M (device toolbar), and in the bar above the page choose "Dimensions: Responsive" and type 360 in the first number box (any height, for example 740). In the reader the toolbar shows only icons (the words are hidden but each button has its name) and the title is shortened (for example "The Lanter…"); `Contents` and `Appearance` open as a full-width sheet under the toolbar, not beside the text; the text wraps with no sideways scrolling. Do the same for "The River Notebook": the second row of tools (page box, zoom, fit) is all there, with no sideways scrolling of the page. In the library there is no sideways scrolling and `Add books` still shows. (S11.)
37. Close DevTools (F12), then press Ctrl and `+` repeatedly until the percentage next to the magnifier in the address bar says 200%. At 200% the library and both readers remain usable, with nothing cut off or hidden behind the toolbar; in the EPUB reader press Page Down once and the text moves. On a desktop-width screen the `Contents` panel opens over the right side of the text instead of narrowing it; at 200% it covers the full width, as at 360 px; nothing is wrong. Press Ctrl+0 to reset. (S11.)

### K. Edge: the same walk
Do this only after Chrome is finished. Edge uses the same Readnest, so the books already exist.

38. In the second PowerShell window type `cd D:\ReadNest\web`, then the `READNEST_DATA_DIR` line from step 5, then `npm run open -- --no-open`. It prints a link that works once. Copy it into Edge's address bar and press Enter. The runtime keeps running; Edge opens on the library, signed in, and lists the books from Chrome (S1 in Edge). A link works once, so use a fresh one each time.
39. In Edge, repeat the Chrome work, using the books already in the library:
    - Import: add `the-lantern-walk.epub` again (step 11: "Already in your library"), and add `D:\ReadNest\web\tests\fixtures\epub\rejected\drm-protected.epub` (step 10: the DRM refusal).
    - Cancel and retry (part C, in the Edge tab, which you keep open): cancel `slow-lantern-1.epub` again (it was canceled, so it is not in the library; step 12), then do the interrupt and Retry steps 13 to 16 with `slow-lantern-3.epub` ("The Long Lantern Walk 13"). The `READNEST_DATA_DIR` line must be set in the runtime window.
    - Reading: steps 17 to 26 (the English EPUB, the Arabic EPUB and the PDF, with contents, appearance, direction, zoom and page entry), step 31 (the scanned PDFs), steps 32 to 35 (keyboard) and steps 36 and 37 (360 px: F12 and Ctrl+Shift+M work the same in Edge; 200%: Ctrl and `+`). Appearance is kept from Chrome, so Edge already shows Sepia and the larger text at first; say so if it does not.
40. Stop and start in Edge: with the three books read in Edge, close all Edge windows, press Ctrl+C in the runtime window, type `npm start`; if Edge is not your default browser, run `npm run open -- --no-open` in the second window (with the `READNEST_DATA_DIR` line set) and paste the new link into Edge. Open the three books: each opens at the place you left it in Edge. (S9 in Edge.)

### L. Finish
41. Press Ctrl+C in the runtime window to stop Readnest. Close the second PowerShell window.
42. Optional clean-up: delete `Desktop\readnest-trial` and `Desktop\readnest-trial-data`, and put your default browser back if you changed it. Your own library in `%LOCALAPPDATA%\Readnest` was not used.

What to tell me at the end: for each of S1 to S12 in Chrome and in Edge, "worked" or "step N: what I saw"; whether each of the three books opened where you stopped (M); and whether the cancel in step 12 could be caught.

