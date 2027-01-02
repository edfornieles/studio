# Jabber

A personal audiobook library and journal at **https://jabber.edfornieles.com**, used mostly on an iPhone. Links and PDFs become narrated books; the Journal is for a spoken diary, notes on what you've read, talking it over with Claude, and being tested on it later. (The folder is called `margin/` after the first prototype, which is in the git history.)

## What's where

| Path | Role |
|---|---|
| `index.html` | Library, each text's page (chapters and notes), and the player. Owns the audio and the mini player |
| `journal/index.html` | The diary, plus the notes page and voice screen the Library opens. Runs in an iframe inside `index.html` |
| `ui.css` | Colours, type and parts shared by both pages |
| `js/read.js` | The Read page: a text on the page, with highlights and notes made on a passage |
| `js/theme.js` | Light by default; Light / Dark / Auto is in Settings, kept per device |
| `deploy/worker.js` | The Cloudflare Worker: files, access key, progress sync, inbox, summaries, and everything the Journal does with Claude |
| `deploy/deploy.py` | Uploads the files and the Worker |
| `js/pdf.js`, `js/extract.js` | PDF text extraction (two columns, running headers, footnotes), used by the Journal's upload and the generator |
| `generator/` | Makes the audiobooks: PDF or link to text to narration |
| `journal/essays.gs` | Google Apps Script that keeps a Drive document per essay, with Notes and Writing tabs |
| `journal/diary-sync.gs` | Google Apps Script that keeps the Diary document and the Journal in step |
| `lab/`, `listen/` | The original lock-screen test page; a redirect for old links |
| `docs/` | Plans for the journal and for sharing |

No build step. How the two pages talk is under "Journal" at the end of `index.html`.

## How it fits together
- **Library**: everything you read, with audio or without (an outlined cover). An audiobook and an uploaded text with the same title count as one text. "Notes" under a cover, or in the player, opens the text's page: every chapter with its notes, parts and what's due. A single essay goes straight to its one set of notes. "Test me" at the top covers everything due.
- **Read**: in the player and on a text's page. Select a passage to highlight it, write or record a note on it, or send it to an essay. Notes join the others on that text or chapter, with the passage; highlights are kept in `library/_journal/<who>/marks/` and Claude sees them when you talk. Narrated texts have no paragraph breaks, so Claude chooses them once per chapter (the words never change) and they're kept in `library/_read/`. Pictures from the article or PDF appear where they were in the original: `generator/pictures.py` finds them after narrating (no AI) and keeps them beside the audio; for an older book, run `python generator/pictures.py <book-id> --url <article>`.
- **Notes**: each set has the conversation (Talk), the Parts it was sorted into for recall, and My notes. Ending a conversation adds what you said to the notes and redoes the parts.
- **Test me** asks about parts when they fall due (1, 3, 7, 16, 35, 90, 180 days).
- **Journal**: only the diary. Talk or write; Claude answers. Entries are copied to the Diary document in paragraphs, never reworded. "Look back together" talks across all of it, and Claude still knows your notes.
- The notes and test pages live in `journal/index.html` and open over the Library (`openOver` in `index.html`), so closing one uncovers whatever was there.
- How Claude takes a turn (one point with room to unfold, about half a minute, no reflex questions) is `TURN_TAKING` in `deploy/worker.js`. It is used for every spoken conversation; change it there.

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

## Adding links and PDFs from the phone
The **+** button in the Library takes a link (an article, or a link to a PDF) or an uploaded PDF (up to 24 MB). Items go into a private inbox (`/library/_inbox`, handled by the Worker) and show under **Being prepared**. The narrator turns them into books. It runs on the owner's Mac (Apple silicon, macOS 14+), free, and starts at login:
```sh
curl -fsSL https://jabber.edfornieles.com/generator/install.sh | bash                    # install or update; asks for the Jabber key
curl -fsSL https://jabber.edfornieles.com/generator/install.sh | bash -s -- --remove
```
- It gets a key of its own (`narrator()` in `deploy/worker.js`) that opens the inbox and the audiobooks, never the diary, notes or settings. Everything is in `~/Library/Application Support/Jabber Narrator`, including `log.txt`.
- Nothing waits silently: the Library says when the narrator is off. A job that stops halfway is picked up on restart, or by another narrator after 45 minutes, keeping finished sections.
- It stays inside Cloudflare's free limits: it reads one small "bell" value every 30 s and only lists the inbox when that changes. Listings lag behind, so it looks again for five minutes.
- `generator/requirements.txt` pins every package; a newer `tokenizers` breaks the voice.
- By hand, with Cloudflare access: `python generator/process-inbox.py --pdfjs-dir <folder with node_modules/pdfjs-dist> [--once] [--engine fish ...]`.

PDFs are split by their bookmarks, or into parts of about 15 minutes. Links are fetched and the article text extracted (trafilatura); pages that need a login or JavaScript fail with a message on the phone. Remove a book with `python generator/remove-book.py <id>`.

## Tests
From `margin/`:
```sh
npm test            # PDF layout (no browser)
npm run test:ui     # headless Chromium: Library, player, Journal and Notes, with a made-up library; SHOTS=<folder> saves screenshots
npm run test:lab    # the lock-screen test page; needs lab/audio, which is not in git
```

## Backup
`journal/backup.gs` runs in the Diary's Google Script project and copies everything to a "Jabber backup" folder in Google Drive each night: a dated zip of the notes, diary, texts and progress, and each recording, audiobook and PDF once. It reads through `/library/_backup` (owner's key, read only; access keys and the Anthropic key are never included). `deploy/restore.py` puts a backup back, showing what would change first.

## The walk
A book's chapters can be laid along a route the reader knows (`walks.json` in their storage, `/walks` in the Worker): each stop has a place, what it is like there, and a chapter. **Walk it** asks for each chapter from its place and counts as a review of that chapter's route; **Which chapter?** reads out images from the notes to be put back where they live, bringing back the ones last mixed up first. Real places are personal: keep them in storage, never in this repository.

## Essays you're writing

An essay is an own source with `writing: true`. Its idea and collected pieces are in `library/_journal/<listener>/plan/<id>.json`: `{idea, sections: [{title, note, pieces: [{id, text, from, why, mine}]}]}`. `mine` marks the listener's own words; everything else is a quote, with where it's from. GET and PUT `/plans/<id>` read and replace it; POST adds one piece under "To place".

Essays have their own list in the Library and start from + → Start an essay. Notes on any text and journal entries have "Use in an essay". In any conversation, saying "add that to my essay", or just "save that", saves the idea word for word (`toEssay` in the worker). "Talk it through" gives Claude the plan and pieces, as an editor, not a ghostwriter. What you say is kept as notes on the essay, but never sorted into parts or tested. Pieces are private like book text: storage only, never in git.

`journal/essays.gs` runs in the Diary's script project (setup is at the top of the file). GET `/essays` gives it the plans and what has been said; it PUTs `/essays/<id>` with the Writing tab and any notes typed by hand, kept in `draft/<id>.json` and given to Claude in "Talk it through".
