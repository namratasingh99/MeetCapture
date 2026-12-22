"""
Static & Structural Validation Suite for MeetCapture Chrome Extension.
Verifies Manifest V3 schema, icon assets, HTML script/style references,
ES module import/export consistency, and absence of external network calls.
"""

import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_manifest_v3():
    manifest_path = ROOT / "manifest.json"
    assert manifest_path.exists(), "manifest.json missing"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))

    assert data["manifest_version"] == 3, "Must use Manifest V3"
    assert data["name"], "Extension name missing"
    assert data["version"], "Version missing"

    required_perms = {"offscreen", "tabCapture", "desktopCapture", "tabs", "storage", "downloads"}
    perms = set(data.get("permissions", []))
    missing = required_perms - perms
    assert not missing, f"Missing required MV3 permissions: {missing}"

    sw = data.get("background", {})
    assert sw.get("service_worker") == "background/service-worker.js"
    assert sw.get("type") == "module"

    popup = data.get("action", {}).get("default_popup")
    assert (ROOT / popup).exists(), f"Popup file missing: {popup}"

    content_scripts = data.get("content_scripts", [])
    assert any(
        "https://meet.google.com/*" in cs.get("matches", [])
        and "content/meet-camera-bubble.js" in cs.get("js", [])
        for cs in content_scripts
    ), "Missing meet.google.com camera bubble content script"
    assert (ROOT / "content" / "meet-camera-bubble.js").exists()
    assert (ROOT / "floating-controls" / "floating-controls.html").exists()
    assert (ROOT / "js" / "pip-controls.js").exists()

    popup_html = (ROOT / "popup" / "popup.html").read_text(encoding="utf-8")
    assert 'id="saved-box"' not in popup_html, "Saved banner must be removed from popup.html"
    assert 'id="btn-download-latest"' not in popup_html, "Download-latest button must be removed from popup.html"

    popup_js = (ROOT / "popup" / "popup.js").read_text(encoding="utf-8")
    assert "savedBox" not in popup_js, "Saved banner logic must be removed from popup.js"
    assert "btn-download-latest" not in popup_js

    for size, rel in data.get("icons", {}).items():
        assert (ROOT / rel).exists(), f"Icon {size} missing: {rel}"


def test_all_html_references():
    html_files = list(ROOT.rglob("*.html"))
    assert len(html_files) >= 5, f"Expected >=5 HTML files, found {len(html_files)}"

    attr_re = re.compile(r'(?:src|href)=["\']([^"\']+)["\']')
    for html_path in html_files:
        content = html_path.read_text(encoding="utf-8")
        for ref in attr_re.findall(content):
            if ref.startswith(("http://", "https://", "data:", "#")):
                raise AssertionError(f"External/unexpected reference in {html_path}: {ref}")
            clean = ref.split("?")[0]
            target = (html_path.parent / clean).resolve()
            assert target.exists(), f"Broken local reference '{ref}' in {html_path.relative_to(ROOT)}"


def test_es_module_imports_and_no_remote_urls():
    js_files = list(ROOT.rglob("*.js"))
    assert len(js_files) >= 10, f"Expected >=10 JS files, found {len(js_files)}"

    import_re = re.compile(r"""import\s+(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]""")
    forbidden_fetch_re = re.compile(r"""\bfetch\s*\(\s*['"]https?://""")

    for js_path in js_files:
        src = js_path.read_text(encoding="utf-8")
        for mod in import_re.findall(src):
            target = (js_path.parent / mod).resolve()
            assert target.exists(), f"Broken ES import '{mod}' in {js_path.relative_to(ROOT)}"
        assert not forbidden_fetch_re.search(src), f"External fetch detected in {js_path}"


def test_required_apis_and_features_present():
    sw = (ROOT / "background" / "service-worker.js").read_text(encoding="utf-8")
    assert "chrome.offscreen.createDocument" in sw
    assert "chrome.tabCapture.getMediaStreamId" in sw
    assert "chrome.desktopCapture.chooseDesktopMedia" in sw
    assert "Recording Started" not in sw, "Start notification must be removed"
    assert "Recording Paused" not in sw, "Pause notification must be removed"
    assert "Recording Resumed" not in sw, "Resume notification must be removed"
    assert "Recording saved locally" in sw
    assert "meet\\.google\\.com" in (ROOT / "js" / "constants.js").read_text(encoding="utf-8")

    rec = (ROOT / "js" / "recorder.js").read_text(encoding="utf-8")
    assert "MediaRecorder" in rec
    assert "saveChunk" in rec

    consts = (ROOT / "js" / "constants.js").read_text(encoding="utf-8")
    assert "MediaRecorder.isTypeSupported" in consts

    audio = (ROOT / "js" / "audio-manager.js").read_text(encoding="utf-8")
    assert "AudioContext" in audio or "createMediaStreamSource" in audio

    storage = (ROOT / "js" / "storage-manager.js").read_text(encoding="utf-8")
    assert "indexedDB.open" in storage
    assert "chrome.storage.local" in storage


if __name__ == "__main__":
    test_manifest_v3()
    test_all_html_references()
    test_es_module_imports_and_no_remote_urls()
    test_required_apis_and_features_present()
    print("All static & structural validation checks passed.")
