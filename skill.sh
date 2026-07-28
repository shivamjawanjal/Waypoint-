#!/usr/bin/env bash
# ============================================================
# skill.sh — Waypoint Skill Manager
# Installs, lists, and removes agent skills from the registry.
# Compatible with the skills.sh open registry and GitHub URLs.
#
# Usage:
#   ./skill.sh install <skill-name>           # Install from built-in list
#   ./skill.sh install <github-url>           # Install from GitHub repo
#   ./skill.sh list                           # List all installed skills
#   ./skill.sh remove <skill-name>            # Remove a skill
#   ./skill.sh info <skill-name>              # Show skill details
#   ./skill.sh reload                         # Reload skills into agent
# ============================================================

set -euo pipefail

SKILLS_DIR="${SKILLS_DIR:-$(pwd)/skills}"
SERVER_URL="${SERVER_URL:-http://localhost:5000}"
JWT_TOKEN="${JWT_TOKEN:-}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

# Built-in skill registry (maps skill name → GitHub URL)
declare -A BUILTIN_SKILLS=(
  ["planner"]="builtin"
  ["researcher"]="builtin"
  ["coder"]="builtin"
  ["reviewer"]="builtin"
  ["tester"]="builtin"
  ["devops"]="builtin"
)

print_header() {
  echo -e "${CYAN}${BOLD}"
  echo "╔══════════════════════════════════════╗"
  echo "║       Waypoint Skill Manager         ║"
  echo "╚══════════════════════════════════════╝"
  echo -e "${NC}"
}

print_success() { echo -e "${GREEN}✔${NC}  $1"; }
print_error()   { echo -e "${RED}✘${NC}  $1" >&2; }
print_info()    { echo -e "${BLUE}ℹ${NC}  $1"; }
print_warn()    { echo -e "${YELLOW}⚠${NC}  $1"; }

