import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = await fs.readFile(path.resolve("src/server/reports/productInsights.ts"), "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { buildProductInsights, buildProductSearch, matchesCatNo, mainProductCategory, nextDimension } = await import(`data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`);

function line(overrides = {}) {
  return {
    billDate: "2026-11-10", orderId: "1", orderNumber: "OM-1",
    dealerId: "d1", dealer: "Alpha Labs", city: "Ambala",
    regionKey: "NORTH_1", region: "North 1",
    smId: "s1", sm: "Sam", asmId: "a1", asm: "Asha",
    category: "Lab Glassware", productKey: "F-100", product: "Flask 100 ml", catalogueNumber: "F-100",
    pieces: 10, valuePaise: 100_000,
    ...overrides,
  };
}

const lines = [
  line(),
  line({ orderId: "2", pieces: 30, valuePaise: 200_000, billDate: "2026-11-20" }),
  line({ orderId: "3", dealerId: "d2", dealer: "Beta Chem", city: "Ambala Cantt", productKey: "B-250", product: "Beaker 250 ml", catalogueNumber: "B-250", category: "Lab Plasticware", pieces: 5, valuePaise: 900_000 }),
  line({ orderId: "4", dealerId: "d3", dealer: "Gamma", city: "", regionKey: "WEST_1", region: "West 1", smId: "s2", sm: "Ravi", asmId: "a2", asm: "Kiran", pieces: 2, valuePaise: 10_000 }),
];

test("totals count pieces, whole rupees, distinct orders, dealers and products", () => {
  const { totals } = buildProductInsights(lines, {}, { groupBy: "region", rankBy: "pieces" });
  assert.deepEqual(totals, { pieces: 47, value: 12_100, orders: 4, dealers: 3, products: 2 });
});

test("main categories use the parent path over a shared subcategory", () => {
  assert.equal(mainProductCategory({ category: "Flasks", categories: ["Plasticware > Flasks"] }, "Flasks"), "Lab Plasticware");
  assert.equal(mainProductCategory({ category: "Flasks", categories: ["Laboratory Glassware > Flasks"] }, "Flasks"), "Lab Glassware");
  assert.equal(mainProductCategory(undefined, "Laboratory Instruments > Heating Mantles"), "Lab Instruments");
  assert.equal(mainProductCategory({ categories: ["Filters & Membrane > Syringe Filters"] }), "Filtration");
  assert.equal(mainProductCategory(undefined, "Hydrometers > Brix"), "Hydrometers");
  assert.equal(mainProductCategory(undefined, "Thermometers > ASTM"), "Thermometers");
  assert.equal(mainProductCategory(undefined, "Burettes"), "Lab Glassware");
  assert.equal(mainProductCategory({ categories: ["Rubberware"] }, "Pipettes"), "Other");
});

test("category preference ranks ordered pieces or value and ignores product and category filters", () => {
  const orders = lines.map((item) => ({ lines: [item], payablePaise: 0n }));
  const filters = { category: "Hydrometers", product: "other" };
  const byPieces = buildProductInsights([], filters, { groupBy: "region", rankBy: "pieces", orders }).categories;
  assert.deepEqual(byPieces.filter((row) => row.pieces).map((row) => [row.key, row.pieces, row.share]), [
    ["Lab Glassware", 42, 89.4], ["Lab Plasticware", 5, 10.6],
  ]);
  assert.equal(byPieces.length, 6);
  const byValue = buildProductInsights([], {}, { groupBy: "region", rankBy: "value", orders }).categories;
  assert.equal(byValue[0].key, "Lab Plasticware");
});

test("filters narrow every panel, and Ambala and Ambala Cantt stay separate cities", () => {
  const result = buildProductInsights(lines, { city: "Ambala" }, { groupBy: "dealer", rankBy: "pieces" });
  assert.equal(result.totals.pieces, 40);
  assert.deepEqual(result.leaderboard.map((row) => row.label), ["Alpha Labs"]);
  // The city dropdown ignores its own filter, so the other cities stay pickable.
  assert.deepEqual(result.options.city.map((option) => option.label), ["Ambala", "Ambala Cantt", "No city"]);
  assert.equal(result.filterLabels.city, "Ambala");
});

test("leaderboard rows name their best product and category", () => {
  const { leaderboard } = buildProductInsights(lines, {}, { groupBy: "sm", rankBy: "pieces" });
  assert.deepEqual(leaderboard.map((row) => [row.label, row.pieces, row.dealers, row.topProduct, row.topCategory]), [
    ["Sam", 45, 2, "Flask 100 ml · F-100", "Lab Glassware"],
    ["Ravi", 2, 1, "Flask 100 ml · F-100", "Lab Glassware"],
  ]);
});

test("product rankings include all billed categories even if another panel is filtered", () => {
  const { products } = buildProductInsights(lines, { category: "Lab Glassware", product: "F-100" }, { groupBy: "region", rankBy: "pieces" });
  assert.deepEqual(products.top.map((row) => row.key), ["F-100", "B-250"]);
  assert.deepEqual(products.bottom.map((row) => row.key), ["B-250", "F-100"]);
});

test("top and bottom each show up to ten billed products", () => {
  const many = Array.from({ length: 25 }, (_, i) => line({ orderId: `o${i}`, productKey: `P${i}`, product: `P${i}`, catalogueNumber: `P${i}`, pieces: i + 1 }));
  const { products } = buildProductInsights(many, {}, { groupBy: "region", rankBy: "pieces" });
  assert.deepEqual(products.top.map((row) => row.key), Array.from({ length: 10 }, (_, i) => `P${24-i}`));
  assert.deepEqual(products.bottom.map((row) => row.key), Array.from({ length: 10 }, (_, i) => `P${i}`));
});

test("dealer product filters cascade from ordered lines and stay separate from report totals", () => {
  const flask = line({ subcategory: "Flasks" });
  const plastic = line({ orderId: "p1", dealerId: "d2", dealer: "Plastic dealer", category: "Lab Plasticware", subcategory: "Flasks" });
  const billedOnly = line({ orderId: "b1", dealerId: "d3", dealer: "Billed only", subcategory: "Flasks" });
  const anotherProduct = line({ orderId: "p2", category: "Lab Glassware", subcategory: "Beakers", productKey: "B-250" });
  const options = {
    groupBy: "region", rankBy: "pieces",
    orders: [
      { lines: [flask, flask], payablePaise: 125_000n },
      { lines: [plastic], payablePaise: 200_000n },
      { lines: [anotherProduct], payablePaise: 50_000n },
    ],
  };
  const billed = [billedOnly, anotherProduct];
  const baseline = buildProductInsights(billed, {}, options);
  const dealerFilters = { detailCategory: "Lab Glassware", detailSubcategory: "Flasks", detailProduct: "F-100" };
  const filtered = buildProductInsights(billed, {}, { ...options, dealerFilters });
  assert.deepEqual(filtered.dealerOptions.detailCategory.map(({ key }) => key), ["Lab Glassware", "Lab Plasticware"]);
  assert.deepEqual(filtered.dealerOptions.detailSubcategory.map(({ key }) => key), ["Beakers", "Flasks"]);
  assert.deepEqual(filtered.dealerOptions.detailProduct.map(({ key }) => key), ["F-100"]);
  assert.deepEqual(filtered.detail.map((row) => [row.dealer, row.totalOrders, row.orderValue, row.totalSales]), [["Alpha Labs", 1, 1250, 0]]);
  assert.deepEqual(filtered.totals, baseline.totals);
  assert.equal(filtered.totalOrders, baseline.totalOrders);
  assert.deepEqual(filtered.categories, baseline.categories);
  assert.deepEqual(filtered.products, baseline.products);
  assert.deepEqual(buildProductInsights(billed, {}, { ...options, dealerFilters: { ...dealerFilters, detailProduct: "missing" } }).detail, []);
});

test("dealer detail groups sales by credited SM and includes billed-only dealers", () => {
  const laterManager = line({ smId: "s9", sm: "Neha", valuePaise: 10_123 });
  const { detail } = buildProductInsights([...lines, laterManager], { dealer: "d1" }, { groupBy: "region", rankBy: "pieces" });
  assert.deepEqual(detail.map((row) => [row.dealer, row.sm, row.region, row.totalSales, row.totalOrders, row.orderValue]), [
    ["Alpha Labs", "Sam", "North 1", 3000, 0, 0],
    ["Alpha Labs", "Neha", "North 1", 101.23, 0, 0],
  ]);
});

test("drilling walks region → ASM → sales manager → city → dealer and stops at dealer", () => {
  assert.deepEqual(["region", "asm", "sm", "city", "dealer"].map(nextDimension), ["asm", "sm", "city", "dealer", "dealer"]);
});

test("a Cat no finds its own size, and a base finds all of its sizes only", () => {
  const found = (catNo) => ["50", "50/6", "50/8", "150/8", "500/1", "OM50-02"].filter((key) => matchesCatNo(key, catNo));
  assert.deepEqual(found("50"), ["50", "50/6", "50/8"]);
  assert.deepEqual(found(" 50/8 "), ["50/8"]);
  assert.deepEqual(found("om50"), ["OM50-02"]);
  assert.deepEqual(found(" "), []);
});

test("Cat no search splits dispatched pieces by place and narrows the levels below a pick", () => {
  const size = (overrides) => line({ productKey: "50/8", catalogueNumber: "50/8", state: "Haryana", ...overrides });
  const dispatched = [
    size({ pieces: 60 }),
    size({ orderId: "2", dealerId: "d2", dealer: "Beta", city: "Ludhiana", state: "Punjab", productKey: "50/6", catalogueNumber: "50/6", pieces: 15 }),
    size({ orderId: "3", dealerId: "d3", dealer: "Gamma", city: "Pune", state: "", regionKey: "WEST_1", region: "West 1", pieces: 25, valuePaise: 900_000 }),
    line({ pieces: 999 }),
  ];
  const run = (options) => buildProductSearch(dispatched, { catNo: "50", filters: {}, picks: {}, rankBy: "pieces", ...options });
  const rows = (list) => list.map((row) => [row.label, row.pieces, row.share]);

  const all = run();
  assert.deepEqual(all.totals, { pieces: 100, value: 11_000, orders: 3, dealers: 3 });
  assert.deepEqual(all.sizes.map((row) => [row.key, row.pieces]), [["50/8", 85], ["50/6", 15]]);
  assert.deepEqual(rows(all.places.region), [["North 1", 75, 75], ["West 1", 25, 25]]);
  assert.deepEqual(rows(all.places.state), [["Haryana", 60, 60], ["No state", 25, 25], ["Punjab", 15, 15]]);
  assert.equal(run({ rankBy: "value" }).places.region[0].label, "West 1");

  const north = run({ picks: { region: "NORTH_1" } });
  assert.equal(north.totals.pieces, 75);
  assert.equal(north.places.region.length, 2);
  assert.deepEqual(rows(north.places.state), [["Haryana", 60, 80], ["Punjab", 15, 20]]);
  assert.deepEqual(rows(north.places.dealer), [["Alpha Labs", 60, 80], ["Beta", 15, 20]]);
  assert.deepEqual(rows(run({ picks: { region: "WEST_1", state: "none" } }).places.city), [["Pune", 25, 100]]);
  assert.equal(run({ filters: { region: "WEST_1" } }).totals.pieces, 25);
});

test("order counts include unbilled orders and count matching lines and shipments once per order", () => {
  const billed = [line(), line({ pieces: 5, valuePaise: 50_000 }), lines[2]];
  const orders = [
    { lines: [line(), line()], payablePaise: 125_050n },
    { lines: [line({ orderId: "5" })], payablePaise: 200_000n },
    { lines: [lines[2]], payablePaise: 900_000n },
  ];
  const filters = { city: "Ambala", category: "Lab Glassware", product: "F-100" };
  const { totals, totalOrders, detail } = buildProductInsights(billed, filters, { groupBy: "city", rankBy: "pieces", orders });
  assert.equal(totalOrders, 2);
  assert.equal(totals.orders, 1);
  assert.deepEqual(detail.map((row) => [row.totalSales, row.totalOrders, row.orderValue]), [[1500, 2, 3250.5]]);
  assert.deepEqual(detail[0].products, [
    { key: "F-100", name: "Flask 100 ml", catalogueNumber: "F-100", pieces: 15, value: 1500 },
  ]);
  const other = line({ productKey: "F-200", catalogueNumber: "F-200", product: "Flask 200 ml", pieces: 7, valuePaise: 20_012 });
  const all = buildProductInsights([...billed, other], { city: "Ambala" }, { groupBy: "city", rankBy: "pieces", orders });
  assert.deepEqual(all.detail[0].products.map(({ catalogueNumber, pieces, value }) => [catalogueNumber, pieces, value]), [
    ["F-100", 15, 1500],
    ["F-200", 7, 200.12],
  ]);
});


test("Product Insights uses each stage date and exports the same filtered piece totals", async () => {
  const routeSource = await fs.readFile("src/app/api/admin/reports/product-insights/route.ts", "utf8");
  const compiled = ts.transpileModule(routeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const insights = await import(`data:text/javascript;base64,${Buffer.from(transpiled).toString("base64")}`);
  const xlsx = await import("xlsx");
  const { NextResponse } = await import("next/server.js");
  const order = {
    id: 1n, orderNumber: "OM-1", dealerId: 1n,
    dealer: { businessName: "Alpha Labs", city: "Ambala", region: "NORTH_1" },
    salesManager: null, acceptanceStatus: "ACCEPTED", status: "COMPLETED",
    acceptedAt: new Date("2026-11-10T10:00:00Z"),
  };
  const item = {
    order, productNameSnapshot: "Flask", catalogueNumberSnapshot: "F-100",
    categorySnapshot: "Flasks", packSize: 4, quantityPacks: 5, finalAmountPaise: 100_000n,
  };
  const dispatches = [
    { order, orderItem: item, quantity: 2, createdAt: new Date("2026-11-11T12:00:00Z"), shipment: null },
    { order, orderItem: item, quantity: 3, createdAt: new Date("2026-11-12T12:00:00Z"),
      shipment: { ledgerBill: { billDate: new Date("2026-11-13T00:00:00Z") } } },
  ];
  const inRange = (date, range) => !range || (date && (!range.gte || date >= range.gte) && (!range.lte || date <= range.lte));
  const placedOrders = [{ ...order, finalPayableAmountPaise: 118_000n, items: [item] }];
  const db = {
    order: { findMany: async ({ where }) => inRange(new Date("2026-11-10T08:00:00Z"), where.orderDate)
      ? placedOrders
      : [] },
    ledgerBill: { aggregate: async () => ({ _count: { _all: 0 }, _sum: {} }) },
    orderItem: { findMany: async ({ where }) => {
      assert.equal(where.order.acceptanceStatus, "ACCEPTED");
      assert.ok(!where.order.status.notIn.includes("COMPLETED"));
      return inRange(order.acceptedAt, where.order.acceptedAt) ? [item] : [];
    } },
    orderItemDispatch: { findMany: async ({ where }) => {
      assert.equal(where.status, "DISPATCHED");
      return dispatches.filter((dispatch) => where.shipment
        ? dispatch.shipment && inRange(dispatch.shipment.ledgerBill.billDate, where.shipment.ledgerBill?.billDate)
        : inRange(dispatch.createdAt, where.createdAt));
    } },
  };
  const catalogue = [
    { category: "Flasks", categories: ["Laboratory Glassware > Flasks"], name: "Flask", variants: [{ sku: "F-100" }, { sku: "F-200" }] },
    { category: "Flasks", categories: ["Plasticware > Flasks"], name: "Plastic flask", variants: [{ sku: "P-100" }] },
  ];
  const imports = {
    "next/server": { NextResponse },
    xlsx,
    "@/server/db/prisma": { prisma: db },
    "@/server/admin/admin-route": { requireAdmin: async () => {} },
    "@/server/admin/admin-errors": { adminErrorResponse: (error) => { throw error; } },
    "@/lib/salesRegions": { formatSalesRegionLabel: (region) => region },
    "@/lib/catalogue": {
      findCatalogueEntry: () => ({ product: catalogue[0] }),
      rankCatalogueMatches: (options, query) => ({ matches: options.filter(({ searchSku }) => searchSku.includes(query.toLowerCase())) }),
    },
    "@/server/modules/products/catalogue": { loadCatalogue: async () => ({ index: {}, products: catalogue }) },
    "@/server/modules/staff-dashboard-charts": { cityName: (city) => city },
    "@/server/reports/productInsights": insights,
  };
  const route = {};
  new Function("require", "exports", compiled)((name) => imports[name], route);
  const report = (from, to = from, extra = "city=Ambala&product=F-100") => route.GET(new Request(
    `http://localhost/api/admin/reports/product-insights?from=${from}&to=${to}&${extra}`,
  ));
  for (const [from, to, expected] of [
    ["2026-11-10", "2026-11-10", [20, 0, 0]],
    ["2026-11-11", "2026-11-11", [0, 8, 0]],
    ["2026-11-12", "2026-11-12", [0, 12, 0]],
    ["2026-11-13", "2026-11-13", [0, 0, 12]],
    ["2026-11-10", "2026-11-13", [20, 20, 12]],
  ]) {
    const { data } = await (await report(from, to)).json();
    assert.deepEqual([data.acceptedPieces, data.dispatchedPieces, data.totals.pieces], expected);
    assert.equal(data.detail.length, 1);
    const row = data.detail[0];
    assert.deepEqual([row.dealerId, row.smId, row.regionKey], ["1", "none", "NORTH_1"]);
    for (const [products, pieces] of [
      [row.acceptedProducts, expected[0]],
      [row.dispatchedProducts, expected[1]],
      [row.products, expected[2]],
    ]) {
      assert.deepEqual(products, pieces ? [{
        key: "F-100", name: "Flask", catalogueNumber: "F-100", pieces, value: pieces * 50,
      }] : []);
    }
  }
  const { data } = await (await report("2026-11-10", "2026-11-13", "city=Ambala&product=OTHER")).json();
  assert.deepEqual([data.acceptedPieces, data.dispatchedPieces, data.totals.pieces], [0, 0, 0]);

  const search = async (from, to, catNo) => (await (await report(from, to, `catNo=${catNo}`)).json()).data;
  const flask = await search("2026-11-11", "2026-11-11", "f");
  assert.deepEqual([flask.totals.pieces, flask.totals.value, flask.places.state[0].label], [8, 400, "No state"]);
  assert.equal((await search("2026-11-10", "2026-11-13", "F-100")).totals.pieces, 20);
  const idle = await search("2026-11-10", "2026-11-10", "F-100");
  assert.deepEqual([idle.totals.pieces, idle.known, idle.suggestions], [0, true, []]);
  const unknown = await search("2026-11-10", "2026-11-13", "100");
  assert.deepEqual([unknown.known, unknown.suggestions.map(({ sku }) => sku)], [false, ["F-100", "P-100"]]);

  const glass = await (await report("2026-11-10", "2026-11-13", "category=Lab%20Glassware")).json();
  assert.deepEqual([glass.data.acceptedPieces, glass.data.dispatchedPieces, glass.data.totals.pieces], [20, 20, 12]);
  assert.equal(glass.data.categories.find(({ key }) => key === "Lab Glassware").pieces, 20);
  assert.deepEqual(glass.data.products.bottom.map(({ key }) => key), ["F-100"]);
  const plastic = await (await report("2026-11-10", "2026-11-13", "category=Lab%20Plasticware")).json();
  assert.deepEqual([plastic.data.acceptedPieces, plastic.data.dispatchedPieces, plastic.data.totals.pieces], [0, 0, 0]);
  assert.deepEqual(plastic.data.products.bottom.map(({ key }) => key), ["F-100"]);
  assert.equal(plastic.data.categories.find(({ key }) => key === "Lab Glassware").pieces, 20);

  const dealerProductQuery = "detailCategory=Lab%20Glassware&detailSubcategory=Flasks&detailProduct=F-100";
  const matching = await (await report("2026-11-10", "2026-11-13", dealerProductQuery)).json();
  assert.deepEqual(matching.data.dealerOptions.detailSubcategory.map(({ key }) => key), ["Flasks"]);
  assert.equal(matching.data.detail[0].orderValue, 1180);
  assert.equal(matching.data.detail[0].totalSales, 600);
  const exportResponse = await report("2026-11-10", "2026-11-13", `${dealerProductQuery}&format=xlsx`);
  const workbook = xlsx.read(await exportResponse.arrayBuffer());
  const categories = xlsx.utils.sheet_to_json(workbook.Sheets.Categories, { header: 1 });
  assert.deepEqual(categories[0].slice(0, 2), ["Main category", "Pieces ordered"]);
  assert.equal(categories.find(([category]) => category === "Lab Glassware")[1], 20);
  assert.deepEqual(categories.slice(1).map(([category]) => category).sort(), [
    "Filtration", "Hydrometers", "Lab Glassware", "Lab Instruments", "Lab Plasticware", "Thermometers",
  ]);
  const detail = xlsx.utils.sheet_to_json(workbook.Sheets.Detail, { header: 1 });
  assert.deepEqual(detail, [
    ["Dealer name", "SM", "Region", "Total sales value (TSV)", "Total orders", "Value of all orders"],
    ["Alpha Labs", "Unassigned", "NORTH_1", 600, 1, 1180],
  ]);
  const summary = xlsx.utils.sheet_to_json(workbook.Sheets.Summary, { header: 1 });
  assert.ok(summary.some(([name, value]) => name === "Pieces accepted (by acceptance date)" && value === 20));
  assert.ok(summary.some(([name, value]) => name === "Pieces dispatched (by dispatch date)" && value === 20));

  const fullQuery = `region=NORTH_1&city=Ambala&${dealerProductQuery}`;
  placedOrders.push(...Array.from({ length: 301 }, (_, index) => {
    const id = BigInt(index + 2);
    return {
      ...order, id, dealerId: id,
      dealer: { ...order.dealer, businessName: index === 300 ? "ZZ Target Dealer" : `Extra Dealer ${index}` },
      finalPayableAmountPaise: 5000n,
      items: [item],
    };
  }));
  const baseline = (await (await report("2026-11-10", "2026-11-13", fullQuery)).json()).data;
  assert.equal(baseline.detailTotal, 302);
  assert.equal(baseline.detail.length, 300);
  assert.ok(!baseline.detail.some(({ dealer }) => dealer === "ZZ Target Dealer"));

  const searchQuery = `${fullQuery}&detailSearch=%20tArGeT%20%20`;
  const found = (await (await report("2026-11-10", "2026-11-13", searchQuery)).json()).data;
  assert.equal(found.detailTotal, 1);
  assert.deepEqual(found.detail.map(({ dealer }) => dealer), ["ZZ Target Dealer"]);
  for (const field of ["totals", "totalOrders", "categories", "products"]) {
    assert.deepEqual(found[field], baseline[field]);
  }
  const filteredExport = xlsx.read(await (await report("2026-11-10", "2026-11-13", `${searchQuery}&format=xlsx`)).arrayBuffer());
  const sheetRows = (book, key) => xlsx.utils.sheet_to_json(book.Sheets[key], { header: 1 });
  assert.deepEqual(sheetRows(filteredExport, "Detail").slice(1), found.detail.map(
    ({ dealer, sm, region, totalSales, totalOrders, orderValue }) => [dealer, sm, region, totalSales, totalOrders, orderValue],
  ));
  assert.ok(sheetRows(filteredExport, "Summary").some(([name, value]) => name === "Dealer search" && value === "tArGeT"));
  assert.ok(sheetRows(filteredExport, "Summary").some(([name, value]) => name === "Detail product" && value.startsWith("Flask") && value.endsWith("F-100")));

  for (const text of ["Unassigned", "NORTH_1"]) {
    const byField = (await (await report("2026-11-10", "2026-11-13", `${fullQuery}&detailSearch=${text}`)).json()).data;
    assert.equal(byField.detailTotal, 302);
  }
  const cleared = xlsx.read(await (await report("2026-11-10", "2026-11-13", `${fullQuery}&detailSearch=%20&format=xlsx`)).arrayBuffer());
  assert.equal(sheetRows(cleared, "Detail").length, 303);
  const none = xlsx.read(await (await report("2026-11-10", "2026-11-13", `${fullQuery}&detailSearch=unknown&format=xlsx`)).arrayBuffer());
  assert.equal(sheetRows(none, "Detail").length, 1);

});
