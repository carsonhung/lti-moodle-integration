---
name: check-change
description: Check a change or pull request to lti-moodle-integration for broken compatibility and LTI security holes. Use before merging or releasing, when reviewing a PR here, or after editing launch, registration, signature, grade or adapter code.
---

# Check a change

Several live LMS connections use this package, so a change must not break a project that only updates
the version. Report findings. Merge, push or comment on a pull request only when asked.

## 1. Compatibility

- New options and adapter methods are optional, and without them nothing changes.
- Exports in `backend/src/index.ts`, option names, environment variables, routes and stored data keep
  their shape. If one has to change, the changelog says who must do what.
- The Vue (`frontend/src/views/`) and React (`frontend/src/react/`) versions change together.
- `.env.example`, `docs/`, `README.md` and `CHANGELOG.md` (Unreleased) match the code.

## 2. Security

Try to get around the change yourself, with a test that runs, not only by reading. Ask:

- **Who signed it?** Can someone who can only put files on an LMS's site, or who runs another allowed
  LMS, get their keys or addresses accepted?
- **Same thing, other spelling.** Try a trailing slash, a path, a query, other upper and lower case,
  and an encoded address. Compare sites by origin where "same LMS" is meant.
- **Every way in.** LMSs arrive by environment, by hand in the admin screen and by Dynamic
  Registration. A check on one of them often misses the others.
- **Unsigned input.** In LTI 1.1, read launch fields from the signed form body only, never the query.
- **Used twice.** Replayed launches, used registration links and two requests at once.
- **Off by default.** Anything that widens trust needs an explicit setting.

For each hole, write a test that fails on the old code, then fix it. This repository is public, so do
not describe an unfixed hole in an issue, a pull request or a commit. See `SECURITY.md`.

## 3. Run

`npm run typecheck`, `npm test`, `npm run test:packaging` and `git diff --check`. Start from the latest
`origin/main`, because another merge can change the result.

## 4. Report

Start with the verdict: merge, or fix first. Then findings by severity, each with who is affected and
the fix. Say what was not tested. The tests use a made-up LMS, so name anything that still needs a try
on a real Moodle.
