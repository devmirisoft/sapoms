/* Product Insights: ordered categories, billed products and the sales map
   (region → ASM → sales manager → city → dealer). Kept free of the database so it can be
   tested alone; the route loads the lines and hands them in. */

export const MAIN_PRODUCT_CATEGORIES = [
  "Filtration", "Lab Instruments", "Lab Plasticware", "Lab Glassware", "Hydrometers", "Thermometers",
] as const;

const CATEGORY_ROOTS: Record<string, (typeof MAIN_PRODUCT_CATEGORIES)[number]> = {
  filtration: "Filtration",
  "filters & membrane": "Filtration",
  "syringe filters": "Filtration",
  "lab instruments": "Lab Instruments",
  "laboratory instruments": "Lab Instruments",
  "lab plasticware": "Lab Plasticware",
  "laboratory plasticware": "Lab Plasticware",
  plasticware: "Lab Plasticware",
  "lab glassware": "Lab Glassware",
  "laboratory glassware": "Lab Glassware",
  "sintered glassware": "Lab Glassware",
  hydrometers: "Hydrometers",
  "petroleum measurement": "Hydrometers",
  thermometers: "Thermometers",
};

const GLASSWARE_SECTIONS = new Set([
  "adapters", "adaptors", "beakers", "bottles", "burettes", "columns", "condensers",
  "crucibles", "cylinders", "desiccators", "desiccator / dishes", "distillation", "distillations",
  "flasks", "flasks, volumetric", "volumetric flasks", "funnels", "pipettes", "tubes", "viscometers",
]);
const OTHER_ROOTS = new Set(["brushes", "metalware", "porcelain", "rubberware", "education supplies", "liquid handling", "hygrometers"]);

export function mainProductCategory(
  product?: { category?: string; categories?: string[] },
  ...recordedCategories: Array<string | null | undefined>
): string {
  const root = (category?: string | null) => category?.split(">")[0]?.trim().toLowerCase() ?? "";
  // Explicit catalogue paths distinguish shared section names such as glass and plastic flasks.
  const catalogueRoots = (product?.categories ?? []).map(root);
  const recordedRoots = recordedCategories.map(root);
  const candidates = [...catalogueRoots, root(product?.category), ...recordedRoots];
  for (const candidate of candidates) {
    if (Object.hasOwn(CATEGORY_ROOTS, candidate)) return CATEGORY_ROOTS[candidate];
  }
  if (candidates.some((candidate) => OTHER_ROOTS.has(candidate))) return "Other";
  return candidates.some((candidate) => GLASSWARE_SECTIONS.has(candidate)) ? "Lab Glassware" : "Other";
}

export function productSubcategory(
  main: string,
  product?: { category?: string; categories?: string[] },
  ...recorded: Array<string | null | undefined>
) {
  const names = [product?.category, ...recorded, ...(product?.categories ?? [])];
  for (const path of [...(product?.categories ?? []), ...recorded]) {
    const parts = path?.split(">").map((part) => part.trim()).filter(Boolean) ?? [];
    if (parts.length > 1 && mainProductCategory({ category: parts[0] }) === main) return parts[parts.length - 1];
  }
  const rootOnly = new Set(MAIN_PRODUCT_CATEGORIES.map((name) => name.toLowerCase()));
  return names.map((name) => name?.trim()).find((name) =>
    name && !name.includes(">") && !rootOnly.has(name.toLowerCase())
    && !["filters & membrane", "laboratory instruments", "laboratory glassware", "laboratory plasticware", "plasticware", "other", "uncategorized"].includes(name.toLowerCase()))
    ?? "Unspecified";
}

export const DEALER_FILTER_KEYS = ["detailCategory", "detailSubcategory", "detailProduct"] as const;
export type DealerFilterKey = (typeof DEALER_FILTER_KEYS)[number];
export type DealerFilters = Partial<Record<DealerFilterKey, string>>;

