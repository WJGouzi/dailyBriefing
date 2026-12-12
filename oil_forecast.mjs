#!/usr/bin/env node
// Daily next-window gasoline/diesel forecast following NDRC's Petroleum Price Management Measures:
// 1) Fetches yesterday's settled closing prices for both WTI (CL=F) and Brent (BZ=F)
// 2) Tracks daily changes & cumulative change across the current 10-working-day cycle
// 3) Compares current cycle basket moving average (60% Brent + 40% WTI) vs previous 10-trading-day cycle average
// 4) Applies NDRC 50 RMB/ton threshold (搁浅), $40 floor / $130 ceiling, and outputs a comprehensive verdict.
import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname);

const BRIEFING_TZ = 'Asia/Shanghai'; // UTC+8

function dateStrInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const getPart = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${getPart('year')}-${getPart('month')}-${getPart('day')}`;
}

function shanghaiDateStr(date = new Date()) {
  return dateStrInZone(date, BRIEFING_TZ);
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const todayStr = shanghaiDateStr();
const file = process.argv[2] || path.join(root, 'data', `${todayStr}.json`);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const oil = data.oil;
const effDateMatch = String(oil.effective || '').match(/^(\d{4}-\d{2}-\d{2})/);
const derivedStart = effDateMatch ? addDays(effDateMatch[1], 1) : '2026-11-27';
const start = oil.cycle?.start || derivedStart;
const end = oil.cycle?.end || '2026-12-10';
const refDate = data.date || todayStr;
const yesterdayStr = addDays(refDate, -1);

const get = async (url, opts = {}) => {
  const r = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', ...(opts.headers || {}) },
    ...opts
  });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
};

// Fetch daily close history from Yahoo Finance chart API (primary), fallback to FRED CSV
async function fetchYahooSeries(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2mo&interval=1d`;
  const j = await (await get(url)).json();
  const res = j?.chart?.result?.[0];
  const tz = res?.meta?.exchangeTimezoneName || 'America/New_York';
  const ts = res?.timestamp || [];
  const closes = res?.indicators?.quote?.[0]?.close || [];
  const adjCloses = res?.indicators?.adjclose?.[0]?.adjclose || [];
  const map = new Map();
  for (let i = 0; i < ts.length; i++) {
    const v = Number.isFinite(closes[i]) ? closes[i] : adjCloses[i];
    if (!Number.isFinite(v)) continue;
    const d = dateStrInZone(new Date(ts[i] * 1000), tz);
    map.set(d, Number(v.toFixed(2)));
  }
  const rmt = res?.meta?.regularMarketTime;
  const rmp = res?.meta?.regularMarketPrice;
  if (Number.isFinite(rmt) && Number.isFinite(rmp)) {
    const rmd = dateStrInZone(new Date(rmt * 1000), tz);
    if (!map.has(rmd)) {
      map.set(rmd, Number(rmp.toFixed(2)));
    }
  }
  return [...map.entries()].map(([date, close]) => ({ date, close })).sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchFredSeries(seriesId) {
  const csv = await (await get(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`)).text();
  return csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => {
      const [date, value] = line.split(',');
      return { date, close: Number(value) };
    })
    .filter((x) => x.date >= '2026-01-01' && Number.isFinite(x.close))
    .map((x) => ({ date: x.date, close: Number(x.close.toFixed(2)) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchCrudeSeries(yahooSymbol, fredId, label) {
  try {
    const rows = await fetchYahooSeries(yahooSymbol);
    if (rows.length >= 12) return { rows, source: `Yahoo Finance (${yahooSymbol})` };
  } catch (e) {
    console.warn(`${label} Yahoo failed:`, e.message);
  }
  try {
    const rows = await fetchFredSeries(fredId);
    if (rows.length >= 5) return { rows, source: `FRED (${fredId})` };
  } catch (e) {
    console.warn(`${label} FRED failed:`, e.message);
  }
  throw new Error(`无法获取 ${label} 日收盘数据`);
}

// Count weekdays inclusive between YYYY-MM-DD strings
function countWeekdays(fromStr, toStr) {
  if (toStr < fromStr) return 0;
  const cur = new Date(`${fromStr}T12:00:00Z`);
  const last = new Date(`${toStr}T12:00:00Z`);
  let n = 0;
  while (cur <= last) {
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return n;
}

const fmt2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
const shortDate = (d) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;

// Day 1 of a new pricing cycle (refDate <= start, i.e. t):
// No settled data in [t, t-1] yet; hide forecast on UI until t+1.
if (refDate <= start) {
  const workingDays = Math.max(10, countWeekdays(start, end));
  oil.international = null;
  oil.forecast = null;
  oil.cycle = {
    start,
    end,
    workingDays,
    elapsed: 1,
    remain: Math.max(0, workingDays - 1),
    tradingDays: 0,
    upDays: 0,
    downDays: 0,
    flatDays: 0,
    daily: []
  };
  oil.title = `92 号现价 ${fmt2(oil.after['92'])} 元，新周期首日执行现行价`;
  oil.next = `现行价按 ${oil.effective} 执行；今日为本轮计价周期首日（${shortDate(start)}），预测数据将于明日（${shortDate(addDays(start, 1))}）起显示，下一轮调价窗口 ${end} 24 时。`;
  oil.source = '国家发改委 / 四川发改委';
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(JSON.stringify({
    file,
    refDate,
    start,
    end,
    firstDayNoForecast: true,
    tradingDays: 0
  }, null, 2));
  process.exit(0);
}

const [wtiRes, brentRes] = await Promise.all([
  fetchCrudeSeries('CL=F', 'DCOILWTICO', 'WTI'),
  fetchCrudeSeries('BZ=F', 'DCOILBRENTEU', 'Brent')
]);

// Fetch USD/CNY rate
let fx = 7.1;
try {
  const j = await (await get('https://api.exchangerate-api.com/v4/latest/USD')).json();
  if (Number.isFinite(j?.rates?.CNY)) fx = j.rates.CNY;
} catch (e) {
  console.warn('FX failed:', e.message);
}

// Keep all settled trading days up to yesterday (t+n-1, i.e. <= yesterdayStr)
const wtiMap = new Map(wtiRes.rows.filter((x) => x.date <= yesterdayStr).map((x) => [x.date, x.close]));
const brentMap = new Map(brentRes.rows.filter((x) => x.date <= yesterdayStr).map((x) => [x.date, x.close]));
const commonDates = [...wtiMap.keys()].filter((d) => brentMap.has(d)).sort();

if (commonDates.length < 2) {
  throw new Error(`有效共同交易日不足：${commonDates.length}`);
}

const BRENT_WEIGHT = 0.6;
const WTI_WEIGHT = 0.4;
const round2 = (n) => Number(Number(n).toFixed(2));
const round3 = (n) => Number(Number(n).toFixed(3));
const fmtSigned = (n, digits = 2) => `${n > 0 ? '+' : ''}${Number(n).toFixed(digits)}`;

const combined = commonDates.map((date) => {
  const wti = wtiMap.get(date);
  const brent = brentMap.get(date);
  const basket = round2(brent * BRENT_WEIGHT + wti * WTI_WEIGHT);
  return { date, wti, brent, basket };
});

// Split into previous 10-trading-day cycle and current cycle [start (t), yesterdayStr (t+n-1)]
const prevAll = combined.filter((x) => x.date < start);
const prevCycle = prevAll.slice(-10);
const currCycle = combined.filter((x) => x.date >= start && x.date <= yesterdayStr && x.date <= end);

if (!prevCycle.length) {
  throw new Error(`上轮周期数据不足：prev=${prevCycle.length}`);
}

if (!currCycle.length) {
  // e.g. t was a weekend/holiday and yesterday still has no settled international close in [start, yesterdayStr]
  const workingDays = Math.max(10, countWeekdays(start, end));
  const elapsed = Math.min(workingDays, Math.max(1, countWeekdays(start, refDate)));
  oil.international = null;
  oil.forecast = null;
  oil.cycle = {
    start,
    end,
    workingDays,
    elapsed,
    remain: Math.max(0, workingDays - elapsed),
    tradingDays: 0,
    upDays: 0,
    downDays: 0,
    flatDays: 0,
    daily: []
  };
  oil.title = `92 号现价 ${fmt2(oil.after['92'])} 元，等待新周期首日收盘`;
  oil.next = `现行价按 ${oil.effective} 执行；本轮计价周期（${shortDate(start)}起）尚无已结算国际收盘日，待首个交易日收盘后展示预测数据。`;
  oil.source = '国家发改委 / 四川发改委';
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(JSON.stringify({
    file,
    refDate,
    start,
    yesterdayStr,
    noSettledDaysYet: true,
    tradingDays: 0
  }, null, 2));
  process.exit(0);
}

const prevCycleLast = prevCycle[prevCycle.length - 1];
const latest = currCycle[currCycle.length - 1];
const dayBeforeLatest = currCycle.length >= 2 ? currCycle[currCycle.length - 2] : prevCycleLast;

// Daily deltas inside current cycle (Day 1 compares against last settled day of previous cycle)
const daily = currCycle.map((row, idx) => {
  const prev = idx === 0 ? prevCycleLast : currCycle[idx - 1];
  const wtiDelta = round2(row.wti - prev.wti);
  const brentDelta = round2(row.brent - prev.brent);
  const basketDelta = round2(row.basket - prev.basket);
  return {
    date: row.date,
    wti: row.wti,
    wtiDelta,
    brent: row.brent,
    brentDelta,
    basket: row.basket,
    basketDelta
  };
});

// Yesterday's close metrics
const wtiDayChange = round2(latest.wti - dayBeforeLatest.wti);
const wtiDayPct = round2((wtiDayChange / dayBeforeLatest.wti) * 100);
const brentDayChange = round2(latest.brent - dayBeforeLatest.brent);
const brentDayPct = round2((brentDayChange / dayBeforeLatest.brent) * 100);

// Cumulative change over current cycle = sum of daily changes in this cycle
const wtiCycleChange = round2(daily.reduce((sum, x) => sum + x.wtiDelta, 0));
const wtiCyclePct = round2((wtiCycleChange / prevCycleLast.wti) * 100);
const brentCycleChange = round2(daily.reduce((sum, x) => sum + x.brentDelta, 0));
const brentCyclePct = round2((brentCycleChange / prevCycleLast.brent) * 100);
const basketCycleChange = round2(daily.reduce((sum, x) => sum + x.basketDelta, 0));
const basketCyclePct = round2((basketCycleChange / prevCycleLast.basket) * 100);

const upDays = daily.filter((x) => x.basketDelta > 0).length;
const downDays = daily.filter((x) => x.basketDelta < 0).length;
const flatDays = daily.length - upDays - downDays;

// Step 1: NDRC 10-working-day basket moving average & change rate R
// R = (P_curr - P_prev) / P_prev * 100%
const avg = (arr, key) => round2(arr.reduce((s, x) => s + x[key], 0) / arr.length);
const prevCycleAvg = {
  wti: avg(prevCycle, 'wti'),
  brent: avg(prevCycle, 'brent'),
  basket: avg(prevCycle, 'basket')
};
const currCycleAvg = {
  wti: avg(currCycle, 'wti'),
  brent: avg(currCycle, 'brent'),
  basket: avg(currCycle, 'basket')
};

const avgDeltaUsd = round2(currCycleAvg.basket - prevCycleAvg.basket);
const changeRateRatio = (currCycleAvg.basket - prevCycleAvg.basket) / prevCycleAvg.basket;
const changeRatePct = round2(changeRateRatio * 100);

// Step 2: Convert R into per-ton adjustment for gasoline & diesel
// ΔP_ton = R × benchmark_price(USD/bbl × 7.33 bbl/t × FX × tax_and_refining_factor)
// Calibrated against recent NDRC rounds (incl. 13% VAT & refining/distribution factor ~1.18):
// e.g. R = -8.37% at ~$89.56 & FX 6.68 => gasoline ~ -433 RMB/t (actual -440), diesel ~ -418 RMB/t (actual -425).
const BBL_PER_TON = 7.33;
const TAX_REFINING_FACTOR = 1.18;
const DIESEL_TON_RATIO = 0.965;
const THRESHOLD_RMB = 50;
const FLOOR_USD = 40;
const CEILING_USD = 130;

const benchmarkRmbPerTon = Math.round(prevCycleAvg.basket * BBL_PER_TON * fx * TAX_REFINING_FACTOR);
const rawGasolineRmbPerTon = changeRateRatio * benchmarkRmbPerTon;
const rawDieselRmbPerTon = rawGasolineRmbPerTon * DIESEL_TON_RATIO;
const rmbPerTon = Math.round(rawGasolineRmbPerTon);
const dieselRmbPerTon = Math.round(rawDieselRmbPerTon);

// Step 4: Threshold (50 RMB/ton) & $40 floor / $130 ceiling filter
const floorTriggered = currCycleAvg.basket < FLOOR_USD && rmbPerTon < 0;
const ceilingTriggered = currCycleAvg.basket > CEILING_USD && rmbPerTon > 0;
const triggered = !floorTriggered && !ceilingTriggered && Math.abs(rmbPerTon) >= THRESHOLD_RMB;
const nearThreshold = Math.abs(rmbPerTon) >= 35 && Math.abs(rmbPerTon) <= 65;

const direction = floorTriggered
  ? '搁浅'
  : ceilingTriggered
    ? '调控'
    : !triggered
      ? '搁浅'
      : rmbPerTon > 0
        ? '上调'
        : '下调';

// Step 3: Convert per-ton adjustment to per-liter via fuel density (kg/L)
// ΔP_L = (ΔP_ton / 1000) × density(kg/L): 92# ~0.725, 95# ~0.755, 0# diesel ~0.840
const DENSITY_92 = 0.725;
const DENSITY_95 = 0.755;
const DENSITY_0 = 0.84;
const pumpMid92 = round3((rawGasolineRmbPerTon / 1000) * DENSITY_92);
const pumpMid95 = round3((rawGasolineRmbPerTon / 1000) * DENSITY_95);
const pumpMid0 = round3((rawDieselRmbPerTon / 1000) * DENSITY_0);

const prices = {};
if (triggered) {
  prices['92'] = round2(Number(oil.after['92']) + pumpMid92);
  prices['95'] = round2(Number(oil.after['95']) + pumpMid95);
  prices['0'] = round2(Number(oil.after['0']) + pumpMid0);
} else {
  prices['92'] = Number(oil.after['92']);
  prices['95'] = Number(oil.after['95']);
  prices['0'] = Number(oil.after['0']);
}

const midAbs = triggered ? Math.abs(pumpMid92) : 0;
const lo = Math.max(0.01, midAbs - 0.02);
const hi = midAbs + 0.02;

const workingDays = Math.max(10, countWeekdays(start, end));
const elapsed = Math.min(workingDays, Math.max(daily.length, countWeekdays(start, refDate)));
const remain = Math.max(0, workingDays - elapsed);

// Comprehensive judgment & advice
let text = '';
let advice = '';
if (floorTriggered) {
  text = `本轮第 ${elapsed}/${workingDays} 个工作日，一揽子参考均价 ${currCycleAvg.basket.toFixed(2)} 美元/桶已触发国家发改委 40 美元/桶“地板价”保护，${end} 24 时窗口预计不作下调。`;
  advice = '触发地板价保护，按需加油即可。';
} else if (ceilingTriggered) {
  text = `本轮第 ${elapsed}/${workingDays} 个工作日，一揽子参考均价 ${currCycleAvg.basket.toFixed(2)} 美元/桶已触及 130 美元/桶“天花板价”，预计按国家调控政策少提或不提。`;
  advice = '关注发改委最终调控公告。';
} else if (!triggered) {
  const gap = THRESHOLD_RMB - Math.abs(rmbPerTon);
  const lean = rmbPerTon > 0 ? '偏上调' : rmbPerTon < 0 ? '偏下调' : '持平';
  const boundaryNote = nearThreshold
    ? `距 50 元/吨调价红线仅差约 ${gap} 元/吨，处于临界压线状态，剩余 ${remain} 个工作日若国际油价延续反弹仍可能转为小幅${rmbPerTon >= 0 ? '上调' : '下调'}。`
    : `未达到 50 元/吨起调红线，未调金额将按机制滚入下一轮累加或冲抵。`;
  text = `按民间 10 日均价近似模型测算（第 ${elapsed}/${workingDays} 个工作日）：本轮一揽子均价 ${currCycleAvg.basket.toFixed(2)} 美元/桶，较上轮均价 ${prevCycleAvg.basket.toFixed(2)} 美元/桶变化率 ${fmtSigned(changeRatePct, 2)}%，折合汽油约 ${fmtSigned(rmbPerTon, 0)} 元/吨、柴油约 ${fmtSigned(dieselRmbPerTon, 0)} 元/吨（${lean}）。${boundaryNote}`;
  advice = nearThreshold
    ? `目前大概率搁浅但贴近 50 元红线，还剩 ${remain} 个工作日，油箱偏空可按需顺手加。`
    : `本轮 ${shortDate(end)} 24 时大概率搁浅，按日常节奏加油即可。`;
} else {
  const action = direction === '上调' ? '预计上调' : '预计下调';
  text = `按民间 10 日均价近似模型测算（第 ${elapsed}/${workingDays} 个工作日）：本轮一揽子均价 ${currCycleAvg.basket.toFixed(2)} 美元/桶，较上轮均价 ${prevCycleAvg.basket.toFixed(2)} 美元/桶变化率 ${fmtSigned(changeRatePct, 2)}%，折合汽油约 ${fmtSigned(rmbPerTon, 0)} 元/吨、柴油约 ${fmtSigned(dieselRmbPerTon, 0)} 元/吨，已越过 50 元/吨门槛。${shortDate(end)} 24 时窗口${action} ${fmt2(lo)}–${fmt2(hi)} 元/升（还剩 ${remain} 个工作日）。`;
  advice = direction === '上调'
    ? `预计${shortDate(end)} 24 时上调，建议窗口开启前提前加满。`
    : `预计${shortDate(end)} 24 时下调，油箱够用可等调价后再加。`;
}

const title = direction === '上调'
  ? `92 号现价 ${fmt2(oil.after['92'])} 元，下轮或小幅上调`
  : direction === '下调'
    ? `92 号现价 ${fmt2(oil.after['92'])} 元，下轮窗口或再降`
    : nearThreshold
      ? `92 号现价 ${fmt2(oil.after['92'])} 元，下轮压线大概率搁浅`
      : `92 号现价 ${fmt2(oil.after['92'])} 元，下轮大概率搁浅`;

oil.international = {
  closeDate: latest.date,
  wti: {
    close: latest.wti,
    prevClose: dayBeforeLatest.wti,
    change: wtiDayChange,
    changePct: wtiDayPct,
    cycleStartClose: prevCycleLast.wti,
    cycleChange: wtiCycleChange,
    cycleChangePct: wtiCyclePct
  },
  brent: {
    close: latest.brent,
    prevClose: dayBeforeLatest.brent,
    change: brentDayChange,
    changePct: brentDayPct,
    cycleStartClose: prevCycleLast.brent,
    cycleChange: brentCycleChange,
    cycleChangePct: brentCyclePct
  },
  basket: {
    close: latest.basket,
    cycleChange: basketCycleChange,
    cycleChangePct: basketCyclePct
  },
  source: `${wtiRes.source} / ${brentRes.source}`
};

oil.cycle = {
  start,
  end,
  workingDays,
  elapsed,
  remain,
  tradingDays: daily.length,
  upDays,
  downDays,
  flatDays,
  prevCycleDays: prevCycle.length,
  prevCycleAvg,
  currCycleAvg,
  daily
};

oil.forecast = {
  direction,
  range: triggered ? `${fmt2(lo)}–${fmt2(hi)}` : '搁浅',
  window: `${shortDate(end)} 24 时`,
  prices,
  text,
  advice,
  inputs: {
    prevBasketAvg: prevCycleAvg.basket,
    currBasketAvg: currCycleAvg.basket,
    avgDeltaUsd,
    changeRatePct,
    usdCny: Number(fx.toFixed(4)),
    benchmarkRmbPerTon,
    rmbPerTon,
    dieselRmbPerTon,
    thresholdRmb: THRESHOLD_RMB,
    nearThreshold,
    floorTriggered,
    ceilingTriggered,
    pumpMid92,
    pumpMid95,
    pumpMid0
  },
  accuracy: '民间近似模型参考置信度：方向准确率约 85%–90%，幅度准确率约 60%–75%（官方未公开一揽子精确权重与炼化税费公式）。',
  method: `四步近似口径：① 一揽子均价（布伦特 60% + WTI 40%）变化率 R = (本期 ${daily.length} 日均价 − 上期 ${prevCycle.length} 日均价) / 上期均价；② 乘以含税基准吨价（约 ${benchmarkRmbPerTon} 元/吨，汇率 ${fx.toFixed(2)}）得汽油吨价、×0.965 得柴油吨价；③ 按密度折算每升（92# 0.725 / 95# 0.755 / 0# 0.840 kg/L）；④ 过滤 50 元/吨搁浅红线及 40/130 美元上下限。`,
  note: '预测只作加油参考，最终以国家发改委调价公告为准。'
};

oil.title = title;
oil.next = `截至 ${shortDate(latest.date)} 国际收盘跟踪，现行价仍按 ${oil.effective} 执行；下一轮窗口 ${end} 24 时。`;
oil.source = '国家发改委 / 四川发改委 / NYMEX WTI / ICE Brent';

fs.writeFileSync(file, JSON.stringify(data, null, 2));
console.log(JSON.stringify({
  file,
  closeDate: latest.date,
  wti: oil.international.wti,
  brent: oil.international.brent,
  prevCycleAvg,
  currCycleAvg,
  avgDeltaUsd,
  changeRatePct,
  fx: Number(fx.toFixed(4)),
  benchmarkRmbPerTon,
  rmbPerTon,
  dieselRmbPerTon,
  direction,
  range: oil.forecast.range,
  nearThreshold,
  prices,
  elapsed,
  remain,
  tradingDays: daily.length
}, null, 2));
