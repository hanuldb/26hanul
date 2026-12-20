"""Refresh the site snapshots from the Apps Script public feed."""

import json
from pathlib import Path
import re
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]


def update_snapshots(data, directory):
    published = data["articles"]
    articles = published["articles"]
    settings = data["settings"]
    if (not isinstance(articles, list) or not isinstance(published["generatedAt"], str)
            or not isinstance(settings, dict) or not isinstance(settings.get("order"), (str, list))):
        raise ValueError("Unexpected public snapshot format")

    seen = set()
    for article in articles:
        article_id = article.get("id")
        if not isinstance(article_id, str) or not article_id.strip() or article_id in seen:
            raise ValueError(f"Missing or duplicate public article ID: {article_id}")
        if article.get("hiddenInSheet") is True or str(article.get("게시여부")).strip().lower() in (
            "false", "0", "no", "n", "off", "x",
        ):
            raise ValueError(f"Public feed contains a hidden article: {article_id}")
        seen.add(article_id)

    snapshots = {
        "articles.json": (published, "articles"),
        "settings.json": (settings, None),
    }
    for filename, (incoming, field) in snapshots.items():
        target = directory / filename
        previous = json.loads(target.read_text(encoding="utf-8")) if target.exists() else None
        previous_value = previous.get(field) if field and isinstance(previous, dict) else previous
        if previous_value == (incoming[field] if field else incoming):
            continue
        target.write_text(json.dumps(incoming, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Updated {filename}")
    print(f"Checked {len(articles)} published articles")


def main():
    api_config = (ROOT / "js" / "api.js").read_text(encoding="utf-8")
    url = re.search(r'APPS_SCRIPT_URL:\s*"(https://script\.google\.com/macros/s/[\w-]+/exec)"', api_config)
    if not url:
        raise ValueError("Apps Script public URL is missing from js/api.js")

    request = Request(url.group(1), headers={"Accept": "application/json"})
    with urlopen(request, timeout=25) as response:
        result = json.load(response)
    if result.get("status") != "SUCCESS":
        raise ValueError("Apps Script did not return public snapshots")
    update_snapshots(result["data"], ROOT / "data")


if __name__ == "__main__":
    main()