/** One dispatch quantity that went out on a shipment linked to a ledger bill. */
export type BilledLine = {
  billDate: string; // yyyy-mm-dd
  orderId: string;
  orderNumber: string;
  dealerId: string;
  dealer: string;
  city: string; // tidied; "" when the dealer has none
  state?: string; // tidied the same way; used by the Cat no search only
  regionKey: string; // "none" when unset
  region: string;
  smId: string; // "none" when the order has no sales manager
  sm: string;
  asmId: string;
  asm: string;
  category: string;
  subcategory?: string;
  productKey: string; // upper-cased catalogue number
  product: string;
  catalogueNumber: string;
  pieces: number;
  valuePaise: number; // the order line's net amount for these pieces, ex-GST
};

/** The drill order: picking a row at one level filters to it and groups by the next. */
export const DIMENSIONS = ["region", "asm", "sm", "city", "dealer"] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type FilterKey = Dimension | "category" | "product";
export type InsightFilters = Partial<Record<FilterKey, string>>;
export type RankBy = "pieces" | "value";
export type Option = { key: string; label: string };

const FILTER_KEYS: FilterKey[] = [...DIMENSIONS, "category", "product"];

type InsightLine = Omit<BilledLine, "billDate" | "pieces" | "valuePaise">;

const FIELD: Record<FilterKey, (line: InsightLine) => Option> = {
  region: (line) => ({ key: line.regionKey, label: line.region }),
  asm: (line) => ({ key: line.asmId, label: line.asm }),
  sm: (line) => ({ key: line.smId, label: line.sm }),
  city: (line) => (line.city ? { key: line.city, label: line.city } : { key: "none", label: "No city" }),
  dealer: (line) => ({ key: line.dealerId, label: line.dealer }),
  category: (line) => ({ key: line.category, label: line.category }),
  product: (line) => ({ key: line.productKey, label: `${line.product} · ${line.catalogueNumber}` }),
};

type Tally = { pieces: number; valuePaise: number; orders: Set<string>; dealers: Set<string> };

const tally = (): Tally => ({ pieces: 0, valuePaise: 0, orders: new Set(), dealers: new Set() });

function add(into: Tally, line: ProductStageLine) {
  into.pieces += line.pieces;
  into.valuePaise += line.valuePaise;
  into.orders.add(line.orderId);
  into.dealers.add(line.dealerId);
}

const rupees = (paise: number) => Math.round(paise / 100);

function measures(t: Tally) {
  return { pieces: t.pieces, value: rupees(t.valuePaise), orders: t.orders.size, dealers: t.dealers.size };
}

export type Row = Option & ReturnType<typeof measures>;

function matches(line: InsightLine, filters: InsightFilters, except?: FilterKey) {
  return FILTER_KEYS.every((key) => key === except || !filters[key] || FIELD[key](line).key === filters[key]);
}

function rank<T extends { pieces: number; value: number; label: string }>(rankBy: RankBy) {
  return (left: T, right: T) => right[rankBy] - left[rankBy] || right.pieces - left.pieces || left.label.localeCompare(right.label);
}

/** One row per key, with the best-ranked product and category inside each group. */
function rollup(lines: ProductStageLine[], key: FilterKey, rankBy: RankBy) {
  const groups = new Map<string, { option: Option; total: Tally; products: Map<string, Tally & Option>; categories: Map<string, Tally> }>();
  for (const line of lines) {
    const option = FIELD[key](line);
    const group = groups.get(option.key) ?? { option, total: tally(), products: new Map(), categories: new Map() };
    add(group.total, line);
    const product = FIELD.product(line);
    const productTally = group.products.get(product.key) ?? { ...tally(), ...product };
    add(productTally, line);
    group.products.set(product.key, productTally);
    const categoryTally = group.categories.get(line.category) ?? tally();
    add(categoryTally, line);
    group.categories.set(line.category, categoryTally);
    groups.set(option.key, group);
  }
  const best = (entries: Iterable<[string, Tally]>) => {
    let winner = "";
    let top = -1;
    for (const [label, t] of entries) {
      const score = rankBy === "pieces" ? t.pieces : t.valuePaise;
      if (score > top) [winner, top] = [label, score];
    }
    return winner;
  };
  return Array.from(groups.values())
    .map((group) => ({
      ...group.option,
      ...measures(group.total),
      topProduct: best(Array.from(group.products.values(), (p) => [p.label, p] as [string, Tally])),
      topCategory: best(group.categories),
    }))
    .sort(rank(rankBy));
}

