# Note for Codex (and any other agent working on the voice conversation)

Read `README.md` first. You are making a second version of the spoken conversation, to be compared with the current one by talking to both on an iPhone.

**Branch:** start from `claude/margin-prototype-as2x2q`, work on `codex/voice`. If you have already started, merge the latest of that branch in: some of what follows changed on 1 January 2027.

## Where things are
- `journal/index.html`, from `openVoice` on: the voice screen (listening, turn-taking, playback).
- `deploy/worker.js`: `TURN_TAKING` (how Claude takes a turn), `talkRequest` (what it is told), the live listening route (`@cf/deepgram/flux`), `/tts`.
- Now: Flux or Whisper hears, Claude replies as a stream, and Deepgram Aura speaks, or Pocket TTS "alba" when that is running.

## Keep the same, so the comparison is fair
- **Reply length.** The owner asked for longer replies. A developed thought gets 70 to 120 words, about half a minute; "yeah, maybe" gets two or three sentences; up to 180 when asked to explain. Still one point per turn, with room to unfold, and no habit of ending on a question. Use `TURN_TAKING` as it stands; if you think it should change, propose it separately.
- **Layout.** The circle never moves into the controls however long the words are, and the reply stays readable above End. `npm run test:ui` checks this.
- **Saving.** Ending a talk still saves the transcript and updates the notes (`wrap`).

## What to improve
Faster replies, fewer interruptions while the speaker is thinking, reliable interrupting by the speaker, a more natural voice. In recent tests the first sentence of text took about 2 to 5 seconds to arrive. Running costs must stay low: ElevenLabs was ruled out as too expensive. Propose the approach and its cost per conversation before building.

## Please don't
- Run `deploy/deploy.py`: it replaces the live app. The owner will have a separate test copy set up.
- Change how or where anything is stored.
- Commit keys or personal content, or ask for the Jabber key. This repository is public, and that key opens a private diary.
- Push to `main` or to `claude/margin-prototype-as2x2q`.

Before you finish, run `npm test` and `npm run test:ui` from `margin/`, and leave a short summary here: what you changed, what it costs, and what you could not test.
