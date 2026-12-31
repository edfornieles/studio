#!/usr/bin/env python3
"""Put a Google Drive backup (journal/backup.gs) back into Jabber.

    python3 deploy/restore.py jabber-2026-12-31.zip            # what would change
    python3 deploy/restore.py jabber-2026-12-31.zip --write    # put it back
    python3 deploy/restore.py "Audio and files" --write        # recordings and audiobooks
    python3 deploy/restore.py jabber-….zip --only library/_journal/

Shows new and different files first and writes nothing without --write. Files in Jabber
that aren't in the backup are left alone.
"""
import argparse, sys, urllib.error, urllib.request, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from deploy import API, TOKEN, call, must, namespace  # noqa: E402

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("backup"); ap.add_argument("--write", action="store_true"); ap.add_argument("--only", default="library/")
args = ap.parse_args()
src = Path(args.backup)
if src.is_dir():
    files = {p.relative_to(src).as_posix(): p.read_bytes for p in src.rglob("*") if p.is_file()}
else:
    z = zipfile.ZipFile(src); data = {n: z.read(n) for n in z.namelist() if not n.endswith("/")}
    files = {n: (lambda n=n: data[n]) for n in data}
files = {n: f for n, f in files.items() if n.startswith("library/") and n.startswith(args.only)}
url = f"{API}/storage/kv/namespaces/{namespace()}/values/"
key = lambda n: url + urllib.request.quote(n, safe="")


def state(n):
    req = urllib.request.Request(key(n)); req.add_header("Authorization", f"Bearer {TOKEN}")
    try:
        with urllib.request.urlopen(req) as r:
            return n, "same" if r.read() == files[n]() else "different"
    except urllib.error.HTTPError as e:
        if e.code == 404: return n, "missing"
        raise


with ThreadPoolExecutor(8) as ex:
    states = dict(ex.map(state, sorted(files)))
todo = [n for n, s in states.items() if s != "same"]
for n in todo: print(f"{states[n]:9} {n}")
print(f"{len(files)} files in the backup, {len(todo)} to put back")
if args.write:
    for n in todo: must(call("PUT", key(n), files[n](), "application/octet-stream"), f"restore {n}")
    print("done")
