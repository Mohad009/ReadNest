# M-0003 trial steps

The trial steps of M-0003's acceptance package (the acceptance pull request's description links here). Walk them once in Chrome and once in Edge, on Windows 10, before you merge that pull request. Allow about 90 minutes for both.

Where a step says "say so", tell me the step number and what you saw; a screenshot helps. Words in quotation marks are the exact words on the screen. Anything that differs from "See:" is a finding.

**Outcome sentences** (each part below has one; you can try a part from its sentence alone first):
- **B** (English EPUB): you can bookmark places, highlight in three colours with notes, find them in the panels, search the book, open a footnote and follow a link and come back.
- **C** (Arabic EPUB): the same works in right-to-left text, and an Arabic word is found with or without its marks.
- **D** (TXT): bookmarks, highlights, notes and search work in a plain-text book.
- **E** (PDF): bookmarks and search work, and the app says plainly that highlights and notes are not offered for PDF.
- **F** (restart): after stopping everything and starting again, every bookmark and highlight is where you left it.
- **G** (two tabs): when two tabs change the same note, neither version is lost without your choice.
- **H** (keyboard) and **I** (360 px, 200% zoom): all of it works by keyboard, and on a narrow screen.

**The milestone's measure (M):** bookmark a place, highlight a passage with a note, search a book, open a footnote, close everything and start again, and every bookmark and highlight is where you left it. Steps 5, 6, 7, 9, 10, 24 and 25 are that sentence.

## A. Get ready

The runtime for this trial is already running for you, on this PC only: **http://127.0.0.1:47310/** (a production build of the candidate `213d7b7`; never `next dev`). It uses its own data folder `D:\ReadNest-trial\owner-data`, which is empty. Your own Readnest folder (`%LOCALAPPDATA%\Readnest`) is not used and not touched.

1. Open Chrome. Open the file `D:\ReadNest-trial\logs\owner.log` in Notepad, find the line "Launch link (works once): http://127.0.0.1:47310/launch/..." and paste that address into Chrome's address bar. See: the library, heading "Library", the line "Saved on this PC. No account, no ads, no fuss." and an empty-library message. (If the link was already used, make a fresh one: in Windows PowerShell run `$env:READNEST_DATA_DIR='D:\ReadNest-trial\owner-data'; $env:READNEST_PORT='47310'; npm --prefix D:\ReadNest\web run open -- --no-open` and use the link it prints. Do this the same way for Edge in step 40.)
2. Choose "Add books" and add these files (type the full path in the File name box, or drag them onto the page). Each gets an import row ending "Added" and a card:
   - `D:\ReadNest\web\tests\fixtures\epub\the-lantern-walk.epub` ("The Lantern Walk", English EPUB with footnotes and links)
   - `D:\ReadNest\web\tests\fixtures\epub\arabic-lantern.epub` (Arabic EPUB, title "رحلة المصباح")
   - `D:\ReadNest\web\tests\fixtures\txt\the-long-walk.txt` (TXT; its card reads "The long walk")
   - `D:\ReadNest\web\tests\fixtures\pdf\the-river-notebook.pdf` ("The River Notebook", 3 pages, with contents)
   - `D:\ReadNest\web\tests\fixtures\txt\arabic-sample.txt` (short Arabic TXT, optional)

   Do not import anything under `rejected\`.
3. Window size: the desktop pass is 1280 px wide; look at the reader once at 1024 and 768 px too. From 768 px up the reader's header is one row: "Back to library", the title (cut with an ellipsis when long; hover shows it whole), then icon-only tools (hover shows each name). Nothing overlaps or is cut off. Below 768 px the tools take a second row (step 36). For the narrow pass use 360 px (F12, then Ctrl+Shift+M, Dimensions: Responsive, 360) and 200% zoom (Ctrl and `+` until the address bar shows 200%).

## B. English EPUB: "The Lantern Walk" (mouse, desktop)

4. Open "The Lantern Walk". See: the book text, a progress bar ("Reading progress") and the toolbar buttons Contents, Search, Appearance, "Bookmark this place", Bookmarks, Notes, "Previous chapter", "Next chapter". "Back to where you were" is not shown yet.
5. Bookmarks. Choose "Bookmark this place". See: "Bookmark saved to this PC." Open "Bookmarks": the new entry is named after the chapter. Rename it with its Rename button (the field is "Bookmark name"). Use "Next chapter", bookmark that place too, then use "Go to ..." on the first one. See: the book returns to the first place. Delete one. See: "Bookmark deleted." and an Undo.
6. Highlights in three colours. Select a sentence with the mouse. See: the bar "Highlight selection" with Yellow, Green, Blue, Add note and Cancel. Choose Yellow. See: the sentence is yellow and the footer of the reader says "Saved to this PC" (there is no separate "Highlight saved" message). Do the same with Green on another sentence and Blue on a third. Select a fourth sentence and choose Cancel: nothing is saved.
7. Notes. Select another sentence, choose "Add note", type a note in "Note text" and save. Select an existing highlight and use the "Highlight actions" bar: Change colour, Edit note, Delete. Change one colour and edit one note.
8. Open "Notes". See: your highlights in reading order with their notes. Type a word of a note into "Search notes": the list narrows. Choose an entry: the book goes to that passage.
9. Search. Open "Search", type `lantern`, press Enter. See: a list of results ("Search results") with the matches marked in the text. Use "Next match" and "Previous match", and choose a result: the book moves to that match. Clear the search.
10. Footnote. In Chapter 1 ("The harbour steps") find the paragraph "Mira looked up at the long climb ahead." with a small 2 after it. Click the 2. See: a dialog "Note" with "A second note: there are four hundred steps from the harbour to the hilltop." and a Close button; the book behind does not move. Choose Close (or press Escape): the book is exactly where it was. The other note (1) is near the end of Chapter 1 too, not in Chapter 2; find the small 1 and open it the same way.
11. Internal link and Back. In the same Chapter 1 paragraph click "Go on to the hilltop". See: the book moves to Chapter 3 at "From the hilltop the whole harbour lay open below them." and the button "Back to where you were" appears. Choose it. See: you are back at the paragraph in Chapter 1, and the button goes away when no places are left. Follow the link twice (Back after each), then once more without Back and Back again: Back goes one place each time (up to 20 are kept).
12. A link to another site. Click "the walk on the town map" in the same paragraph. See: a browser question "This link leaves Readnest and opens a website in a new tab" with `https://example.org/lantern-walk` and "Open it?". Choose Cancel: nothing opens, nothing moves.

