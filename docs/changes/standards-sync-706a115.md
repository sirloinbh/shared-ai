# Central standards sync 706a115: refresh the lockfile

The sync raised shared package versions in `package.json`, but the lockfile still pinned the old ones, so `npm ci` failed.

## Change

- `package-lock.json`: regenerated with `npm install --ignore-scripts --package-lock-only`.

## Checks

- Local run: lockfile only. CI runs the full checks.
