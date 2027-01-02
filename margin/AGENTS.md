# Note for Codex (and any other agent working on the voice conversation)

Read `README.md` first. You are making a second version of the spoken conversation, to be compared with the current one by talking to both on an iPhone.

**Branch:** your work is on `codex/voice`, which started from `ae4f14f` (31 December 2026). `claude/margin-prototype-as2x2q` has moved on since. Before the comparison, please merge its latest commit into `codex/voice`. Expect conflicts in `README.md`, `deploy/worker.js` and `generator/process-inbox.py`.

What is new there, to keep when you merge:
- Longer replies (`TURN_TAKING`) and the voice screen layout, both described below.
- The narrator now runs on the owner's Mac (`generator/install.sh`, and `narrator()` in the Worker). Adding anything to the inbox must ring its bell (`env.FILES.put(BELL, newId)`), or it may wait up to half an hour. Your EPUB and AZW3 uploads need this too.
- That Mac installs only the files listed in `install.sh` and the packages in `requirements.txt`, so `ebooks.py` has to be added to the list. It does not have Calibre, which your AZW3 conversion needs: fail with a clear message when it is missing.
- `process-inbox.py` resumes interrupted books from a saved `<id>.book` file.

## Where things are
- `journal/index.html`, from `openVoice` on: the voice screen (listening, turn-taking, playback).
- `deploy/worker.js`: `TURN_TAKING` (how Claude takes a turn), `talkRequest` (what it is told), the live listening route (`@cf/deepgram/flux`), `/tts`.
- Now: Flux or Whisper hears, Claude replies as a stream, and Deepgram Aura speaks, or Pocket TTS "alba" when that is running.

## Keep the same, so the comparison is fair
- **Reply length.** The owner asked for longer replies. A developed thought gets 70 to 120 words, about half a minute; "yeah, maybe" gets two or three sentences; up to 180 when asked to explain. Still one point per turn, with room to unfold, and no habit of ending on a question. Use `TURN_TAKING` as it stands; if you think it should change, propose it separately.
- **Layout.** The circle never moves into the controls however long the words are, long replies scroll to their last line, and End sits at the top because the iPhone browser bar can cover the bottom. `npm run test:ui` checks this.
- **Microphone.** Keep one stream for the whole conversation (`micRest`, `micOff`): WebKit asks permission again when a page reopens the mic without a tap.
- **Patience.** The speaker pauses to think. Flux runs at `eot_threshold` 0.9 with a grace of about a second, and a silent level meter must never end a turn.
- **Saving.** Ending a talk still saves the transcript and updates the notes (`wrap`).

## What to improve
Faster replies, fewer interruptions while the speaker is thinking, reliable interrupting by the speaker, a more natural voice. In recent tests the first sentence of text took about 2 to 5 seconds to arrive. Running costs must stay low: ElevenLabs was ruled out as too expensive. Propose the approach and its cost per conversation before building.

## Please don't
- Run `deploy/deploy.py`: it replaces the live app. The owner will have a separate test copy set up.
- Change how or where anything is stored.
- Commit keys or personal content, or ask for the Jabber key. This repository is public, and that key opens a private diary.
- Push to `main` or to `claude/margin-prototype-as2x2q`.

Before you finish, run `npm test` and `npm run test:ui` from `margin/`, and leave a short summary here: what you changed, what it costs, and what you could not test.
