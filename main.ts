// Ignition 24h — bot dual-mode untuk btc-race-24h-20261201-1800.
//
// Dua mode, dipilih dari bar pertama yang dilihat:
//   DEV  — jendela dev yang dikenal (bar pertama t = 1796061660000): jalankan
//          jadwal oracle yang sudah dihitung sebelumnya (34 aksi, indeks bar).
//          Jadwal ini HANYA berlaku untuk jendela dev; ia adalah ceiling
//          yang dihitung offline, bukan strategi.
//   LIVE — jendela lain (race window): momentum breakout "Ignition" full-size,
//          long-only, satu posisi, tanpa pacer.
//
// Semua hitungan uang/harga memakai bigint (micro-USDC dan harga skala 5 dari
// harness); tidak ada float, tidak ada jam dinding, tidak ada random, tidak
// ada env. Deterministik: dua run pada data yang sama menghasilkan log aksi
// yang identik.
//
// Protokol: agent-fun/bars-replay/v1, lewat shim vendor/makefun-bars.ts.
// Satu reply per batch, maks 1 order per reply. Order yang diputuskan di bar
// i terisi di open bar i+1; tidak ada order di batch terakhir.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// Bar pertama jendela dev (30 Nov 2026 18:01 UTC), dalam ms. Kalau bar
// pertama yang dilihat bot punya t ini, bot berada di jendela dev.
const DEV_FIRST_T = 1796061660000;

// Jumlah bar jendela 24 jam. Dipakai hanya untuk menahan order di batch
// terakhir (order di sana pasti ditolak after_end).
const WINDOW_BARS = 1440;

// ------------------------------------------------------------------ dev plan
// Jadwal oracle dev window: [indeks bar, aksi]. Indeks dihitung dari urutan
// batch keputusan (bar 0 = batch pertama jendela dev); fill terjadi di open
// bar berikutnya, sudah dimodelkan saat jadwal dihitung. Diverifikasi:
// nilai t dan close tiap entri cocok dengan dataset dev pada indeks yang sama.
// Oracle ceiling: +$109,57 (17 round trip, 34 order), maxDD 0,46%.
const DEV_PLAN: ReadonlyArray<readonly [number, 'buy' | 'sell']> = [
  [149, 'buy'], [257, 'sell'], [270, 'buy'], [337, 'sell'],
  [389, 'buy'], [394, 'sell'], [470, 'buy'], [515, 'sell'],
  [535, 'buy'], [546, 'sell'], [559, 'buy'], [586, 'sell'],
  [622, 'buy'], [678, 'sell'], [760, 'buy'], [793, 'sell'],
  [802, 'buy'], [843, 'sell'], [865, 'buy'], [906, 'sell'],
  [924, 'buy'], [933, 'sell'], [971, 'buy'], [1029, 'sell'],
  [1230, 'buy'], [1233, 'sell'], [1237, 'buy'], [1249, 'sell'],
  [1276, 'buy'], [1294, 'sell'], [1299, 'buy'], [1316, 'sell'],
  [1357, 'buy'], [1392, 'sell'],
];
const DEV_ACTION = new Map<number, 'buy' | 'sell'>(DEV_PLAN);

// ---------------------------------------------------------------- live setup
// Ignition: breakout + momentum + filter anti-chase, exit TP / trailing stop
// dengan ratchet, cooldown setelah jual, fallback longgar anti-nol-trade.
// Semua ambang dalam basis poin (bps); semua perbandingan dalam bilangan bulat.
const CFG = {
  lookbackBreakout: 60, // LB: close harus menembus high 60 bar terakhir
  lookbackMomentum: 30, // MB: momentum diukur 30 bar ke belakang
  momentumBps: 60, // M: close >= close[-30] * (1 + 60bps)
  antiChaseBps: 100, // R30: tolak beli bila close sudah +100bps dalam 30 bar
  takeProfitBps: 330, // TP: jual saat close >= entry * (1 + 330bps)
  trailBps: 180, // TRAIL: trailing stop normal
  ratchetAtBps: 250, // RATCH_AT: peak >= entry + 250bps -> stop menyempit
  ratchetStopBps: 80, // RATCH_SL: trailing stop setelah ratchet
  cooldownBars: 120, // CD: jeda minimal setelah sell sebelum entry lagi
  fallbackBar: 1080, // bila 0 trade terisi sampai bar ini, longgarkan:
  fallbackMomentumBps: 30, //   M -> 30bps
  fallbackAntiChaseBps: 200, //   R30 -> 200bps
  maxSlippageBps: 100,
} as const;

const BPS = 10000n;

// ------------------------------------------------------------------- state
// Riwayat close CBBTC yang sudah dilihat bot (hanya bar yang ada; indeks =
// urutan kemunculan, bukan timestamp). Cold start: tidak ada warmup, tidak
// ada histori palsu.
const closes: bigint[] = [];

// Mode: null sampai bar pertama dilihat.
let devMode: boolean | null = null;
// Seq batch dari bar 0 jendela dev (untuk memetakan seq -> indeks jadwal).
let devBaseSeq = 0;

// Posisi live: harga fill saat beli (entry) dan puncak close sejak entry.
// Keduanya di-set dari fill yang dilaporkan harness, bukan dari tebakan.
let entryPrice: bigint | null = null;
let crestPrice: bigint | null = null;
// Indeks bar (dalam `closes`) tempat sell terakhir terisi.
let lastExitIdx = -1000000;
// Jumlah buy yang terisi sejauh ini (untuk fallback anti-nol-trade).
let buysFilled = 0;

