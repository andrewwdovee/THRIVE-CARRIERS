#!/usr/bin/env python3
"""Build the deployable site folder (thrive-funnel/) for Cloudflare Pages.

The main page lives at the site root. Each entry in VARIANTS gets its own copy
at /<slug>/ (landing page + confirm page), built from the same source files,
with its own lead sheet (FORM_ENDPOINT) and calendar (CALENDLY_URL).
Edit sales-position.html / confirmed.html once and every copy picks it up.

Usage:  python3 scripts/build_funnel.py <output-dir>
"""
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://jointhrivecompanies.com"

VARIANTS = {
    "isaac": {
        "form_endpoint": "https://script.google.com/macros/s/AKfycbxaOQ6TSYkvBwAxq-0vxpqPYGTvvO-410sqsg6DXwizHn33gIfz_n6gnMzKWv67x6_X/exec",
        "calendly_url": "https://calendly.com/iparent22/new-meeting?hide_event_type_details=1&hide_gdpr_banner=1",
    },
    "jason": {
        "form_endpoint": "https://script.google.com/macros/s/AKfycbwTkD-YRUY5UFSuQiVDtKAuocaV_TXSAsHw9eZQiUMXUKC_r5MNu8Cq965hV8s-z2BV/exec",
        "calendly_url": "https://calendly.com/jknappy1013/initial-interview-for-sales-position?hide_event_type_details=1&hide_gdpr_banner=1",
    },
    "tristan": {
        "form_endpoint": "",  # Tristan's Google Sheet web app URL goes here
        "calendly_url": "",   # Tristan's Calendly link goes here
    },
}


def set_const(html, name, value):
    pattern = rf'(const {name} = )"[^"]*"'
    new, n = re.subn(pattern, lambda m: f'{m.group(1)}"{value}"', html, count=1)
    if n != 1:
        raise SystemExit(f"could not find const {name}")
    return new


def absolutize(html):
    """Point shared files at the site root so they work from /<slug>/."""
    html = html.replace('href="favicon.ico"', 'href="/favicon.ico"')
    html = html.replace('href="assets/', 'href="/assets/')
    html = html.replace('href="privacy.html"', 'href="/privacy.html"')
    return html


def build(out):
    out = Path(out)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    shutil.copy(ROOT / "sales-position.html", out / "index.html")
    for name in ("confirmed.html", "privacy.html", "favicon.ico"):
        shutil.copy(ROOT / name, out / name)
    shutil.copytree(ROOT / "assets", out / "assets")

    landing = (ROOT / "sales-position.html").read_text()
    confirmed = (ROOT / "confirmed.html").read_text()
    redirects = []
    for slug, cfg in VARIANTS.items():
        if not cfg["form_endpoint"] or not cfg["calendly_url"]:
            print(f"skipping /{slug}: form_endpoint or calendly_url not set yet")
            continue
        d = out / slug
        d.mkdir()
        page = absolutize(landing)
        page = set_const(page, "FORM_ENDPOINT", cfg["form_endpoint"])
        page = set_const(page, "CALENDLY_URL", cfg["calendly_url"])
        page = set_const(page, "CONFIRMED_URL", f"/{slug}/confirmed.html")
        page = page.replace(f'content="{SITE}/"', f'content="{SITE}/{slug}"')
        (d / "index.html").write_text(page)
        (d / "confirmed.html").write_text(absolutize(confirmed))
        cap = slug.capitalize()
        if cap != slug:
            redirects.append(f"/{cap} /{slug} 301")
            redirects.append(f"/{cap}/* /{slug}/:splat 301")
        print(f"built /{slug}")
    if redirects:
        (out / "_redirects").write_text("\n".join(redirects) + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    build(sys.argv[1])
