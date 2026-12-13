# Changesets

Every user-visible change to a published package needs a changeset. It records
the intent (patch/minor/major) and the note that becomes the changelog.

```bash
pnpm changeset
```

- **patch** — a fix, a doc correction that changes behaviour, a dependency bump.
- **minor** — a new feature, a new package, a new capability.
- **major** — a breaking change. Allowed in `0.x` minors only with an explicit
  migration note; after 1.0 it requires a major.

Rules:

- One changeset per logical change, not per commit.
- Include the affected package names exactly.
- Write the note for a user of the package, not for a reviewer of the diff.
- Do not add a changeset for changes that do not touch a published package
  (root config, CI, docs).
- The release workflow opens a version PR from the pending changesets. Merging
  it publishes with provenance; nothing publishes directly from a feature PR.

The core packages are in a fixed group until 1.0 (see `.changeset/config.json`),
so they version together. Packs version independently.
