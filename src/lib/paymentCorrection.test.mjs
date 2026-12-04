import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = await fs.readFile(path.resolve("src/lib/paymentCorrection.ts"), "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { correctedPaidPaise } = await import(`data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`);

const bill = (billAmountPaise, paidAmountPaise) => ({ billAmountPaise: BigInt(billAmountPaise), paidAmountPaise: BigInt(paidAmountPaise) });
const fix = (b, sources, from, to) => Number(correctedPaidPaise(b, BigInt(sources), BigInt(from), BigInt(to)));

test("lowering a fully paid invoice payment reopens the unpaid balance", () => {
  assert.equal(fix(bill(32638600, 32638600), 32638600, 32638600, 20000000), 20000000);
});

test("lowering an over-payment to the bill amount keeps the bill fully paid", () => {
  // 3,50,000 typed on a 3,26,386 bill was capped at 3,26,386 when recorded.
  assert.equal(fix(bill(32638600, 32638600), 35000000, 35000000, 32638600), 32638600);
  assert.equal(fix(bill(32638600, 32638600), 35000000, 35000000, 30000000), 30000000);
});

test("other payments on the bill stay counted", () => {
  // Two payments of 100 and 50 on a 300 bill; the 50 should have been 80.
  assert.equal(fix(bill(30000, 15000), 15000, 5000, 8000), 18000);
});

test("legacy paid with no payment row is kept", () => {
  // 100 paid before the app, then a 50 payment: paid 150, sources only 50.
  assert.equal(fix(bill(30000, 15000), 5000, 5000, 8000), 18000);
});

test("never above the bill or below zero", () => {
  assert.equal(fix(bill(30000, 25000), 25000, 25000, 40000), 30000);
  assert.equal(fix(bill(30000, 5000), 5000, 9000, 1000), 0);
});
