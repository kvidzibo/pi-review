# Development and releases

For contributors and maintainers.

Run `npm ci --ignore-scripts`, `npm test` and `npm pack --dry-run`. Tests use temporary repositories, isolated Pi processes and a scripted loopback provider; no live model requests. `npm run eval` measures review accuracy on pinned real cases with **paid** model calls; see [the eval guide](https://github.com/kvidzibo/pi-review/blob/main/eval/README.md). The tarball contains the extension, optional icon font, manifest, licenses and docs, with Pi libraries supplied by the host.

The font uses [Octicons](https://github.com/primer/octicons)' `code-review-16.svg` from `@primer/octicons` 19.44.0 ([MIT](../fonts/LICENSE-Octicons.txt)). Rebuild it with `uv run --with fonttools==4.69.1 fonts/build.py`. No Python dependency is needed at runtime.

First publication requires an authorized npm publisher for `@kvidzibo/pi-review`. For subsequent releases configure npm trusted publishing for `kvidzibo/pi-review` and `publish.yml`. After merging the version bump and changelog, dispatch **Publish** on `main` with the exact version. It verifies the version, runs tests via `prepublishOnly` and publishes with provenance. PRs and pushes alone never publish.
