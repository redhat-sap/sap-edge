#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh
check="$PWD/../check_sap_browser_files.py"
repo=$(tmp_dir)
cp ../../.gitignore "$repo"
cd "$repo"
git init -q
mkdir -p .sap-browser/downloads hack/sap-browser
echo 'https://quay.example.com/team/runner' > README.md
git add README.md .gitignore
python3 -I "$check"

for file in .sap-browser/downloads/sample.mjs ELMB00.ZIP restricted-resources-42.zip \
            context.cfg elm-init-transcript.log sap-browser-config.json \
            hack/sap-browser/screenshot.jpg; do
  touch "$file"
  if [[ $file != hack/* ]]; then git check-ignore -q "$file" || fail "not ignored: $file"; fi
  git add -f -- "$file"
  if python3 -I "$check" 2>/dev/null; then fail "accepted forced addition: $file"; fi
  git update-index --force-remove -- "$file"
done
# Assemble simulated DNS names inside the temporary repository.
domain=sap
region=eu00
for host in "quay.apps.sample.$domain" "registry.lab.$domain.local" "tenant.authentication.$region.hana.ondemand.com"; do
  printf 'https://%s/private-value\n' "$host" > README.md
  git add README.md
  echo 'https://example.com' > README.md
  if python3 -I "$check" >output 2>&1; then fail "missed staged hostname"; fi
  grep -q README.md output || fail "missing path"
  if grep -q private-value output; then fail "printed file contents"; fi
done
git add README.md
python3 -I "$check"
echo "PASS SAP browser publication checks"
