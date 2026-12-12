#!/usr/bin/env node
/**
 * 简报定时推送判断脚本（结合页面「推送设置」与中国国务院法定节假日/调休安排）
 *
 * 用法：
 *   node is_workday.mjs                   # 按当前推送设置判断今天（北京时间）是否应执行简报
 *   node is_workday.mjs 2026-10-01        # 按当前推送设置判断指定日期
 *   node is_workday.mjs --workday-only    # 忽略推送设置，仅判断是否为中国法定工作日
 *   node is_workday.mjs --json            # 输出 JSON
 *   node is_workday.mjs --sync            # 拉取并缓存今年（11月起同时尝试拉取明年）的国务院节假日表
 *   node is_workday.mjs --sync 2027       # 拉取并缓存指定年份的国务院节假日表
 *
 * 退出码：
 *   0 = 今天应执行简报更新
 *   1 = 今天跳过简报更新
 */

import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname);
const holidayDir = path.join(root, 'holidays');
const deployDir = process.env.BRIEFING_DEPLOY_DIR || path.join(process.env.HOME || '', 'Library/Application Support/briefing-site');
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function todayChina() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function parseDateParts(dateStr) {
  const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`无效日期格式：${dateStr}，请使用 YYYY-MM-DD`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new Error(`不存在的日期：${dateStr}`);
  }
  return { year, month, day, weekday: dt.getUTCDay(), dateStr };
}

function normalizePushSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let mode = r.mode === 'weekdays' ? 'workdays' : r.mode;
  if (mode !== 'daily' && mode !== 'workdays' && mode !== 'custom') mode = 'daily';
  const times = [...new Set((Array.isArray(r.times) ? r.times : []).map((t) => String(t).trim()).filter((t) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort().slice(0, 6);
  const finalTimes = times.length ? times : ['07:30'];
  let days;
  let skipHolidays;
  if (mode === 'daily') {
    days = [1, 2, 3, 4, 5, 6, 0];
    skipHolidays = false;
  } else if (mode === 'workdays') {
    days = [1, 2, 3, 4, 5];
    skipHolidays = true;
  } else {
    const rawDays = Array.isArray(r.days) ? r.days : [];
    days = DAY_ORDER.filter((d) => rawDays.includes(d) || rawDays.includes(String(d)));
    if (!days.length) days = [1, 2, 3, 4, 5];
    skipHolidays = Boolean(r.skipHolidays);
  }
  return {
    version: 2,
    mode,
    days,
    times: finalTimes,
    skipHolidays,
    updatedAt: String(r.updatedAt || ''),
  };
}

function readLatestPushSettings() {
  const candidates = [
    path.join(deployDir, 'push-settings.json'),
    path.join(root, 'push-settings.json'),
  ];
  let best = null;
  let bestSource = 'default';
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = normalizePushSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (!best || (parsed.updatedAt && parsed.updatedAt > best.updatedAt)) {
        best = parsed;
        bestSource = file;
      }
    } catch {}
  }
  return {
    settings: best || normalizePushSettings({ mode: 'daily', times: ['07:30'] }),
    source: bestSource,
  };
}

function cachePath(year) {
  return path.join(holidayDir, `${year}.json`);
}

function readYearCache(year) {
  const file = cachePath(year);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.days)) return parsed;
  } catch {}
  return null;
}

