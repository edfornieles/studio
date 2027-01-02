#!/usr/bin/env python3
"""The pictures in an article or PDF, for the Read page. No AI, so it costs nothing.

Finds each picture and the words just before it, and stores small JPEGs beside the audiobook, privately:
library/<book>/pic-N.jpg and library/<book>/pictures.json = [{file, w, h, caption, sec, at}], where `at`
counts characters into that chapter's stored text. The narrator runs it after each book; by hand, for a
book already in the library:

    python generator/pictures.py <book-id> --url <article>     (or nothing, for a book with a PDF)
"""
import argparse
import io
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
UA = "Mozilla/5.0 (compatible; JabberReader/1.0; personal listening app)"
MOST, EDGE = 200, 1400  # pictures per book; longest side in pixels
JUNK = re.compile(r"logo|icon|avatar|sprite|pixel|badge|emoji|gravatar|advert|banner-ad|\.svg|\.gif(\?|$)|^data:", re.I)
flat = lambda s: re.sub(r"\s+", " ", s or "").strip()


class Words:
    """The book's words as one run of letters and digits, to find where a passage sits."""
    def __init__(self, texts):  # [(section id, text)]
        self.keys, self.where = [], []
        for sid, text in texts:
            for i, ch in enumerate(flat(text)):
                if ch.isalnum():
                    for c in ch.lower():
                        self.keys.append(c); self.where.append((sid, i + 1))
        self.run = "".join(self.keys)

    def end(self, passage, after=0):
        """Where the passage ends, as an index into the run, or None. Tries its last words, then fewer."""
        k = "".join(c for c in flat(passage).lower() if c.isalnum())
        for n in (60, 35, 22):
            if len(k) >= n or n == 22 and len(k) > 14:
                i = self.run.find(k[-n:], after)
                if i >= 0:
                    return i + len(k[-n:])
        return None


def shrink(data):
    from PIL import Image, ImageOps
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
    if min(im.size) < 180 or max(im.size) < 300 or max(im.size) / min(im.size) > 6:
        return None
    if im.mode not in ("RGB", "L"):
        im = im.convert("RGBA"); back = Image.new("RGBA", im.size, "white"); back.alpha_composite(im); im = back.convert("RGB")
    im.thumbnail((EDGE, EDGE)); out = io.BytesIO(); im.save(out, "JPEG", quality=82, optimize=True)
    return out.getvalue(), im.size


