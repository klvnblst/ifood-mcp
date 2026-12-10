/**
 * Compact transforms for bulky iFood responses (merchant catalogs and search
 * cardstack feeds). Keeps the fields needed to browse and build a cart while
 * dropping image/banner/tracking bloat that eats LLM context and causes truncation.
 *
 * Unknown response shapes always pass through untouched.
 */

import { extractOffers, normalize } from "./compare.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function toReaisMaybeCentavos(v: unknown): number | undefined {
  const n = isObj(v) ? num(v.value) : num(v);
  if (n === undefined || n < 0) return undefined;
  return Number.isInteger(n) ? Math.round(n) / 100 : Math.round(n * 100) / 100;
}

/* ----------------------------- merchant catalog ---------------------------- */

export interface CompactCatalogOptions {
  query?: string;
  category?: string;
  limit?: number;
  compact?: boolean;
}

type CompactCatalogItem = {
  id?: string;
  code?: string;
  name: string;
  details?: string;
  price?: number;
  originalPrice?: number;
  minPrice?: number;
  needChoices?: boolean;
  choiceGroups?: number;
  available?: boolean;
};

type CompactCategory = {
  name: string;
  items: CompactCatalogItem[];
};

function findCategoryList(data: unknown): Obj[] | undefined {
  if (!isObj(data)) return undefined;
  const inner = isObj(data.data) ? data.data : data;
  for (const key of ["menu", "categories", "sections"]) {
    const arr = inner[key];
    if (Array.isArray(arr) && arr.length > 0 && arr.some((c) => isObj(c) && (Array.isArray(c.itens) || Array.isArray(c.items)))) {
      return arr.filter(isObj);
    }
  }
  return undefined;
}

function compactCatalogItem(raw: Obj): CompactCatalogItem | null {
  // iFood restaurant catalog uses `description` as item title and `details` as description;
  // grocery catalogs often use `name` as title and `description` as details.
  const name = str(raw.name) ?? str(raw.description);
  if (!name) return null;
  const detailsRaw = str(raw.details) ?? (raw.name && str(raw.description) !== name ? str(raw.description) : undefined);
  const details = detailsRaw && detailsRaw.length > 180 ? `${detailsRaw.slice(0, 177)}...` : detailsRaw;
  const choices = Array.isArray(raw.choices)
    ? raw.choices
    : Array.isArray(raw.garnishChoices)
      ? raw.garnishChoices
      : undefined;
  const out: CompactCatalogItem = { name };
  const id = str(raw.id);
  if (id) out.id = id;
  const code = str(raw.code);
  if (code && code !== id) out.code = code;
  if (details) out.details = details;
  const price = num(raw.unitPrice) ?? num(raw.price);
  if (price !== undefined) out.price = price;
  const originalPrice = num(raw.unitOriginalPrice) ?? num(raw.originalPrice);
  if (originalPrice !== undefined && (price === undefined || originalPrice > price)) out.originalPrice = originalPrice;
  const minPrice = num(raw.unitMinPrice);
  if (minPrice !== undefined && minPrice !== price) out.minPrice = minPrice;
  if (typeof raw.needChoices === "boolean" && raw.needChoices) out.needChoices = true;
  if (choices && choices.length > 0) out.choiceGroups = choices.length;
  if (typeof raw.available === "boolean") out.available = raw.available;
  return out;
}

export function compactMerchantCatalog(data: unknown, opts: CompactCatalogOptions = {}): unknown {
  if (opts.compact === false) return data;
  const rawCats = findCategoryList(data);
  if (!rawCats) return data;

  const q = opts.query ? normalize(opts.query).trim() : "";
  const qWords = q ? q.split(/\s+/).filter(Boolean) : [];
  const catFilter = opts.category ? normalize(opts.category).trim() : "";
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 60)), 200);

  let totalItems = 0;
  let matchedItems = 0;
  let returnedItems = 0;
  const categories: CompactCategory[] = [];
  const allCategoryNames: string[] = [];

  for (const rawCat of rawCats) {
    const catName = str(rawCat.name) ?? str(rawCat.title) ?? "Outros";
    allCategoryNames.push(catName);
    const rawItems = (Array.isArray(rawCat.itens) ? rawCat.itens : Array.isArray(rawCat.items) ? rawCat.items : []).filter(isObj);
    totalItems += rawItems.length;

    if (catFilter && !normalize(catName).includes(catFilter)) continue;

    const kept: CompactCatalogItem[] = [];
    for (const ri of rawItems) {
      const item = compactCatalogItem(ri);
      if (!item) continue;
      if (qWords.length) {
        const hay = normalize(`${catName} ${item.name} ${item.details ?? ""}`);
        if (!qWords.every((w) => hay.includes(w))) continue;
      }
      matchedItems++;
      if (returnedItems < limit) {
        kept.push(item);
        returnedItems++;
      }
    }
    if (kept.length) categories.push({ name: catName, items: kept });
  }

  return {
    compact: true,
    totalCategories: rawCats.length,
    categoryNames: allCategoryNames.slice(0, 40),
    totalItems,
    matchedItems,
    returnedItems,
    truncated: matchedItems > returnedItems,
    categories,
    note: "Use `query` or `category` to narrow large menus, `ifood_item_detail` for full add-ons/options, or `compact: false` for the raw iFood payload.",
  };
}

