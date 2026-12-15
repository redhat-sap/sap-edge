#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# Keep the original entry point for installed ARO HCP tasks.
exec bash "$(dirname "$0")/../hcp-solace-nofile.sh" "$@"
