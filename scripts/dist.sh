#!/bin/sh
set -e

stash=
before=$(git rev-parse -q --verify refs/stash || true)
git update-index -q --refresh || true
if ! git diff-index --quiet HEAD --; then
    git stash push -m dist
    after=$(git rev-parse -q --verify refs/stash || true)
    if [ "$after" != "$before" ]; then
        stash=$after
    fi
fi

result=0
npm audit --omit=dev --audit-level=moderate && CI=1 FORCE_COLOR=1 npm run dist-uncommitted || result=$?

if [ -n "$stash" ]; then
    if [ "$(git rev-parse -q --verify refs/stash)" != "$stash" ]; then
        echo "Stash changed during dist. Restore $stash manually." >&2
        exit 1
    fi
    # git refuses to pop over a regenerated SOURCE.txt even when it matches the stashed copy
    if ! git diff --quiet "$stash^" "$stash" -- SOURCE.txt && ! git diff --quiet -- SOURCE.txt; then
        if ! git diff --quiet "$stash" -- SOURCE.txt; then
            cp SOURCE.txt dist/SOURCE.txt
            echo "Keeping your local SOURCE.txt. The new build's source list is in dist/SOURCE.txt."
        fi
        git restore --worktree -- SOURCE.txt
    fi
    git stash pop
fi
exit "$result"
