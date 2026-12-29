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
const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const consumer = mkdtempSync(join(tmpdir(), "ambial-core-consumer-"));

try {
  execFileSync("pnpm", ["pack", "--pack-destination", consumer], { cwd: core, stdio: "inherit" });
  const archive = readdirSync(consumer).find((file) => file.endsWith(".tgz"));
  if (!archive) throw new Error("Packing core produced no archive.");

  const { packageManager } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module", packageManager }),
  );
  execFileSync(
    "pnpm",
    ["add", "--offline", "--ignore-scripts", "--lockfile=false", `./${archive}`],
    { cwd: consumer, stdio: "inherit" },
  );
  copyFileSync(
    new URL("./fixtures/core-consumer.mts", import.meta.url),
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
  console.log("The packed library passed the standalone TypeScript and Node checks.");
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