## C. Arabic EPUB: "رحلة المصباح"

13. Open it. See: the text reads right to left. Highlight a sentence in each of the three colours, adding a note to one. See: the highlights show in right-to-left text without cutting letters.
14. Bookmark a place, bookmark a later chapter, open "Bookmarks" and go to the first.
15. Search: open "Search", type `الميناء` (the harbour), press Enter. See: results with matches marked. Then search `عدت`, typed without the mark over the second letter. See: it also finds the written form `عدّت` (marks and tatweel are ignored). Step through with "Next match".
16. Open "Notes". See: your Arabic highlights and note in reading order; "Search notes" works with an Arabic word.

## D. TXT: "The long walk"

17. Open it. Bookmark two places with "Bookmark this place" and go between them with the Bookmarks panel.
18. Highlight three passages in Yellow, Green and Blue, add a note to one, and find them in "Notes".
19. Search `lantern` and `harbour`: results and marks appear, and "Next match" and "Previous match" move the text to each match. (If you imported `arabic-sample.txt`, search it for `الميناء`.)

## E. PDF: "The River Notebook"

20. Open it. See: three pages and the toolbar Contents, Search, "Bookmark this place", Bookmarks, Notes, "Page number", "Zoom out", "Zoom in", "Fit width", "Fit page". Contents lists "Chapter 1. The reeds", "Chapter 2. The ferry", "Chapter 3. The bend".
21. Bookmark page 1 and page 3; go between them with the Bookmarks panel.
22. Search `heron` and `ferry`: marks appear on the page and "Next match" moves between pages.
23. Open "Notes". See: "Highlights and notes are not available for PDF books yet." That is the honest answer for this milestone, not a fault.

## F. Restart and find everything in place (the measure)

24. Close the browser tab. Stop and start the runtime: in Windows PowerShell run `powershell -ExecutionPolicy Bypass -File D:\ReadNest-trial\stop.ps1 -Which owner`, then `powershell -ExecutionPolicy Bypass -File D:\ReadNest-trial\start.ps1 -Which owner` (both leave the data folder alone). Wait about 10 seconds. Open `http://127.0.0.1:47310/` in the browser. If it says your session has ended, make a fresh link as in step 1 and use it.
25. For each of the four books (English EPUB, Arabic EPUB, TXT, PDF) open "Bookmarks" and "Notes" (PDF: Bookmarks only). See: every bookmark you kept and every highlight with its colour and note is still there, in place, and each book opens where you stopped.

