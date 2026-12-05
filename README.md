[![Build Status](https://github.com/pqrs-org/vendor-package-manager/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pqrs-org/vendor-package-manager/actions/workflows/ci.yml?query=branch%3Amain)
[![License](https://img.shields.io/badge/license-Public%20Domain-blue.svg)](https://github.com/pqrs-org/vendor-package-manager/blob/main/LICENSE.md)

# vendor-package-manager

A tool that copies locked dependencies from GitHub repositories and release archives into a local vendor directory.

## Usage

Requires Node.js 22.18 or newer and Git.

Put `pqrs-vendor-lock.json` in the directory where you run the CLI.
It contains an array of package names the project uses directly.

```json
[
  "pqrs_cf_set",
  "pqrs_json"
]
```

The CLI resolves the listed packages and their transitive dependencies
using the pinned sources in `vendor-catalog.json`.

Package preparation and installation:

- The CLI prepares up to four packages at a time.
- It replaces the output directory after all copies succeed.
- Each Git fetch or archive download has a two-minute timeout.

```sh
node /path/to/vendor-package-manager/src/cli.ts ./vendor
```

See `vendor-catalog.json` for available package names.

## Cache

The CLI caches extracted package files for reuse across installs.

Cache location, retention, and cleanup:

- The cache directory is `$XDG_CACHE_HOME/pqrs-vendor-package-manager/`.
  If `XDG_CACHE_HOME` is unset, empty, or relative, the cache goes under `$HOME/.cache/pqrs-vendor-package-manager/`.
- After a successful vendor update, the CLI removes entries that have been unused for more than 30 days.
  Using cached files in a vendor update renews their last-used time.
- To clear the entire cache, remove the `pqrs-vendor-package-manager` cache directory
  while no vendor update is running.
  The next run recreates it as needed.

## Example

Run `make -C example` to copy the dependencies listed in `example/pqrs-vendor-lock.json` into `example/vendor/`.

## Package catalog

`vendor-catalog.json` is a JSON object keyed by the package names used in `pqrs-vendor-lock.json`
and in other catalog entries' `dependencies` arrays.

Every entry requires a `source` object.
The fields depend on `source.type`.

Fields for `"type": "github"`:

- `repository` is the GitHub repository in `owner/name` form.
- `revision` is the Git tag name or full commit SHA to fetch.
- `expectedCommit` is the full 40-character lowercase commit SHA that the fetched revision must resolve to.
  For a commit-pinned entry, use the same SHA in `revision` and `expectedCommit`.

Fields for `"type": "archive"`:

- `url` is the HTTPS URL of a tar archive such as `.tar.gz` or `.tar.xz`.
- `sha256` is the full 64-character lowercase SHA-256 digest of the downloaded file.
  The CLI checks it before extraction.
- `stripComponents` is the optional number of leading path components to remove from archive entries.
  It defaults to zero.
  Use `1` for a release archive with a single enclosing directory.

Optional fields:

- `dependencies` lists package names from this catalog.
  The CLI follows them recursively.
  Omit this field if the package has no dependencies.
- `files` maps each source file or directory to its destination.
  - Path mapping rules:
    - Sources are relative to the repository root or the archive root after applying `stripComponents`.
      Destinations are relative to the vendor output directory.
      Absolute paths and `..` path components are rejected.
    - Use `"./"` as the destination to place the source under its original name in the vendor output directory.
      Other destinations specify the exact output path, and directories at the same destination are merged.
    - An empty object copies no files.
    - The default is `{"include": "./"}`, which copies the source's `include` directory to `vendor/include/`
      when the output directory is `vendor`.

For example, this entry installs a single header under `vendor/include/`.

```json
{
  "debug_assert": {
    "source": {
      "type": "github",
      "repository": "foonathan/debug_assert",
      "revision": "v1.3.4",
      "expectedCommit": "faedee673ed065fea802f5b347652737837958bd"
    },
    "files": {
      "debug_assert.hpp": "include/debug_assert.hpp"
    }
  }
}
```

## Updating the package catalog

Run `make update` with a GitHub token that can read the catalog's GitHub repositories.

```sh
GITHUB_TOKEN=your-token make update
```

Revision selection, validation, and catalog replacement:

- Tag entries follow the latest tag.
- Entries identified by a commit SHA follow the default branch.
- The updater verifies that each configured source path exists at the new commit.
- The updater checks up to four GitHub packages at a time and replaces the catalog after every revision is resolved.
- Update archive entries manually by setting the release URL and its SHA-256 digest in the catalog.

## Development

Install the development tools and run lint, format checks, and tests.

```sh
make install
make
```

Run `make format` to apply formatting.
