#!/usr/bin/env bash
# Merge a ref and stop before committing: tasks.json merged by meaning (tools/tasks-merge.mjs),
# progress.md and docs/monitoring-log.md keeping both sides.   bash tools/merge-ref.sh origin/main
cd "$(git rev-parse --show-toplevel)" || exit 1
[ -n "${1:-}" ] || { echo "usage: bash tools/merge-ref.sh <ref>"; exit 2; }
git merge --no-commit --no-ff "$1" 2>&1 | grep -E 'CONFLICT|Automatic|up to date|error'
unmerged() { git diff --name-only --diff-filter=U; }
if unmerged | grep -qx tasks.json; then
  B=$(git merge-base HEAD MERGE_HEAD)
  node tools/tasks-merge.mjs "$B" HEAD MERGE_HEAD && node tools/task-status.mjs normalize | tail -1 && git add tasks.json
fi
for f in progress.md docs/monitoring-log.md; do
  unmerged | grep -qx "$f" || continue
  perl -0pi -e 's/^<<<<<<< [^\n]*\n//mg; s/^>>>>>>> [^\n]*\n//mg; s/^=======$//mg' "$f"
  git add "$f"
done
echo "unmerged: $(unmerged | tr '\n' ' ')"
node tools/task-status.mjs check | tail -1
