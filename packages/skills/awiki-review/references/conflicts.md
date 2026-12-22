# Conflicts

awiki never overwrites silently. Your file is bound to the version it came from; if the live version is a different one, `awiki publish` exits 6 with `details.reason` = `stale_base`.

1. See what they changed: `awiki diff report.html --json` compares your base with the live version.
2. Merge: `awiki pull report.html --json`.
   - Exit 0: merged cleanly. Read the file before publishing; a clean merge can still say two contradictory things.
   - Exit 6, `result: "conflict_side_file"`: both changed the same lines. Your file is untouched and the live version is in `live_file`. Take their changes over into your file.
   - Prefer markers in one file? `awiki pull report.html --merge --json`, then edit out every `<<<<<<<` block.
3. Publish: `awiki publish report.html --note "merged with v5" --json`. If you combined by hand from the side file, name the version you merged: add `--base 5`.

`awiki publish report.html --force` replaces the live version and is recorded as forced. Use it only when the user has said to drop the other changes.