/* ------------------------------ search results ----------------------------- */

export interface CompactSearchOptions {
  tab?: string;
  limit?: number;
  compact?: boolean;
}

type CompactMerchant = {
  id: string;
  name: string;
  available?: boolean;
  category?: string;
  rating?: number;
  distanceKm?: number;
  deliveryFee?: number;
  deliveryTime?: string;
  superRestaurant?: boolean;
  minimumOrderValue?: number;
};

function extractMerchants(data: unknown): { merchants: CompactMerchant[]; hasMore: boolean } {
  const merchants: CompactMerchant[] = [];
  const seen = new Set<string>();
  let hasMore = false;

  const visit = (node: unknown, depth: number) => {
    if (depth > 30) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth + 1);
      return;
    }
    if (!isObj(node)) return;
    if (node.cardType === "NEXT_CONTENT") hasMore = true;

    // Recognize merchant card objects (either direct or wrapped in { merchant: ... })
    const m = isObj(node.merchant) ? node.merchant : node;
    const id = str(m.id);
    const name = str(m.name);
    const looksMerchant =
      !!id &&
      !!name &&
      (isObj(m.deliveryInfo) ||
        num(m.deliveryFee) !== undefined ||
        num(m.userRating) !== undefined ||
        num(m.distance) !== undefined ||
        typeof m.available === "boolean" && (m.mainCategory !== undefined || m.deliveryTime !== undefined || typeof m.slug === "string"));

    if (looksMerchant && !seen.has(id)) {
      seen.add(id);
      const dInfo = isObj(m.deliveryInfo) ? m.deliveryInfo : undefined;
      const fee = dInfo ? toReaisMaybeCentavos(dInfo.fee) : toReaisMaybeCentavos(m.deliveryFee);
      const tMin = num(dInfo?.timeMinMinutes) ?? num(m.minDeliveryTime);
      const tMax = num(dInfo?.timeMaxMinutes) ?? num(m.maxDeliveryTime);
      const singleTime = num(m.deliveryTime);
      const cat = isObj(m.mainCategory) ? str(m.mainCategory.name) : str(m.mainCategory) ?? str(m.category);
      const out: CompactMerchant = { id, name };
      if (typeof m.available === "boolean") out.available = m.available;
      if (cat) out.category = cat;
      if (num(m.userRating) !== undefined) out.rating = Math.round((m.userRating as number) * 10) / 10;
      if (num(m.distance) !== undefined) out.distanceKm = Math.round((m.distance as number) * 100) / 100;
      if (fee !== undefined) out.deliveryFee = fee;
      if (tMin !== undefined && tMax !== undefined) out.deliveryTime = `${tMin}-${tMax} min`;
      else if (singleTime !== undefined) out.deliveryTime = `${singleTime} min`;
      if (typeof m.isSuperRestaurant === "boolean" && m.isSuperRestaurant) out.superRestaurant = true;
      const minOrder = toReaisMaybeCentavos(m.minimumOrderValue);
      if (minOrder !== undefined && minOrder > 0) out.minimumOrderValue = minOrder;
      merchants.push(out);
      return;
    }

    for (const v of Object.values(node)) visit(v, depth + 1);
  };

  visit(data, 0);
  return { merchants, hasMore };
}

export function compactSearchResults(data: unknown, opts: CompactSearchOptions = {}): unknown {
  if (opts.compact === false) return data;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 25)), 100);

  if (opts.tab === "items") {
    const { offers, hasMore } = extractOffers(data);
    if (!offers.length) return data;
    return {
      compact: true,
      tab: "items",
      totalFound: offers.length,
      returned: Math.min(offers.length, limit),
      moreResultsAvailable: hasMore,
      items: offers.slice(0, limit),
      note: "Item 'available' flag from iFood search is omitted because it is unreliable; verify stock with ifood_item_detail. Pass compact: false for raw JSON.",
    };
  }

  const { merchants, hasMore } = extractMerchants(data);
  if (!merchants.length) return data;
  return {
    compact: true,
    tab: "merchants",
    totalFound: merchants.length,
    returned: Math.min(merchants.length, limit),
    moreResultsAvailable: hasMore,
    merchants: merchants.slice(0, limit),
    note: "Use merchant id with ifood_merchant_info / ifood_merchant_catalog. Pass compact: false for raw JSON.",
  };
}
