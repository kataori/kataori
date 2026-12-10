import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const forbiddenDependencies = {
  db: ["@kataori/entity", "@kataori/migration", "@kataori/cli"],
  entity: ["@kataori/migration", "@kataori/cli"],
  migration: ["@kataori/entity", "@kataori/cli"],
  cli: [],
};

for (const [name, forbidden] of Object.entries(forbiddenDependencies)) {
  const manifest = JSON.parse(
    fs.readFileSync(`packages/${name}/package.json`, "utf8"),
  );
  assert.ok(
    !manifest.dependencies?.sasat,
    `${name} must not depend on legacy sasat`,
  );
  for (const dependency of forbidden)
    assert.ok(
      !manifest.dependencies?.[dependency],
      name + " must not depend on " + dependency,
    );
  const root = path.resolve(`packages/${name}/src`);
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith(".test.ts")) continue;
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
  "Package boundaries: db, entity, migration and cli respect dependency boundaries.",
);
