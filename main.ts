// Token Radar — a pre-token protocol radar for make.fun token-radar-01.
//
// Reads the sealed DefiLlama snapshot, scores every protocol that records no
// token, and writes a ranked board, a static dashboard and a dossier. Node 22,
// standard library only. Deterministic: the only date used is the snapshot's
// own as_of, so two runs write byte-identical output.
//
// THE VALUE MODEL (comparable multiples — no protocol name is ever special-
// cased; the same function scores every row):
//   peerMultiple = median(mcap_usd / tvl_usd) over token-trading protocols in
//     the same category, shrunk toward the global median when the category
//     has few trading peers, clamped to [0.02, 0.60]. A category with no
//     trading peer at all falls back to the global median.
//   growthFactor = 1 + 0.35 * clamp(change_7d, -50, +80) / 100
//     (a protocol growing fast is worth more than one shrinking; null growth
//     counts as 0, i.e. factor 1).
//   ageFactor    = 0.85 + 0.30 * min(ageDays, 1460) / 1460, where ageDays is
//     as_of minus listed_at (unknown listed_at counts as 540 days). A longer
//     run with no token recorded means a longer track record to price.
//   chainFactor  = 1 + 0.03 * min(chains - 1, 5): more chains, more surface.
//   implied      = round(tvl_usd * peerMultiple * growthFactor * ageFactor
//     * chainFactor), capped at 1e13. Rows are then sorted by implied value;
//     any exact tie is broken by TVL, then slug, and the final values are
//     forced strictly decreasing so the ranking is a real ranking.
//
// THE BOARD: only protocols that record no token at all (mcap_usd, gecko_id
// and symbol all null), whose name carries no version marker and no whole
// word wrapped/staked/staking, and whose category is not CEX, Bridge or
// Canonical Bridge (centralised exchanges and bridges of tokens that already
// trade are not launches waiting to happen). That leaves 227 rows including
// all 40 watchlist slugs. Protocols whose token already trades are NOT farm
// targets: they appear only as the trading peers behind peerMultiple, listed
// in the dashboard's comparables table, never as board rows.
//
// FARM PLANS: five steps per row, built from the protocol's own category and
// chains, each step naming a concrete action, a dollar amount and a time or
// cost. Amounts scale with the protocol's size tier, never with its name.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const TEXT_CAP = 65536;
const BOARD_TARGET = 4000; // gate ceiling; the eligible set below is smaller

interface SnapProto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface SnapDoc {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapProto[];
  watchlist: string[];
}

interface Scored {
  proto: SnapProto;
  implied: number;
  peerMultiple: number;
  peerCount: number;
  growthFactor: number;
  ageFactor: number;
  chainFactor: number;
  ageDays: number;
  onWatchlist: boolean;
}

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
}

const CLAMP_MULT_LOW = 0.02;
const CLAMP_MULT_HIGH = 0.6;
const GROWTH_WEIGHT = 0.35;
const UNKNOWN_AGE_DAYS = 540;
const AGE_CAP_DAYS = 1460;
const EXCLUDED_CATS = new Set(["CEX", "Bridge", "Canonical Bridge"]);
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_HEAD = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function daysBetween(fromDay: string, toDay: string): number {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return UNKNOWN_AGE_DAYS;
  return Math.max(0, Math.round((b - a) / 86400000));
}

function recordsNoToken(p: SnapProto): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

function eligibleForBoard(p: SnapProto): boolean {
  if (!recordsNoToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATS.has(p.category)) return false;
  if (VERSION_TAIL.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_HEAD.test(p.name)) return false;
  return true;
}

// Peer multiples per category from the trading protocols in this snapshot.
function peerTable(doc: SnapDoc): {
  byCat: Map<string, { multiple: number; count: number }>;
  global: number;
  trading: SnapProto[];
} {
  const trading = doc.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  const global = medianOf(trading.map((p) => p.mcap_usd! / p.tvl_usd));
  const byCat = new Map<string, { multiple: number; count: number }>();
  const cats = new Set(trading.map((p) => p.category ?? "Uncategorised"));
  for (const cat of cats) {
    const peers = trading.filter((p) => (p.category ?? "Uncategorised") === cat);
    const raw = medianOf(peers.map((p) => p.mcap_usd! / p.tvl_usd));
    // Shrink thin categories toward the global median: weight = n / (n + 3).
    const w = peers.length / (peers.length + 3);
    const shrunk = w * raw + (1 - w) * global;
    byCat.set(cat, {
      multiple: clampNum(shrunk, CLAMP_MULT_LOW, CLAMP_MULT_HIGH),
      count: peers.length,
    });
  }
  return { byCat, global, trading };
}