def from_page(html, url, words):
    """[(place in the words, picture address, caption)] for a web page."""
    import lxml.html
    doc = lxml.html.fromstring(html)
    for bad in doc.xpath("//script|//style|//nav|//footer|//aside|//noscript|//form"):
        if bad.getparent() is not None:
            bad.drop_tree()
    blocks, last = [], 0
    nodes = list(doc.iter())
    order = {el: n for n, el in enumerate(nodes)}
    for el in nodes:
        if el.tag in ("p", "li", "blockquote", "h2", "h3", "h4", "div") and not (el.tag == "div" and el.xpath(".//p|.//div|.//img")):
            t = flat(el.text_content())
            at = words.end(t, last) if len(t) > 40 else None
            if at is not None and not el.xpath("ancestor::figcaption"):
                blocks.append((order[el], el, at, len(t))); last = at
    if not blocks:
        return []
    # The article is the smallest part of the page holding nearly all its paragraphs.
    total, held = sum(b[3] for b in blocks), {}
    for _, el, _, n in blocks:
        for a in el.iterancestors():
            held[a] = held.get(a, 0) + n
    art = max((a for a, n in held.items() if n >= total * .85), key=lambda a: order[a])
    first, end = blocks[0][0], blocks[-1][0]
    inside = set(art.iter("img"))
    out, seen, lead = [], set(), None
    for el in nodes:
        if el.tag != "img":
            continue
        src = ""
        for s in [el.get("data-srcset"), el.get("srcset")] + [x.get("srcset") for x in el.xpath("parent::picture/source")]:
            sizes = [(float(m[2]), m[1]) for m in re.finditer(r"(\S+)\s+(\d+(?:\.\d+)?)w", s or "")]
            if sizes:
                src = next((u for w, u in sorted(sizes) if w >= 1000), max(sizes)[1]); break
        src = src or el.get("data-src") or el.get("data-lazy-src") or el.get("data-original") or el.get("src") or ""
        if not src or JUNK.search(src.rsplit("/", 1)[-1]) or JUNK.search(el.get("class") or "") or re.search(r"/svgs?/", src):
            continue
        if any(re.fullmatch(r"\d+(px)?", el.get(k) or "") and int(re.sub(r"\D", "", el.get(k))) < 120 for k in ("width", "height")):
            continue
        src = urllib.parse.urljoin(url, src)
        stem = re.sub(r"-\d+x\d+(?=\.\w+$)|@\dx", "", urllib.parse.unquote(src).split("?")[0].rsplit("/", 1)[-1])
        if stem in seen:
            continue
        fig = next(iter(el.xpath("ancestor::figure[1]")), None)
        cap = flat(" ".join(c.text_content() for c in fig.xpath(".//figcaption"))) if fig is not None else ""
        box = fig
        if not cap:  # a caption that isn't marked as one: short words sharing a box with just this picture
            box = el
            for a in list(el.iterancestors())[:4]:
                if len(a.xpath(".//img")) > 1 or any(b in set(a.iter()) for _, b, _, _ in blocks):
                    break
                box = a
            t = flat(box.text_content()); cap = t if 3 < len(t) < 300 else ""
        cap = cap or (flat(el.get("alt")) if len(flat(el.get("alt"))) > 12 else "")
        pos = order[el]
        if pos < first:  # only the picture at the head of the article, nearest its first words
            lead = (0, src, cap if fig is not None else "", stem)  # text near it is the standfirst
            continue
        # After the last words come captioned pictures, but also promotions, which are links.
        if el not in inside or (pos > end and ((fig is None and not cap) or el.xpath("ancestor::a") or (box is not None and box.xpath(".//a|.//button|.//input")))):
            continue
        seen.add(stem); out.append((max(b[2] for b in blocks if b[0] < pos), src, cap))
    if lead and lead[3] not in seen:
        out.insert(0, lead[:3])
    return out


def from_pdf(path, words):
    """[(place in the words, JPEG, size, caption)] for a PDF, skipping covers and scanned whole pages."""
    import pypdfium2 as pdfium
    pdf, out, last = pdfium.PdfDocument(str(path)), [], 0
    for n, page in enumerate(pdf):
        W, H = page.get_size()
        boxes = []
        for o in page.get_objects(filter=[3], max_depth=4):
            l, b, r, t = o.get_bounds() if hasattr(o, "get_bounds") else o.get_pos()
            l, b, r, t = max(0, l), max(0, b), min(W, r), min(H, t)
            if r - l < 20 or t - b < 20:
                continue
            for k in list(boxes):  # a picture stored in strips or tiles is one picture
                if l < k[2] + 3 and k[0] < r + 3 and b < k[3] + 3 and k[1] < t + 3:
                    boxes.remove(k); l, b, r, t = min(l, k[0]), min(b, k[1]), max(r, k[2]), max(t, k[3])
            boxes.append([l, b, r, t])
        tp = page.get_textpage()
        text = tp.get_text_bounded()
        for l, b, r, t in sorted(boxes, key=lambda x: -x[3]):
            if (r - l) < W * .18 or (t - b) < H * .07 or (r - l) * (t - b) > W * H * .85:
                continue
            above = flat(tp.get_text_bounded(left=0, bottom=t - 2, right=W, top=H))
            at = None
            for tail in (above, above[:-80], above[:-200]):  # a running head or a caption above may not be in the book's text
                at = words.end(tail, max(0, last - 3000)) if len(tail) > 30 else None
                if at is not None:
                    break
            if at is None:  # nothing readable above it: just before the page's first words
                lines = [x for x in re.split(r"[\r\n]+", text) if len(x) > 45]
                hit = next((h for h in (words.end(x, max(0, last - 3000)) for x in lines[:6]) if h is not None), None)
                at = max(last, hit - 60) if hit is not None else last
            last = max(last, at)
            under = flat(tp.get_text_bounded(left=max(0, l - 30), bottom=max(0, b - 70), right=min(W, r + 30), top=b + 2))
            m = re.match(r"(fig(ure|\.)?|plate|photo|image|illustration|table|chart)\b.{0,220}", under, re.I)
            big = EDGE / max(r - l, t - b)
            im = page.render(scale=min(4, big), crop=(l, b, W - r, H - t)).to_pil().convert("RGB")
            lo, hi = im.convert("L").getextrema()
            if hi - lo < 25:  # blank
                continue
            buf = io.BytesIO(); im.save(buf, "JPEG", quality=82, optimize=True)
            out.append((at, buf.getvalue(), im.size, m[0] if m else ""))
    return out


