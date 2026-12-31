"""Offline regression tests for the ebook reader. No real books or provider calls."""
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "generator"))
from ebooks import epub_book, ebook_book

CONTAINER = """<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>"""
OPF = """<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Invented Notes</dc:title><dc:creator>A. Writer</dc:creator></metadata><manifest>
<item id="toc" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="a" href="two.xhtml" media-type="application/xhtml+xml"/>
<item id="b" href="one.xhtml" media-type="application/xhtml+xml"/>
</manifest><spine><itemref idref="toc"/><itemref idref="b"/><itemref idref="a"/></spine></package>"""
TOC = """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="one.xhtml">First idea</a></li><li><a href="two.xhtml">Second idea</a></li></ol></nav></body></html>"""


def make_epub(path, encrypted=False):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("mimetype", "application/epub+zip")
        z.writestr("META-INF/container.xml", CONTAINER)
        z.writestr("OEBPS/book.opf", OPF)
        z.writestr("OEBPS/toc.xhtml", TOC)
        z.writestr("OEBPS/one.xhtml", '<html><body><h1>First idea</h1><p>' + 'A made-up paragraph about listening to the wind. ' * 5 + '</p></body></html>')
        z.writestr("OEBPS/two.xhtml", '<html><body><h1>Second idea</h1><p>' + 'A made-up paragraph about looking at a cloud. ' * 5 + '</p></body></html>')
        if encrypted:
            z.writestr("META-INF/encryption.xml", '<encryption><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></encryption>')


class EbookTests(unittest.TestCase):
    def test_epub_metadata_spine_and_chapters(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            path = work / "source.epub"
            make_epub(path)
            book, cover = epub_book(path, path.name, work)
            self.assertEqual(book["title"], "Invented Notes")
            self.assertEqual(book["author"], "A. Writer")
            self.assertEqual([s["title"] for s in book["sections"]], ["First idea", "Second idea"])
            self.assertIn("listening to the wind", book["sections"][0]["text"])
            self.assertIn("looking at a cloud", book["sections"][1]["text"])
            self.assertIsNone(cover)

    def test_drm_epub_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            path = work / "source.epub"
            make_epub(path, encrypted=True)
            with self.assertRaisesRegex(RuntimeError, "DRM-protected"):
                epub_book(path, path.name, work)

    def test_azw3_conversion_calls_calibre_then_reads_epub(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            path = work / "sample.azw3"
            path.write_bytes(b"synthetic")
            def convert(args, **kwargs):
                self.assertEqual(args[0], "/mock/ebook-convert")
                self.assertEqual(Path(args[1]), path)
                make_epub(Path(args[2]))
                from subprocess import CompletedProcess
                return CompletedProcess(args, 0, "", "")
            with patch("ebooks.shutil.which", return_value="/mock/ebook-convert"), patch("ebooks.subprocess.run", side_effect=convert):
                book, _ = ebook_book(path, path.name, work)
            self.assertEqual(len(book["sections"]), 2)

    def test_missing_or_invalid_package_fails_clearly(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            path = work / "bad.epub"
            path.write_bytes(b"not an ebook")
            with self.assertRaisesRegex(RuntimeError, "valid, DRM-free"):
                epub_book(path, path.name, work)


if __name__ == "__main__":
    unittest.main()