async function fetchJson(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'daily-briefing-workday-check/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function syncYear(year, { force = false } = {}) {
  if (!force) {
    const existing = readYearCache(year);
    if (existing) return { data: existing, source: 'cache', synced: false };
  }
  const urls = [
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const json = await fetchJson(url);
      if (json && Array.isArray(json.days)) {
        fs.mkdirSync(holidayDir, { recursive: true });
        const payload = {
          year,
          fetchedAt: new Date(Date.now() + 8 * 3600000).toISOString().replace('Z', '+08:00'),
          source: url,
          papers: json.papers || [],
          days: json.days,
        };
        const file = cachePath(year);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, file);
        return { data: payload, source: url, synced: true };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  return { data: readYearCache(year), source: null, synced: false, error: lastErr ? lastErr.message : 'unavailable' };
}

async function fetchSingleDayFallback(dateStr) {
  try {
    const res = await fetchJson(`https://timor.tech/api/holiday/info/${dateStr}`, 6000);
    if (res && res.code === 0 && res.type) {
      const t = res.type.type;
      if (t === 0 || t === 3) {
        return {
          workday: true,
          kind: t === 3 ? 'makeup' : 'weekday',
          reason: t === 3 ? `调休补班：${(res.holiday && res.holiday.name) || res.type.name || '补班'}` : '普通工作日',
          holidaySource: 'timor.tech',
        };
      }
      if (t === 1 || t === 2) {
        return {
          workday: false,
          kind: t === 2 ? 'holiday' : 'weekend',
          reason: t === 2 ? `法定节假日：${(res.holiday && res.holiday.name) || res.type.name || '节假日'}` : '周末休息',
          holidaySource: 'timor.tech',
        };
      }
    }
  } catch {}
  return null;
}

async function checkChinaWorkday(dateStr) {
  const { year, month, weekday } = parseDateParts(dateStr);
  const weekdayLabel = WEEKDAYS[weekday];

  const yearRes = await syncYear(year, { force: false });
  if (month >= 11 && !readYearCache(year + 1)) {
    syncYear(year + 1, { force: false }).catch(() => {});
  }

  if (yearRes.data && Array.isArray(yearRes.data.days)) {
    const entry = yearRes.data.days.find((d) => d.date === dateStr);
    if (entry) {
      if (entry.isOffDay) {
        return {
          date: dateStr,
          weekday: weekdayLabel,
          weekdayNum: weekday,
          workday: false,
          kind: 'holiday',
          reason: `法定节假日：${entry.name || '节假日'}`,
          holidaySource: `holidays/${year}.json`,
        };
      }
      return {
        date: dateStr,
        weekday: weekdayLabel,
        weekdayNum: weekday,
        workday: true,
        kind: 'makeup',
        reason: `调休补班：${entry.name || '补班'}`,
        holidaySource: `holidays/${year}.json`,
      };
    }
    const isWeekend = weekday === 0 || weekday === 6;
    return {
      date: dateStr,
      weekday: weekdayLabel,
      weekdayNum: weekday,
      workday: !isWeekend,
      kind: isWeekend ? 'weekend' : 'weekday',
      reason: isWeekend ? '周末休息' : '普通工作日',
      holidaySource: `holidays/${year}.json`,
    };
  }

  const remote = await fetchSingleDayFallback(dateStr);
  if (remote) {
    return { date: dateStr, weekday: weekdayLabel, weekdayNum: weekday, ...remote };
  }

  const isWeekend = weekday === 0 || weekday === 6;
  return {
    date: dateStr,
    weekday: weekdayLabel,
    weekdayNum: weekday,
    workday: !isWeekend,
    kind: isWeekend ? 'weekend' : 'weekday',
    reason: isWeekend ? '周末休息（离线兜底）' : '普通工作日（离线兜底）',
    holidaySource: 'fallback:weekday',
  };
}

async function evaluatePush(dateStr, { workdayOnly = false } = {}) {
  const dayInfo = await checkChinaWorkday(dateStr);
  if (workdayOnly) {
    return {
      ...dayInfo,
      shouldRun: dayInfo.workday,
      mode: 'workdays',
      settingsSource: 'cli:--workday-only',
    };
  }

  const { settings, source } = readLatestPushSettings();
  let shouldRun = true;
  let reason = dayInfo.reason;

  if (settings.mode === 'daily') {
    shouldRun = true;
    reason = `每天推送（${dayInfo.reason}）`;
  } else if (settings.mode === 'workdays') {
    shouldRun = dayInfo.workday;
    reason = `法定工作日推送 · ${dayInfo.reason}`;
  } else {
    const inCustomDays = settings.days.includes(dayInfo.weekdayNum);
    if (settings.skipHolidays && dayInfo.kind === 'holiday') {
      shouldRun = false;
      reason = `自定义推送（避开法定节假日）· ${dayInfo.reason}`;
    } else if (inCustomDays) {
      shouldRun = true;
      reason = `自定义推送 · 命中${dayInfo.weekday}（${dayInfo.reason}）`;
    } else {
      shouldRun = false;
      reason = `自定义推送 · ${dayInfo.weekday}不在推送日内`;
    }
  }

  return {
    ...dayInfo,
    shouldRun,
    mode: settings.mode,
    times: settings.times,
    reason,
    settingsSource: source,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const isSync = args.includes('--sync');
  const workdayOnly = args.includes('--workday-only');
  const positional = args.filter((a) => !a.startsWith('--'));

  if (isSync) {
    const curYear = Number(todayChina().slice(0, 4));
    const curMonth = Number(todayChina().slice(5, 7));
    const targets = positional.length
      ? positional.map((y) => Number(y)).filter((y) => y >= 2000 && y <= 2100)
      : curMonth >= 11
        ? [curYear, curYear + 1]
        : [curYear];
    const results = [];
    for (const y of targets) {
      const r = await syncYear(y, { force: true });
      results.push({
        year: y,
        ok: Boolean(r.data),
        days: r.data ? r.data.days.length : 0,
        source: r.source || (r.data ? 'cache' : 'none'),
        error: r.error || null,
      });
    }
    if (asJson) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        if (r.ok) console.log(`${r.year} 年节假日表已缓存：${r.days} 条（${r.source}）`);
        else console.log(`${r.year} 年节假日表暂未获取到（${r.error || '可能尚未公布'}）`);
      }
    }
    process.exit(results.some((r) => r.ok) ? 0 : 1);
  }

  const targetDate = positional[0] || todayChina();
  const res = await evaluatePush(targetDate, { workdayOnly });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const action = res.shouldRun ? '执行简报' : '跳过简报';
    console.log(`${res.date} (${res.weekday}) · ${res.reason} [${action}] (holidays: ${res.holidaySource}, settings: ${res.settingsSource})`);
  }
  process.exit(res.shouldRun ? 0 : 1);
}

main().catch((err) => {
  console.error('is_workday.mjs 执行失败：', err.message);
  process.exit(2);
});