def save(book_id, get, put, html=None, url="", pdf=None):
    """Find, store and list a book's pictures. Returns how many."""
    man = json.loads(get(f"library/{book_id}/manifest.json"))
    texts = [(s["id"], (get(f"library/{book_id}/text/{s['id']}.txt") or b"").decode()) for s in man["sections"] if s.get("kind") != "notes"]
    words = Words(texts)
    if pdf:
        found = from_pdf(pdf, words)
    else:
        def grab(x):
            try:
                src = urllib.parse.quote(x[1], safe=":/?&=%#+,;@!$'()*~")
                def load(u):
                    with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": UA, "Referer": url}), timeout=40) as r:
                        return r.read(25_000_000)
                try:
                    data = load(src)
                except urllib.error.HTTPError as e:
                    if e.code not in (401, 403, 429, 451):
                        raise
                    data = load("https://web.archive.org/web/2id_/" + src)  # the newest archived copy
                small = shrink(data)
                return small and (x[0], *small, x[2])
            except Exception as e:
                print("picture skipped:", x[1][:120], repr(e)[:100], flush=True)
        with ThreadPoolExecutor(6) as pool:
            found = [x for x in pool.map(grab, from_page(html, url, words)[:MOST]) if x]
    if len(found) > MOST:
        print(f"{len(found)} pictures; keeping the first {MOST}", flush=True)
    rows = []
    for n, (at, data, size, cap) in enumerate(found[:MOST], 1):
        sid, pos = words.where[min(at, len(words.where)) - 1] if at else (texts[0][0], 0)
        put(f"library/{book_id}/pic-{n}.jpg", data, "image/jpeg")
        rows.append({"file": f"pic-{n}.jpg", "w": size[0], "h": size[1], "caption": cap[:400], "sec": sid, "at": pos})
    if rows:
        put(f"library/{book_id}/pictures.json", json.dumps(rows, ensure_ascii=False).encode(), "application/json")
    return len(rows)


if __name__ == "__main__":
    import importlib.util
    ap = argparse.ArgumentParser(); ap.add_argument("book"); ap.add_argument("--url"); ap.add_argument("--dry", help="folder: write there, not to the library")
    a = ap.parse_args()
    spec = importlib.util.spec_from_file_location("inbox", HERE / "process-inbox.py"); inbox = importlib.util.module_from_spec(spec); spec.loader.exec_module(inbox)
    ns = inbox.namespace(); get = lambda k: inbox.kv_get(ns, k)
    def put(k, d, t):
        if a.dry:
            p = Path(a.dry) / k; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(d)
        else:
            inbox.kv_put(ns, k, d, t)
    if a.url:
        html, kind = inbox.fetch_any(a.url)
        print(a.book, save(a.book, get, put, html=html, url=a.url), "pictures")
    else:
        import tempfile
        f = Path(tempfile.mkdtemp()) / "book.pdf"; f.write_bytes(get(f"library/{a.book}/book.pdf"))
        print(a.book, save(a.book, get, put, pdf=f), "pictures")
