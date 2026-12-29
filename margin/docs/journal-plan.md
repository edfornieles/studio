# Jabber Journal: plan

A place to talk to Claude, keep a journal, and remember what you read.
The aim is to read less, more slowly, and to keep what you read.
Remembering slowly beats not remembering at all.

## The idea in one paragraph

With *Coventry*, the one thing that stuck after the first read was the point you did a
memory exercise on. Jabber Journal makes that exercise the default. You speak, Claude
listens and picks out the one or two things worth keeping, and those come back to you on a
spacing schedule. Each time, you say them back from memory before you see them. When
listening to a book, the next chapter waits until you have said what stayed from the last
one.

## Three loops

### 1. Speak (the journal)
- One big record button. Talk for as long as you like, about your day, a book, or the work
  on Mother.
- The audio is transcribed (Whisper on Cloudflare Workers AI; the free tier covers
  roughly 200 minutes a day).
- Claude replies briefly, like a good listener: one question back, never a lecture. You
  can keep talking or stop.
- At the end, Claude suggests **keepers**: one to three points from what you said that are
  worth remembering. You accept them, edit them, or throw them away. Nothing becomes a
  keeper without your yes.
- Entries are dated and searchable. Claude can answer "what was I thinking about in
  March?"

### 2. Remember (retrieval)
- Each keeper becomes a **cue**, a prompt rather than a fact. For example: "Cusk on
  … what was the point about …?" The cue is written so you have to rebuild the idea
  yourself.
- Cues come back on a widening schedule: 1, 3, 7, 16, 35 and 90 days. Getting one right
  pushes it further out. Missing one brings it closer again.
- **You answer out loud** (free recall). Multiple choice is never used, because free
  recall is the exercise that worked.
  Claude compares your answer with the original, tells you generously what you kept, and
  names the one thing you lost.
- Exercises rotate so recall doesn't become rote:
  - **Say it back**: plain recall.
  - **Teach it**: explain it to someone who hasn't read the book.
  - **Make it yours**: connect it to something in your life or work.
  - **Picture it**: build a vivid image and place it somewhere you know. This is the
    memory-palace move, probably close to what you did with *Coventry*.
  - **Connect**: how does this idea talk to another keeper?
- The daily review is short: 3 to 5 cues, about 5 minutes, done before anything new.

### 3. Slow (pacing)
- **Recall before the next chapter.** When a chapter ends in Jabber, it asks "what
  stayed?" before playing the next one. Your spoken answer becomes that chapter's keeper.
  This is on by default, and you can switch it off per book.
- **A daily budget for new material** (for example 20 minutes). Reviews always come first.
- **The library counts what you kept, not what you finished.** It shows "12 ideas kept
  from *Source*" rather than "74%".
- The Reflect notes you already save in Jabber (Discuss / In my words / Quiz) can be
  turned into cues in one tap.

## A day with it
- **Morning (5 min):** open Jabber Journal and answer three cues out loud.
- **During the day:** listen to one chapter. At the end, say what stayed.
- **Evening (as long as you like):** talk. Accept a keeper or two.
- **Sunday:** a one-page letter from Claude covering what you kept this week, what keeps
  slipping, and the threads that connect.

A daily reminder can arrive as a notification. iPhone supports web push for Home Screen
apps, and a Cloudflare cron job sends it for free.

## Address

`jabber.journal.edfornieles.com` is two levels deep, and Cloudflare's free certificate
only covers one level (`*.edfornieles.com`). Two-level names need the $10/month Advanced
Certificate add-on. Options:

- **`journal.edfornieles.com`** (chosen, live): free, short, and served by the same Worker.
- **`jabber.edfornieles.com/journal`**: also free, and shares the same login.

Both can exist at once. Either way it is the same app underneath, so books, Reflect notes
and the journal feed one memory.

## Privacy
- The journal is the most private part. It is stored per listener in the same private KV
  store as the books (`library/_journal/<listener>/…`) and never leaves except to Claude
  (for replies and keepers) and Workers AI (for transcription).
- **Audio is kept** (your choice), next to the transcript, so you can hear yourself
  back, and so a recall answer can be replayed against the original entry. Speech is
  compressed to about 24 kbit/s, roughly 11 MB an hour. That fits KV's limit of
  25 MiB per file. Long-term the audio moves to Cloudflare R2, whose free tier is
  10 GB, about 900 hours. Any entry's audio can be deleted on its own.
- A later option is a separate journal passcode or Face ID (passkey), so someone holding
  the listening link can't read the journal.

## Build order
1. **Journal** (built): record → transcribe → Claude reply → keepers → dated entries. About a day
   of work.
2. **Cues and review**: the spacing schedule, spoken recall, gentle grading, and the
   5-minute morning session.
3. **Hook into Jabber books**: "what stayed?" at chapter end, Reflect notes → cues, and
   the "ideas kept" count.
4. **Rhythm**: daily notification, Sunday letter, search ("what did I think about X?"),
   and a memory map of how keepers connect.

## Cost
- Transcription: free within the Workers AI daily allowance.
- Claude: a few cents per journal entry or review session, using the key already saved in
  Settings.
- Hosting: unchanged, on the free Cloudflare plan.

## To start
- Tell me the *Coventry* point you remembered. It becomes the first cue, and we can test
  whether it is still there in a week.
- If you have *Coventry* as a PDF or ebook, add it to Jabber and we re-listen slowly, one
  essay at a time, with "what stayed?" on.