cmd_list() {
  print_header
  echo -e "${BOLD}Installed Skills:${NC}\n"
  if [ ! -d "$SKILLS_DIR" ]; then
    print_warn "Skills directory not found: $SKILLS_DIR"
    return
  fi
  found=0
  for skill_dir in "$SKILLS_DIR"/*/; do
    if [ -f "$skill_dir/SKILL.md" ]; then
      skill_name=$(basename "$skill_dir")
      # Extract description from YAML frontmatter
      desc=$(awk '/^description:/{found=1; sub(/^description: /,""); print; exit} found && /^[^ ]/{exit}' "$skill_dir/SKILL.md" | head -1)
      version=$(grep "^version:" "$skill_dir/SKILL.md" | head -1 | awk '{print $2}')
      role=$(grep "^agentRole:" "$skill_dir/SKILL.md" | head -1 | awk '{print $2}')
      echo -e "  ${GREEN}●${NC} ${BOLD}${skill_name}${NC} ${YELLOW}v${version}${NC} [${role}]"
      echo -e "    ${desc}"
      echo
      found=$((found+1))
    fi
  done
  if [ $found -eq 0 ]; then
    print_info "No skills installed. Run: ./skill.sh install planner"
  else
    echo -e "${BOLD}Total: ${found} skill(s)${NC}"
  fi
}

cmd_install() {
  local skill="$1"
  print_header

  # Check if it's a GitHub URL
  if [[ "$skill" == http* ]]; then
    install_from_url "$skill"
    return
  fi

  # Check builtin skills
  if [[ -v BUILTIN_SKILLS[$skill] ]]; then
    if [ "${BUILTIN_SKILLS[$skill]}" == "builtin" ]; then
      if [ -d "$SKILLS_DIR/$skill" ]; then
        print_info "Skill '${skill}' is already installed (built-in)."
      else
        print_error "Built-in skill '${skill}' directory not found. Re-clone the repository."
      fi
      return
    fi
    install_from_url "${BUILTIN_SKILLS[$skill]}" "$skill"
    return
  fi

  # Try skills.sh registry
  registry_url="https://skills.sh/api/skills/${skill}"
  print_info "Looking up '${skill}' in skills.sh registry..."

  if command -v curl &> /dev/null; then
    response=$(curl -sf "$registry_url" 2>/dev/null || echo "NOT_FOUND")
    if [ "$response" == "NOT_FOUND" ]; then
      print_error "Skill '${skill}' not found in registry."
      echo -e "  Try: ${CYAN}./skill.sh install <github-url>${NC}"
      exit 1
    fi
    repo_url=$(echo "$response" | grep -o '"repository":"[^"]*"' | cut -d'"' -f4)
    install_from_url "$repo_url" "$skill"
  else
    print_error "curl not found. Install curl or provide a GitHub URL directly."
    exit 1
  fi
}

install_from_url() {
  local url="$1"
  local name="${2:-$(basename "$url" .git)}"
  local dest="$SKILLS_DIR/$name"

  print_info "Installing skill '${name}' from ${url}..."
  mkdir -p "$SKILLS_DIR"

  if [ -d "$dest" ]; then
    print_warn "Skill '${name}' already exists. Updating..."
    git -C "$dest" pull --quiet
  else
    git clone --quiet --depth=1 "$url" "$dest"
  fi

  if [ ! -f "$dest/SKILL.md" ]; then
    print_error "Invalid skill: SKILL.md not found in $dest"
    rm -rf "$dest"
    exit 1
  fi

  print_success "Skill '${name}' installed to ${dest}"
  cmd_register_in_server "$name" "$dest"
}

cmd_remove() {
  local skill="$1"
  print_header
  local dest="$SKILLS_DIR/$skill"

  if [ ! -d "$dest" ]; then
    print_error "Skill '${skill}' is not installed."
    exit 1
  fi

  # Don't allow removing built-in skills from disk (just disable via API)
  if [ "${BUILTIN_SKILLS[$skill]:-}" == "builtin" ]; then
    print_warn "This is a built-in skill. It will be disabled but not deleted from disk."
    cmd_register_in_server "$skill" "$dest" "disabled"
    return
  fi

  rm -rf "$dest"
  print_success "Skill '${skill}' removed."
}

cmd_info() {
  local skill="$1"
  local dest="$SKILLS_DIR/$skill"
  if [ ! -f "$dest/SKILL.md" ]; then
    print_error "Skill '${skill}' not found."
    exit 1
  fi
  echo -e "${BOLD}Skill: ${skill}${NC}\n"
  cat "$dest/SKILL.md"
}

cmd_register_in_server() {
  local skill="$1"
  local path="$2"
  local status="${3:-enabled}"

  # Register/update the skill in the Waypoint server's MongoDB
  if [ -n "$JWT_TOKEN" ]; then
    curl -sf -X POST "${SERVER_URL}/api/skills/register" \
      -H "Authorization: Bearer ${JWT_TOKEN}" \
      -H "Content-Type: application/json" \
      -d "{\"name\":\"${skill}\",\"path\":\"${path}\",\"status\":\"${status}\"}" \
      > /dev/null 2>&1 && print_info "Registered '${skill}' in Waypoint server." \
      || print_warn "Could not register in server — start Waypoint and run: ./skill.sh reload"
  else
    print_info "Set JWT_TOKEN env var to auto-register skills in the server."
    print_info "Or start the server and use the Skill Registry UI."
  fi
}

cmd_reload() {
  print_info "Reloading skills from disk into server..."
  for skill_dir in "$SKILLS_DIR"/*/; do
    if [ -f "$skill_dir/SKILL.md" ]; then
      skill_name=$(basename "$skill_dir")
      cmd_register_in_server "$skill_name" "$skill_dir"
    fi
  done
  print_success "Reload complete."
}

# ── Main ─────────────────────────────────────────────────────────────────────
COMMAND="${1:-list}"
shift || true

case "$COMMAND" in
  install)  cmd_install "${1:-}" ;;
  remove)   cmd_remove  "${1:-}" ;;
  list)     cmd_list ;;
  info)     cmd_info   "${1:-}" ;;
  reload)   cmd_reload ;;
  *)
    echo "Usage: ./skill.sh <install|remove|list|info|reload> [skill-name|url]"
    exit 1
    ;;
esac
