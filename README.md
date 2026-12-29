# Ambial

Simple, open-source business accounting built with Next.js, TypeScript and PostgreSQL. Starts with UK limited companies and supports multiple currencies (`GBP`, `EUR`, `USD`) with exact integer money arithmetic in [`@ambial/core`](packages/core/README.md).

Website: [ambial.co](https://www.ambial.co)

## Features

- **Bank & payout imports**: Auto-detects Revolut Business CSVs, imports Stripe Itemized Payout Reconciliation CSVs (splitting net payouts into gross sales, refunds and processing fees), and includes a column mapper for any generic bank CSV (Starling, Monzo, Wise, Tide, high-street banks). Duplicate rows are skipped automatically.
- **Multi-currency wallets & FX**: Tracks balances in each wallet’s native currency (`GBP`, `EUR`, `USD`), pairs currency exchanges across wallets, and values `EUR` and `USD` activity into `GBP` using ECB reference rates.
- **Human-reviewed transactions**: Single and bulk expense approval, category corrections with immutable history, UK limited company treatments (expense refunds, other income, dividends, tax payments), and immutable reversals across all bank classifications.
- **Invoices**: Draft, edit and issue sequentially numbered invoices with unguessable share/print links, bank payment matching, and immutable voiding for unpaid issued invoices.
- **Receipts & personal expenses**: Upload PDF, JPEG and PNG receipts (stored in PostgreSQL by default, or optionally offloaded to S3 / Cloudflare R2), link them to bank payments or personally paid expenses, and track Director’s Loan Account advances, repayments and opening balances.
- **Reports & year-end export**: Profit and loss (with `GBP` sterling valuation), Balance sheet (with sterling cash valuation), Bank statements, Director loans, and a one-click **Accountant pack ZIP** containing CSV reports and linked receipts from a single read-only database snapshot.

## Self-host with Docker

Run Ambial and PostgreSQL together using [`compose.prod.yaml`](compose.prod.yaml). Database migrations run automatically on startup.

```sh
cat <<EOF > .env
POSTGRES_PASSWORD=$(openssl rand -hex 24)
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_URL=http://localhost:3000
EOF
docker compose -f compose.prod.yaml up -d
```

Open [http://localhost:3000](http://localhost:3000) to create your account and first company. Once your account is created, set `AMBIAL_DISABLE_SIGNUP=true` in `.env` and restart the container to close public registration.

### Environment variables

| Variable                      | Default                 | Purpose                                                                                        |
| ----------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                | Required                | PostgreSQL connection string (set automatically by `compose.prod.yaml`)                        |
| `BETTER_AUTH_SECRET`          | Required                | Random 32+ byte secret (`openssl rand -hex 32`)                                                |
| `BETTER_AUTH_URL`             | `http://localhost:3000` | Public origin where Ambial is served                                                           |
| `AMBIAL_DISABLE_SIGNUP`       | `false`                 | Set `true` to disable new user registration                                                    |
| `AMBIAL_TRUSTED_ORIGINS`      | Empty                   | Optional comma-separated extra allowed origins                                                 |
| `AMBIAL_DEMO_ENABLED`         | `false`                 | Set `true` only on public sandbox instances for a one-click seeded demo                        |
| `AMBIAL_AUTO_MIGRATE`         | `true`                  | Set `false` in Docker if running migrations separately                                         |
| `AMBIAL_S3_BUCKET`            | Empty                   | Optional S3 or Cloudflare R2 bucket for receipt files (PostgreSQL `BYTEA` fallback when unset) |
| `AMBIAL_S3_ACCESS_KEY_ID`     | Empty                   | Required when `AMBIAL_S3_BUCKET` is set                                                        |
| `AMBIAL_S3_SECRET_ACCESS_KEY` | Empty                   | Required when `AMBIAL_S3_BUCKET` is set                                                        |
| `AMBIAL_S3_ENDPOINT`          | Empty                   | Custom S3 endpoint (for example `https://<account>.r2.cloudflarestorage.com`)                  |
| `AMBIAL_S3_REGION`            | `auto` / `us-east-1`    | Defaults to `auto` with a custom endpoint, `us-east-1` on AWS S3                               |
| `AMBIAL_S3_PREFIX`            | `receipts`              | Object key prefix inside the bucket                                                            |

Existing PostgreSQL-stored receipts remain readable if you enable S3 or Cloudflare R2 later.

## Local development

Requires Node 24 (`.nvmrc`), pnpm 12.14.0 and PostgreSQL:

```sh
pnpm install --frozen-lockfile
docker compose up -d --wait
cp -n apps/web/.env.example apps/web/.env.local
```

Set `BETTER_AUTH_SECRET` in `apps/web/.env.local` to the output of `openssl rand -hex 32`, then migrate and start the dev server:

```sh
pnpm db:migrate
pnpm dev
```

### Checks and tests

```sh
pnpm check                  # Format, lint, boundaries, typecheck, unit tests, production build
pnpm check:core             # Standalone @ambial/core package tarball check
```

Set `AMBIAL_TEST_DATABASE_URL` to a PostgreSQL connection string (for example `postgresql://ambial:ambial-local@127.0.0.1:55437/ambial`) when running `pnpm test` to include the full database integration suite.

## Workspace layout

- `packages/core`: Zero-dependency accounting core (`@ambial/core`, MIT-licensed) with `bigint` money, invoices, expenses, exchanges, director loans, reporting and FX valuation. See [`packages/core/README.md`](packages/core/README.md).
- `apps/web`: Next.js 16 web application (`AGPL-3.0-only`), PostgreSQL migrations (`apps/web/migrations`), Better Auth integration and server stores.

## Scope

Ambial keeps accurate company books and exports clean records for your accountant or filing software. It does not file tax returns directly or provide tax advice.

## Security

See [`SECURITY.md`](SECURITY.md) for private vulnerability reporting.

## Licence

The Ambial web application (`apps/web`) is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). You can run it yourself for free, modify it and share it. If you run a modified version over a network for other users, you must offer them its source code under the same licence.

The standalone accounting core (`packages/core`, published as `@ambial/core`) is licensed under the [MIT License](packages/core/LICENSE) so you can use it freely in any project. Third-party components retain their own licences, and the Ambial name and logo are not licensed for use by other products.
