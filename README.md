# Circle

A PDF reader for university students. Circle anything on a page and get it explained in Jordanian Arabic or English, using your own ChatGPT plan. It runs on your tablet: a small Python server in Termux, and the app in Chrome.

Your PDFs, notes and answers are kept by your own server, on the tablet or on your computer, and each browser you use keeps a copy. When you circle something, only the cropped picture, that page's text, the page number and that circle's conversation go to OpenAI.

## Install on the tablet

You need about 15 minutes and Wi-Fi. Type or paste each command into Termux and press Enter.

**1. Install Termux.** In Chrome, open <https://f-droid.org/packages/com.termux/>, scroll to the newest version and tap **Download APK**. Open the file and allow the installation. (The official GitHub page also works: <https://github.com/termux/termux-app/releases>, the file ending in `arm64-v8a.apk`.) Don't use the Play Store version.

**2. Download Circle.** In Chrome, open <https://github.com/amepic123123/circle-pdf/releases/latest> and tap **circle.zip**. Leave it in Downloads.

**3. Let Termux read your Downloads.** Open Termux, run this, and tap **Allow**:

```
termux-setup-storage
```

**4. Unzip Circle:**

```
pkg install -y unzip
unzip -o ~/storage/downloads/circle.zip -d ~
```

If it asks a question during installation, press Enter to accept the default answer.

**5. Set it up** (once, downloads about 15 MB plus Python):

```
bash ~/circle/setup.sh
```

**6. Start it:**

```
bash ~/circle/start.sh
```

The app opens in your browser and asks you to choose a password. If it doesn't open, or opens in a browser other than Chrome, copy the link shown in Termux and paste it into Chrome. The setup link works once: after that, open `http://127.0.0.1:8765` and log in. If you used an older version, your notes are kept and copied into the new database.

**7. Connect ChatGPT.** Tap the settings button (top right), then **Continue with ChatGPT**. Sign in, allow Circle to use your plan, and you come back to the app. Check the model in Settings.

**Next time, just open Termux.** Circle starts by itself and opens in your browser. To stop Circle, press **Ctrl** then **C** in Termux. If you don't want it to start by itself, run `bash ~/circle/autostart.sh off`.

**Home screen icon (optional):** in Chrome, open Circle, tap the three dots, then **Add to Home screen**. It opens without the address bar, which leaves more room for the page. Termux still has to be running.

**To update:** download the new `circle.zip`, then repeat steps 4 to 6. Your notes stay.

## Run it on a computer, use it everywhere

The computer runs the server, and your tablet or phone opens it through a Cloudflare link. You need Python with `cryptography`, and [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).

```
bash setup.sh
bash share.sh
```

1. The first time, it shows a setup link. Open it and choose a password. The link works once.
2. On the computer, connect ChatGPT in Settings. OpenAI's sign-in only works there, and then all your devices can use it.
3. Open the Cloudflare address on your other devices and log in.

- **Everything syncs:** PDFs, highlights, notes, bookmarks and answers. Changes made without a connection are sent later. If two devices change the same thing, the last one to sync wins.
- **The address changes every time you start it.** Log in again at the new one and your files are there. Wait for "Everything is saved on the server" in Settings before you restart, because unsent changes stay with the old address. For a permanent address, set up a Cloudflare tunnel on your own domain to `http://127.0.0.1:8765`, then run `CIRCLE_URL=https://circle.example.com bash share.sh`.
- **Lost a device?** Log it out in Settings, under Your devices.
- **Forgot the password?** Stop Circle and run `bash share.sh reset-password`. This logs out every device and keeps your files.
- **PDFs over 100 MB** can't be sent through Cloudflare. Their notes sync, and you open the same PDF on each device yourself.
- **Back up** the folder `~/.config/circle` while Circle is stopped. It holds the database (`circle.db`), the PDFs and your ChatGPT sign-in, so keep the copy private.
- What you send passes through Cloudflare. The computer has to stay on.

## Stop Android from closing Termux

Menu names can differ a little between MagicOS versions.

1. **Settings > Battery > App launch** (or search Settings for "App launch"). Find **Termux**, turn off automatic management, and turn on all three switches: auto-launch, secondary launch, run in background.
2. **Settings > Apps > Termux > Battery**: choose **Unrestricted** or **Don't optimise** if you see it.
3. Open recent apps and lock the Termux card (pull it down or tap the lock).
4. Allow Termux notifications. While Circle runs, the notification should say **wake lock held** and its button should say **Release wakelock**. `start.sh` turns this on for you. If the button says **Acquire wakelock**, tap it.
5. Still being closed? On Android 14 or newer, open Developer options and turn on **Disable child process restrictions**.

If Circle can't reach its server, open Termux and run step 6 again. Nothing you saved is lost.

## Using it

