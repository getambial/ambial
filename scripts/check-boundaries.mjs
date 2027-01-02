import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const web = path.join(root, "apps/web");
const packagesDir = path.join(root, "packages");
const core = path.join(packagesDir, "core/src");
const countryPackDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "core")
  .map((entry) => path.join(packagesDir, entry.name, "src"));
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
    if (
      inside(file, path.join(core, "country")) &&
      !inside(local, path.join(core, "country")) &&
      !inside(local, path.join(core, "money")) &&
      !inside(local, path.join(core, "ledger")) &&
      !inside(local, path.join(core, "tax"))
    )
      return "Country contract imports may only use country, money, ledger, or tax";
  }
  const packDir = countryPackDirs.find((dir) => inside(file, dir));
  if (packDir) {
    const isCoreSubpath = specifier.startsWith("@ambial/core/");
    if (!isCoreSubpath && (!local || !inside(local, packDir)))
      return "Country pack imports must stay inside the country pack or @ambial/core/*";
    // Keep per-country subdirectories isolated from one another and from root barrel index.ts
    if (local && packDir === path.join(packagesDir, "countries/src")) {
      const relFile = path.relative(packDir, file).split(path.sep);
      if (relFile.length > 1 && !inside(local, path.join(packDir, relFile[0]))) {
        return `Country module ${relFile[0]} cannot import outside its own directory (${specifier})`;
      }
    }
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
for (const packDir of countryPackDirs) visitFolder(packDir);
visitFolder(web);

// Prevent Next.js runtime 500s from Server Components importing non-component values
// (helpers like cva/buttonVariants, hooks, constants) out of "use client" modules.
function resolveWebModule(fromFile, specifier) {
  let base;
  if (specifier.startsWith("@/")) base = path.join(web, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
  else return null;
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const rscSourceCache = new Map();
function getRscSource(file) {
  let cached = rscSourceCache.get(file);
  if (!cached) {
    cached = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    rscSourceCache.set(file, cached);
  }
  return cached;
}

function isUseClientModule(file) {
  const source = getRscSource(file);
  for (const statement of source.statements) {
    if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) {
      if (statement.expression.text === "use client") return true;
    } else {
      break;
    }
  }
  return false;
}

function isComponentName(name) {
  return /^[A-Z]/.test(name) && !/^[A-Z0-9_]+$/.test(name);
}

const localExportsCache = new Map();
function getLocalDeclaredExports(file) {
  let cached = localExportsCache.get(file);
  if (cached) return cached;
  cached = new Set();
  const source = getRscSource(file);
  for (const statement of source.statements) {
    const hasExportModifier =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
    if (hasExportModifier) {
      if (
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name
      ) {
        cached.add(statement.name.text);
      } else if (ts.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) cached.add(decl.name.text);
        }
      }
      if (ts.getModifiers(statement)?.some((mod) => mod.kind === ts.SyntaxKind.DefaultKeyword)) {
        cached.add("default");
      }
    } else if (ts.isExportAssignment(statement)) {
      cached.add("default");
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const el of statement.exportClause.elements) {
        if (!el.isTypeOnly) cached.add(el.name.text);
      }
    }
  }
  localExportsCache.set(file, cached);
  return cached;
}

function moduleExportsName(file, exportName, visited = new Set()) {
  const key = `${file}::${exportName}`;
  if (visited.has(key)) return false;
  visited.add(key);
  if (getLocalDeclaredExports(file).has(exportName)) return true;
  const source = getRscSource(file);
  for (const statement of source.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    const next = resolveWebModule(file, statement.moduleSpecifier.text);
    if (!next) continue;
    if (!statement.exportClause) {
      if (exportName !== "default" && moduleExportsName(next, exportName, visited)) return true;
    } else if (ts.isNamedExports(statement.exportClause)) {
      for (const el of statement.exportClause.elements) {
        if (el.isTypeOnly) continue;
        if (el.name.text === exportName) {
          return moduleExportsName(next, (el.propertyName ?? el.name).text, visited);
        }
      }
    }
  }
  return false;
}

function findClientOriginForExport(targetFile, exportName, visited = new Set()) {
  const key = `${targetFile}::${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);
  if (isUseClientModule(targetFile)) {
    return moduleExportsName(targetFile, exportName) ? targetFile : null;
  }
  if (getLocalDeclaredExports(targetFile).has(exportName)) return null;
  const source = getRscSource(targetFile);
  // Check explicit named re-exports first so they take precedence over star re-exports.
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const next = resolveWebModule(targetFile, statement.moduleSpecifier.text);
      if (!next) continue;
      for (const el of statement.exportClause.elements) {
        if (el.isTypeOnly) continue;
        if (el.name.text === exportName) {
          return findClientOriginForExport(next, (el.propertyName ?? el.name).text, visited);
        }
      }
    }
  }
  if (exportName === "default") return null;
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      !statement.exportClause
    ) {
      const next = resolveWebModule(targetFile, statement.moduleSpecifier.text);
      if (!next) continue;
      const hit = findClientOriginForExport(next, exportName, visited);
      if (hit) return hit;
    }
  }
  return null;
}

function collectAppEntries(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) collectAppEntries(full, out);
    else if (
      /^(page|layout|loading|error|not-found|template|default|route)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function checkServerClientBoundaries() {
  const seen = new Set();
  const queue = collectAppEntries(path.join(web, "app"));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || isUseClientModule(file)) continue;
    seen.add(file);
    const source = getRscSource(file);
    for (const statement of source.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const target = resolveWebModule(file, statement.moduleSpecifier.text);
        if (target && !isUseClientModule(target)) queue.push(target);
        continue;
      }
      if (
        !ts.isImportDeclaration(statement) ||
        !statement.importClause ||
        statement.importClause.isTypeOnly ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        continue;
      }
      const target = resolveWebModule(file, statement.moduleSpecifier.text);
      if (!target) continue;
      if (!isUseClientModule(target)) queue.push(target);
      if (statement.importClause.name) {
        const defaultName = statement.importClause.name.text;
        const clientOrigin = findClientOriginForExport(target, "default");
        if (clientOrigin && !isComponentName(defaultName)) {
          failures.push(
            `${path.relative(root, file)}: Server module cannot import non-component default "${defaultName}" from client module ${path.relative(root, clientOrigin)}`,
          );
        }
      }
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          const clientOrigin = findClientOriginForExport(target, importedName);
          if (clientOrigin && !isComponentName(importedName)) {
            failures.push(
              `${path.relative(root, file)}: Server module cannot import non-component "${importedName}" from client module ${path.relative(root, clientOrigin)}`,
            );
          }
        }
      } else if (bindings && ts.isNamespaceImport(bindings) && isUseClientModule(target)) {
        failures.push(
          `${path.relative(root, file)}: Server module cannot namespace-import client module ${path.relative(root, target)}`,
        );
      }
    }
  }
}

checkServerClientBoundaries();

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
