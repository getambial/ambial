import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const web = path.join(root, "apps/web");
const core = path.join(root, "packages/core/src");
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
const failures = [];

function checkImport(file, specifier) {
  const local = specifier.startsWith(".")
    ? path.resolve(path.dirname(file), specifier)
    : specifier.startsWith("@/")
      ? path.resolve(web, specifier.slice(2))
      : undefined;
  if (inside(file, core)) {
    if (!local || !inside(local, core)) return "Core imports must stay inside core";
    if (inside(file, path.join(core, "money")) && !inside(local, path.join(core, "money")))
      return "Money imports must stay inside money";
    if (
      inside(file, path.join(core, "ledger")) &&
      !inside(local, path.join(core, "ledger")) &&
      !inside(local, path.join(core, "money"))
    )
      return "Ledger imports may only use ledger or money";
    if (
      inside(file, path.join(core, "tax")) &&
      !inside(local, path.join(core, "tax")) &&
      !inside(local, path.join(core, "money"))
    )
      return "Tax imports may only use tax or money";
    if (
      inside(file, path.join(core, "fx")) &&
      !inside(local, path.join(core, "fx")) &&
      !inside(local, path.join(core, "money"))
    )
      return "FX imports may only use fx or money";
  }
  if (local && inside(file, web) && !inside(local, web)) return "Use workspace exports";
  if (
    inside(file, path.join(web, "components/ui")) &&
    local &&
    ["features", "server", "app"].some((part) => inside(local, path.join(web, part)))
  )
    return "Shared UI cannot depend on routes, features or server adapters";
  if (
    local &&
    inside(local, path.join(web, "server")) &&
    ["features", "components"].some((part) => inside(file, path.join(web, part)))
  )
    return "Presentation modules cannot import server adapters";
  if (
    local &&
    (local === path.join(web, "i18n/server") || local === path.join(web, "i18n/server.ts")) &&
    ["features", "components"].some((part) => inside(file, path.join(web, part)))
  )
    return "Presentation modules cannot import server i18n catalogs";
}

function visitFolder(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", ".next", "public", "coverage"].includes(entry.name)) visitFolder(file);
      continue;
    }
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(?:test|spec)\.[jt]sx?$|\.d\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      const target =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))
            ? node.arguments[0]
            : undefined;
      if (target && ts.isStringLiteralLike(target)) {
        const problem = checkImport(file, target.text);
        if (problem) failures.push(`${path.relative(root, file)}: ${problem} (${target.text})`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
visitFolder(core);
visitFolder(web);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