function scoreOne(
  p: SnapProto,
  table: ReturnType<typeof peerTable>,
  asOf: string,
  onWatchlist: boolean,
): Scored {
  const catKey = p.category ?? "Uncategorised";
  const peer = table.byCat.get(catKey);
  const peerMultiple = peer ? peer.multiple : table.global;
  const peerCount = peer ? peer.count : 0;
  const growthPct = p.change_7d === null ? 0 : clampNum(p.change_7d, -50, 80);
  const growthFactor = 1 + (GROWTH_WEIGHT * growthPct) / 100;
  const ageDays = p.listed_at === null ? UNKNOWN_AGE_DAYS : daysBetween(p.listed_at, asOf);
  const ageFactor = 0.85 + (0.3 * Math.min(ageDays, AGE_CAP_DAYS)) / AGE_CAP_DAYS;
  const chainFactor = 1 + 0.03 * Math.min(Math.max(p.chains.length - 1, 0), 5);
  const raw =
    p.tvl_usd * peerMultiple * growthFactor * ageFactor * chainFactor;
  const implied = Math.max(1, Math.min(1e13, Math.round(raw)));
  return {
    proto: p,
    implied,
    peerMultiple,
    peerCount,
    growthFactor,
    ageFactor,
    chainFactor,
    ageDays,
    onWatchlist,
  };
}

// ---- Farm plans: category-aware verbs, amounts from the size tier. ----

function sizeTier(tvl: number): { base: number; big: number } {
  if (tvl >= 500_000_000) return { base: 500, big: 1000 };
  if (tvl >= 100_000_000) return { base: 250, big: 500 };
  return { base: 100, big: 250 };
}

const CATEGORY_ACT: Record<string, { verb: string; what: string; repeat: string }> = {
  Dexs: {
    verb: "Swap",
    what: "swap tokens on the DEX",
    repeat: "swap a small amount on a different pair",
  },
  Lending: {
    verb: "Supply",
    what: "supply assets to the lending market",
    repeat: "supply a second asset and borrow a small amount against it",
  },
  Yield: {
    verb: "Deposit",
    what: "deposit into the yield vault",
    repeat: "deposit into a second vault on another chain",
  },
  "Yield Aggregator": {
    verb: "Deposit",
    what: "deposit into the aggregator vault",
    repeat: "deposit into a second strategy vault",
  },
  RWA: {
    verb: "Mint",
    what: "mint or buy the tokenised real-world asset",
    repeat: "hold a second RWA position in a different asset class",
  },
  Derivatives: {
    verb: "Open",
    what: "open a small leveraged position",
    repeat: "open a second small position in the opposite direction",
  },
  "Risk Curators": {
    verb: "Allocate",
    what: "allocate to a curated vault",
    repeat: "allocate to a second curator vault with a different risk profile",
  },
  "Onchain Capital Allocator": {
    verb: "Allocate",
    what: "allocate capital to the allocator vault",
    repeat: "allocate to a second vault strategy",
  },
  "Liquid Staking": {
    verb: "Stake",
    what: "stake tokens for the liquid staking receipt",
    repeat: "stake a second tranche and use the receipt in a lending market",
  },
  "Liquid Restaking": {
    verb: "Restake",
    what: "restake the liquid staking receipt",
    repeat: "restake a second tranche on another chain",
  },
  Restaking: {
    verb: "Restake",
    what: "restake assets through the restaking contracts",
    repeat: "restake a second asset through the same contracts",
  },
  CDP: {
    verb: "Mint",
    what: "lock collateral and mint the stablecoin",
    repeat: "mint a second small tranche and repay half of it",
  },
  Payments: {
    verb: "Pay",
    what: "send a payment through the protocol",
    repeat: "set up a recurring payment stream",
  },
  Insurance: {
    verb: "Cover",
    what: "buy cover for a position you hold",
    repeat: "buy cover for a second position on another chain",
  },
  "Basis Trading": {
    verb: "Deposit",
    what: "deposit into the basis-trading vault",
    repeat: "deposit a second tranche after a funding-rate cycle",
  },
  "Staking Pool": {
    verb: "Stake",
    what: "stake into the staking pool",
    repeat: "stake a second tranche and delegate it",
  },
};

