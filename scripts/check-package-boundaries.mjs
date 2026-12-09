import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

for (const name of ["db", "entity", "migration"]) {
  const manifest = JSON.parse(
    fs.readFileSync(`packages/${name}/package.json`, "utf8"),
  );
  assert.ok(
    !manifest.dependencies?.sasat,
    `${name} must not depend on legacy sasat`,
  );
  if (name === "db")
    assert.ok(
      !manifest.dependencies?.["@kataori/entity"],
      "db must not depend on entity",
    );
  const forbidden =
    name === "db"
      ? ["@kataori/entity", "@kataori/migration"]
      : name === "entity"
        ? ["@kataori/migration"]
        : ["@kataori/entity"];
  for (const dependency of forbidden)
    assert.ok(
      !manifest.dependencies?.[dependency],
      name + " must not depend on " + dependency,
    );
  const root = path.resolve(`packages/${name}/src`);
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(root, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : undefined;
      if (specifier && ts.isStringLiteral(specifier)) {
        const value = specifier.text;
        assert.ok(
          !value.startsWith("@/") &&
            value !== "sasat" &&
            !value.startsWith("sasat/"),
          `${name}/${file} depends on legacy ${value}`,
        );
        if (name === "db")
          assert.ok(
            !value.startsWith("@kataori/entity"),
            `${name}/${file} depends on entity`,
          );
        for (const dependency of forbidden)
          assert.ok(
            value !== dependency && !value.startsWith(dependency + "/"),
            name + "/" + file + " depends on " + dependency,
          );
        if (value.startsWith(".")) {
          const resolved = path.resolve(
            path.dirname(path.join(root, file)),
            value,
          );
          assert.ok(
            resolved.startsWith(root + path.sep),
            `${name}/${file} escapes its package: ${value}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
console.log(
  "Package boundaries: db, entity and migration respect dependency boundaries.",
);
