import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../packages/core/", import.meta.url));
const countries = fileURLToPath(new URL("../packages/countries/", import.meta.url));
const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const consumer = mkdtempSync(join(tmpdir(), "ambial-countries-consumer-"));

try {
  execFileSync("pnpm", ["pack", "--pack-destination", consumer], { cwd: core, stdio: "inherit" });
  execFileSync("pnpm", ["pack", "--pack-destination", consumer], {
    cwd: countries,
    stdio: "inherit",
  });
  const archives = readdirSync(consumer).filter((file) => file.endsWith(".tgz"));
  const coreArchive = archives.find((file) => file.startsWith("ambial-core-"));
  const countriesArchive = archives.find((file) => file.startsWith("ambial-countries-"));
  if (!coreArchive || !countriesArchive) {
    throw new Error("Packing core or countries produced no archive.");
  }

  const { packageManager } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      packageManager,
    }),
  );
  writeFileSync(
    join(consumer, "pnpm-workspace.yaml"),
    `overrides:\n  "@ambial/core": "file:./${coreArchive}"\n`,
  );
  execFileSync(
    "pnpm",
    [
      "add",
      "--offline",
      "--ignore-scripts",
      "--lockfile=false",
      `./${coreArchive}`,
      `./${countriesArchive}`,
    ],
    { cwd: consumer, stdio: "inherit" },
  );
  copyFileSync(
    new URL("./fixtures/countries-consumer.mts", import.meta.url),
    join(consumer, "consumer.mts"),
  );
  execFileSync(
    process.execPath,
    [
      compiler,
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--lib",
      "ES2022",
      "consumer.mts",
    ],
    { cwd: consumer, stdio: "inherit" },
  );
  execFileSync(process.execPath, ["consumer.mjs"], { cwd: consumer, stdio: "inherit" });
  console.log(
    "The packed @ambial/countries library passed the standalone TypeScript and Node checks.",
  );
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
