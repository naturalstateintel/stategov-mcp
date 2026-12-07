#!/usr/bin/env bash
# Validate the StateGov ChatGPT plugin package and build the upload ZIP.
#
#   bash packages/chatgpt/build-zip.sh
#
# Output: packages/chatgpt/dist/stategov-chatgpt-plugin.zip (dist/ is gitignored).
# Upload it at platform.openai.com/plugins. See listing.md for the portal steps.
#
# Needs: bash, python3 (with PyYAML), zip, unzip.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/plugin"
DIST="$HERE/dist"
ZIP="$DIST/stategov-chatgpt-plugin.zip"

for bin in python3 zip unzip; do
  command -v "$bin" >/dev/null || { echo "build-zip: missing $bin" >&2; exit 1; }
done

echo "build-zip: validating $SRC"

python3 -I - "$SRC" <<'PY'
import json, os, re, sys

try:
    import yaml
except ImportError:
    sys.exit("build-zip: python3 needs PyYAML to check skill frontmatter")

root = sys.argv[1]
errors = []

def err(msg):
    errors.append(msg)

def load_json(rel):
    path = os.path.join(root, rel)
    if not os.path.isfile(path):
        err(f"{rel}: missing")
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except json.JSONDecodeError as e:
        err(f"{rel}: invalid JSON ({e})")
        return {}

def https(url):
    return isinstance(url, str) and url.startswith("https://") and len(url) <= 1024 and "@" not in url.split("/")[2]

def asset(rel_path, field):
    if not isinstance(rel_path, str) or not rel_path.startswith("./") or ".." in rel_path.split("/"):
        err(f"plugin.json {field}: path must start with ./ and stay inside the plugin ({rel_path!r})")
        return
    full = os.path.join(root, rel_path[2:])
    if not os.path.isfile(full):
        err(f"plugin.json {field}: {rel_path} does not exist")
        return
    ext = os.path.splitext(full)[1].lower()
    if ext not in (".png", ".jpg", ".jpeg", ".webp", ".svg"):
        err(f"plugin.json {field}: {rel_path} must be PNG, JPEG, WebP or SVG")
    if os.path.getsize(full) > 5 * 1024 * 1024:
        err(f"plugin.json {field}: {rel_path} is over 5 MiB")
    if ext == ".svg":
        with open(full, encoding="utf-8") as f:
            svg = f.read()
        m = re.search(r'viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"', svg)
        if not m or m.group(1) != m.group(2):
            err(f"plugin.json {field}: {rel_path} must be square (viewBox)")
        elif float(m.group(1)) < 48:
            err(f"plugin.json {field}: {rel_path} must be at least 48x48")

# plugin.json
p = load_json("plugin.json")
if p:
    if p.get("$schema") != "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json":
        err("plugin.json: $schema must be the Agent Plugins 1.0.0 schema")
    name = p.get("name", "")
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name) or len(name) > 64:
        err("plugin.json name: lowercase letters, numbers and single hyphens, 64 max")
    if not re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", p.get("version", "")):
        err("plugin.json version: must be a semantic version")
    if not p.get("description") or len(p["description"]) > 4000:
        err("plugin.json description: required, 4000 max")
    if not p.get("author", {}).get("name"):
        err("plugin.json author.name: required")
    if len(p.get("keywords", [])) > 25:
        err("plugin.json keywords: 25 max")
    if "apps" in p.get("extensions", {}).get("com.openai", {}) or "hooks" in p.get("extensions", {}).get("com.openai", {}):
        err("plugin.json: apps and hooks are not allowed in a directory submission")
    ui = p.get("extensions", {}).get("com.openai", {}).get("interface", {})
    limits = {"displayName": 30, "shortDescription": 30, "longDescription": 4000, "developerName": 80}
    for field, cap in limits.items():
        v = ui.get(field)
        if not isinstance(v, str) or not v.strip():
            err(f"interface.{field}: required")
        elif len(v) > cap:
            err(f"interface.{field}: {len(v)} chars, {cap} max")
    if not ui.get("category"):
        err("interface.category: required")
    if not isinstance(ui.get("capabilities"), list):
        err("interface.capabilities: required (use [] when none)")
    for field in ("websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"):
        if not https(ui.get(field)):
            err(f"interface.{field}: required https URL, 1024 max, no credentials")
    prompts = ui.get("defaultPrompt", [])
    if len(prompts) > 3 or any(len(x) > 128 for x in prompts):
        err("interface.defaultPrompt: 3 prompts max, 128 chars each")
    if "logo" not in ui:
        err("interface.logo: required")
    for field in ("logo", "composerIcon"):
        if field in ui:
            asset(ui[field], f"interface.{field}")

