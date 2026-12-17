"""Write the files of each strategy template's bundle to /contracts/templates/<id>.json.

A template's code is kept as files under apps/engine/templates/<id>/, where it is linted,
type-checked and tested like the engine's own; the console offers the JSON. Run after a
change to a template's files; review the diff. Its name, title, description and entry are
edited in the JSON itself.
"""

from __future__ import annotations

import json
import pathlib

ENGINE = pathlib.Path(__file__).resolve().parents[1]
SOURCES = ENGINE / "templates"
OUT = ENGINE.parents[1] / "contracts" / "templates"


def bundle_files(source: pathlib.Path) -> dict[str, str]:
    files = sorted([*source.glob("*.py"), source / "settings.json"])
    return {f.name: f.read_text() for f in files}


def main() -> None:
    for source in sorted(p for p in SOURCES.iterdir() if p.is_dir()):
        target = OUT / f"{source.name}.json"
        template = json.loads(target.read_text())
        template["files"] = bundle_files(source)
        text = json.dumps(template, indent=2, ensure_ascii=False)
        # The repository's formatter keeps a short list or object on one line.
        if hosts := template.get("hosts"):
            spread = "[\n" + ",\n".join(f"    {json.dumps(h)}" for h in hosts) + "\n  ]"
            text = text.replace(spread, json.dumps(hosts), 1)
        if run := template.get("run"):
            spread = "{\n" + ",\n".join(f'    "{k}": {v}' for k, v in run.items()) + "\n  }"
            short = "{ " + ", ".join(f'"{k}": {v}' for k, v in run.items()) + " }"
            text = text.replace(spread, short, 1)
        target.write_text(text + "\n")


if __name__ == "__main__":
    main()
