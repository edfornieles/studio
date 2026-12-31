# Jabber

A personal audiobook library and journal at **https://jabber.edfornieles.com**, used mostly on an iPhone. Links, PDFs, EPUBs and DRM-free AZW3 ebooks become narrated books; the Journal is for a spoken diary, notes on what you've read, talking it over with Claude, and being tested on it later. (The folder is called `margin/` after the first prototype, which is in the git history.)

## What's where

| Path | Role |
|---|---|
| `index.html` | Library, each text's page (chapters and notes), and the player. Owns the audio and the mini player |
| `journal/index.html` | The diary, plus the notes page and voice screen the Library opens. Runs in an iframe inside `index.html` |
| `ui.css` | Colours, type and parts shared by both pages |
| `js/theme.js` | Light by default; Light / Dark / Auto is in Settings, kept per device |
| `deploy/worker.js` | The Cloudflare Worker: files, access key, progress sync, inbox, summaries, and everything the Journal does with Claude |
| `deploy/deploy.py` | Uploads the files and the Worker |
| `js/pdf.js`, `js/extract.js` | PDF text extraction (two columns, running headers, footnotes), used by the Journal's upload and the generator |
| `generator/` | Makes the audiobooks: PDF or link to text to narration |
| `journal/diary-sync.gs` | Google Apps Script that keeps the Diary document and the Journal in step |
| `lab/`, `listen/` | The original lock-screen test page; a redirect for old links |
| `docs/` | Plans for the journal and for sharing |

No build step. How the two pages talk is under "Journal" at the end of `index.html`.

## How it fits together
- **Library**: everything you read, with audio or without (an outlined cover). An audiobook and an uploaded text with the same title count as one text. "Notes" under a cover, or in the player, opens the text's page: every chapter with its notes, parts and what's due. A single essay goes straight to its one set of notes. "Test me" at the top covers everything due.
- **Notes**: each set has the conversation (Talk), the Parts it was sorted into for recall, and My notes. Ending a conversation adds what you said to the notes and redoes the parts.
- **Test me** asks about parts when they fall due (1, 3, 7, 16, 35, 90, 180 days).
- **Journal**: only the diary. Talk or write; Claude answers. Entries are copied to the Diary document in paragraphs, never reworded. "Look back together" talks across all of it, and Claude still knows your notes.
- The notes and test pages live in `journal/index.html` and open over the Library (`openOver` in `index.html`), so closing one uncovers whatever was there.
- How Claude takes a turn (short, one point, no reflex questions) is `TURN_TAKING` in `deploy/worker.js`. It is used for every spoken conversation; change it there.

## Spoken conversation on iPhone (Journal)

- **Quick** uses the faster Claude model already configured in the Worker, shorter turns and a warmed source/notes context. It skips diary retrieval for routine discussion of a text; **Deep** retains broader diary retrieval. Flux's eager hint prepares context only, never generates a speculative paid reply.
- Flux uses conservative end-of-turn confidence. **Long pauses** opts into an even more patient setting on the next mic opening; tap the orb to finish immediately. Whisper recording remains the fallback.
- Aura 2 is the default for conversation, with selectable speakers; **Auto / Alba** retains the connected Pocket TTS route. These settings are per device and do not affect audiobook generation. New devices use 1× speech; existing speed preferences are retained.
- A tap during a reply or while Claude is thinking silences it and opens the mic. This is intentionally tap-to-interrupt, not always-on voice barge-in: iOS can route output to the quiet earpiece while the mic is open. Replies stream the first usable phrase and prefetch at most one more; interrupted audio is discarded, while the transcript continues saving.
- **End** waits for in-flight transcript writes, saves a final thought without generating another reply, then uses the existing wrap-to-notes flow. The existing minimum-length rule for creating notes is unchanged.
- Both the diary/notes recorder and Talk/Test screens show a small waveform from actual microphone input. It stops when the microphone closes. The display uses local samples only and does not add any audio upload or storage.
- Existing voice logs record context-ready, first-token, first-sentence and actual playback-start timing. No new persistent storage or services.

Before deploying, run the automated tests below. On a real iPhone in Safari, try a mid-sentence pause of several seconds, a deliberate tap to finish, interrupt while thinking and while playing, end while talking, end during a reply, and test the fallback on a poor connection. Check speaker routing, the transcript and notes. Compare Quick and Deep on the same passage; no provider latency is guaranteed by the mocked tests.

