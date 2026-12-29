# Contributing to Ambial

Ambial is open source under AGPL-3.0-only and maintained primarily by one person. Bug reports, security reports and small targeted fixes are welcome. Please open an issue before investing time in larger feature pull requests, as scope is kept intentionally tight.

## Architecture and boundaries

- Keep domain logic in `packages/core` with zero framework, SQL or network dependencies. See [packages/core/README.md](packages/core/README.md).
- Keep country-specific accounting packs in `packages/countries` (`@ambial/countries`, organised by ISO 3166-1 alpha-2 subpath) depending only on `@ambial/core`. See [packages/countries/README.md](packages/countries/README.md).
- Keep web application code organised by feature in `apps/web/features/` and server persistence in `apps/web/server/`.
- Shared UI primitives live in `apps/web/components/ui` and cannot depend on routes, features or server adapters.
- User-facing copy lives in `apps/web/i18n/en-GB/` (client catalogs via `@/i18n`, server error catalogs via `@/i18n/server`).

## Financial integrity rules

- Represent money in explicit currencies and exact integer minor units (`bigint`). Never convert booked money through floating-point numbers or combine unlike currencies without an explicit valuation.
- Verify company membership inside a database transaction on every company-scoped read and write.
- Require explicit authenticated human confirmation before changing posted books, validate `evidence_hash` / version on commit, make retries idempotent and preserve immutable audit history for corrections and reversals.

## Verification

- Include regression tests for financial rules and real PostgreSQL integration tests for persistence changes.
- Use synthetic fixtures only. Never commit real bank statements, credentials or personal financial records.
- Run `pnpm check`, `pnpm check:core` and `pnpm check:countries` before opening a pull request. Set `AMBIAL_TEST_DATABASE_URL` to run the full PostgreSQL integration test suite locally.

## Licence

Contributions to `apps/web` and repository tooling are made available under [AGPL-3.0-only](LICENSE). Contributions to `packages/core` and `packages/countries` are made available under [MIT](packages/core/LICENSE).
