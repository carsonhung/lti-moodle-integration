# Contributing

Thanks for helping improve `lti-moodle-integration`. Bug reports, LMS
compatibility reports, docs fixes, and pull requests are all welcome.

## Reporting

- **Bugs**: open an issue with the bug template. Include the LTI version (1.3 or
  1.1), the LMS and its version, and the relevant `[LTI]` log lines (redact
  tokens, emails, and secrets).
- **LMS compatibility**: if you've run the module against Canvas, Blackboard,
  Brightspace, Sakai, or a Moodle version we haven't listed, the compatibility
  template helps everyone — even "it just worked".
- **Security issues**: don't open a public issue; see [SECURITY.md](SECURITY.md).

## Development

Requires Node 22+.

```bash
npm install
npm run typecheck
npm test                 # builds, then runs backend/test/*.test.mjs
npm run test:packaging   # packs the module and installs it into a scratch app
```

The backend lives in `backend/src` and compiles to `backend/dist`. Tests use the
built-in `node --test` runner and import from `../dist`. The frontend components
in `frontend/src` ship as source; keep the Vue (`views/`) and React (`react/`)
versions in step when you change one of them.

## Pull requests

- Keep each PR focused on one change, with tests for behaviour changes.
- New options and adapter methods should be optional, so existing integrations
  keep working.
- Update `README.md` / `docs/` for user-facing changes, and add an entry under
  **Unreleased** in `CHANGELOG.md`.
- CI runs typecheck, tests, the packaging test, `npm pack --dry-run`, and
  `git diff --check`; please make sure they pass locally.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE), the same license as the project.

## Releasing to npm

For maintainers. The [Publish workflow](.github/workflows/publish.yml) publishes the package when
its version is not on npm yet, then tags it (`v1.3.1`).

1. In a pull request, bump the version and add its `CHANGELOG.md` heading:
   `npm version X.Y.Z --no-git-tag-version`. Merge it.
2. On GitHub, open **Actions > Publish > Run workflow** on `main`. Leave **Publish** off to see
   what would go out, or tick it to publish.
3. If a run stops halfway, re-run its failed jobs. Versions already on npm are skipped.

### First-time setup

npm has to trust the workflow once per package. Do this when a release is ready: npm drops the
trust if nothing is published through it within 2 days.

1. In the repository's **Settings > Environments**, create `npm` and limit its deployment branches
   to `main`. Add yourself as a required reviewer if you want to approve each release.
2. With npm 11.17 or later, signed in as a maintainer, run this:
   `npm trust github lti-moodle-integration --repo carsonhung/lti-moodle-integration --file publish.yml --env npm --allow-publish`
3. Check that it was saved: `npm trust list lti-moodle-integration`