## G. One note in two tabs

26. In the English EPUB make a highlight and add the note "first". Open the same address in a second tab of the same browser, open the same book and its "Notes".
27. Tab 1 updates by itself when tab 2 saves, so the conflict only arises if tab 1 already has the editor open. In tab 1 choose "Edit note" on the highlight and leave the editor open. In tab 2 choose "Edit note" on the same highlight and save "from tab 2". Go back to tab 1, change the note to "from tab 1" and save. See: a dialog "This note was changed in another tab", saying when each version was made (not where), with "Keep this tab’s version", "Keep the other version" and "Keep both". Try each choice on separate runs: "Keep both" leaves two highlights on the passage with the two notes; the other two leave one.
28. In tab 1 choose "Edit note" on a highlight and leave the editor open. In tab 2 delete that highlight. In tab 1 save the note. See: a dialog "This was deleted in another tab" with "Save as new" and "Dismiss"; choose Dismiss and the highlight is not revived.

## H. By keyboard only (English EPUB; the mouse is used once, to start a selection)

29. From the library, Tab to a book card and press Enter. Tab through the toolbar. See: a visible focus ring on every control, each with its name.
30. Bookmark by keyboard: Tab to "Bookmark this place", Enter. Open Bookmarks with Enter, move with Tab, press Escape. See: focus returns to the button that opened the panel.
31. Highlight by keyboard: double-click one word in the text (the only mouse use; there is no keyboard way into the text to start a selection), then hold Shift and press the arrow keys to widen it. See: "Highlight selection" appears; Tab to it, choose a colour with Enter, add a note ("Add note"). Dialogs keep Tab inside them and close on Escape. **Known, decided gap (31b):** after Escape on the note editor opened with "Add note", focus lands on the page, not on a control, because the bar that opened it has gone; it is carried to M-0004 and is not a finding for you.
32. Search by keyboard: Tab to Search, Enter, type, Enter, move with "Next match" and "Previous match".
33. Footnote by keyboard: Tab to the note reference 2 in Chapter 1 and press Enter. See: the "Note" dialog; Tab stays inside; Escape closes it and focus returns to the reference.
34. Link and Back by keyboard: Tab to "Go on to the hilltop", Enter; Tab to "Back to where you were", Enter. See: you return to the place you left.
35. Tab on to "the walk on the town map". See: a focus ring around it. Press Enter: the question of step 12 is asked once. Choose Cancel: nothing opens, nothing moves, the link keeps its focus.

## I. At 360 px width and 200% zoom

36. Make the window 360 px wide (and repeat a few steps at 200% zoom). In the English EPUB: the title row shows "Back to library", the title and, once you have followed a link, "Back to where you were" (at 360 px both of those buttons are icon-only, with their names on hover); the other tools are a second row; no text is cut off and no sideways scrolling is needed. Also look at 640 px (two rows) and 768 px (one row).
37. Open Contents, Search, Appearance, Bookmarks and Notes one at a time. See: each opens as a sheet over the book and can be closed; choosing a result or entry closes the sheet so the passage shows.
38. The highlight bar, the "Note" dialog, the note editor and the conflict dialog are readable and fully usable at 360 px. **Known, decided gap:** at 200% zoom (about 640 by 400) "Keep both" in the conflict dialog is below the fold and is reached by scrolling inside the dialog; it is carried to M-0004 and is not a finding for you.
39. Repeat steps 10 and 11 (footnote, link and Back) once at 360 px. See: the same results.

## J. Edge

40. Edge uses the same runtime and the same books. Make a fresh sign-in link as in step 1 and open it in Edge. See: the library with the books from Chrome.
41. In Edge repeat at least steps 6, 9, 10, 11, 15, 25, 27, 31 and 36, and bookmark and highlight something new there. Stop and start as in step 24, then find those in Edge too.

## K. Finish

42. Stop the runtime if you want: `powershell -ExecutionPolicy Bypass -File D:\ReadNest-trial\stop.ps1 -Which owner`. To start again from an empty library, run `powershell -ExecutionPolicy Bypass -File D:\ReadNest-trial\reset.ps1 -Which owner` (it deletes only `D:\ReadNest-trial\owner-data` and starts the runtime again).
43. Report: pass, or the step numbers that failed and what you saw, for Chrome and for Edge.
