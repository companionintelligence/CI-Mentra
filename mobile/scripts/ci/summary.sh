#!/usr/bin/env bash
# Writes a job summary from the outcomes of its steps.
# Usage: summary.sh <title> [<label> <step outcome> <why it would be skipped>]...
set -euo pipefail

title="${1:?usage: summary.sh <title> [<label> <outcome> <reason>]...}"
shift

{
  echo "### $title"
  echo
  while [ "$#" -ge 3 ]; do
    label="$1"
    outcome="$2"
    reason="$3"
    shift 3
    case "$outcome" in
      success) echo "- $label: done" ;;
      failure) echo "- $label: **failed** (see the step log)" ;;
      cancelled) echo "- $label: cancelled" ;;
      skipped) echo "- $label: not done (${reason:-an earlier step did not succeed})" ;;
      *) echo "- $label: not run" ;;
    esac
  done
} >>"$GITHUB_STEP_SUMMARY"
