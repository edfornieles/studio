#!/usr/bin/env python3
"""Turn links and PDFs dropped into Jabber's inbox into books.

Runs on whatever machine does the narration (a Claude Code cloud session now,
or the Mac, see install.sh). It polls the private inbox, and for each new item:
  1. PDF: extracts text by bookmarks (or ~15-minute parts) with pdf-to-book.mjs
     link: fetches the page and extracts the article text (trafilatura);
           a link to a PDF is treated as a PDF
  2. narrates it with run-book.py (any TTS engine) and publishes it to the library
  3. reports progress back, which the Library screen shows

    python generator/process-inbox.py --pdfjs-dir <folder with node_modules/pdfjs-dist> [--once]
        [engine options, e.g. --engine fish --fish-voice ...]

A narrator that stops halfway loses nothing: items it was working on are picked up again when
it restarts, or by another narrator after 45 minutes, and finished sections are kept.

Needs: pip install pocket-tts trafilatura pypdfium2 pillow; node; ffmpeg.
"""
import argparse
import json
import html as htmllib
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "deploy"))
from deploy import call, namespace, API, NARRATOR, UA as APP_UA  # noqa: E402
from tts_engines import add_engine_args  # noqa: E402

PREFIX = "library/_inbox/"
ns_global = None
MACHINE = re.sub(r"\.local$", "", platform.node())[:60] or "narrator"
STALE = 45 * 60 * 1000  # no news for this long: whoever had it has stopped
LOCK = threading.Lock()


class Retry(Exception):
    """Worth another go (network, sleep, a crash), unlike a page that can't be read."""
UA = "Mozilla/5.0 (compatible; JabberReader/1.0; personal listening app)"


def kv_keys(ns, prefix):
    res = call("GET", f"{API}/storage/kv/namespaces/{ns}/keys?prefix={urllib.request.quote(prefix)}&limit=1000")
    return [k["name"] for k in res.get("result") or []]


def _load_run_book():
    import importlib.util
    spec = importlib.util.spec_from_file_location("run_book", HERE / "run-book.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


kv_get = _load_run_book().kv_get  # raw bytes of a KV value, or None


def kv_put(ns, key, data, ctype="application/octet-stream"):
    return call("PUT", f"{API}/storage/kv/namespaces/{ns}/values/{urllib.request.quote(key, safe='')}", data, ctype)


def kv_delete(ns, key):
    return call("DELETE", f"{API}/storage/kv/namespaces/{ns}/values/{urllib.request.quote(key, safe='')}")


def update(ns, item, **fields):
    with LOCK:
        item.update(fields, updated=int(time.time() * 1000), machine=MACHINE)
        kv_put(ns, PREFIX + item["id"] + ".json", json.dumps(item).encode(), "application/json")
    print(f"[{item['id']}] {item['status']}: {item.get('detail', '')}", flush=True)


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40] or "book"


