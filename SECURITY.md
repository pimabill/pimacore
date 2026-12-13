# Security policy

## Supported versions

pimacore is pre-1.0. Security fixes land on `main` and in the latest published minor of each package. Older minors are not patched.

Once 1.0 ships, the latest major receives fixes; the previous major receives critical fixes for six months.

## Reporting a vulnerability

**Do not open a public issue.**

Email `security@pimacore.dev` with:

- affected package and version,
- engine and version (PostgreSQL, MySQL, SQLite),
- a description and, if possible, a minimal reproduction,
- impact: data disclosure, cross-tenant access, ledger corruption, auth bypass, etc.

You will get an acknowledgement within 3 working days and a status update within 7. If the report is valid, we agree a disclosure date, usually 90 days after the fix is available. Credit is given unless you prefer otherwise.

If you cannot use email, open a private security advisory on GitHub.

## Scope

In scope:

- cross-tenant reads or writes,
- ledger or audit corruption reachable through the public API,
- idempotency or numbering bypasses,
- authentication or permission bypasses in first-party surfaces,
- SQL injection through any public input,
- dependency vulnerabilities that are exploitable through the kit.

Out of scope:

- attacks that require direct database access or a compromised host,
- misconfiguration of the host's own auth, TLS or backups,
- denial of service through intentionally unbounded host input,
- issues in community packs (report to their maintainer; we will help coordinate).

## Design commitments

- Tenant isolation is enforced in the query layer, not only in filters added by routes.
- Audit is emitted inside the mutation's transaction; it cannot be disabled by a module.
- Secrets are never logged; connection strings belong to the host.
- SQL is parameterised everywhere; string interpolation into SQL is a review blocker.
- Every dependency is pinned and checked by the supply-chain policy in CI.
