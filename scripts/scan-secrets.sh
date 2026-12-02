#!/usr/bin/env bash
set -euo pipefail

scanner_dir="$(mktemp -d)"
trap 'rm -rf "$scanner_dir"' EXIT
archive=gitleaks_8.30.1_linux_x64.tar.gz
curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/$archive" -o "$scanner_dir/$archive"
(
  cd "$scanner_dir"
  printf '%s  %s\n' '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' "$archive" | sha256sum --check --status
  tar -xzf "$archive" gitleaks
)
"$scanner_dir/gitleaks" git --redact --no-banner "$@"