def split_parts(title, text, size=13000):
    """Split article text into ~15-minute parts on paragraph boundaries."""
    paras = [p.strip() for p in re.split(r"\n\s*\n|\n", text) if p.strip()]
    parts, cur = [], []
    for p in paras:
        if cur and sum(len(x) for x in cur) + len(p) > size:
            parts.append(cur); cur = []
        cur.append(p)
    if cur:
        parts.append(cur)
    if len(parts) == 1:
        return [{"title": title, "text": title + ".\n\n" + "\n\n".join(parts[0])}]
    return [{"title": f"Part {i}", "text": f"Part {i}.\n\n" + "\n\n".join(p)} for i, p in enumerate(parts, 1)]


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,application/pdf;q=0.9,*/*;q=0.8"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read(), r.headers.get("content-type", "")


def pdf_book(pdf_path, name, work, args):
    out = work / "book.json"
    subprocess.run(["node", str(HERE / "pdf-to-book.mjs"), str(pdf_path), str(out), "--no-filename-title"], cwd=args.pdfjs_dir, check=True,
                   capture_output=True, text=True)
    book = json.loads(out.read_text())
    meta_title = (book.get("title") or "").strip()
    if not meta_title or len(meta_title) < 4 or re.search(r"^title$|untitled|microsoft word|\.docx?$|\.pdf$", meta_title, re.I):
        book["title"] = re.sub(r"\.pdf$", "", name, flags=re.I).replace("_", " ").strip() or "Untitled"
    if len(book["sections"]) == 1 and book["sections"][0]["title"].startswith("Part 1"):  # one part: use the book's title
        sec = book["sections"][0]
        sec["title"] = book["title"]
        sec["intro"] = book["title"] + "."
        sec["text"] = book["title"] + "." + sec["text"][len("Part 1."):]
    import pypdfium2
    page = pypdfium2.PdfDocument(str(pdf_path))[0]
    page.render(scale=900 / max(page.get_size())).to_pil().convert("RGB").save(work / "cover.jpg", quality=85)
    out.write_text(json.dumps(book, ensure_ascii=False))
    return book, work / "cover.jpg"


def wayback(url):
    """Latest Internet Archive copy of a page (for sites that block automated downloads)."""
    api = "https://archive.org/wayback/available?url=" + urllib.request.quote(url.split("?")[0], safe="")
    with urllib.request.urlopen(urllib.request.Request(api, headers={"User-Agent": UA}), timeout=30) as r:
        snap = json.load(r).get("archived_snapshots", {}).get("closest")
    if not snap or not snap.get("available"):
        raise RuntimeError("no archived copy")
    ts = snap["timestamp"]
    raw = f"https://web.archive.org/web/{ts}id_/{url.split('?')[0]}"
    req = urllib.request.Request(raw, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read(), r.headers.get("content-type", "")


BLOCKED = ("This site blocks automatic downloads. On your phone: open the article, "
           "copy its text and use “Paste text” in Add, or in Safari use Share › Options › PDF and upload the PDF.")


def gutenberg_book(page, item, work):
    """A Project Gutenberg book, by its own chapters. None if it doesn't look like one."""
    page = re.split(r"\*\*\* ?END OF TH|id=.pg-footer", page)[0]
    text_of = lambda h: re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", " ", h))).strip()
    heads = list(re.finditer(r"<h([1-4])[^>]*>(.*?)</h\1>", page, re.S))
    marked = [m for m in heads if re.match(r"(chapter|book|part|letter|act|preface|introduction|prologue|epilogue|[ivxlc]+\.?$|[ivxlc]+\. |\d+\.)", text_of(m[2]), re.I)]
    if len(marked) < 3:
        return None
    level = min(("1234"), key=lambda n: -sum(m[1] == n for m in marked))
    marked = [m for m in marked if m[1] == level]
    secs = []
    for m, nxt in zip(marked, marked[1:] + [None]):
        paras = [text_of(re.sub(r"<(sup|span class=.pagenum)[^>]*>.*?</(sup|span)>", "", p, flags=re.S)).replace("—", " – ")
                 for p in re.findall(r"<p[^>]*>(.*?)</p>", page[m.end():nxt.start() if nxt else len(page)], re.S)]
        paras = [re.sub(r" {2,}", " ", p) for p in paras if p]
        size = sum(map(len, paras))
        if size < 300:
            continue
        title = text_of(m[2]).strip(" .")
        if re.search(r"[A-Z’' ]{6}", title):  # printed in capitals
            small = {"a", "the", "of", "and", "at", "in", "to", "on", "for"}
            title = " ".join(w if re.fullmatch(r"[IVXLC]+\.?", w) else w.lower() if k and w.lower() in small else w.capitalize() for k, w in enumerate(title.split()))
        groups, cur, want = [], [], size / -(-size // 72000)  # about an hour at most
        for p in paras:
            cur.append(p)
            if sum(map(len, cur)) >= want:
                groups.append(cur); cur = []
        if cur:
            groups.append(cur)
        for k, g in enumerate(groups, 1):
            t = title + (f", part {k}" if len(groups) > 1 else "")
            secs.append({"title": t, "intro": t + ".", "text": t + ".\n\n" + "\n\n".join(g)})
    if len(secs) < 3:
        return None
    found = item.get("found") or {}
    book = {"title": found.get("title") or item.get("title") or item["name"], "author": found.get("author") or "", "source": item["url"], "sections": secs, "notes": []}
    (work / "book.json").write_text(json.dumps(book, ensure_ascii=False))
    return book


def fetch_any(url):
    try:
        return fetch(url)
    except urllib.error.HTTPError as e:
        if e.code not in (401, 403, 429, 451):
            raise
        print(f"Site refused the download ({e.code}); trying an archived copy", flush=True)
        try:
            return wayback(url)
        except Exception:
            raise RuntimeError(BLOCKED) from None


def url_book(item, work, args):
    data, ctype = fetch_any(item["url"])
    if "pdf" in ctype or data[:5] == b"%PDF-":
        pdf = work / "source.pdf"
        pdf.write_bytes(data)
        return (*pdf_book(pdf, item["url"].rstrip("/").split("/")[-1] or "Document.pdf", work, args), pdf)
    import trafilatura
    html = data.decode("utf-8", "replace")
    if "gutenberg.org" in item["url"]:
        book = gutenberg_book(html, item, work)
        if book:
            return book, None, None
    text = trafilatura.extract(html, url=item["url"], include_comments=False, include_tables=False, favor_precision=True)
    if not text or len(text) < 300:
        raise RuntimeError("Couldn’t find readable article text on that page (it may need a login or JavaScript).")
    meta = trafilatura.extract_metadata(html, default_url=item["url"])
    title = (meta.title if meta and meta.title else item["name"]).strip()
    author = (meta.author if meta and meta.author else "") or ""
    if not author or len(author.split()) > 6 or re.search(r"database|control|staff|admin", author, re.I):
        author = (meta.sitename if meta and meta.sitename else "") or ""
    text = re.sub(r"\[(?:\d+|[a-z]|citation needed|note \d+)\]", "", text)  # footnote markers aren't worth hearing
    book = {"title": title, "author": author, "source": item["url"], "sections": split_parts(title, text), "notes": []}
    (work / "book.json").write_text(json.dumps(book, ensure_ascii=False))
    return book, None, None


def text_book(item, work):
    text = (kv_get(ns_global, PREFIX + item["id"] + ".txt") or b"").decode("utf-8", "replace")
    text = re.sub(r"\[(?:\d+|[a-z])\]", "", text)
    title = item.get("title") or item["name"]
    book = {"title": title, "author": "", "sections": split_parts(title, text), "notes": []}
    (work / "book.json").write_text(json.dumps(book, ensure_ascii=False))
    return book, None, None


def add_pictures(ns, item, book_id):
    """The article's or PDF's pictures, for reading it on the page. The audiobook never depends on them."""
    try:
        import pictures
        get, put = (lambda k: kv_get(ns, k)), (lambda k, d, t: kv_put(ns, k, d, t))
        pdf, n = kv_get(ns, f"library/{book_id}/book.pdf"), 0
        if pdf:
            with tempfile.TemporaryDirectory() as d:
                (Path(d) / "book.pdf").write_bytes(pdf)
                n = pictures.save(book_id, get, put, pdf=Path(d) / "book.pdf")
        elif item.get("url") and "gutenberg.org" not in item["url"]:
            n = pictures.save(book_id, get, put, html=fetch_any(item["url"])[0], url=item["url"])
        print(f"[{item['id']}] {n} picture(s)", flush=True)
    except Exception as e:
        print(f"[{item['id']}] no pictures: {e!r}", flush=True)


def process(ns, item, args, engine_args):
    work = Path(args.work) / item["id"]
    work.mkdir(parents=True, exist_ok=True)
    pdf = cover = None
    update(ns, item, status="processing", detail="Reading it")
    prepared = kv_get(ns, PREFIX + item["id"] + ".book") if item.get("bookId") else None
    if prepared:  # started before, here or on another machine: carry on with the same chapters
        (work / "book.json").write_bytes(prepared)
        book = json.loads(prepared)
    elif item["kind"] == "pdf":
        pdf = work / "source.pdf"
        pdf.write_bytes(kv_get(ns, PREFIX + item["id"] + ".pdf"))
        book, cover = pdf_book(pdf, item["name"], work, args)
    elif item["kind"] == "text":
        book, cover, pdf = text_book(item, work)
    else:
        book, cover, pdf = url_book(item, work, args)
    if not book["sections"]:
        raise RuntimeError("No readable text found (scanned PDFs need OCR, which isn’t supported yet).")
    book_id = item.get("bookId") or slug(book["title"]) + "-" + item["id"][-4:]
    n = len(book["sections"]) + (1 if book.get("notes") else 0)
    if not prepared:
        kv_put(ns, PREFIX + item["id"] + ".book", (work / "book.json").read_bytes())
        if pdf:  # publish these now, so another machine could finish without them
            kv_put(ns, f"library/{book_id}/book.pdf", pdf.read_bytes(), "application/pdf")
        if cover and cover.exists():
            kv_put(ns, f"library/{book_id}/cover.jpg", cover.read_bytes(), "image/jpeg")
    update(ns, item, status="narrating", detail=f"Narrating {n} part{'s' if n > 1 else ''}", bookId=book_id, title=book["title"])
    for lock in (work / "audio").glob("*.lock"):
        lock.unlink()
    cmd = [sys.executable, str(HERE / "run-book.py"), str(work / "book.json"), "--id", book_id, "--work", str(work / "audio")]
    proc = subprocess.Popen(cmd + engine_args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if sys.platform == "darwin":  # don't let the Mac doze off halfway through a book
        subprocess.Popen(["caffeinate", "-i", "-w", str(proc.pid)])
    stop = threading.Event()

    def still_here():
        while not stop.wait(600):
            try:
                update(ns, item)
            except Exception as e:
                print("couldn't report:", e, flush=True)
    threading.Thread(target=still_here, daemon=True).start()
    try:
        for line in proc.stdout:
            print(line, end="", flush=True)
            if line.startswith("DONE "):
                have = len([f for f in (work / "audio").glob("section-*.json")])
                try:
                    update(ns, item, detail=f"Narrating · {have} of {n} ready")
                except Exception as e:
                    print("couldn't report:", e, flush=True)
        if proc.wait() != 0:
            raise Retry("Narration stopped with an error; see the narrator log.")
    finally:
        stop.set()
        if proc.poll() is None:
            proc.terminate()
    add_pictures(ns, item, book_id)
    # Finished: the book is in the library; the inbox entry is no longer needed.
    time.sleep(2)  # let the last progress write land before deleting the entry
    for ext in (".pdf", ".txt", ".book", ".json"):
        kv_delete(ns, PREFIX + item["id"] + ext)
    shutil.rmtree(work, ignore_errors=True)
    print(f"[{item['id']}] ready as {book_id}", flush=True)


def waiting(ns, starting):
    """What needs doing: new items, and ones whose narrator has stopped."""
    now, out = time.time() * 1000, []
    for k in kv_keys(ns, PREFIX):
        if not k.endswith(".json"):
            continue
        i = json.loads(kv_get(ns, k) or b"{}")
        if i.get("status") == "queued" or (i.get("status") in ("processing", "narrating") and (
                now - i.get("updated", 0) > STALE or (starting and i.get("machine") == MACHINE))):
            out.append(i)
    return sorted(out, key=lambda i: i["created"])


def bell():
    """Changes when something is added. Cheap to ask, and it tells Jabber this narrator is on."""
    req = urllib.request.Request(f"{API}/bell?machine={urllib.request.quote(MACHINE)}",
                                 headers={"Authorization": f"Bearer {NARRATOR}", "User-Agent": APP_UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)["bell"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdfjs-dir", required=True, help="folder where `npm i pdfjs-dist@3.11.174` was run")
    ap.add_argument("--work", default=str(Path(tempfile.gettempdir()) / "jabber-inbox"))
    ap.add_argument("--once", action="store_true", help="process what is queued, then exit")
    ap.add_argument("--every", type=int, default=30, help="seconds between checks")
    add_engine_args(ap)
    args = ap.parse_args()
    engine_args = ["--engine", args.engine, "--voice", args.voice]
    if args.engine == "fish":
        engine_args += ["--fish-url", args.fish_url] + (["--fish-voice", args.fish_voice] if args.fish_voice else []) \
            + (["--fish-model", args.fish_model] if args.fish_model else [])

    global ns_global
    ns = ns_global = namespace()
    print(f"watching the inbox on {MACHINE}…", flush=True)
    starting, heard, looked, rang = True, None, 0, time.time()
    if NARRATOR:  # keep saying "on" during a long book too
        def ring():
            while True:
                time.sleep(600)
                try:
                    bell()
                except Exception:
                    pass
        threading.Thread(target=ring, daemon=True).start()
    while True:
        try:
            now = bell() if NARRATOR else None
            # Listing the inbox is limited on Cloudflare's free plan, so only when something changed (or twice an hour).
            # Its listing can lag a minute or more behind, so after a change look again every 45 s for five minutes.
            if now != heard:
                rang = time.time()
            if not NARRATOR or now != heard or time.time() - looked > (45 if time.time() - rang < 300 else 1800):
                items = waiting(ns, starting)
                starting = False
                for item in items:
                    try:
                        process(ns, item, args, engine_args)
                    except (RuntimeError, subprocess.CalledProcessError) as e:  # can't be read: say so on the phone
                        update(ns, item, status="failed", detail=str(e)[:300])
                    except Exception as e:
                        tries = item.get("tries", 0) + 1
                        print(f"[{item['id']}] try {tries}: {e!r}", flush=True)
                        if tries >= 4:
                            update(ns, item, status="failed", tries=tries, detail=f"Tried {tries} times: {e}"[:300])
                        else:
                            update(ns, item, status="queued", tries=tries, detail="Trying again shortly")
                            now = None
                heard, looked = now, time.time()
        except Exception as e:  # offline or just woken up: wait and look again
            print("will look again:", repr(e), flush=True)
            heard = None
        if args.once:
            break
        time.sleep(args.every)

if __name__ == "__main__":
    main()
