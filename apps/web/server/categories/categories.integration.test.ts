import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { BillingParty } from "@ambial/core/invoices";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CategoryList } from "../../lib/categories";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { categoryStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const seller: BillingParty = {
  name: "Synthetic company",
  email: "billing@example.test",
  addressLine1: "1 Example Road",
  addressLine2: "",
  city: "London",
  postalCode: "E1 1AA",
  country: "UK",
};
function renamed(list: CategoryList, name: string) {
  return {
    ...list,
    items: list.items.map((item) => (item.id === "office" ? { ...item, name } : item)),
  };
}

describe.skipIf(!databaseUrl)("Company expense categories", () => {
  const schema = `category_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const categories = categoryStore(database);
  const companies = companyStore(database);
  const user = randomUUID();
  const outsider = randomUUID();
  let first: string;
  let second: string;
  let legacyTransaction: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await database.query(
      "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    const directory = new URL("../../migrations/", import.meta.url);
    for (const name of (await readdir(directory))
      .filter((file) => file.endsWith(".sql") && file < "0006")
      .sort()) {
      const sql = await readFile(new URL(name, directory), "utf8");
      await database.query(sql);
      await database.query("INSERT INTO ambial_migration(name,checksum) VALUES($1,$2)", [
        name,
        createHash("sha256").update(sql).digest("hex"),
      ]);
    }
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1,$2,$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),($4,$2,$5,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
      [
        user,
        "Synthetic founder",
        "category-first@example.test",
        outsider,
        "category-other@example.test",
      ],
    );
    first = randomUUID();
    second = randomUUID();
    await database.query(
      "INSERT INTO company(id,name) VALUES($1,'Existing company'),($2,'Other existing company')",
      [first, second],
    );
    await database.query(
      "INSERT INTO company_member(company_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')",
      [first, second, user],
    );
    for (const category of ["software", "historic-custom"]) {
      const id = randomUUID();
      legacyTransaction = id;
      await database.query(
        "INSERT INTO statement_transaction(id,company_id,provider,account,currency,source_id,completed_date,row_number,evidence,evidence_hash,source_file_hash,imported_by) VALUES($1,$2,'revolut','Synthetic wallet','GBP',$1,'2026-11-03',2,'{}','hash','file',$3)",
        [id, first, user],
      );
      await database.query(
        "INSERT INTO statement_expense(transaction_id,company_id,evidence_hash,category,currency,minor_units,expense_date,description,approved_by) VALUES($1,$2,'hash',$3,'GBP','1050','2026-11-03','Synthetic legacy expense',$4)",
        [id, first, category, user],
      );
    }
    await migrate(database);
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("backfills defaults and preserves used legacy category links", async () => {
    const list = await categories.loadCategories(user, first);
    expect(list.revision).toBe(1);
    expect(list.items).toHaveLength(14);
    expect(list.items.find((item) => item.id === "software")).toMatchObject({
      name: "Software",
      group: "subscriptions",
      archived: false,
    });
    expect(list.items.find((item) => item.id === "historic-custom")).toMatchObject({
      group: "other",
    });
    expect((await categories.loadCategories(user, second)).items).toHaveLength(12);
    const created = (await companies.createCompany(user, "Created after migration")).id;
    expect((await categories.loadCategories(user, created)).items).toHaveLength(12);
  });

  it("isolates company edits and preserves durable category identity", async () => {
    const list = await categories.loadCategories(user, first);
    const custom = {
      id: randomUUID(),
      name: "Training",
      description: "Courses and books",
      group: "professional-services",
      archived: false,
    };
    const saved = await categories.saveCompanySettings(user, first, {
      categories: {
        ...renamed(list, "Stationery"),
        items: [...renamed(list, "Stationery").items, custom],
      },
    });
    expect(saved.categories?.revision).toBe(list.revision + 1);
    expect(saved.categories?.items.find((item) => item.id === "office")?.name).toBe("Stationery");
    expect(
      (await categories.loadCategories(user, second)).items.find((item) => item.id === "office")
        ?.name,
    ).toBe("Office & communications");
    const current = await categories.loadCategories(user, first);
    await categories.saveCompanySettings(user, first, {
      categories: {
        ...current,
        items: current.items.map((item) =>
          item.id === custom.id ? { ...item, archived: true, group: "other" } : item,
        ),
      },
    });
    expect(
      (await categories.loadCategories(user, first)).items.find((item) => item.id === custom.id),
    ).toMatchObject({ id: custom.id, archived: true, group: "other" });
    const foreign = await categories.loadCategories(user, second);
    await expect(
      categories.saveCompanySettings(user, second, {
        categories: { ...foreign, items: [...foreign.items, custom] },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      categories.saveCompanySettings(user, first, {
        categories: { ...current, items: current.items.filter((item) => item.id !== "office") },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects deletion, invalid categories and unauthorized reads or saves", async () => {
    const list = await categories.loadCategories(user, second);
    await expect(
      categories.saveCompanySettings(user, second, {
        categories: { ...list, items: list.items.filter((item) => item.id !== "office") },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      categories.saveCompanySettings(user, second, {
        categories: {
          ...list,
          items: [
            ...list.items,
            { id: "fabricated-key", name: "Bad", description: "", group: "other", archived: false },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(categories.loadCategories(outsider, first)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(categories.saveCompanySettings(outsider, first, { seller })).rejects.toMatchObject(
      { code: "not-found" },
    );
  });

  it("rejects duplicate active names while allowing archived names to be reused", async () => {
    const company = (await companies.createCompany(user, "Category names company")).id;
    const list = await categories.loadCategories(user, company);
    const duplicate = {
      id: randomUUID(),
      name: "  office & COMMUNICATIONS  ",
      description: "",
      group: "office",
      archived: false,
    };
    await expect(
      categories.saveCompanySettings(user, company, {
        categories: { ...list, items: [...list.items, duplicate] },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    const saved = await categories.saveCompanySettings(user, company, {
      categories: {
        ...list,
        items: [
          ...list.items.map((item) => (item.id === "office" ? { ...item, archived: true } : item)),
          duplicate,
        ],
      },
    });
    expect(saved.categories?.items.find((item) => item.id === duplicate.id)?.name).toBe(
      "office & COMMUNICATIONS",
    );
  });

  it("detects concurrent category edits and rolls back billing on a stale revision", async () => {
    const list = await categories.loadCategories(user, second);
    const results = await Promise.allSettled([
      categories.saveCompanySettings(user, second, { categories: renamed(list, "Office A") }),
      categories.saveCompanySettings(user, second, { categories: renamed(list, "Office B") }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await categories.saveCompanySettings(user, second, { seller });
    await expect(
      categories.saveCompanySettings(user, second, {
        seller: { ...seller, name: "Must roll back" },
        categories: list,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (await database.query("SELECT details FROM company_billing WHERE company_id=$1", [second]))
        .rows[0].details.name,
    ).toBe(seller.name);
    const current = await categories.loadCategories(user, second);
    await expect(
      categories.saveCompanySettings(user, second, {
        seller: { ...seller, name: "" },
        categories: renamed(current, "Must roll back"),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await categories.loadCategories(user, second)).toEqual(current);
  });

  it("reserves new custom identifiers across concurrent company saves", async () => {
    const left = (await companies.createCompany(user, "Left custom category company")).id;
    const right = (await companies.createCompany(user, "Right custom category company")).id;
    const [leftList, rightList] = await Promise.all([
      categories.loadCategories(user, left),
      categories.loadCategories(user, right),
    ]);
    const custom = {
      id: randomUUID(),
      name: "Training",
      description: "",
      group: "other",
      archived: false,
    };
    const results = await Promise.allSettled([
      categories.saveCompanySettings(user, left, {
        categories: { ...leftList, items: [...leftList.items, custom] },
      }),
      categories.saveCompanySettings(user, right, {
        categories: { ...rightList, items: [...rightList.items, custom] },
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const stored = await database.query(
      "SELECT company_id FROM company_expense_category WHERE id=$1",
      [custom.id],
    );
    expect(stored.rows).toHaveLength(1);
  });

  it("keeps independent category and billing updates from overwriting one another", async () => {
    const list = await categories.loadCategories(user, second);
    await Promise.all([
      categories.saveCompanySettings(user, second, {
        seller: { ...seller, name: "Updated billing" },
      }),
      categories.saveCompanySettings(user, second, {
        categories: renamed(list, "Updated categories"),
      }),
    ]);
    expect(
      (await database.query("SELECT details FROM company_billing WHERE company_id=$1", [second]))
        .rows[0].details.name,
    ).toBe("Updated billing");
    expect(
      (await categories.loadCategories(user, second)).items.find((item) => item.id === "office")
        ?.name,
    ).toBe("Updated categories");
  });

  it("enforces category and statement company relationships in PostgreSQL", async () => {
    const foreignId = randomUUID();
    const list = await categories.loadCategories(user, second);
    await categories.saveCompanySettings(user, second, {
      categories: {
        ...list,
        items: [
          ...list.items,
          {
            id: foreignId,
            name: "Foreign custom",
            description: "",
            group: "other",
            archived: false,
          },
        ],
      },
    });
    await expect(
      database.query("UPDATE statement_expense SET category=$1 WHERE transaction_id=$2", [
        foreignId,
        legacyTransaction,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      database.query(
        "UPDATE statement_expense SET company_id=$1,category='office' WHERE transaction_id=$2",
        [second, legacyTransaction],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    expect(
      (
        await database.query("SELECT category FROM statement_expense WHERE transaction_id=$1", [
          legacyTransaction,
        ])
      ).rows[0].category,
    ).toBe("historic-custom");
  });
});
