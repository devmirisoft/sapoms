import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

async function read(file) {
  return fs.readFile(file, "utf8");
}

test("dealer terms acceptance is persisted in the dealer profile schema", async () => {
  const schema = await read("prisma/schema.prisma");
  assert.match(schema, /termsAcceptedAt\s+DateTime\?/);
  assert.match(schema, /terms_accepted_at/);
});

test("terms api is dealer-session authorized and updates acceptance time", async () => {
  const route = await read("src/app/api/terms/route.ts");
  assert.match(route, /requireRole\("DEALER"\)/);
  assert.match(route, /tx\.dealerProfile\.update\(/);
  assert.match(route, /eventType: "TERMS_ACCEPTED"/);
});

test("root layout mounts the dealer terms gate globally", async () => {
  const layout = await read("src/app/layout.tsx");
  assert.match(layout, /DealerTermsGate/);
  assert.match(layout, /<DealerTermsGate \/>/);
});

test("an empty terms document is rejected on save", async () => {
  // Run the real function on its own: its module imports the database client.
  const source = await read("src/server/terms-content.ts");
  const fn = source.match(/export function parseTermsBlocks[\s\S]*?\n}/)[0];
  const js = ts.transpileModule(fn.replace("export ", ""), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const parse = new Function("TERMS_BLOCK_TYPES", `${js}; return parseTermsBlocks;`)(["h1", "p", "sign"]);

  assert.equal(parse([]), null);
  assert.equal(parse([{ type: "p", text: "  \n " }]), null);
  assert.equal(parse([{ type: "script", text: "x" }]), null);
  assert.deepEqual(parse([{ type: "p", text: " " }, { type: "h1", text: " Terms " }]), [{ type: "h1", text: "Terms" }]);
});
