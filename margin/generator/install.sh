#!/bin/bash
# Installs Jabber's narrator on a Mac (Apple silicon). It starts by itself when you log in, and
# turns anything added in Jabber into an audiobook while the Mac is on. Free: the voice runs here.
#
#   curl -fsSL https://jabber.edfornieles.com/generator/install.sh | bash
#
# Everything goes in one folder. Run it again to update. To remove it:
#   curl -fsSL https://jabber.edfornieles.com/generator/install.sh | bash -s -- --remove
set -euo pipefail
main() {
SITE="https://jabber.edfornieles.com"; UA="JabberNarrator/1.0"
DIR="${JABBER_NARRATOR_DIR:-$HOME/Library/Application Support/Jabber Narrator}"
LABEL="com.edfornieles.jabber-narrator"; PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
say() { printf '\n%s\n' "$*"; }
mac() { [ "$(uname)" = Darwin ]; }

if [ "${1:-}" = --remove ]; then
  if mac; then launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true; rm -f "$PLIST"; fi
  rm -rf "$DIR"; say "The narrator is removed. Your audiobooks are still in Jabber."; exit 0
fi
if mac && [ "$(uname -m)" != arm64 ]; then say "This Mac has an Intel chip, which the voice no longer supports. Nothing was installed."; exit 1; fi

if mac && [ "$(sw_vers -productVersion | cut -d. -f1)" -lt 14 ]; then say "This needs macOS 14 or newer (this Mac has $(sw_vers -productVersion)). Nothing was installed."; exit 1; fi

mkdir -p "$DIR/app/generator" "$DIR/app/deploy" "$DIR/app/js" "$DIR/bin" "$DIR/work"; chmod 700 "$DIR"; cd "$DIR"
if [ ! -s key ]; then
  key="${JABBER_KEY:-}"
  if [ -z "$key" ]; then printf 'Your Jabber key (it stays hidden as you paste it): ' > /dev/tty; read -rs key < /dev/tty; echo > /dev/tty; fi
  # Swapped for a key that only opens the inbox and audiobooks; yours isn't kept here.
  got=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - -A "$UA" -X POST "$SITE/library/_narrator/join")
  new=$(printf '%s' "$got" | sed -n 's/.*"key":"\(n_[0-9a-f]*\)".*/\1/p')
  [ -n "$new" ] || { say "Jabber didn't accept that key. Run this again to retry."; exit 1; }
  (umask 077; printf '%s' "$new" > key)
fi

say "1/3 Getting the narrator…"
for f in generator/process-inbox.py generator/pictures.py generator/run-book.py generator/generate.py generator/tts_engines.py generator/requirements.txt generator/pdf-to-book.mjs js/extract.js; do
  curl -fsS -A "$UA" "$SITE/$f" -o "app/$f"; done
curl -fsS -A "$UA" "$SITE/generator/deploy.py" -o app/deploy/deploy.py
echo '{"type":"module"}' > app/package.json
if [ ! -d pdf/node_modules/pdfjs-dist ]; then
  mkdir -p pdf/node_modules/pdfjs-dist
  curl -fsSL https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-3.11.174.tgz | tar -xz -C pdf/node_modules/pdfjs-dist --strip-components 1
fi

say "2/3 Getting the voice (about 1 GB, a few minutes the first time)…"
export UV_PYTHON_INSTALL_DIR="$DIR/python" UV_CACHE_DIR="$DIR/cache"
[ -x bin/uv ] || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$DIR/bin" UV_NO_MODIFY_PATH=1 INSTALLER_NO_MODIFY_PATH=1 sh > /dev/null 2>&1
[ -x venv/bin/python ] || bin/uv venv -q --python 3.12 venv
bin/uv pip install -q --python venv/bin/python --only-binary :all: -r app/generator/requirements.txt
ln -sf "$(venv/bin/python -c 'import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())')" bin/ffmpeg
ln -sf "$(venv/bin/python -c 'import nodejs_wheel, pathlib; print(pathlib.Path(nodejs_wheel.__file__).parent / "bin" / "node")')" bin/node
cat > run.sh <<'RUN'
#!/bin/bash
cd "$(dirname "$0")"; export PATH="$PWD/bin:/usr/bin:/bin:/usr/sbin:/sbin" JABBER_NARRATOR_KEY="$(cat key)" HF_HOME="$PWD/voice" PYTHONUNBUFFERED=1
[ -f log.txt ] && [ "$(wc -c < log.txt)" -gt 5000000 ] && : > log.txt
exec venv/bin/python app/generator/process-inbox.py --pdfjs-dir "$PWD/pdf" --work "$PWD/work" "$@"
RUN
chmod +x run.sh
printf 'import sys; sys.path.insert(0, "app/generator")\nfrom tts_engines import PocketEngine\nprint("voice ready:", len(PocketEngine("alba").synth("Ready when you are.")[0]) > 9000)\n' | HF_HOME="$DIR/voice" venv/bin/python - 2>/dev/null | grep "voice ready: True" \
  || { say "The voice didn't start. Nothing is running yet; run this again, or ask Claude."; exit 1; }
bin/uv cache clean -q || true

say "3/3 Starting it…"
if mac; then
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$DIR/run.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>Nice</key><integer>5</integer>
  <key>StandardOutPath</key><string>$DIR/log.txt</string>
  <key>StandardErrorPath</key><string>$DIR/log.txt</string>
</dict></plist>
XML
  launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
  for i in 1 2 3 4 5; do launchctl bootstrap "gui/$UID" "$PLIST" 2>/dev/null && break; sleep 2; done
  for i in $(seq 30); do grep -q "watching the inbox" log.txt 2>/dev/null && launchctl print "gui/$UID/$LABEL" 2>/dev/null | grep -q "state = running" && ok=1 && break; sleep 1; done
  [ -n "${ok:-}" ] || { say "It's installed but didn't start. Tell Claude what this says:"; tail -5 log.txt 2>/dev/null; exit 1; }
  say "Done. The narrator is running, and starts by itself whenever this Mac is on and you're logged in."
else say "Installed. Start it with: $DIR/run.sh"; fi
}
main "$@"
