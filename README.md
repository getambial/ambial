# Ambial

Simple, open-source business accounting built with Next.js, TypeScript and PostgreSQL. Supports UK limited companies and UK sole traders across 49 ISO 4217 native currencies, 30 ECB-backed reporting currencies and verified bank/payment connectors (`GBP`, `EUR`, `USD`) with exact integer money arithmetic in [`@ambial/core`](packages/core/README.md).

Website: [ambial.co](https://www.ambial.co)

## Features

- **Bank & payout imports**: Auto-detects Revolut Business CSVs, imports Stripe Itemized Payout Reconciliation CSVs (splitting net payouts into gross sales, refunds and processing fees), connects Starling Bank, Enable Banking and Stripe feeds (`GBP`, `EUR`, `USD`), and includes a column mapper for generic bank CSVs. Duplicate rows are skipped automatically.
- **Multi-currency records & FX**: Records invoices, credit notes and personal expenses natively in all 49 ISO 4217 currencies (0-, 2- and 3-decimal minor units), pairs currency exchanges across wallets, and consolidates Profit and loss and bank balances into any of 30 ECB-backed reporting currencies using exact rational same-day triangulation from raw ECB reference observations.
- **Human-reviewed transactions**: Single and bulk expense approval with merchant-history category suggestions learned from your company’s own approved expenses, category corrections with immutable history, entity-specific bank treatments (UK limited company dividends and Director’s Loan Account, or UK sole trader SA103 categories, owner’s drawings and capital introduced, plus expense refunds, other income and tax payments), and immutable reversals across all bank classifications.
- **Invoices & UK VAT**: Draft, edit and issue sequentially numbered invoices with per-line VAT rates, unguessable share/print links, bank payment matching, immutable voiding for unpaid issued invoices, immutable sequential VAT credit notes (`CN-001`, adjusting sales, balance sheet customer credits and HMRC VAT Return Boxes 1 and 6), and an HMRC VAT Return report (Boxes 1 to 9, always valued in GBP independently of the company’s reporting currency) with completeness-checked CSV export.
- **Receipts & personal expenses**: Upload PDF, JPEG and PNG receipts (stored in PostgreSQL by default, or optionally offloaded to S3 / Cloudflare R2), extract supplier, date, total, VAT and reference locally from digital PDFs with smart bank-transaction match suggestions, pre-fill personally paid expenses, and track Director’s Loan Account advances, repayments and opening balances.
- **Reports & year-end export**: Profit and loss (with configurable reporting-currency valuation), Balance sheet (with reporting-currency cash valuation and VAT control accounts), HMRC VAT Return, Bank statements, Director loans, per-company **lock dates** (with pre-lock readiness checks and immutable lock/unlock history), and a one-click **Accountant pack ZIP** containing CSV reports and linked receipts from a single read-only database snapshot.

## Local receipt parsing & smart suggestions

Ambial includes built-in, zero-API automation to speed up day-to-day bookkeeping while keeping every posted entry human-reviewed:

- **Local PDF text extraction**: When you upload a digital PDF receipt or supplier invoice, Ambial extracts text locally on your server using `unpdf` and deterministically parses supplier, date, exact integer total, VAT and invoice reference. No external OCR or AI APIs are called, and no receipt data leaves your server. Image receipts (JPEG/PNG) and scanned PDFs without embedded text fall back cleanly to file-name hints without blocking uploads.
- **Smart receipt matching**: Unmatched receipts are scored deterministically against unlinked bank transactions using exact amount and currency (checking both settled wallet amounts and original foreign-currency card amounts), date proximity, invoice reference matches, and merchant/file-name overlap. Top matches appear in the receipt panel for one-click link review, and clear top matches are pre-selected in the link dialog.
- **Personal expense pre-fill**: Recording a personally paid expense from a receipt pre-fills the supplier, date, amount and currency from extracted metadata so you only review, add the category and purpose, and confirm.
- **Merchant-history category suggestions**: Single and bulk expense review normalise bank merchant descriptions and suggest a category when at least 60% of your company’s previously approved expenses for that merchant use the same active category.

Every suggestion is advisory: Ambial never posts expenses or links receipts silently without explicit confirmation.

## Self-host with Docker

Run Ambial and PostgreSQL together using [`compose.prod.yaml`](compose.prod.yaml). Database migrations run automatically on startup.

```sh
cat <<EOF > .env
POSTGRES_PASSWORD=$(openssl rand -hex 24)
AMBIAL_SECRET=$(openssl rand -hex 32)
AMBIAL_URL=http://localhost:3000
EOF
docker compose -f compose.prod.yaml up -d
```

Open [http://localhost:3000](http://localhost:3000) to create your owner account and first company. Public registration closes automatically once the first account is created; set `AMBIAL_ALLOW_SIGNUP=true` only if you want open multi-user registration.

### Environment variables

| Variable                                 | Default                         | Purpose                                                                                                                                                    |
| ---------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                           | Required                        | PostgreSQL connection string (set automatically by `compose.prod.yaml`)                                                                                    |
| `AMBIAL_SECRET`                          | Required                        | Random 32+ character secret (`openssl rand -hex 32`)                                                                                                       |
| `AMBIAL_URL`                             | `http://localhost:3000`         | Public origin where Ambial is served                                                                                                                       |
| `AMBIAL_ALLOW_SIGNUP`                    | `false`                         | Allows creating the first owner account on an empty database, then closes registration automatically. Set `true` for open sign-ups                         |
| `AMBIAL_TRUSTED_ORIGINS`                 | Empty                           | Optional comma-separated extra allowed origins                                                                                                             |
| `AMBIAL_AUTO_MIGRATE`                    | `true`                          | Set `false` in Docker if running migrations separately                                                                                                     |
| `AMBIAL_S3_BUCKET`                       | Empty                           | Optional S3 or Cloudflare R2 bucket for receipt files (PostgreSQL `BYTEA` fallback when unset)                                                             |
| `AMBIAL_S3_ACCESS_KEY_ID`                | Empty                           | Required when `AMBIAL_S3_BUCKET` is set                                                                                                                    |
| `AMBIAL_S3_SECRET_ACCESS_KEY`            | Empty                           | Required when `AMBIAL_S3_BUCKET` is set                                                                                                                    |
| `AMBIAL_S3_ENDPOINT`                     | Empty                           | Custom S3 endpoint (for example `https://<account>.r2.cloudflarestorage.com`)                                                                              |
| `AMBIAL_S3_REGION`                       | `auto` / `us-east-1`            | Defaults to `auto` with a custom endpoint, `us-east-1` on AWS S3                                                                                           |
| `AMBIAL_S3_PREFIX`                       | `receipts`                      | Object key prefix inside the bucket                                                                                                                        |
| `AMBIAL_BANK_SYNC_KEY`                   | Falls back to `AMBIAL_SECRET`   | Dedicated 16+ character key for encrypting connected bank feed credentials at rest (back up safely; rotating requires versioned keys)                      |
| `AMBIAL_BANK_SYNC_KEY_VERSION`           | `1`                             | Active encryption key version; retain previous versions in `AMBIAL_BANK_SYNC_PREVIOUS_KEYS` (`1:oldsecret`) or `AMBIAL_BANK_SYNC_KEY_V<n>` during rotation |
| `AMBIAL_BANK_SYNC_PREVIOUS_KEYS`         | Empty                           | Comma-separated `version:secret` pairs for decrypting credentials encrypted under earlier key versions                                                     |
| `AMBIAL_DISABLE_BANK_SYNC_SCHEDULER`     | `false`                         | Set `true` to disable the built-in background bank sync scheduler in this Node process                                                                     |
| `AMBIAL_BANK_SYNC_POLL_SECONDS`          | `300`                           | Interval in seconds (30 to 3600) between scheduler passes claiming due bank connections                                                                    |
| `AMBIAL_DISABLE_DIRECT_BANK_TOKENS`      | `false`                         | Set `true` on multi-tenant hosted deployments to disable direct personal access token bank connectors                                                      |
| `AMBIAL_ENABLE_BANKING_APP_ID`           | Empty                           | Enable Banking application ID for UK and EU Open Banking OAuth (register callback `<AMBIAL_URL>/app/api/bank-sync/callback/enable-banking`)                |
| `AMBIAL_ENABLE_BANKING_PRIVATE_KEY`      | Empty                           | PEM-encoded RSA private key for signing Enable Banking RS256 JWT requests (supports `\n` escapes)                                                          |
| `AMBIAL_ENABLE_BANKING_PRIVATE_KEY_PATH` | Empty                           | Path to a PEM-encoded RSA private key file on disk (alternative to `AMBIAL_ENABLE_BANKING_PRIVATE_KEY`)                                                    |
| `AMBIAL_ENABLE_BANKING_API_URL`          | `https://api.enablebanking.com` | Optional override for the Enable Banking API base URL (must use HTTPS in production)                                                                       |

Existing PostgreSQL-stored receipts remain readable if you enable S3 or Cloudflare R2 later.

## Local development

Requires Node 24 (`.nvmrc`), pnpm 12.14.0 and PostgreSQL:

```sh
pnpm install --frozen-lockfile
docker compose up -d --wait
cp -n apps/web/.env.example apps/web/.env.local
```

Set `AMBIAL_SECRET` in `apps/web/.env.local` to the output of `openssl rand -hex 32`, then migrate and start the dev server:

```sh
pnpm db:migrate
pnpm dev
```

### Checks and tests

```sh
pnpm check                  # Format, lint, boundaries, typecheck, unit tests, production build
pnpm check:core             # Standalone @ambial/core package tarball check
pnpm check:countries        # Standalone @ambial/countries package tarball check
```

Set `AMBIAL_TEST_DATABASE_URL` to a PostgreSQL connection string (for example `postgresql://ambial:ambial-local@127.0.0.1:55437/ambial`) when running `pnpm test` to include the full database integration suite.

## Workspace layout

- `packages/core`: Zero-dependency accounting core (`@ambial/core`, MIT-licensed) with `bigint` money, ledger, tax, FX, invoices, expenses, exchanges, director loans and reporting. See [`packages/core/README.md`](packages/core/README.md).
- `packages/countries`: Country packs (`@ambial/countries`, MIT-licensed), starting with `@ambial/countries/gb` for UK company fields, default Chart of Accounts, VAT rates and HMRC VAT Return Boxes 1 to 9. See [`packages/countries/README.md`](packages/countries/README.md).
- `apps/web`: Next.js 16 web application (`AGPL-3.0-only`), PostgreSQL migrations (`apps/web/migrations`), Better Auth integration and server stores.

## Scope

Ambial keeps accurate company books and exports clean records for your accountant or filing software. It does not file tax returns directly or provide tax advice.

## Security

See [`SECURITY.md`](SECURITY.md) for private vulnerability reporting.

## Licence

The Ambial web application (`apps/web`) is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). You can run it yourself for free, modify it and share it. If you run a modified version over a network for other users, you must offer them its source code under the same licence.

The standalone accounting core (`packages/core`, published as `@ambial/core`) and country packs (`packages/countries`, published as `@ambial/countries`) are licensed under the [MIT License](packages/core/LICENSE) so you can use them freely in any project. Third-party components retain their own licences, and the Ambial name and logo are not licensed for use by other products.
