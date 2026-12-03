"""Generate ten-language README and CHANGELOG files from JSON and templates.

Run with Python 3.10+: python .python/generate_markdown.py [--check]
The check mode validates sources and generated files without writing anything.
Only the Python standard library is required.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from datetime import datetime
from pathlib import Path
from typing import Any

LANGUAGE_CODES = ["zh-Hans", "zh-Hant-HK", "zh-Hant-TW", "en", "fr", "es", "ja", "ko", "ru", "ar"]
LANGUAGE_CODE_DEFAULT = "zh-Hans"
CHANGELOG_CATEGORIES = ["hint", "feature", "fix", "improvement", "dependency"]
TEMPLATE_PATTERN = re.compile(r"\{\{\s*([A-Za-z0-9_$.-]+)\s*\}\}")
EXTRA_NON_ASCII = re.compile("[\u2190-\u21ff\u3000\uff01-\uff65]")
PLACEHOLDER_MARKERS = ("TODO_TRANSLATION", "TRANSLATION_PENDING", "MACHINE_TRANSLATION_PLACEHOLDER")
ROOT = Path(__file__).resolve().parents[1]
# The commands and options of `autojs6-companion --help` (src/cli/main.ts); the descriptions are translated.
USAGE_COMMANDS = ["inspect <pack>", "deploy <pack>", "build <pack>", "plugins"]
USAGE_OPTIONS = [
    "--json",
    "--events",
    "--index",
    "-s, --serial <serial>",
    "--all",
    "--host-apk <apk>",
    "--latest",
    "--offline",
    "--no-plugins",
    "--no-settings",
    "--no-permissions",
    "--no-files",
    "--categories <ids>",
    "--plugin-settings <names>",
    "--no-plugin-settings",
    "--files skip|overwrite",
    "--password",
    "--dry-run",
    "--adb <path>",
    "--plugin <name[@code]>",
    "--plugins-file <file>",
    "--abi <abis>",
    "--manifest-only",
    "--settings <file>",
    "--permissions <ids|file>",
    "--files-dir <dir>",
    "--name <name>",
    "--force",
    "--refresh",
    "-h, --help",
    "-v, --version",
]


class MarkdownGenerationError(Exception):
    """Sources or generated documents are inconsistent."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise MarkdownGenerationError(message)


def validate_text(text: str, location: str) -> None:
    for marker in PLACEHOLDER_MARKERS:
        require(marker not in text, f"Translation placeholder {marker!r} in {location}")
    for char in text:
        if ord(char) > 127 and char != "\u00b7":
            require(
                not (unicodedata.category(char).startswith("P") or EXTRA_NON_ASCII.fullmatch(char)),
                f"Non-ASCII punctuation U+{ord(char):04X} in {location}",
            )