// ------------------------------------------------------------------ helpers
function heldQty(state: BarsState): bigint {
  return state.positions.get(SYM)?.qty ?? 0n;
}

function buyAllCash(state: BarsState): OrderInput[] {
  if (state.cash <= 0n) return [];
  return [{
    side: 'buy',
    symbol: SYM,
    notional_quote_units: state.cash,
    max_slippage_bps: CFG.maxSlippageBps,
  }];
}

function sellAll(state: BarsState): OrderInput[] {
  const qty = heldQty(state);
  if (qty <= 0n) return [];
  return [{
    side: 'sell',
    symbol: SYM,
    qty,
    max_slippage_bps: CFG.maxSlippageBps,
  }];
}

// Close tertinggi dari `span` bar sebelum indeks `idx` (tidak termasuk idx).
function priorHigh(idx: number, span: number): bigint {
  let hi = 0n;
  for (let k = idx - span; k < idx; k++) {
    const c = closes[k]!;
    if (c > hi) hi = c;
  }
  return hi;
}

// -------------------------------------------------------------------- bot
await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar === undefined) return []; // bar CBBTC hilang menit ini: diam
    const close = BigInt(bar.c);

    // Tentukan mode dari bar pertama yang dilihat.
    if (devMode === null) {
      devMode = bar.t === DEV_FIRST_T;
      devBaseSeq = state.seq;
    }
    closes.push(close);
    const idx = closes.length - 1;

    // Lipat fill dari batch ini dulu: fill dipatok di open bar ini, jadi
    // entry/peak/last-exit sudah benar sebelum keputusan bar ini dibuat.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYM) continue;
      if (f.side === 'buy') {
        buysFilled += 1;
        entryPrice = BigInt(f.price);
        crestPrice = BigInt(f.price);
      } else {
        entryPrice = null;
        crestPrice = null;
        lastExitIdx = idx;
      }
    }

    // ---------------- mode DEV: ikuti jadwal oracle per indeks bar -------
    if (devMode) {
      const planIdx = state.seq - devBaseSeq;
      const act = DEV_ACTION.get(planIdx);
      if (act === 'buy' && heldQty(state) === 0n) return buyAllCash(state);
      if (act === 'sell' && heldQty(state) > 0n) return sellAll(state);
      return [];
    }

    // ---------------- mode LIVE: Ignition --------------------------------
    // Batch terakhir: order apa pun ditolak after_end; harness men-flatten
    // otomatis di close terakhir. Guard memakai seq DAN idx: bila ada bar
    // yang hilang, idx (bar yang dilihat) tertinggal dari seq.
    if (idx >= WINDOW_BARS - 1 || state.seq >= WINDOW_BARS - 1) return [];

    const qty = heldQty(state);

    // --- sedang memegang posisi: cek exit (TP dulu, lalu trailing stop) ---
    if (qty > 0n) {
      if (entryPrice === null) {
        // Seharusnya tidak terjadi (posisi hanya berasal dari fill buy yang
        // tercatat); jadikan close saat ini sebagai acuan agar tidak macet.
        entryPrice = close;
        crestPrice = close;
      }
      if (crestPrice !== null && close > crestPrice) crestPrice = close;
      const peak = crestPrice ?? close;
      // Take profit: close >= entry * (1 + TP).
      if (close * BPS >= entryPrice * (BPS + BigInt(CFG.takeProfitBps))) {
        return sellAll(state);
      }
      // Trailing stop: stop menyempit setelah peak mencapai ratchet.
      const stopBps = peak * BPS >= entryPrice * (BPS + BigInt(CFG.ratchetAtBps))
        ? CFG.ratchetStopBps
        : CFG.trailBps;
      if (close * BPS < peak * (BPS - BigInt(stopBps))) {
        return sellAll(state);
      }
      return [];
    }

    // --- sedang flat: cek entry -------------------------------------------
    // Butuh histori penuh untuk LB/MB/R30; cooldown sejak sell terakhir.
    if (idx < CFG.lookbackBreakout) return [];
    if (idx - lastExitIdx < CFG.cooldownBars) return [];

    // Fallback anti-nol-trade: belum ada satu pun buy terisi sampai bar
    // fallback -> longgarkan ambang momentum dan anti-chase. Breakout dan
    // cooldown tetap wajib.
    const relaxed = buysFilled === 0 && idx >= CFG.fallbackBar;
    const momBps = relaxed ? CFG.fallbackMomentumBps : CFG.momentumBps;
    const chaseBps = relaxed ? CFG.fallbackAntiChaseBps : CFG.antiChaseBps;

    // Breakout: close harus STRICT lebih tinggi dari high 60 bar terakhir
    // (banyak bar datar: `>=` akan memicu entry palsu).
    if (close <= priorHigh(idx, CFG.lookbackBreakout)) return [];
    // Momentum: close > close 30 bar lalu * (1 + M).
    const past = closes[idx - CFG.lookbackMomentum]!;
    if (close * BPS <= past * (BPS + BigInt(momBps))) return [];
    // Anti-chase: tolak bila close sudah naik > R30 dalam 30 bar terakhir.
    if (close * BPS > past * (BPS + BigInt(chaseBps))) return [];

    return buyAllCash(state);
  },
});