type ProductStageLine = InsightLine & Pick<BilledLine, "pieces" | "valuePaise">;

function dealerProducts(lines: ProductStageLine[]) {
  const products = new Map<string, { key: string; name: string; catalogueNumber: string; pieces: number; valuePaise: number }>();
  for (const line of lines) {
    const product = products.get(line.productKey) ?? {
      key: line.productKey,
      name: line.product,
      catalogueNumber: line.catalogueNumber,
      pieces: 0,
      valuePaise: 0,
    };
    product.pieces += line.pieces;
    product.valuePaise += line.valuePaise;
    products.set(product.key, product);
  }
  return Array.from(products.values(), ({ valuePaise, ...product }) => ({
    ...product, value: Math.round(valuePaise) / 100,
  })).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

export type InsightOrder = {
  lines: ProductStageLine[];
  payablePaise: bigint;
};

export function buildProductInsights(
  allLines: BilledLine[],
  filters: InsightFilters,
  options: { groupBy: Dimension; rankBy: RankBy; listSize?: number; orders?: InsightOrder[]; dealerFilters?: DealerFilters; stages?: { accepted: ProductStageLine[]; dispatched: ProductStageLine[] } },
) {
  const { groupBy, rankBy, listSize = 10 } = options;
  const lines = allLines.filter((line) => matches(line, filters));

  const total = tally();
  const products = new Set<string>();
  for (const line of lines) {
    add(total, line);
    products.add(line.productKey);
  }
  const totals = { ...measures(total), products: products.size };
  // The two rankings respond to the date and sales-area filters independently.
  const { category: _category, product: _product, ...rankingFilters } = filters;
  const categoryTallies = new Map<string, Tally>(MAIN_PRODUCT_CATEGORIES.map((category) => [category, tally()]));
  let orderedTotal = 0;
  for (const order of options.orders ?? []) {
    for (const line of order.lines) {
      if (!line.category || !matches(line, rankingFilters)) continue;
      const category = categoryTallies.get(line.category) ?? tally();
      add(category, line);
      categoryTallies.set(line.category, category);
      orderedTotal += rankBy === "pieces" ? line.pieces : line.valuePaise;
    }
  }
  const categories = Array.from(categoryTallies, ([key, category]) => {
    const amount = rankBy === "pieces" ? category.pieces : category.valuePaise;
    return {
      key, label: key, ...measures(category), value: Math.round(category.valuePaise) / 100,
      share: orderedTotal > 0 ? Math.round((amount / orderedTotal) * 1000) / 10 : 0,
    };
  }).sort(rank(rankBy));

  const ranked = rollup(allLines.filter((line) => matches(line, rankingFilters)), "product", rankBy)
    .filter((row) => row.pieces > 0)
    .map(({ topProduct: _p, topCategory, ...row }) => ({ ...row, category: topCategory }));
  const top = ranked.slice(0, listSize);
  const bottom = ranked.slice().reverse().slice(0, listSize);

  const dealerRows = new Map<string, {
    key: string; dealerId: string; dealer: string; smId: string; sm: string; regionKey: string; region: string;
    billedLines: ProductStageLine[]; acceptedLines: ProductStageLine[]; dispatchedLines: ProductStageLine[]; salesPaise: number; totalOrders: number; orderValuePaise: bigint;
  }>();
  function dealerRow(line: InsightLine) {
    const key = JSON.stringify([line.dealerId, line.smId, line.regionKey]);
    const existing = dealerRows.get(key);
    if (existing) return existing;
    const row = {
      key, dealerId: line.dealerId, dealer: line.dealer, smId: line.smId, sm: line.sm, regionKey: line.regionKey, region: line.region,
      billedLines: [] as ProductStageLine[], acceptedLines: [] as ProductStageLine[], dispatchedLines: [] as ProductStageLine[],
      salesPaise: 0, totalOrders: 0, orderValuePaise: BigInt(0),
    };
    dealerRows.set(key, row);
    return row;
  }

  const { detailCategory, detailSubcategory, detailProduct } = options.dealerFilters ?? {};
  const detailScoped = Boolean(detailCategory || detailSubcategory || detailProduct);
  const matchesDealerFilters = (line: InsightLine) =>
    (!detailCategory || line.category === detailCategory)
    && (!detailSubcategory || line.subcategory === detailSubcategory)
    && (!detailProduct || line.productKey === detailProduct);
  const categoryOptions = new Map<string, string>();
  const subcategoryOptions = new Map<string, string>();
  const productOptions = new Map<string, string>();

  let totalOrders = 0;
  for (const order of options.orders ?? []) {
    const scopedLines = order.lines.filter((item) => matches(item, filters));
    if (!scopedLines.length) continue;
    totalOrders += 1;
    for (const line of scopedLines) {
      if (!line.category || !line.productKey) continue;
      categoryOptions.set(line.category, line.category);
      if (line.category !== detailCategory || !line.subcategory) continue;
      subcategoryOptions.set(line.subcategory, line.subcategory);
      if (line.subcategory === detailSubcategory) productOptions.set(line.productKey, FIELD.product(line).label);
    }
    const line = scopedLines.find(matchesDealerFilters);
    if (!line) continue;
    const row = dealerRow(line);
    row.totalOrders += 1;
    row.orderValuePaise += order.payablePaise;
  }

  const stageRow = (line: InsightLine) => {
    if (!detailScoped) return dealerRow(line);
    if (!matchesDealerFilters(line)) return;
    return dealerRows.get(JSON.stringify([line.dealerId, line.smId, line.regionKey]));
  };
  for (const line of lines) {
    const row = stageRow(line);
    if (!row) continue;
    row.billedLines.push(line);
    row.salesPaise += line.valuePaise;
  }
  const accepted = options.stages?.accepted ?? [];
  const dispatched = options.stages?.dispatched ?? [];
  let acceptedPieces = 0;
  let dispatchedPieces = 0;
  for (const line of accepted) {
    if (!matches(line, filters)) continue;
    stageRow(line)?.acceptedLines.push(line);
    acceptedPieces += line.pieces;
  }
  for (const line of dispatched) {
    if (!matches(line, filters)) continue;
    stageRow(line)?.dispatchedLines.push(line);
    dispatchedPieces += line.pieces;
  }

  const detail = Array.from(dealerRows.values(), ({ billedLines, acceptedLines, dispatchedLines, salesPaise, orderValuePaise, ...row }) => ({
    ...row,
    totalSales: Math.round(salesPaise) / 100,
    products: dealerProducts(billedLines),
    acceptedProducts: dealerProducts(acceptedLines),
    dispatchedProducts: dealerProducts(dispatchedLines),
    orderValue: Number(orderValuePaise) / 100,
  })).sort((a, b) => b.totalSales - a.totalSales || b.orderValue - a.orderValue || a.dealer.localeCompare(b.dealer) || a.sm.localeCompare(b.sm));

  // Include orders awaiting billing so their dealers and products remain filterable.
  const filterLines = [...allLines, ...accepted, ...dispatched, ...(options.orders ?? []).flatMap((order) => order.lines)];
  const filterOptions = Object.fromEntries(
    (["region", "asm", "sm", "city", "dealer", "category"] as const).map((key) => {
      const seen = new Map<string, string>(key === "category" ? MAIN_PRODUCT_CATEGORIES.map((label) => [label, label]) : []);
      for (const line of filterLines) {
        if (!matches(line, filters, key)) continue;
        const option = FIELD[key](line);
        if (option.key) seen.set(option.key, option.label);
      }
      return [key, Array.from(seen, ([k, label]) => ({ key: k, label })).sort((a, b) => a.label.localeCompare(b.label))];
    }),
  ) as Record<Exclude<FilterKey, "product">, Option[]>;

  const dealerOptions = Object.fromEntries(DEALER_FILTER_KEYS.map((key, index) => [
    key, Array.from([categoryOptions, subcategoryOptions, productOptions][index], ([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ])) as Record<DealerFilterKey, Option[]>;

  return {
    totals,
    dealerOptions,
    totalOrders,
    acceptedPieces,
    dispatchedPieces,
    categories,
    products: { top, bottom, all: ranked },
    leaderboard: rollup(lines, groupBy, rankBy),
    detail,
    options: filterOptions,
    // Labels for the active filters, so chips read as names, not ids.
    filterLabels: Object.fromEntries(
      FILTER_KEYS.flatMap((key) => {
        const value = filters[key];
        if (!value) return [];
        const line = filterLines.find((candidate) => FIELD[key](candidate).key === value);
        return [[key, line ? FIELD[key](line).label : value]];
      }),
    ) as Partial<Record<FilterKey, string>>,
  };
}

export type ProductInsights = ReturnType<typeof buildProductInsights>;

/** The Cat no search splits one product by place; a pick at one level narrows the levels below it. */
export const PLACES = ["region", "state", "city", "dealer"] as const;
export type Place = (typeof PLACES)[number];
export type PlacePicks = Partial<Record<Exclude<Place, "dealer">, string>>;

const PLACE_FIELD: Record<Place, (line: InsightLine) => Option> = {
  region: FIELD.region,
  state: (line) => (line.state ? { key: line.state, label: line.state } : { key: "none", label: "No state" }),
  city: FIELD.city,
  dealer: FIELD.dealer,
};

/** "50/8" finds that size; "50" finds every 50/x size, but never 150/8 or 500/1. */
export function matchesCatNo(key: string, catNo: string) {
  const needle = catNo.trim().toUpperCase();
  const value = key.trim().toUpperCase();
  return needle !== "" && (value === needle || value.startsWith(`${needle}/`) || value.startsWith(`${needle}-`));
}

function shares(lines: ProductStageLine[], field: (line: InsightLine) => Option, rankBy: RankBy) {
  const groups = new Map<string, { option: Option; total: Tally }>();
  const all = tally();
  for (const line of lines) {
    const option = field(line);
    const group = groups.get(option.key) ?? { option, total: tally() };
    add(group.total, line);
    add(all, line);
    groups.set(option.key, group);
  }
  const amount = (t: Tally) => (rankBy === "pieces" ? t.pieces : t.valuePaise);
  return Array.from(groups.values(), ({ option, total }) => ({
    ...option,
    ...measures(total),
    share: amount(all) > 0 ? Math.round((amount(total) / amount(all)) * 1000) / 10 : 0,
  })).sort(rank(rankBy));
}

/** Where one catalogue number (or a whole base of sizes) was dispatched. */
export function buildProductSearch(
  dispatched: ProductStageLine[],
  { catNo, filters, picks, rankBy }: { catNo: string; filters: InsightFilters; picks: PlacePicks; rankBy: RankBy },
) {
  const lines = dispatched.filter((line) => matchesCatNo(line.productKey, catNo) && matches(line, filters));
  const picked = (levels: readonly Place[]) => lines.filter((line) =>
    levels.every((place) => place === "dealer" || !picks[place] || PLACE_FIELD[place](line).key === picks[place]));
  const scoped = picked(PLACES);
  const total = tally();
  for (const line of scoped) add(total, line);
  return {
    totals: measures(total),
    sizes: shares(scoped, FIELD.product, rankBy),
    // Each level ignores its own pick, so the places next to the picked one stay comparable.
    places: Object.fromEntries(PLACES.map((place, index) => [
      place, shares(picked(PLACES.slice(0, index)), PLACE_FIELD[place], rankBy),
    ])) as Record<Place, ReturnType<typeof shares>>,
  };
}

export type ProductSearch = ReturnType<typeof buildProductSearch>;

/** The level below `dimension` in the drill order; the dealer is the floor. */
export function nextDimension(dimension: Dimension): Dimension {
  return DIMENSIONS[Math.min(DIMENSIONS.indexOf(dimension) + 1, DIMENSIONS.length - 1)];
}
