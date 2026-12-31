"""Read DRM-free EPUB and AZW3 files for Jabber's existing narration queue.

AZW3 conversion uses the standard Calibre ebook-convert executable. EPUBs
are read directly from the package spine, with no network access or extraction
of archive members to the filesystem.
"""
import io
import posixpath
import re
import shutil
import subprocess
import textwrap
import zipfile
from pathlib import Path
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

MAX_EXPANDED = 120 * 1024 * 1024
BLOCKS = {"p", "div", "section", "article", "li", "blockquote", "br", "hr",
          "h1", "h2", "h3", "h4", "h5", "h6", "tr", "dl", "dt", "dd"}
SKIP = {"head", "script", "style", "nav", "svg"}
FONT_OBFUSCATION = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}


def tag(node):
    return node.tag.rsplit("}", 1)[-1] if isinstance(node.tag, str) else ""


def children(node, name):
    return [child for child in node if tag(child) == name]


def first(node, name):
    return next((child for child in node.iter() if tag(child) == name), None)


def clean(text):
    return re.sub(r"\s+", " ", text or "").strip()


def path_at(base, href):
    """Resolve archive paths only, without following remote resources."""
    split = urlsplit(href)
    if split.scheme or split.netloc:
        return None
    path = posixpath.normpath(posixpath.join(posixpath.dirname(base), unquote(split.path)))
    if path.startswith(("/", "../")) or path in {".", ".."}:
        return None
    return path


def chapter_text(root):
    chunks = []
    heading = ""

    def walk(el):
        nonlocal heading
        name = tag(el)
        if name in SKIP or el.get("aria-hidden") == "true":
            return
        if name in {"h1", "h2", "h3"} and not heading:
            heading = clean("".join(el.itertext()))
        if name in BLOCKS:
            chunks.append("\n\n")
        chunks.append(el.text or "")
        for child in el:
            walk(child)
            chunks.append(child.tail or "")
        if name in BLOCKS:
            chunks.append("\n\n")

    body = first(root, "body")
    walk(body if body is not None else root)
    text = "\n\n".join(p for p in (clean(p) for p in re.split(r"\n\s*\n", "".join(chunks))) if p)
    return heading, text


def outline(z, manifest, opf_path):
    """Get chapter labels from EPUB2 NCX or EPUB3 navigation when available."""
    titles = {}
    for item in manifest.values():
        is_ncx = item.get("media-type") == "application/x-dtbncx+xml"
        is_nav = "nav" in item.get("properties", "").split()
        if not (is_ncx or is_nav):
            continue
        path = path_at(opf_path, item.get("href", ""))
        if not path or path not in z.namelist():
            continue
        try:
            node = ET.fromstring(z.read(path))
        except ET.ParseError:
            continue
        if is_ncx:
            for point in (e for e in node.iter() if tag(e) == "navPoint"):
                label, content = first(point, "navLabel"), first(point, "content")
                if label is not None and content is not None:
                    target = path_at(path, content.get("src", ""))
                    title = clean("".join(label.itertext()))
                    if target and title:
                        titles.setdefault(target, title)
        else:
            navs = [e for e in node.iter() if tag(e) == "nav"]
            toc = next((e for e in navs if "toc" in e.get("{http://www.idpf.org/2007/ops}type", "").split()), None)
            if toc is not None:
                for a in (e for e in toc.iter() if tag(e) == "a"):
                    target = path_at(path, a.get("href", ""))
                    title = clean("".join(a.itertext()))
                    if target and title:
                        titles.setdefault(target, title)
    return titles


def write_cover(z, manifest, metadata, opf_path, cover):
    cover_id = next((m.get("content") for m in children(metadata, "meta") if m.get("name") == "cover"), None)
    item = manifest.get(cover_id) or next((x for x in manifest.values() if "cover-image" in x.get("properties", "").split()), None)
    if item is None:
        return None
    path = path_at(opf_path, item.get("href", ""))
    if not path or path not in z.namelist():
        return None
    data = z.read(path)
    if data.startswith(b"\xff\xd8"):
        cover.write_bytes(data)
        return cover
    try:
        # Pillow is optional: without it, Jabber uses its typographic cover.
        from PIL import Image
        with Image.open(io.BytesIO(data)) as image:
            image.thumbnail((900, 900))
            image.convert("RGB").save(cover, "JPEG", quality=85)
        return cover
    except Exception:
        return None


