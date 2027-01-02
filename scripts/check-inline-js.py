#!/usr/bin/env python3
"""Syntax-check executable inline JavaScript in index.html with Node.js."""
from html.parser import HTMLParser
from pathlib import Path
import subprocess
import tempfile

class ScriptExtractor(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.scripts = []
        self.current = None
        self.skip = False

    def handle_starttag(self, tag, attrs):
        if tag.lower() != "script":
            return
        attrs = dict(attrs)
        script_type = (attrs.get("type") or "").lower()
        self.skip = "src" in attrs or script_type in {
            "application/json", "application/ld+json", "text/template"
        }
        self.current = [] if not self.skip else None

    def handle_data(self, data):
        if self.current is not None:
            self.current.append(data)

    def handle_endtag(self, tag):
        if tag.lower() == "script" and self.current is not None:
            self.scripts.append("".join(self.current))
            self.current = None
            self.skip = False

html = Path("index.html").read_text(encoding="utf-8")
parser = ScriptExtractor()
parser.feed(html)
if not parser.scripts:
    raise SystemExit("No inline JavaScript blocks found in index.html")

with tempfile.TemporaryDirectory() as directory:
    checked = 0
    for number, source in enumerate(parser.scripts, start=1):
        if not source.strip():
            continue
        path = Path(directory) / f"inline-{number}.js"
        path.write_text(source, encoding="utf-8")
        result = subprocess.run(
            ["node", "--check", str(path)],
            text=True,
            capture_output=True,
        )
        if result.returncode:
            print(f"JavaScript syntax error in inline script #{number}:")
            print(result.stdout)
            print(result.stderr)
            raise SystemExit(result.returncode)
        checked += 1
print(f"Passed: {checked} inline JavaScript block(s) in index.html")

# An older member session must sign out only this browser. A global sign-out here
# would also revoke the newly authenticated device's refresh token.
session_start = html.find("const verifyActiveSession=async()=>")
if session_start < 0:
    raise SystemExit("Missing verifyActiveSession session guard")
session_end = html.find("\\n};", session_start)
if session_end < 0:
    raise SystemExit("Could not locate end of verifyActiveSession")
session_guard = html[session_start:session_end]
if "signOut({scope:'local'})" not in session_guard or "signOut({scope:'global'})" in session_guard:
    raise SystemExit("Stale-session guard must sign out only the current browser")
print("Passed: stale member session invalidation is local-only")