- **Circle** (top of the left strip): turn it on and draw a loop. Turn it off to read normally.
- **Pen only:** the first time you draw with a stylus, Circle switches to pen-only: the pen draws and your fingers scroll. Change it in Settings under **Drawing**.
- **Page and answer side by side:** drag the grey handle between them to give either one more room. Circle remembers the size.
- The small picture at the top of an answer shows what you circled. The three dots next to it have bigger text, smaller text and delete.
- Zoom buttons, rotate, dark mode and export are under the three dots at the top right.
- Answers too slow? In Settings, set **Thinking** to **Fast** (the default) or pick a lighter model. **Thorough** can help with hard diagrams.
- **Flashcards** (three dots, top right): every answered circle in the open PDF becomes a card. Tap **I knew it** and it comes back after 1, 3, 7, 14, then 30 days. Tap **Again** to repeat it now.
- **Read aloud** (speaker button on an answer) uses a voice stored on the tablet. If Arabic is missing, search the tablet's Settings for "text-to-speech" and install it.
- **Focus timer** (three dots): 25 minutes of study, then a 5-minute break. The screen stays on. Tap the countdown to stop it.
- **Full screen** (three dots) hides the address bar.
- None of these four use your ChatGPT plan.
- Two fingers always scroll and zoom, even while a tool is on.
- Tap a numbered marker to reopen an answer. This never contacts ChatGPT.
- With no tool on, select text and tap **Highlight**.
- Tap a note to edit or delete it.
- **Export a copy with notes** (three dots, top right) saves a PDF copy with your highlights, pen strokes and notes.

## 10-point test

1. Open a PDF. Scroll, pinch to zoom, tap the fit-width button.
2. Jump to a page by number. Open the side bar and try Pages and Contents.
3. Search for a word, in English and in Arabic if the PDF has Arabic text.
4. Turn on Circle and loop a diagram with the stylus while your palm rests on the screen. No stray lines should appear, and one finger should scroll.
5. Without ChatGPT connected, check that the cropped picture shows exactly what you circled. Zoom in, rotate the page, and try again.
6. Connect ChatGPT in Settings, pick a model, and tap **Retry** on that circle. The answer should appear bit by bit.
7. Drag the handle between the page and the answer. Try **Stop**, **Simpler**, **English**, **Quiz me**, and a follow-up question.
8. Close the file, switch on airplane mode, reopen it and tap a marker. The saved answer should appear.
9. Draw, highlight, erase, undo, and add an Arabic note. Export, then open the copy in another PDF app.
10. Leave the tablet locked for 10 minutes, then circle something new. If it fails, go through the Termux settings above.

## Known problems

- **Locked PDFs can't be exported.** Reading, notes and explanations work, but the export library can't write encrypted files. This includes files that open without a password but were locked by their author.
- **Everything is in one folder**, `~/.config/circle`. If you delete it, or remove Termux, your library is gone. Export or back up anything important.
- **Exported notes are pictures**, so Arabic always displays correctly. Their text can't be selected or searched in the copy.
- **Scanned PDFs** have no text to search or select. Circling them still works, because ChatGPT gets the picture.
- **The eraser removes whole strokes**, not parts of them. Notes can't be dragged after you place them.
- **Very large PDFs** (hundreds of MB) load fully into memory and may be slow or fail.
- **A harmful app on the tablet could pretend to be Circle** while Circle is not running, by using the same local address. It could then read what Chrome stores for Circle, including your login. Start Circle in Termux before opening it in Chrome, and only install apps you trust.
- OpenAI calls this sign-in feature a preview, so it may change.

## If something goes wrong

| Message | What to do |
| --- | --- |
| Can't reach Circle's server | Open Termux, run `bash ~/circle/start.sh` |
| No password is set yet | Open the setup link shown in Termux |
| Forgot the password | Stop Circle, then run `bash ~/circle/start.sh reset-password`. Your files stay |
| Port 8765 is busy | Circle is probably already running in another Termux session (swipe from the left edge to see them). If not, restart the tablet before opening Circle |
| The sign-in reply could not be verified | Turn on automatic date and time on the tablet |
| This ChatGPT account can't share its plan | OpenAI doesn't allow it for this account, workspace or region |
| Contacting ChatGPT… stays for more than 30 s | The tablet can't reach OpenAI. Check Wi-Fi, or try mobile data or turning a VPN off or on |
| ChatGPT is thinking… stays for a long time | Tap Stop, pick a lighter model in Settings, then tap Retry |
| Answers never arrive | Run `bash ~/circle/check.sh` in a second Termux session. It shows which step is stuck |
| You reached a usage limit | Tap **Manage usage**. Circle may have its own weekly limit there |
| cannot find or open circle.zip | The download may be named `circle (1).zip`. Rename it in Files |

## For developers

- `server/` is the Python server: `app.py` (routes and protection), `chatgpt.py` (sign-in, refresh, streaming), `store.py` (private files and the database).
- `web/` is plain HTML, CSS and JavaScript modules. `setup.sh` downloads PDF.js 6.5.438 and pdf-lib 1.17.1 into `web/vendor` and checks their hashes.
- `web/db.js` is the browser's copy, and `web/sync.js` keeps it equal to the server's.
- ChatGPT sign-in data is in `~/.config/circle/auth.json`, readable only by you. Never share that file.
- Server tests: `python3 -m unittest discover tests`. Browser tests: `node tests/ui.mjs` (see the top of that file). Both use a fake OpenAI server.