def epub_book(path, name, work):
    """Return Jabber book.json data and an optional JPEG cover."""
    try:
        with zipfile.ZipFile(path) as z:
            members = z.infolist()
            if len(members) > 15000 or sum(x.file_size for x in members) > MAX_EXPANDED:
                raise RuntimeError("That ebook is too large after unpacking.")
            if any(x.flag_bits & 1 for x in members):
                raise RuntimeError("This ebook is encrypted. Upload a DRM-free copy.")
            names = set(z.namelist())
            if "META-INF/encryption.xml" in names:
                encryption = ET.fromstring(z.read("META-INF/encryption.xml"))
                methods = [e.get("Algorithm", "") for e in encryption.iter() if tag(e) == "EncryptionMethod"]
                if not methods or any(m not in FONT_OBFUSCATION for m in methods):
                    raise RuntimeError("This ebook is DRM-protected. Upload a DRM-free copy.")
            container = ET.fromstring(z.read("META-INF/container.xml"))
            rootfile = first(container, "rootfile")
            if rootfile is None:
                raise RuntimeError("The EPUB has no book package.")
            opf_path = rootfile.get("full-path", "")
            if not opf_path or opf_path not in names:
                raise RuntimeError("The EPUB book package is missing.")
            opf = ET.fromstring(z.read(opf_path))
            metadata = first(opf, "metadata")
            man = first(opf, "manifest")
            spine = first(opf, "spine")
            if metadata is None or man is None or spine is None:
                raise RuntimeError("The EPUB is missing its metadata or reading order.")
            meta = lambda kind: [clean("".join(e.itertext())) for e in children(metadata, kind) if clean("".join(e.itertext()))]
            title = (meta("title") or [Path(name).stem.replace("_", " ")])[0] or "Untitled"
            author = ", ".join(meta("creator"))
            manifest = {e.get("id"): e.attrib for e in children(man, "item")}
            labels = outline(z, manifest, opf_path)
            groups = []
            for ref in children(spine, "itemref"):
                if ref.get("linear") == "no":
                    continue
                item = manifest.get(ref.get("idref"), {})
                if "nav" in item.get("properties", "").split():
                    continue
                target = path_at(opf_path, item.get("href", ""))
                if not target or target not in names or item.get("media-type") not in {"application/xhtml+xml", "text/html"}:
                    continue
                root = ET.fromstring(z.read(target))
                heading, text = chapter_text(root)
                if not text:
                    continue
                label = labels.get(target) or heading
                if label:
                    groups.append([label, text])
                elif groups:
                    groups[-1][1] += "\n\n" + text
                else:
                    groups.append([title, text])
            sections = []
            for label, text in groups:
                if len(text) > 50_000:
                    # Keep longer chapters easily playable and safely below
                    # the generator's existing per-section audio size limit.
                    parts, current = [], ""
                    for para in text.split("\n\n"):
                        chunks = textwrap.wrap(para, width=40_000, break_long_words=True, break_on_hyphens=False) if len(para) > 40_000 else [para]
                        for chunk in chunks:
                            if current and len(current) + len(chunk) > 40_000:
                                parts.append(current)
                                current = ""
                            current += ("\n\n" if current else "") + chunk
                    if current:
                        parts.append(current)
                else:
                    parts = [text]
                for i, part in enumerate(parts, 1):
                    section_title = f"{label} — Part {i}" if len(parts) > 1 else label
                    if not part.startswith(label):
                        part = section_title + ".\n\n" + part
                    sections.append({"title": section_title, "text": part})
            if not sections or sum(len(s["text"]) for s in sections) < 100:
                raise RuntimeError("No readable ebook text found.")
            cover = write_cover(z, manifest, metadata, opf_path, work / "cover.jpg")
            return {"title": title, "author": author, "sections": sections, "notes": []}, cover
    except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
        raise RuntimeError("Couldn’t read this EPUB. Upload a valid, DRM-free ebook.") from exc


def ebook_book(path, name, work):
    if path.suffix.lower() == ".azw3":
        converter = shutil.which("ebook-convert")
        if not converter:
            mac = Path("/Applications/calibre.app/Contents/MacOS/ebook-convert")
            converter = str(mac) if mac.is_file() else None
        if not converter:
            raise RuntimeError("AZW3 needs Calibre on the narrator machine. Install Calibre or upload an EPUB instead.")
        epub = work / "converted.epub"
        epub.unlink(missing_ok=True)
        try:
            result = subprocess.run([converter, str(path), str(epub)], capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("AZW3 conversion took too long. Try an EPUB instead.") from exc
        if result.returncode or not epub.is_file():
            if "drm" in (result.stdout + result.stderr).lower():
                raise RuntimeError("This Kindle ebook is DRM-protected. Upload a DRM-free copy.")
            raise RuntimeError("Couldn’t convert the AZW3 file. Check that it is a valid DRM-free Kindle ebook.")
        path = epub
    return epub_book(path, name, work)