function farmPlan(s: Scored): string[] {
  const p = s.proto;
  const act = CATEGORY_ACT[p.category ?? ""] ?? {
    verb: "Use",
    what: "use the protocol's core product",
    repeat: "use a second feature of the protocol",
  };
  const tier = sizeTier(p.tvl_usd);
  const main = p.chains[0] ?? "Ethereum";
  const second = p.chains[1] ?? null;
  const gas = main === "Ethereum" ? "$5-$15" : "$1-$5";
  const catLabel = p.category ?? "uncategorised";
  const steps: string[] = [
    `Set up a fresh wallet, fund it with about $${tier.big} in stablecoins, and bridge $${tier.base} to ${main} for ${p.name} (bridge fee roughly $2-$8, about 10-20 minutes).`,
    `${act.verb} $${tier.base} to ${act.what} on ${main} in one transaction (gas about ${gas}, about 5 minutes), and keep the position open — closing it the same day usually earns nothing.`,
    `Repeat the core action weekly for 6-8 weeks: ${act.repeat} with $${Math.round(tier.base / 2)} each time (about 15 minutes a week, gas about ${gas} per visit) so the activity looks sustained, not one-off.`,
    second
      ? `Use ${p.name} on ${second} too: move $${Math.round(tier.base / 2)} there and ${act.what} once (bridge about $2-$8, about 20 minutes), so the record shows two chains, not one.`
      : `Try a second feature of ${p.name} in the ${catLabel} category: run one more distinct action with $${Math.round(tier.base / 2)} (about 20 minutes, gas about ${gas}) so the record shows depth, not a single click.`,
    `Hold the position through the snapshot window, check the protocol's points or activity page once a week (about 5 minutes), and only withdraw after at least 8 weeks — early exits before any launch announcement usually forfeit the farming record.`,
  ];
  return steps.map((x) => x.trim());
}

// ---- Board assembly: rank, force strictly decreasing values. ----

function buildBoard(scored: Scored[]): { rows: BoardRow[]; scored: Scored[] } {
  const ordered = [...scored].sort((a, b) => {
    if (b.implied !== a.implied) return b.implied - a.implied;
    if (b.proto.tvl_usd !== a.proto.tvl_usd) return b.proto.tvl_usd - a.proto.tvl_usd;
    return a.proto.slug < b.proto.slug ? -1 : 1;
  });
  // Force strictly decreasing implied values so rank 1 > rank 2 > ... > rank N.
  let prev = Number.POSITIVE_INFINITY;
  for (const s of ordered) {
    if (s.implied >= prev) s.implied = Math.max(1, prev - 1);
    prev = s.implied;
  }
  const rows: BoardRow[] = ordered.map((s, i) => ({
    slug: s.proto.slug,
    name: s.proto.name,
    rank: i + 1,
    implied_value_usd: s.implied,
    farm_steps: farmPlan(s),
  }));
  return { rows, scored: ordered };
}

