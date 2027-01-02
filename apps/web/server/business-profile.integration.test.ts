import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { companyStore } from "./company-store";
import { categoryStore } from "./categories/store";
import { directorLoanStore } from "./director-loans/store";
import { statementStore } from "./imports/statement-store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const profile = { countryCode: "GB", businessType: "uk-ltd" } as const;
const seller = {
  name: "Synthetic company",
  email: "billing@example.test",
  addressLine1: "1 Example Road",
  addressLine2: "",
  city: "London",
  postalCode: "E1 1AA",
  country: "France",
};

describe.skipIf(!databaseUrl)("Company business profile persistence", () => {
  const schema = `business_profile_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const settings = categoryStore(database);
  const statements = statementStore(database);
  const loans = directorLoanStore(database);
  const user = randomUUID();
  const outsider = randomUUID();
  const legacyCompany = randomUUID();
  let legacyTransaction: { id: string; evidenceHash: string };
  let priorEvidence: unknown;

  async function payment(companyId: string) {
    const csv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      `2026-11-03,${randomUUID()},TOPUP,COMPLETED,Synthetic advance,,GBP wallet,GBP,100.00,100.00,GBP,100.00,0.00,GBP,100.00,`,
    ].join("\n");
    const preview = await statements.preview(user, companyId, csv);
    await statements.confirm(user, companyId, csv, preview.fileHash);
    const { rows } = await database.query<{ id: string; evidenceHash: string }>(
      'SELECT id, evidence_hash AS "evidenceHash" FROM statement_transaction WHERE company_id = $1 AND source_id = $2',
      [companyId, preview.rows[0]?.transactionId],
    );
    if (!rows[0]) throw new Error("Synthetic receipt unavailable.");
    return rows[0];
  }

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await database.query(
      "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    const directory = new URL("../migrations/", import.meta.url);
    for (const name of (await readdir(directory))
      .filter((file) => file.endsWith(".sql") && file < "0011")
      .sort()) {
      const sql = await readFile(new URL(name, directory), "utf8");
      await database.query(sql);
      await database.query("INSERT INTO ambial_migration(name,checksum) VALUES($1,$2)", [
        name,
        createHash("sha256").update(sql).digest("hex"),
      ]);
    }
    await database.query(
      "INSERT INTO \"user\" (id,name,email,\"emailVerified\",\"createdAt\",\"updatedAt\") VALUES($1,'Synthetic founder','profile@example.test',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),($2,'Synthetic outsider','profile-other@example.test',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
      [user, outsider],
    );
    await database.query("INSERT INTO company(id,name) VALUES($1,'Existing company')", [
      legacyCompany,
    ]);
    await database.query(
      "INSERT INTO company_member(company_id,user_id,role) VALUES($1,$2,'owner')",
      [legacyCompany, user],
    );
    const legacyTxId = randomUUID();
    const legacySourceId = randomUUID();
    const legacyEvidenceObj = {
      account: "GBP wallet",
      transactionId: legacySourceId,
      type: "TOPUP",
      completedDate: "2026-11-03",
      description: "Synthetic advance",
      reference: "",
      amount: { currency: "GBP", minorUnits: "10000" },
      paymentAmount: { currency: "GBP", minorUnits: "10000" },
      originalAmount: { currency: "GBP", minorUnits: "10000" },
      fee: { currency: "GBP", minorUnits: "0" },
      balance: { currency: "GBP", minorUnits: "10000" },
      exchangeRate: null,
    };
    const legacyEvidenceHash = createHash("sha256")
      .update(JSON.stringify(legacyEvidenceObj))
      .digest("hex");
    await database.query(
      `INSERT INTO statement_transaction (
         id, company_id, provider, account, currency, source_id, completed_date,
         row_number, evidence, evidence_hash, source_file_hash, imported_by
       ) VALUES ($1,$2,'revolut','GBP wallet','GBP',$3,'2026-11-03'::date,2,$4::jsonb,$5,'legacy-file',$6)`,
      [
        legacyTxId,
        legacyCompany,
        legacySourceId,
        JSON.stringify({ rowNumber: 2, ...legacyEvidenceObj }),
        legacyEvidenceHash,
        user,
      ],
    );
    legacyTransaction = { id: legacyTxId, evidenceHash: legacyEvidenceHash };
    await database.query(
      "INSERT INTO director_loan_advance(company_id,transaction_id,evidence_hash,currency,minor_units,lender_user_id,approved_by) VALUES($1,$2,$3,'GBP',10000,$4,$4)",
      [legacyCompany, legacyTransaction.id, legacyTransaction.evidenceHash, user],
    );
    priorEvidence = (
      await database.query("SELECT * FROM statement_transaction WHERE company_id=$1", [
        legacyCompany,
      ])
    ).rows;
    await migrate(database);
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("leaves existing companies unconfirmed and preserves imported evidence and old loan retries", async () => {
    expect((await companies.getCompany(user, legacyCompany))?.businessProfile).toBeNull();
    expect(
      (
        await database.query("SELECT * FROM statement_transaction WHERE company_id=$1", [
          legacyCompany,
        ])
      ).rows,
    ).toEqual(priorEvidence);
    const before = (
      await database.query("SELECT * FROM director_loan_advance WHERE company_id=$1", [
        legacyCompany,
      ])
    ).rows;
    await loans.recordDirectorLoan(user, legacyCompany, {
      transactionId: legacyTransaction.id,
      evidenceHash: legacyTransaction.evidenceHash,
      approvalId: randomUUID(),
    });
    expect(
      (
        await database.query("SELECT * FROM director_loan_advance WHERE company_id=$1", [
          legacyCompany,
        ])
      ).rows,
    ).toEqual(before);
    expect(await loans.listDirectorLoanBalances(user, legacyCompany, "2026-11-30")).toEqual([
      { currency: "GBP", minorUnits: "10000" },
    ]);
    const receipt = await payment(legacyCompany);
    await expect(
      loans.recordDirectorLoan(user, legacyCompany, {
        transactionId: receipt.id,
        evidenceHash: receipt.evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("keeps billing-only saves unconfirmed, scopes confirmation to membership and separates billing country", async () => {
    const company = await companies.createCompany(user, "Unconfirmed company");
    expect(company.businessProfile).toBeNull();
    await settings.saveCompanySettings(user, company.id, { seller });
    expect((await companies.getCompany(user, company.id))?.businessProfile).toBeNull();
    await expect(
      settings.saveCompanySettings(outsider, company.id, { businessProfile: profile }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(await companies.getCompany(outsider, company.id)).toBeNull();
    const receipt = await payment(company.id);
    const input = {
      transactionId: receipt.id,
      evidenceHash: receipt.evidenceHash,
      approvalId: randomUUID(),
    };
    await expect(loans.recordDirectorLoan(user, company.id, input)).rejects.toMatchObject({
      code: "validation",
    });
    const confirmed = await settings.saveCompanySettings(user, company.id, {
      businessProfile: profile,
    });
    expect(confirmed.businessProfile).toEqual(profile);
    expect(confirmed.categories?.items.find((item) => item.id === "payroll")?.name).toBe(
      "Director salary & payroll",
    );
    expect((await companies.getCompany(user, company.id))?.businessProfile).toEqual(profile);
    expect(
      (
        await database.query("SELECT details FROM company_billing WHERE company_id=$1", [
          company.id,
        ])
      ).rows[0].details.country,
    ).toBe("France");
    await loans.recordDirectorLoan(user, company.id, input);
    expect(await loans.listDirectorLoanBalances(user, company.id, "2026-11-30")).toEqual([
      { currency: "GBP", minorUnits: "10000" },
    ]);
    await settings.saveCompanySettings(user, company.id, {
      seller: { ...seller, name: "Updated billing" },
    });
    expect((await companies.getCompany(user, company.id))?.businessProfile).toEqual(profile);
  });

  it("persists explicit setup profiles and rejects unsupported values atomically", async () => {
    const company = await companies.createCompany(user, "Confirmed company", profile);
    expect(await companies.getCompany(user, company.id)).toEqual(company);
    expect(
      (await companies.listCompanies(user)).find((item) => item.id === company.id)?.businessProfile,
    ).toEqual(profile);
    await expect(
      companies.createCompany(user, "Unsupported", {
        countryCode: "US",
        businessType: "us-llc",
      }),
    ).rejects.toThrow();
    await expect(
      settings.saveCompanySettings(user, company.id, {
        businessProfile: { countryCode: "GB", businessType: "partnership" },
        seller,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      settings.saveCompanySettings(user, company.id, {
        businessProfile: { countryCode: "GB", businessType: "limited-company" },
        seller,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    const unconfirmed = await companies.createCompany(user, "Atomic confirmation");
    await expect(
      settings.saveCompanySettings(user, unconfirmed.id, {
        businessProfile: profile,
        seller: { ...seller, name: "" },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect((await companies.getCompany(user, unconfirmed.id))?.businessProfile).toBeNull();
    // DB check enforces paired ISO alpha-2 country code and lowercase kebab-case entity ID format
    for (const values of [
      ["GB", null],
      [null, "uk-ltd"],
      ["gb", "uk-ltd"],
      ["GBR", "uk-ltd"],
      ["GB", "UK_LTD"],
      ["GB", ""],
    ])
      await expect(
        database.query("UPDATE company SET country_code=$2,business_type=$3 WHERE id=$1", [
          unconfirmed.id,
          ...values,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
  });

  it("validates and normalises UK seller fields via the GB country pack and rolls back invalid saves atomically", async () => {
    const company = await companies.createCompany(user, "GB validation company", profile);
    const saved = await settings.saveCompanySettings(user, company.id, {
      seller: {
        ...seller,
        country: "United Kingdom",
        postalCode: "sw1a1aa",
        companyNumber: "sc 123456",
        vatNumber: "364 6989 38",
        sortCode: "040075",
        accountNumber: "1234 5678",
      },
    });
    expect(saved.seller).toMatchObject({
      postalCode: "SW1A 1AA",
      companyNumber: "SC123456",
      vatNumber: "GB364698938",
      sortCode: "04-00-75",
      accountNumber: "12345678",
    });
    const stored = (
      await database.query("SELECT details FROM company_billing WHERE company_id=$1", [company.id])
    ).rows[0]?.details;
    expect(stored).toMatchObject({
      postalCode: "SW1A 1AA",
      companyNumber: "SC123456",
      vatNumber: "GB364698938",
      sortCode: "04-00-75",
      accountNumber: "12345678",
    });

    for (const badFields of [
      { companyNumber: "1234" },
      { vatNumber: "GB123456789" },
      { sortCode: "04-00-7" },
      { accountNumber: "1234567" },
      { country: "United Kingdom", postalCode: "NOT A POSTCODE" },
    ]) {
      await expect(
        settings.saveCompanySettings(user, company.id, {
          seller: { ...seller, country: "United Kingdom", postalCode: "SW1A 1AA", ...badFields },
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }

    const atomicCompany = await companies.createCompany(user, "Atomic GB rollback");
    await expect(
      settings.saveCompanySettings(user, atomicCompany.id, {
        businessProfile: profile,
        seller: {
          ...seller,
          country: "United Kingdom",
          postalCode: "SW1A 1AA",
          vatNumber: "GB123456789",
        },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect((await companies.getCompany(user, atomicCompany.id))?.businessProfile).toBeNull();
    expect(
      (
        await database.query("SELECT 1 FROM company_billing WHERE company_id=$1", [
          atomicCompany.id,
        ])
      ).rowCount,
    ).toBe(0);
  });
});