# mcp.json
m = load_json("mcp.json")
if m:
    if m.get("$schema") != "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json":
        err("mcp.json: $schema must be the Agent Plugins 1.0.0 MCP schema")
    servers = m.get("mcpServers", {})
    if len(servers) != 1:
        err("mcp.json: exactly one MCP server per plugin")
    for key, s in servers.items():
        if s.get("type") != "streamable-http":
            err(f"mcp.json {key}: type must be streamable-http")
        if s.get("url") != "https://mcp.stategov.io/mcp":
            err(f"mcp.json {key}: url must be https://mcp.stategov.io/mcp")
        if s.get("headers"):
            err(f"mcp.json {key}: server headers must be empty")
        auth = s.get("extensions", {}).get("com.openai", {}).get("auth", {})
        if auth.get("type") not in ("oauth", "mixed", "none"):
            err(f"mcp.json {key}: auth.type must be oauth, mixed or none")
        client = auth.get("client", {})
        if client and not client.get("mode"):
            err(f"mcp.json {key}: auth.client.mode is required when client is present")
        if client.get("mode") in ("dcr", "cimd") and ({"clientId", "clientSecret"} & set(client)):
            err(f"mcp.json {key}: a {client['mode']} client must not carry clientId or credentials")

# skills
skills_dir = os.path.join(root, "skills")
found = []
if not os.path.isdir(skills_dir):
    err("skills/: missing")
else:
    for entry in sorted(os.listdir(skills_dir)):
        path = os.path.join(skills_dir, entry, "SKILL.md")
        if not os.path.isfile(path):
            err(f"skills/{entry}: missing SKILL.md")
            continue
        with open(path, encoding="utf-8") as f:
            text = f.read()
        mt = re.match(r"^---\n(.*?)\n---\n", text, re.S)
        if not mt:
            err(f"skills/{entry}/SKILL.md: missing YAML frontmatter")
            continue
        try:
            fm = yaml.safe_load(mt.group(1)) or {}
        except yaml.YAMLError as e:
            err(f"skills/{entry}/SKILL.md: frontmatter is not valid YAML ({e})")
            continue
        if fm.get("name") != entry:
            err(f"skills/{entry}/SKILL.md: frontmatter name must be {entry!r}")
        if not fm.get("description"):
            err(f"skills/{entry}/SKILL.md: frontmatter description required")
        if "These lines do not say who is speaking." not in text:
            err(f"skills/{entry}/SKILL.md: missing the speaker note")
        found.append(entry)

# House rules over every file that ships
banned = [
    (r"sg_live_[A-Za-z0-9]", "a StateGov credential"),
    (r"clientSecret|client_secret\s*[:=]", "a client secret"),
    (r"(?i)\b(test_credentials|reviewer_instructions)\b", "reviewer material (portal only)"),
    (r"\d+(\.\d+)?\s*%|\d+(\.\d+)?\s*percent", "a percentage figure"),
    (r"(?i)\b(uptime|availability|SLA|service level)\b[^.\n]{0,60}\d", "an availability figure"),
    (r"(?i)\d[^.\n]{0,60}\b(uptime|availability|SLA|service level)\b", "an availability figure"),
    (r"\$\s?\d", "a price"),
    (r"(?i)\bThe Floor\b|\bThe Gavel\b|floor\.stategov\.io|floor-today", "a retired product name"),
]
for dirpath, _, files in os.walk(root):
    for fn in files:
        full = os.path.join(dirpath, fn)
        rel = os.path.relpath(full, root)
        if fn.startswith(".") and fn != ".mcp.json":
            err(f"{rel}: hidden file would ship in the ZIP")
        if os.path.splitext(fn)[1].lower() in (".png", ".jpg", ".jpeg", ".webp"):
            continue
        with open(full, encoding="utf-8", errors="replace") as f:
            body = f.read()
        for pattern, what in banned:
            if re.search(pattern, body):
                err(f"{rel}: contains {what} ({pattern})")

if errors:
    print("build-zip: validation failed", file=sys.stderr)
    for e in errors:
        print(f"  - {e}", file=sys.stderr)
    sys.exit(1)
print(f"build-zip: ok (plugin.json, mcp.json, {len(found)} skills: {', '.join(found)})")
PY

mkdir -p "$DIST"
rm -f "$ZIP"
# Files at the ZIP root, no directory entries, no extra attributes, stable order.
(
  cd "$SRC"
  find . -type f ! -name '.DS_Store' -print | LC_ALL=C sort | sed 's#^\./##' | zip -X -D -q "$ZIP" -@
)

unzip -tq "$ZIP" >/dev/null
for required in plugin.json mcp.json; do
  unzip -l "$ZIP" "$required" >/dev/null 2>&1 || { echo "build-zip: $required missing from ZIP" >&2; exit 1; }
done

echo "build-zip: built $ZIP"
unzip -l "$ZIP" | sed 's/^/  /'
