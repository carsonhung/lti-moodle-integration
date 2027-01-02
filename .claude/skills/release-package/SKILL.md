---
name: release-package
description: Release a new version of lti-moodle-integration to npm and GitHub. Use when asked to bump the version, tag, publish, release, or write release notes for this package.
---

# Release the package

Live projects depend on this package, and an npm version can't be replaced. Publish only when the
maintainer asked for a release. "Merge" or "bump" alone is not that. Background: `CONTRIBUTING.md`,
"Releasing to npm".

## 1. Prepare the version, in a pull request

1. `git fetch origin` and read `git log vLAST..origin/main`. List everything that will ship, because
   other pull requests may have been merged since you last looked.
2. Pick the version. A fix is a patch and a new option is a minor. Anything an existing project must
   change is breaking: say so plainly and ask which version to use.
3. `npm version X.Y.Z --no-git-tag-version --ignore-scripts` updates `package.json` and the lockfile.
4. In `CHANGELOG.md`, leave `## [Unreleased]` empty and put its entries under `## [X.Y.Z] - DATE`.
   Update the compare links at the bottom.
5. Update the `#vX.Y.Z` example in `docs/INSTALLATION.md`.
6. Run `npm run typecheck`, `npm test`, `npm run test:packaging` and `git diff --check`.
7. Commit as `chore: release X.Y.Z`.

## 2. Merge

- Wait until every check has passed. Count them: when the branch conflicts with `main`, the pull
  request's own checks don't start, and the list looks green but is shorter.
- If the push is refused, someone else pushed. Fetch and read their commits. Never force it.
- `gh pr merge N --squash --match-head-commit SHA`

## 3. Publish

Always through the workflow, never `npm publish` from a computer.

1. Dry run: `gh workflow run publish.yml --ref main -f publish=false`. Its log must show
   `+ lti-moodle-integration@X.Y.Z`, and the run must be on the merge commit.
2. Check that `origin/main` has not moved, then run it with `-f publish=true`.
3. Allow about five minutes. The publish step waits until npm serves the version, and a last job
   creates the tag. If it stops halfway, re-run the failed jobs.

## 4. GitHub release

`gh release create vX.Y.Z --verify-tag --latest --title "vX.Y.Z - Short summary" --notes-file FILE`

Notes: the changelog section, who has to do something when upgrading, the install command and the
compare link. Put a security fix first, with who is affected. Say what was not tested on a real LMS.

## 5. Confirm

- `npm view lti-moodle-integration dist-tags` shows the version as `latest`.
- `git ls-remote --tags origin vX.Y.Z` shows the merge commit.
- A fresh `npm install lti-moodle-integration@X.Y.Z` in an empty folder loads with `require`.