def load_text(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    validate_text(text, str(path))
    return text


def reject_duplicate_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        require(key not in result, f"Duplicate JSON key: {key!r}")
        result[key] = value
    return result


def validate_strings(value: Any, location: str) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            validate_text(key, location)
            validate_strings(item, f"{location}.{key}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            validate_strings(item, f"{location}[{index}]")
    elif isinstance(value, str):
        require(bool(value.strip()), f"Empty text in {location}")
        validate_text(value, location)


def load_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(load_text(path), object_pairs_hook=reject_duplicate_pairs)
        require(isinstance(data, dict), "JSON root must be an object")
        validate_strings(data, str(path))
        return data
    except (ValueError, MarkdownGenerationError) as error:
        raise MarkdownGenerationError(f"{path}: {error}") from None


def shape(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: shape(item) for key, item in value.items()}
    if isinstance(value, list):
        return [shape(item) for item in value]
    require(isinstance(value, str), "Language values must be strings, lists, or objects")
    return "text"


def validate_parity(sources: dict[str, dict[str, Any]], kind: str) -> None:
    reference = shape(sources[LANGUAGE_CODE_DEFAULT])
    for code, content in sources.items():
        require(shape(content) == reference, f"{kind} {code}: keys, types, or list lengths differ from {LANGUAGE_CODE_DEFAULT}")


def load_locales(root: Path, directory: str) -> dict[str, dict[str, Any]]:
    folder = root / directory
    expected = {f"lang_{code}.json" for code in LANGUAGE_CODES}
    actual = {path.name for path in folder.glob("lang_*.json")}
    require(actual == expected, f"{directory} language files: missing={sorted(expected - actual)}, extra={sorted(actual - expected)}")
    sources = {code: load_json(folder / f"lang_{code}.json") for code in LANGUAGE_CODES}
    validate_parity(sources, directory)
    return sources


def render_template(template: str, values: dict[str, Any]) -> str:
    def replace(match: re.Match[str]) -> str:
        key = match.group(1).strip()
        require(key in values, f"Missing template value: {key}")
        require(isinstance(values[key], str), f"Template value {key} must be text")
        return values[key]

    return TEMPLATE_PATTERN.sub(replace, template)


def resolve_values(values: dict[str, Any]) -> dict[str, Any]:
    """Resolve shared values and translations, rejecting missing or cyclic references."""
    resolved: dict[str, Any] = {}

    def resolve_key(key: str, trail: tuple[str, ...]) -> Any:
        require(key in values, f"Missing template value: {key}")
        require(key not in trail, f"Cyclic template value: {' -> '.join((*trail, key))}")
        if key not in resolved:
            resolved[key] = resolve(values[key], (*trail, key))
        return resolved[key]

    def resolve(value: Any, trail: tuple[str, ...]) -> Any:
        if isinstance(value, dict):
            return {key: resolve(item, trail) for key, item in value.items()}
        if isinstance(value, list):
            return [resolve(item, trail) for item in value]
        require(isinstance(value, str), "Template values must be strings, lists, or objects")

        def replace(match: re.Match[str]) -> str:
            replacement = resolve_key(match.group(1).strip(), trail)
            require(isinstance(replacement, str), f"Template reference {match.group(1)} must be text")
            return replacement

        output = TEMPLATE_PATTERN.sub(replace, value)
        require("{{" not in output and "}}" not in output, f"Unresolved placeholder in {'.'.join(trail)}")
        return output

    for key in values:
        resolve_key(key, ())
    return resolved


def validate_changelogs(changelogs: dict[str, dict[str, Any]], version: str) -> None:
    reference = changelogs[LANGUAGE_CODE_DEFAULT].get("$data")
    require(isinstance(reference, dict) and bool(reference), "Changelog $data must be a non-empty object")
    require(next(iter(reference)) == f"v{version}", f"Newest changelog entry must match package.json version v{version}")
    expected_keys = {"$data", *(f"changelog_label_{key}" for key in CHANGELOG_CATEGORIES)}
    for code, content in changelogs.items():
        require(set(content) == expected_keys, f"Changelog {code}: expected category labels and $data only")
        for key in expected_keys - {"$data"}:
            require(isinstance(content[key], str), f"Changelog {code}: {key} must be text")
        require(list(content["$data"]) == list(reference), f"Changelog {code}: version order differs")
        for label, entry in content["$data"].items():
            require(re.fullmatch(r"v\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?", label) is not None, f"Invalid version: {label}")
            require(isinstance(entry, dict), f"Changelog {code} {label}: entry must be an object")
            require("released_date" in entry, f"Changelog {code} {label}: missing released_date")
            require(set(entry) <= {"released_date", *CHANGELOG_CATEGORIES}, f"Changelog {code} {label}: unknown category")
            require(len(entry) > 1, f"Changelog {code} {label}: no release notes")
            date = entry["released_date"]
            require(isinstance(date, str) and re.fullmatch(r"\d{4}/\d{2}/\d{2}", date) is not None, f"Invalid release date: {date!r}")
            try:
                datetime.strptime(date, "%Y/%m/%d")
            except ValueError:
                raise MarkdownGenerationError(f"Invalid release date: {date}") from None
            require(date == reference[label]["released_date"], f"Changelog {code} {label}: release date differs")
            for category in set(entry) - {"released_date"}:
                items = entry[category]
                require(isinstance(items, list) and bool(items) and all(isinstance(item, str) for item in items), f"Changelog {code} {label}.{category}: expected non-empty list of text")


def usage_lines(flags: list[str], descriptions: list[str]) -> str:
    # At least two spaces between a long flag and its description.
    return "\n".join(f"  {flag.ljust(22)}  {description}" for flag, description in zip(flags, descriptions))


def bullet_list(items: list[str]) -> str:
    return "\n".join(f"- {item}" for item in items)


def numbered_list(items: list[str]) -> str:
    return "\n".join(f"{index}. {item}" for index, item in enumerate(items, 1))


def table(headers: list[str], rows: list[list[str]]) -> str:
    def row(cells: list[str]) -> str:
        require(len(cells) == len(headers), "Table row width differs from headers")
        return "| " + " | ".join(cell.replace("|", "\\|").replace("\n", " ") for cell in cells) + " |"

    return "\n".join([row(headers), row(["---"] * len(headers)), *(row(cells) for cells in rows)])


def language_list(code: str, languages: dict[str, dict[str, Any]], directory: str, prefix: str) -> str:
    lines = []
    for target in LANGUAGE_CODES:
        content = languages[target]
        label = f"{content['$name']} [{target}]"
        if target == code:
            lines.append(f"- {label} # {content['text_current_lowercase']}")
        else:
            lines.append(f"- [{label}]({content['repo_url']}/blob/master/{directory}/{prefix}-{target}.md)")
    return "\n".join(lines)


def release_history(changelog: dict[str, Any], level: int, limit: int | None = None) -> str:
    chunks = []
    for version, entry in list(changelog["$data"].items())[:limit]:
        lines = [f"{'#' * level} {version}", "", f"_{entry['released_date']}_", ""]
        for category in CHANGELOG_CATEGORIES:
            for item in entry.get(category, []):
                lines.append(f"- `{changelog[f'changelog_label_{category}']}` {item}")
        chunks.append("\n".join(lines))
    return "\n\n".join(chunks)


def build_artifacts(root: Path) -> dict[Path, str]:
    common = load_json(root / ".readme/common.json")
    package = load_json(root / "package.json")
    languages = load_locales(root, ".readme")
    changelogs = load_locales(root, ".changelog")
    validate_changelogs(changelogs, package["version"])
    for code, content in languages.items():
        require(not set(common) & set(content), f"README {code}: localized keys override common values")
        languages[code] = resolve_values({**common, **content, "package_name": package["name"]})
        changelogs[code] = resolve_values(changelogs[code])
    readme_template = load_text(root / ".readme/template_readme.md")
    changelog_template = load_text(root / ".changelog/template_changelog.md")
    artifacts: dict[Path, str] = {}
    for code, content in languages.items():
        values = dict(content)
        values["placeholder_ul_languages_all_supported"] = language_list(code, languages, ".readme", "README")
        for key in ("requirements", "inspect_checks", "deploy_notes", "build_notes", "security_points", "known_issues", "library_modules", "events_points"):
            values[f"placeholder_{key}"] = bullet_list(content[key])
        values["placeholder_deploy_steps"] = numbered_list(content["deploy_steps"])
        values["placeholder_build_steps"] = numbered_list(content["build_steps"])
        require(len(content["usage_commands"]) == len(USAGE_COMMANDS), f"README {code}: expected {len(USAGE_COMMANDS)} commands")
        require(len(content["usage_options"]) == len(USAGE_OPTIONS), f"README {code}: expected {len(USAGE_OPTIONS)} options")
        values["placeholder_usage_commands"] = usage_lines(USAGE_COMMANDS, content["usage_commands"])
        values["placeholder_usage_options"] = usage_lines(USAGE_OPTIONS, content["usage_options"])
        require(len(content["exit_meanings"]) == len(content["exit_codes"]), f"README {code}: exit code row count differs")
        rows = [[f"`{status}`", meaning] for status, meaning in zip(content["exit_codes"], content["exit_meanings"])]
        values["placeholder_exit_table"] = table(content["exit_table_headers"], rows)
        values["placeholder_latest_release_history"] = release_history(changelogs[code], 3, 3)
        values["changelog_url"] = f"{content['repo_url']}/blob/master/.changelog/CHANGELOG-{code}.md"
        readme = render_template(readme_template, values)
        artifacts[root / f".readme/README-{code}.md"] = readme
        if code == LANGUAGE_CODE_DEFAULT:
            artifacts[root / "README.md"] = readme
        values["placeholder_ul_languages_all_supported"] = language_list(code, languages, ".changelog", "CHANGELOG")
        values["placeholder_release_history"] = release_history(changelogs[code], 2)
        changelog = render_template(changelog_template, values)
        artifacts[root / f".changelog/CHANGELOG-{code}.md"] = changelog
    for path, output in artifacts.items():
        validate_text(output, str(path))
        require("{{" not in output and "}}" not in output, f"Unresolved placeholder in {path}")
    return artifacts


def generated_inventory(root: Path) -> set[Path]:
    patterns = ("README.md", "README-*.md", "CHANGELOG.md", "CHANGELOG-*.md", ".readme/README-*.md", ".changelog/CHANGELOG-*.md")
    return {path for pattern in patterns for path in root.glob(pattern)}


def process_artifacts(root: Path, artifacts: dict[Path, str], check: bool) -> None:
    orphans = sorted(generated_inventory(root) - artifacts.keys())
    require(not orphans, "Orphan generated files: " + ", ".join(str(path.relative_to(root)) for path in orphans))
    if check:
        drift = []
        for path, expected in artifacts.items():
            if not path.is_file():
                drift.append(f"missing: {path.relative_to(root)}")
            elif path.read_text(encoding="utf-8") != expected:
                drift.append(f"stale: {path.relative_to(root)}")
        require(not drift, "Generated documentation is out of sync: " + "; ".join(drift))
    else:
        for path, output in artifacts.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(output, encoding="utf-8", newline="\n")
            print(f"Generated {path.relative_to(root)}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="validate sources and artifacts without writing")
    args = parser.parse_args(argv)
    try:
        artifacts = build_artifacts(ROOT)
        process_artifacts(ROOT, artifacts, args.check)
    except (MarkdownGenerationError, OSError, UnicodeError, KeyError, TypeError) as error:
        print(f"MARKDOWN_ERROR {error}", file=sys.stderr)
        return 1
    print(f"MARKDOWN_OK languages={len(LANGUAGE_CODES)} artifacts={len(artifacts)} mode={'check' if args.check else 'write'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