## Making audio (`generator/`)
```sh
python3 -m venv .venv
.venv/bin/pip install pocket-tts --extra-index-url https://download.pytorch.org/whl/cpu   # Linux; plain pip on macOS
.venv/bin/python generator/generate.py book.json --out lab/audio --voice alba
```
`book.json` is `{"title", "author", "sections": [{"title", "text"}]}`. Needs `ffmpeg`. Pocket TTS runs on an ordinary CPU at about twice real-time speed (this container) and is free. Voices are listed in the [Pocket TTS README](https://github.com/kyutai-labs/pocket-tts); `--voice` also accepts a `.wav` sample you're authorised to clone.

## Deploy: jabber.edfornieles.com
Live at **https://jabber.edfornieles.com/** (lock-screen test page: **/lab/**). It runs as a Cloudflare Worker named `jabber` that serves the files from a KV namespace (`jabber-files`) and supports HTTP Range requests, which iOS needs for audio. The main edfornieles.com site isn't touched.

Redeploy after changes (from `margin/`):
```sh
python3 deploy/deploy.py            # re-upload files and worker
python3 deploy/deploy.py --domain   # also (re)attach jabber.edfornieles.com
```
Needs a Cloudflare API token with Workers Scripts, Workers KV and Workers Routes edit. In Claude Code cloud sessions the token is injected by the network proxy; elsewhere set `CLOUDFLARE_API_TOKEN`. (Cloudflare Pages direct upload doesn't work from a proxied cloud session, because the proxy overwrites the upload key that Pages uses.)

## Books (private)
Everything under `/library/` needs the access key (a Worker secret, set with `python3 deploy/deploy.py --set-key`). Book text and audio are never committed to git.

Make a book:
```sh
npm i pdfjs-dist@3.11.174      # once, in a scratch folder; run the next command from there
node /path/to/margin/generator/pdf-to-book.mjs book.pdf book.json --from Preface --skip "Appendix,Credits"
python margin/generator/run-book.py book.json --id <id> --work <folder> --worker 0 --workers 2 &
python margin/generator/run-book.py book.json --id <id> --work <folder> --worker 1 --workers 2 &
```
`pdf-to-book.mjs` uses the PDF's bookmarks as sections and keeps sticky-note annotations as notes. `run-book.py` narrates a notes section first, then the `--first` sections, then sections containing `--priority-pages`, then the rest. It uploads each section as it finishes, so you can listen while the rest generates, and finished sections are skipped on a re-run.

### Voices: Pocket TTS now, Fish Drama 3 on the laptop
All generator scripts take the same engine options (`generator/tts_engines.py`):
```sh
# default: Pocket TTS on any CPU, free
python generator/run-book.py book.json --id source --work out/ --voice alba
# Fish (e.g. Drama 3) via fish-speech's local API server on your laptop
python generator/run-book.py book.json --id source --work out/ --engine fish --fish-url http://127.0.0.1:8080/v1/tts --fish-voice <reference_id>
# Fish Audio's hosted API (paid): FISH_API_KEY in the environment
python generator/run-book.py book.json --id source --work out/ --engine fish --fish-url https://api.fish.audio/v1/tts --fish-model <model id> --fish-voice <voice id>
# check an engine before a long run
python generator/generate.py --engine fish --fish-url ... --probe "A short test sentence."
```
Use one engine per book so the voice doesn't change between sections. Each section records the engine and voice it was made with. To redo a book in a new voice, use a fresh `--work` folder.

### Image descriptions
```sh
python generator/describe-images.py book.pdf book.json figures.json      # needs ANTHROPIC_API_KEY; cached
python generator/run-book.py book.json ... --figures figures.json        # adds spoken cues + description clips
```
Pages with sizeable pictures or very little text are rendered and described by Claude: a one-line cue that the narrator reads in place ("There's an image here: … Tap Describe if you'd like to hear more about it.") and a fuller description, generated as its own clip. In the player, **Describe this image** appears for 90 s after each cue, plays the description, then returns to the same point. Sections generated before figures existed are regenerated automatically on the next `--figures` run.

## Adding links and ebooks from the phone
**Find it and add it** uses Claude's existing web search to identify books, papers and ambiguous titles, with Library Genesis included as a bibliographic discovery catalogue and Open Library/Crossref as fallbacks. Search-result metadata is not a license to use a file: only verified authorized full texts are queued. If Jabber identifies a title but cannot find such a copy, it offers to add the book without audio, with its title and author filled in. You can supply a text or PDF you have permission to use. No new service key or direct download integration is required; catalogue results depend on web indexing and availability.

The **+** button in the Library takes a link (an article, or a link to a PDF). **Upload** accepts PDF, EPUB and AZW3 files up to 24 MB. Items go into a private inbox (`/library/_inbox`, handled by the Worker) and show under **Being prepared**. A narrator machine turns them into books:
```sh
python generator/process-inbox.py --pdfjs-dir <folder with node_modules/pdfjs-dist>      # keeps watching
python generator/process-inbox.py --pdfjs-dir ... --once --engine fish --fish-voice ...   # e.g. on the laptop
```
EPUBs are read directly using their metadata, reading order and available chapter titles. AZW3 uses Calibre's `ebook-convert` on the narrator machine to make a temporary EPUB; install Calibre there (on macOS the standard calibre.app is also detected). Both ebook formats must be DRM-free; protected files are rejected without attempting to unlock them. The original uploaded ebook is removed from the inbox once narration succeeds, like other inbox payloads, so keep your original file. No conversion happens on the phone and no new paid service is required; the existing narration engine is used.

PDFs are split by their bookmarks, or into parts of about 15 minutes. Links are fetched and the article text extracted (trafilatura); pages that need a login or JavaScript fail with a message on the phone. Remove a book with `python generator/remove-book.py <id>`.

## Tests
From `margin/`:
```sh
npm test            # PDF layout, mocked voice, ebook uploads and waveform (no browser)
python3 -m unittest discover -s tests -p test_ebooks.py  # synthetic EPUB + mocked AZW3 conversion
npm run test:ui     # headless Chromium: Library, player, Journal and Notes, with a made-up library; SHOTS=<folder> saves screenshots
npm run test:lab    # the lock-screen test page; needs lab/audio, which is not in git
```

## Backup
`journal/backup.gs` runs in the Diary's Google Script project and copies everything to a "Jabber backup" folder in Google Drive each night: a dated zip of the notes, diary, texts and progress, and each recording, audiobook and PDF once. It reads through `/library/_backup` (owner's key, read only; access keys and the Anthropic key are never included). `deploy/restore.py` puts a backup back, showing what would change first.