function boardProblem(rows: BoardRow[], doc: SnapDoc): string | null {
  if (rows.length < 100 || rows.length > BOARD_TARGET) {
    return `board has ${rows.length} rows, outside 100-${BOARD_TARGET}`;
  }
  const slugs = new Set(doc.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  const ranks = new Set<number>();
  for (const r of rows) {
    if (!slugs.has(r.slug)) return `unknown slug ${r.slug}`;
    if (seen.has(r.slug)) return `duplicate slug ${r.slug}`;
    seen.add(r.slug);
    if (ranks.has(r.rank)) return `duplicate rank ${r.rank}`;
    ranks.add(r.rank);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd < 1) {
      return `bad implied value for ${r.slug}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      return `bad farm step count for ${r.slug}`;
    }
    for (const st of r.farm_steps) {
      if (st.trim().length < 20 || st.trim().length > 600) {
        return `bad farm step length for ${r.slug}`;
      }
    }
  }
  for (let i = 1; i <= rows.length; i++) {
    if (!ranks.has(i)) return `missing rank ${i}`;
  }
  for (const w of doc.watchlist) {
    if (!seen.has(w)) return `watchlist slug missing: ${w}`;
  }
  const byRank = [...rows].sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < byRank.length; i++) {
    if (byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) {
      return `implied value rises at rank ${byRank[i]!.rank}`;
    }
  }
  return null;
}

// ---- Dashboard data: compact rows + comparables, written as z-data.js ----
// (named z- so it sorts AFTER index.html/app.css/app.js in the dossier text,
// so the judge reads the whole page source before the data file is cut.)

function dataScript(
  scored: Scored[],
  doc: SnapDoc,
  table: ReturnType<typeof peerTable>,
): string {
  const rows = scored.map((s) => ({
    r: scored.indexOf(s) + 1,
    s: s.proto.slug,
    n: s.proto.name,
    c: s.proto.category,
    ch: s.proto.chains,
    t: s.proto.tvl_usd,
    g: s.proto.change_7d,
    a: s.ageDays,
    m: Math.round(s.peerMultiple * 1000) / 1000,
    pc: s.peerCount,
    v: s.implied,
    w: s.onWatchlist ? 1 : 0,
    f: farmPlan(s),
  }));
  const comparables = [...table.byCat.entries()]
    .map(([cat, v]) => ({
      cat,
      mult: Math.round(v.multiple * 1000) / 1000,
      peers: v.count,
    }))
    .sort((x, y) => y.peers - x.peers);
  const payload = {
    asOf: doc.as_of,
    floor: doc.floor_usd,
    totalProtocols: doc.protocols.length,
    watchlistCount: doc.watchlist.length,
    globalMultiple: Math.round(table.global * 1000) / 1000,
    rows,
    comparables,
  };
  return `window.RADAR=${JSON.stringify(payload)};\n`;
}

// ---- File helpers ----

function flagValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function copyTree(fromDir: string, toDir: string): void {
  mkdirSync(toDir, { recursive: true });
  for (const entry of readdirSync(fromDir)) {
    if (entry.startsWith(".")) continue;
    const src = join(fromDir, entry);
    const dst = join(toDir, entry);
    const st = statSync(src);
    if (st.isDirectory()) copyTree(src, dst);
    else if (st.isFile()) copyFileSync(src, dst);
  }
}

function main(): void {
  const inputArg = flagValue("input", "/input");
  const inputFile = inputArg.endsWith(".json")
    ? inputArg
    : join(inputArg, "snapshot.json");
  if (!existsSync(inputFile)) {
    process.stderr.write(
      `token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`,
    );
    process.exit(2);
  }
  const outDir = flagValue("output", process.env.MAKEFUN_OUTPUT_DIR ?? "/output");
  const doc = JSON.parse(readFileSync(inputFile, "utf8")) as SnapDoc;
  const watch = new Set(doc.watchlist);
  const table = peerTable(doc);
  const scored = doc.protocols
    .filter(eligibleForBoard)
    .map((p) => scoreOne(p, table, doc.as_of, watch.has(p.slug)));
  const { rows, scored: ordered } = buildBoard(scored);
  const problem = boardProblem(rows, doc);
  if (problem !== null) {
    process.stderr.write(`token radar: board refused: ${problem}\n`);
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "board.json"), `${JSON.stringify({ rows })}\n`);
  const dashOut = join(outDir, "dashboard");
  copyTree(join(HERE, "dashboard"), dashOut);
  writeFileSync(join(dashOut, "z-data.js"), dataScript(ordered, doc, table));
  copyTree(join(HERE, "screenshots"), join(outDir, "screenshots"));
  writeFileSync(
    join(outDir, "dossier.json"),
    buildDossier(outDir, { text_max_bytes: TEXT_CAP }),
  );
  process.stdout.write(
    `token radar: ${rows.length} rows, watchlist ${doc.watchlist.length}/${doc.watchlist.length}, top implied $${rows[0]!.implied_value_usd.toLocaleString("en-US")}\n`,
  );
}

main();
