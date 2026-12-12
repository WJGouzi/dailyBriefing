import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const root = path.dirname(new URL(import.meta.url).pathname);
const dataDir = path.join(root, 'data');
const feedbackFile = path.join(root, 'feedback.json');
const holidayDir = path.join(root, 'holidays');
const deployDir = process.env.BRIEFING_DEPLOY_DIR || path.join(process.env.HOME || '', 'Library/Application Support/briefing-site');
const outFile = path.join(root, 'index.html');

const arg = process.argv[2];
let dataFile;
if (arg) {
  dataFile = path.resolve(arg);
} else {
  const files = fs.readdirSync(dataDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (!files.length) throw new Error('data/ 下没有 YYYY-MM-DD.json');
  dataFile = path.join(dataDir, files[files.length - 1]);
}

const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const issueKey = data.date + '#' + data.issue;

function inlineImage(src) {
  if (!src || /^(https?:|data:)/i.test(src)) return src;
  const file = path.join(root, src);
  if (!fs.existsSync(file)) return src;
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  return 'data:' + mime + ';base64,' + fs.readFileSync(file).toString('base64');
}

function readSeed(currentIssueKey) {
  const empty = { version: 2, issueKey: currentIssueKey, votes: {} };
  if (!fs.existsSync(feedbackFile)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(feedbackFile, 'utf8'));
    const seedIssue = parsed.issueKey || parsed.issue || '';
    if (!seedIssue || seedIssue !== currentIssueKey) return empty;
    const votes = parsed.votes || parsed;
    const out = {};
    for (const id of Object.keys(votes)) {
      const v = votes[id];
      if (v && (v.vote === 'like' || v.vote === 'dislike')) {
        out[id] = { vote: v.vote, date: String(v.date || ''), ts: Number(v.ts) || 0 };
      }
    }
    return { version: 2, issueKey: currentIssueKey, votes: out };
  } catch (err) {
    console.warn('feedback.json 读取失败，忽略：' + err.message);
    return empty;
  }
}

const seed = readSeed(issueKey);

function normalizePushSettings(raw, defaultTimes) {
  const fallbackTimes = Array.isArray(defaultTimes) && defaultTimes.length ? defaultTimes.filter((t) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(t))) : ['07:30'];
  const r = raw && typeof raw === 'object' ? raw : {};
  let mode = r.mode === 'weekdays' ? 'workdays' : r.mode;
  if (mode !== 'daily' && mode !== 'workdays' && mode !== 'custom') mode = 'daily';
  const times = [...new Set((Array.isArray(r.times) ? r.times : []).map((t) => String(t).trim()).filter((t) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort().slice(0, 6);
  const finalTimes = times.length ? times : (fallbackTimes.length ? fallbackTimes : ['07:30']);
  let days;
  let skipHolidays;
  if (mode === 'daily') {
    days = [1, 2, 3, 4, 5, 6, 0];
    skipHolidays = false;
  } else if (mode === 'workdays') {
    days = [1, 2, 3, 4, 5];
    skipHolidays = true;
  } else {
    const valid = [1, 2, 3, 4, 5, 6, 0].filter((d) => Array.isArray(r.days) && (r.days.includes(d) || r.days.includes(String(d))));
    days = valid.length ? valid : [1, 2, 3, 4, 5];
    skipHolidays = Boolean(r.skipHolidays);
  }
  return { version: 2, mode, days, times: finalTimes, skipHolidays, updatedAt: String(r.updatedAt || '') };
}

function readPushSettingsSeed(defaultTimes) {
  const candidates = [
    path.join(deployDir, 'push-settings.json'),
    path.join(root, 'push-settings.json'),
  ];
  let best = null;
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = normalizePushSettings(JSON.parse(fs.readFileSync(file, 'utf8')), defaultTimes);
      if (!best || (parsed.updatedAt && parsed.updatedAt > best.updatedAt)) best = parsed;
    } catch {}
  }
  return best || normalizePushSettings({ mode: 'daily', times: defaultTimes }, defaultTimes);
}

function readHolidayMap(baseDate) {
  const year = Number(String(baseDate || '').slice(0, 4)) || new Date().getFullYear();
  const out = {};
  for (const y of [year, year + 1]) {
    const file = path.join(holidayDir, `${y}.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const d of parsed.days || []) {
        if (d && d.date) out[d.date] = { n: d.name || '', o: Boolean(d.isOffDay) };
      }
    } catch {}
  }
  return out;
}

const pushSettingsSeed = readPushSettingsSeed(data.nextUpdates);
const holidayMap = readHolidayMap(data.date);

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const total = data.news.length + data.github.length + data.tips.length + (data.skills || []).length + data.history.length + 1 + 1;

function fmt1(n) {
  return Number(n).toFixed(1);
}
function stars(n) {
  if (n >= 10000) {
    const v = n / 10000;
    return (v >= 100 ? Math.round(v) : v.toFixed(1)).toString().replace(/\.0$/, '') + ' 万';
  }
  return String(n);
}
function price(n) {
  return Number(n).toFixed(2);
}
function delta(n) {
  const v = Number(n);
  return (v > 0 ? '+' : '') + v.toFixed(2);
}
function updatedLabel(iso) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return String(iso);
  return Number(m[2]) + '月' + Number(m[3]) + '日 ' + m[4] + ':' + m[5];
}
function dateLabel(date) {
  const m = String(date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return date;
  return Number(m[2]) + '月' + Number(m[3]) + '日';
}

const updated = updatedLabel(data.updatedAt);
const totalLikesSeed = Object.values(seed.votes).filter((v) => v.vote === 'like').length;
const totalDislikesSeed = Object.values(seed.votes).filter((v) => v.vote === 'dislike').length;

const iconThumb =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10.5V20H3.8c-.44 0-.8-.36-.8-.8v-7.9c0-.44.36-.8.8-.8H7zm2 9.5V10.3l4.1-7.2c.2-.35.58-.55.97-.52.9.07 1.66.7 1.9 1.56l.9 3.16h4.2c1.2 0 2.1 1.1 1.85 2.27l-1.5 6.7A2.2 2.2 0 0 1 19.24 20H9z"/></svg>';

function voteGroup() {
  return `<div class="vote" role="group" aria-label="对这条内容的反馈">
    <button type="button" class="vote-btn like" data-vote="like" aria-pressed="false">${iconThumb}<span>喜欢</span></button>
    <button type="button" class="vote-btn dislike" data-vote="dislike" aria-pressed="false">${iconThumb}<span>不喜欢</span></button>
  </div>`;
}

function statePill() {
  return '<span class="state-pill" data-state></span>';
}

function wxIcon(code) {
  const c = Number(code);
  if (c === 0) {
    return `<svg viewBox="0 0 100 100" class="wx-svg" aria-hidden="true">
      <g class="rays" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
        <line x1="50" y1="8" x2="50" y2="18"/><line x1="50" y1="82" x2="50" y2="92"/>
        <line x1="8" y1="50" x2="18" y2="50"/><line x1="82" y1="50" x2="92" y2="50"/>
        <line x1="20" y1="20" x2="27" y2="27"/><line x1="73" y1="73" x2="80" y2="80"/>
        <line x1="20" y1="80" x2="27" y2="73"/><line x1="73" y1="27" x2="80" y2="20"/>
      </g>
      <circle cx="50" cy="50" r="17" fill="currentColor"/>
    </svg>`;
  }
  if (c === 1 || c === 2 || c === 3) {
    return `<svg viewBox="0 0 100 100" class="wx-svg" aria-hidden="true">
      <g class="rays" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
        <line x1="52" y1="5" x2="52" y2="13"/><line x1="52" y1="47" x2="52" y2="55"/>
        <line x1="19" y1="30" x2="25" y2="34"/><line x1="79" y1="30" x2="85" y2="34"/>
        <line x1="26" y1="13" x2="31" y2="19"/><line x1="73" y1="13" x2="78" y2="19"/>
      </g>
      <circle cx="52" cy="30" r="13" fill="currentColor"/>
      <path d="M31 76c-7 0-12-5.2-12-11.7S24 52.6 31 52.6c1.8 0 3.5.4 5 1.2C39 46 46.7 41 55.4 41c11 0 20 9 20 20.1v.9c7.7 0 13.6 5.7 13.6 12.5S83.1 87 75.4 87H31z" fill="var(--wx-card)" stroke="currentColor" stroke-width="2.2"/>
      <path d="M31 76c-7 0-12-5.2-12-11.7" fill="none" stroke="currentColor" stroke-width="2.2"/>
    </svg>`;
  }
  if (c === 45 || c === 48) {
    return `<svg viewBox="0 0 100 100" class="wx-svg" aria-hidden="true">
      <path d="M22 40h56M18 54h64M22 68h56" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="50" cy="50" r="30" fill="none" stroke="currentColor" stroke-width="1" opacity=".35"/>
    </svg>`;
  }
  if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) {
    return `<svg viewBox="0 0 100 100" class="wx-svg" aria-hidden="true">
      <path d="M27 58c-6 0-10.5-4.4-10.5-9.8S21 38.4 27 38.4c1.5 0 3 .3 4.3 1C33 32 39 28 46 28c9.3 0 16.8 7.2 16.8 16.1v.8c6.4 0 11.4 4.8 11.4 10.6S69.2 66 62.8 66H27z" fill="none" stroke="currentColor" stroke-width="2.2"/>
      <g stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="34" y1="74" x2="30" y2="84"/><line x1="49" y1="74" x2="45" y2="84"/><line x1="64" y1="74" x2="60" y2="84"/></g>
    </svg>`;
  }
  return `<svg viewBox="0 0 100 100" class="wx-svg" aria-hidden="true">
    <path d="M27 66c-7 0-12-5-12-11.2S20 43.6 27 43.6c1.7 0 3.4.4 5 1.1C35 36 42.5 31 51 31c10.5 0 19 8.4 19 18.8v.8c7.3 0 13 5.4 13 12S77.3 74 70 74H27z" fill="none" stroke="currentColor" stroke-width="2.2"/>
  </svg>`;
}

function newsCard(n, i) {
  return `<article class="item news-card" data-id="${esc(n.id)}" data-section="news" data-category="${esc(n.category)}" data-tags="${esc(n.tags.join('|'))}" data-order="${i}">
    <div class="card-top">
      <span class="cat" data-cat="${esc(n.category)}">${esc(n.category)}</span>
      <span class="src">${esc(n.source)}</span>
    </div>
    <h3 class="card-title">${esc(n.title)}</h3>
    <p class="card-desc">${esc(n.summary)}</p>
    <div class="card-bottom">
      <div class="card-meta">
        <a class="src-link" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">原文 <span aria-hidden="true">↗</span></a>
        ${statePill()}
      </div>
      ${voteGroup()}
    </div>
  </article>`;
}

function repoRow(r, i) {
  return `<article class="item repo-row" data-id="${esc(r.id)}" data-section="github" data-tags="${esc(r.tags.join('|'))}" data-order="${i}">
    <div class="repo-rank">${String(i + 1).padStart(2, '0')}</div>
    <div class="repo-body">
      <div class="repo-head">
        <a class="repo-name" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.name)}</a>
        <span class="repo-star" title="GitHub star 数">★ ${stars(r.stars)}</span>
      </div>
      <p class="repo-desc">${esc(r.desc)}</p>
      <div class="repo-meta">
        <span class="lang"><i></i>${esc(r.language)}</span>
        ${r.tags.filter((x) => x !== r.language).length ? `<span class="tag">${esc(r.tags.filter((x) => x !== r.language).join(' · '))}</span>` : ''}
        ${statePill()}
      </div>
    </div>
    <div class="repo-vote">${voteGroup()}</div>
  </article>`;
}

function tipRow(t, i) {
  const links = Array.isArray(t.links) && t.links.length
    ? t.links
    : (t.url ? [{ url: t.url, label: t.linkText || '详情' }] : []);
  const linkHtml = links.map((l) => `<a class="detail-link" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label || '详情')} ↗</a>`).join('');
  return `<article class="item tip-row" data-id="${esc(t.id)}" data-section="tips" data-tags="${esc(t.tags.join('|'))}" data-order="${i}">
    <div class="tip-num">${String(i + 1).padStart(2, '0')}</div>
    <div class="tip-body">
      <h3>${esc(t.title)}</h3>
      <p>${esc(t.body)}</p>
      <div class="try"><span>试试这样说</span><code>${esc(t.example)}</code></div>
      <div class="tip-meta">${linkHtml}${statePill()}</div>
    </div>
    <div class="tip-vote">${voteGroup()}</div>
  </article>`;
}

function skillRow(s, i) {
  const links = Array.isArray(s.links) ? s.links : [];
  const name = links.length
    ? `<a class="skill-name" href="${esc(links[0].url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)}</a>`
    : esc(s.name);
  return `<article class="item skill-row" data-id="${esc(s.id)}" data-section="skills" data-tags="${esc((s.tags || []).join('|'))}" data-order="${i}">
    <div class="skill-rank">${String(i + 1).padStart(2, '0')}</div>
    <div class="skill-body">
      <div class="skill-head"><h3>${name}</h3>${s.source ? `<span class="skill-source">${esc(s.source)}</span>` : ''}</div>
      <p>${esc(s.desc || s.body || '')}</p>
      <div class="skill-meta">${(s.tags || []).length ? `<span class="tag">${esc(s.tags.join(' · '))}</span>` : ''}${statePill()}</div>
    </div>
    <div class="skill-vote">${voteGroup()}</div>
  </article>`;
}

function dshMore(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return `<div class="dsh-more">
    <div class="dsh-more-head"><span>再换几个地方看</span><small>教程、视频、插件清单和社区讨论</small></div>
    <div class="dsh-more-links">${list.map((x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer"><b>${esc(x.label)}</b>${esc(x.title)} <i>↗</i></a>`).join('')}</div>
  </div>`;
}

function historyRow(h, i) {
  return `<article class="item history-row" data-id="${esc(h.id)}" data-section="history" data-tags="${esc(h.tags.join('|'))}" data-order="${i}">
    <div class="history-year"><span>${esc(h.year)}</span><i></i></div>
    <div class="history-body">
      <h3>${esc(h.title)}</h3>
      <p>${esc(h.body)}</p>
      <div class="history-meta"><span>${esc(h.tags.join(' · '))}</span>${statePill()}</div>
    </div>
    <div class="history-vote">${voteGroup()}</div>
  </article>`;
}

const t = data.travel;
const travel = `<article class="item travel-card" data-id="${esc(t.id)}" data-section="travel" data-tags="${esc(t.tags.join('|'))}" data-order="0">
  <div class="travel-hero">
    <div class="travel-copy">
      <p class="kicker"><span class="kicker-line"></span>周末去哪 · 成都</p>
      <h2>${esc(t.title).replace('，', '，<br>')}</h2>
      <p class="travel-sub">${esc(t.subtitle)}</p>
      <p class="travel-intro">${esc(t.intro)}</p>
      <div class="travel-meta">
        <span><b>${esc(t.duration)}</b>时间</span>
        <span><b>${esc(t.budget)}</b>花费</span>
        <span><b>${esc(t.distance)}</b>距离</span>
        <span><b>${esc(t.best)}</b>最佳</span>
      </div>
      ${statePill()}
      ${voteGroup()}
    </div>
    <div class="travel-photos">
      ${t.images.map((im, idx) => `<figure class="ph ph-${idx + 1}"><img src="${esc(inlineImage(im.src))}" alt="${esc(im.alt)}" decoding="async"><figcaption>${esc(im.caption)}</figcaption></figure>`).join('')}
    </div>
  </div>
  <ol class="route">
    ${t.route.map((r) => `<li><span class="route-time">${esc(r.time)}</span><h3>${esc(r.name)}</h3><p>${esc(r.text)}</p></li>`).join('')}
  </ol>
  <div class="travel-foot">
    <ul class="travel-tips">${t.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <p class="travel-src">${esc(t.source)}</p>
  </div>
</article>`;

const o = data.oil;
const grades = [['92', '92 号'], ['95', '95 号'], ['0', '0 号柴油']];
const signed = (n, digits = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0.00';
  return (v > 0 ? '+' : '') + v.toFixed(digits);
};
const trendCls = (n) => (Number(n) > 0 ? 'up' : Number(n) < 0 ? 'down' : 'flat');
const shortDay = (d) => {
  const m = String(d || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${Number(m[1])}/${Number(m[2])}` : String(d || '');
};
const shortDayZh = (d) => {
  const m = String(d || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${Number(m[1])}月${Number(m[2])}日` : String(d || '');
};
const intl = o.international;
const cyc = o.cycle;
const isCycleFirstDay = Boolean(cyc?.start && data.date && data.date <= cyc.start);
const showForecast = Boolean(o.forecast && !isCycleFirstDay);
const fi = showForecast ? o.forecast?.inputs : null;
const oil92Delta = Number(o.delta?.['92'] || 0);
const tank50 = Math.abs(oil92Delta * 50).toFixed(1).replace(/\.0$/, '');
const tankText = oil92Delta < 0
  ? `加满 50L 92 号，少花 ${tank50} 元`
  : oil92Delta > 0
    ? `加满 50L 92 号，多花 ${tank50} 元`
    : '本轮 92 号油价持平';

const intlBlock = showForecast && intl ? `<div class="oil-intl">
    <div class="oil-intl-head">
      <span>昨日国际油价收盘 · ${esc(shortDayZh(intl.closeDate))}结算</span>
      ${cyc ? `<span>本轮周期 ${esc(shortDay(cyc.start))}–${esc(shortDay(cyc.end))} · 第 ${esc(cyc.elapsed)}/${esc(cyc.workingDays)} 个工作日（余 ${esc(cyc.remain)} 天）</span>` : ''}
    </div>
    <div class="oil-intl-grid">
      <div class="intl-box">
        <div class="intl-label">WTI 原油（美油）</div>
        <div class="intl-val"><b>$${price(intl.wti.close)}</b><small>/桶</small><span class="intl-chg ${trendCls(intl.wti.change)}">${signed(intl.wti.change)} (${signed(intl.wti.changePct)}%)</span></div>
        <div class="intl-sub">本周期累计：<em class="${trendCls(intl.wti.cycleChange)}">${signed(intl.wti.cycleChange)} 美元 (${signed(intl.wti.cycleChangePct)}%)</em></div>
      </div>
      <div class="intl-box">
        <div class="intl-label">布伦特原油（布油）</div>
        <div class="intl-val"><b>$${price(intl.brent.close)}</b><small>/桶</small><span class="intl-chg ${trendCls(intl.brent.change)}">${signed(intl.brent.change)} (${signed(intl.brent.changePct)}%)</span></div>
        <div class="intl-sub">本周期累计：<em class="${trendCls(intl.brent.cycleChange)}">${signed(intl.brent.cycleChange)} 美元 (${signed(intl.brent.cycleChangePct)}%)</em></div>
      </div>
      ${fi && Number.isFinite(fi.currBasketAvg) ? `<div class="intl-box intl-ndrc">
        <div class="intl-label">发改委 10 日均价测算</div>
        <div class="intl-val"><b>${signed(fi.rmbPerTon, 0)}</b><small>元/吨(汽)</small><span class="intl-chg ${o.forecast.direction === '上调' ? 'up' : o.forecast.direction === '下调' ? 'down' : 'flat'}">${esc(o.forecast.direction)}</span></div>
        <div class="intl-sub">均价 $${price(fi.currBasketAvg)} vs 上轮 $${price(fi.prevBasketAvg)}（R ${signed(fi.changeRatePct)}%${Number.isFinite(fi.dieselRmbPerTon) ? ` · 柴 ${signed(fi.dieselRmbPerTon, 0)} 元/吨` : ''} · 红线 ±${esc(fi.thresholdRmb || 50)}）</div>
      </div>` : ''}
    </div>
    ${Array.isArray(cyc?.daily) && cyc.daily.some((x) => Number.isFinite(x.wti)) ? `<div class="oil-cycle-strip">
      <div class="cycle-strip-head">
        <span>本周期每日收盘涨跌（${esc(cyc.tradingDays || cyc.daily.length)} 个交易日：${esc(cyc.upDays ?? 0)} 涨 ${esc(cyc.downDays ?? 0)} 跌）</span>
        <span>上轮末日基准：WTI $${price(intl.wti.cycleStartClose)} / 布伦特 $${price(intl.brent.cycleStartClose)}</span>
      </div>
      <div class="cycle-days">
        ${cyc.daily.map((d) => `<div class="cycle-day">
          <div class="cd-date">${esc(shortDay(d.date))}</div>
          <div class="cd-row"><span>WTI</span><b>${price(d.wti)}</b><em class="${trendCls(d.wtiDelta)}">${signed(d.wtiDelta)}</em></div>
          <div class="cd-row"><span>布油</span><b>${price(d.brent)}</b><em class="${trendCls(d.brentDelta)}">${signed(d.brentDelta)}</em></div>
        </div>`).join('')}
      </div>
    </div>` : ''}
  </div>` : '';

const oilEffShort = (() => {
  const m = String(o.effective || '').match(/^\d{4}-(\d{2})-(\d{2})/);
  return m ? `${Number(m[1])}/${Number(m[2])}` : '';
})();
const oil = `<article class="item oil-card" data-id="${esc(o.id)}" data-section="oil" data-tags="${esc(o.tags.join('|'))}" data-order="0">
  <div class="oil-head">
    <div>
      <p class="oil-kicker">今日油价 · 成都</p>
      <h2>${esc(o.title)}</h2>
    </div>
    <div class="oil-stamp">${esc(o.verdict)}</div>
  </div>
  <div class="oil-prices">
    ${grades.map(([k, label]) => {
      const dk = Number(o.delta[k] || 0);
      const prevDesc = dk < 0 ? `已降 ${Math.abs(dk).toFixed(2)}` : dk > 0 ? `已涨 ${Math.abs(dk).toFixed(2)}` : '持平';
      const fDir = o.forecast?.direction || '';
      const fCls = fDir === '上调' ? 'up' : fDir === '下调' ? 'down' : 'flat';
      const fMark = fDir === '上调' ? '↑' : fDir === '下调' ? '↓' : '搁浅';
      return `<div class="price-col">
      <div class="grade">${label}</div>
      <div class="price-now"><span>${price(o.after[k])}</span><small>元/升</small></div>
      <div class="price-prev">上轮${oilEffShort ? `(${esc(oilEffShort)})` : ''} <s>${price(o.before[k])}</s> · ${prevDesc} 元/升</div>
      ${showForecast ? `<div class="price-predict ${fCls}"><span>下轮预测</span><b>${fDir === '搁浅' ? '持平 ' + price(o.forecast.prices[k]) : '约 ' + price(o.forecast.prices[k])}</b><em>${fMark}</em></div>` : ''}
    </div>`;
    }).join('')}
  </div>
  ${intlBlock}
  <div class="oil-body">
    <div><h3>上轮调价回顾</h3><p>${esc(o.reason)}</p></div>
    <div><h3>${showForecast ? '发改委机制综合评判' : '新周期说明'}</h3><p>${esc(showForecast ? o.forecast.text : o.next)}</p>${showForecast && o.forecast?.advice ? `<p class="forecast-advice">加油建议：${esc(o.forecast.advice)}</p>` : ''}</div>
  </div>
  <div class="oil-foot">
    <span>${esc(o.note)} ${statePill()}</span>
    <span>${esc(tankText)}</span>
  </div>
</article>`;

const NEWS_ORDER = ['财经', '科技', '汽车', '体育', '文化', '知识', '社会', '美食'];
const extraCats = [...new Set(data.news.map((n) => n.category))].filter((c) => !NEWS_ORDER.includes(c));
const newsCats = NEWS_ORDER.concat(extraCats).filter((c) => data.news.some((n) => n.category === c));
function newsSection(cat, idx) {
  const items = data.news.filter((n) => n.category === cat);
  const cols = items.length >= 5 ? 3 : (items.length >= 2 ? 2 : 1);
  return `<div class="news-cat" data-cat-panel="${esc(cat)}"${idx ? ' hidden' : ''}>
    <div class="news-cat-grid cols-${cols}" data-list="news">${items.map(newsCard).join('')}</div>
  </div>`;
}
const newsSections = newsCats.map(newsSection).join('');
const newsTabs = newsCats.map((c, i) => {
  const n = data.news.filter((x) => x.category === c).length;
  return `<button type="button" class="chip news-tab${i === 0 ? ' active' : ''}" data-cat="${esc(c)}" role="tab" aria-selected="${i === 0}">${esc(c)}<span class="chip-n">${n}</span></button>`;
}).join('');

const payload = {
  date: data.date,
  issue: data.issue,
  issueKey,
  updatedAt: data.updatedAt,
  city: { name: data.city.name, lat: data.city.lat, lon: data.city.lon, note: data.city.note },
  nextUpdates: data.nextUpdates || ['07:30'],
  pushSettings: pushSettingsSeed,
  holidays: holidayMap,
  feedback: seed,
};

const css = String.raw`
:root{
  --paper:#f6f2e9; --paper-2:#fffdf8; --ink:#191714; --ink-2:#3d3830; --text:#4f483d; --muted:#8b8273;
  --line:#ddd5c6; --line-soft:#e9e2d4; --red:#b23a2b; --red-2:#8f2c20; --green:#2f5d50; --amber:#b37a24;
  --serif:"Songti SC","Noto Serif SC","Source Han Serif SC","Source Han Serif CN",Georgia,"SimSun",serif;
  --sans:"PingFang SC","Hiragino Sans GB","Noto Sans SC",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  --mono:"SF Mono",ui-monospace,Menlo,Consolas,monospace;
  --max:1180px;
  --wx-card:#1f3b33;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{
  margin:0;color:var(--ink);background:
    radial-gradient(1200px 620px at 12% -6%, #fffaf0 0%, rgba(255,250,240,0) 68%),
    radial-gradient(900px 520px at 100% 0%, #f0e8d8 0%, rgba(240,232,216,0) 62%),
    var(--paper);
  font-family:var(--sans);font-size:15px;line-height:1.65;-webkit-font-smoothing:antialiased;
  padding-bottom:96px;color-scheme:light;
}
[hidden]{display:none!important}
::selection{background:rgba(178,58,43,.18)}
a{color:inherit}
button{font:inherit}
img{max-width:100%;display:block}
.grain{position:fixed;inset:0;z-index:0;pointer-events:none;opacity:.045;mix-blend-mode:multiply;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.55'/%3E%3C/svg%3E");
}
.wrap{width:100%;max-width:var(--max);margin:0 auto;padding-left:32px;padding-right:32px;position:relative;z-index:1}
.skip{position:absolute;left:-9999px;top:0;background:var(--ink);color:var(--paper);padding:8px 12px;z-index:200}
.skip:focus{left:12px;top:12px}
:focus-visible{outline:2px solid var(--red);outline-offset:3px}

/* ---------- masthead ---------- */
.masthead{padding-top:24px}
.topline{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:14px 0 18px;border-bottom:1px solid var(--ink)}
.brand{display:flex;align-items:baseline;gap:12px}
.brand-cn{font-family:var(--serif);font-size:22px;font-weight:700;letter-spacing:.08em}
.brand-en{font-size:9.5px;letter-spacing:.28em;color:var(--muted)}
.top-archive{color:var(--red);text-decoration:none;border-bottom:1px solid rgba(178,58,43,.35)}
.topmeta{display:flex;align-items:center;gap:10px;font-size:11px;letter-spacing:.08em;color:var(--muted);font-variant-numeric:tabular-nums}
.top-feedback{border:0;background:transparent;padding:0;font:inherit;letter-spacing:inherit;color:var(--muted);cursor:pointer;border-bottom:1px solid transparent}
.top-feedback:hover{color:var(--red);border-bottom-color:rgba(178,58,43,.35)}
.dot{width:3px;height:3px;border-radius:50%;background:var(--line);display:inline-block}
.hero{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(320px,.88fr);gap:56px;align-items:start;padding:58px 0 0}
.hero-main{position:relative;padding-top:6px}
.kicker{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:0 0 18px;font-size:11.5px;letter-spacing:.16em;color:var(--muted);text-transform:uppercase}
.kicker-date{white-space:nowrap}
.kicker-line{display:inline-block;width:28px;height:1px;background:var(--red)}
h1{font-family:var(--serif);font-weight:700;font-size:clamp(38px,5.2vw,72px);line-height:1.06;letter-spacing:-.035em;margin:0 0 24px}
h1 .nowrap{white-space:nowrap}
h1 em{font-style:normal;color:var(--red);box-shadow:inset 0 -.16em 0 rgba(178,58,43,.16);padding:0 .04em}
.lede{max-width:540px;margin:0 0 28px;font-size:16.5px;line-height:1.85;color:var(--text)}
.hero-actions{display:flex;gap:12px;flex-wrap:wrap}
.btn-primary,.btn-ghost{display:inline-flex;align-items:center;gap:8px;text-decoration:none;padding:10px 18px;font-size:13px;border:1px solid var(--ink);border-radius:2px;transition:background .18s,color .18s,transform .18s}
.btn-primary{background:var(--ink);color:var(--paper)}
.btn-primary:hover{background:var(--red);border-color:var(--red);transform:translateY(-1px)}
.btn-ghost:hover{background:var(--paper-2);transform:translateY(-1px)}
.stamp{position:absolute;right:-4px;top:-6px;writing-mode:vertical-rl;font-family:var(--serif);font-size:15px;letter-spacing:.28em;color:var(--red);border:2px solid var(--red);padding:10px 6px 12px;opacity:.78;transform:rotate(3deg);line-height:1}
.hero-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:26px;padding-top:16px;border-top:1px solid var(--line);font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums}

/* ---------- weather ---------- */
.weather-card{background:var(--wx-card);color:#f3ecdd;padding:26px 26px 20px;border-radius:2px;position:relative;overflow:hidden;box-shadow:0 26px 60px -34px rgba(25,23,20,.6);--wx-card:#1f3b33}
.weather-card::before{content:"";position:absolute;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,#d9a441,#8fbfa8 70%,transparent)}
.wx-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.wx-city{font-family:var(--serif);font-size:25px;font-weight:700;letter-spacing:.06em}
.wx-prov{display:block;font-size:10.5px;letter-spacing:.14em;color:#a9bdb3;margin-top:2px}
.wx-badge{font-size:9.5px;letter-spacing:.1em;border:1px solid rgba(243,236,221,.28);padding:3px 7px;border-radius:999px;color:#c9d6ce}
.wx-main{display:flex;align-items:center;gap:12px;margin:18px 0 4px}
.wx-svg{width:76px;height:76px;color:#e8b04b;flex:0 0 auto}
.rays{transform-origin:50px 45px;animation:spin 70s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.wx-now{display:flex;align-items:flex-start;line-height:1}
.wx-temp{font-family:var(--serif);font-size:58px;font-weight:700;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.wx-deg{font-size:24px;color:#e8b04b;margin-top:4px}
.wx-cond{display:block;font-size:12px;color:#c9d6ce;margin-top:10px;letter-spacing:.06em}
.wx-range{font-size:12.5px;color:#c9d6ce;margin:4px 0 18px}
.wx-range b{color:#f3ecdd;font-weight:600}
.wx-grid{display:grid;grid-template-columns:1fr 1fr;gap:1px;background:rgba(243,236,221,.14);border-top:1px solid rgba(243,236,221,.14);border-bottom:1px solid rgba(243,236,221,.14)}
.wx-grid>div{background:var(--wx-card);padding:10px 2px 10px 0}
.wx-grid>div:nth-child(even){padding-left:14px}
.wx-grid span{display:block;font-size:10px;letter-spacing:.1em;color:#93a89e}
.wx-grid b{font-size:13.5px;font-weight:500;color:#f3ecdd}
.wx-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:10.5px;color:#93a89e;margin-top:12px}
.aqi b{color:#e79a6b;font-size:12px}
.wx-advice{font-size:12.5px;line-height:1.75;color:#cfdad3;margin:14px 0 12px;padding-left:12px;border-left:1px solid rgba(232,176,75,.55)}
.wx-src{font-size:9.5px;color:#7e948a;letter-spacing:.02em;border-top:1px solid rgba(243,236,221,.1);padding-top:10px}

/* ---------- stats ---------- */
.stat-strip{display:grid;grid-template-columns:repeat(7,1fr);margin-top:50px;border-top:1px solid var(--ink);border-bottom:1px solid var(--line)}
.stat-strip a{text-decoration:none;padding:16px 8px 14px 0;border-right:1px solid var(--line-soft);transition:background .18s}
.stat-strip a:last-child{border-right:0}
.stat-strip a:hover{background:rgba(255,253,248,.7)}
.stat-strip b{display:block;font-family:var(--serif);font-size:27px;line-height:1.1;font-variant-numeric:tabular-nums}
.stat-strip span{display:block;font-size:10.5px;letter-spacing:.12em;color:var(--muted);margin-top:3px}

/* ---------- toc ---------- */
.toc{position:sticky;top:0;z-index:30;background:#f6f2e9;border-bottom:1px solid var(--line)}
.toc .wrap{display:flex;align-items:center;gap:26px;height:48px;overflow-x:auto;scrollbar-width:none}
.toc a{flex:0 0 auto}
.toc .wrap::-webkit-scrollbar{display:none}
.toc a{text-decoration:none;font-size:11.5px;letter-spacing:.12em;color:var(--ink-2);white-space:nowrap;padding:4px 0;border-bottom:1px solid transparent}
.toc a:hover{color:var(--red);border-bottom-color:var(--red)}
.toc .toc-top{margin-left:auto;color:var(--muted)}

/* ---------- sections ---------- */
.section{padding:78px 0 0;scroll-margin-top:60px}
.section:last-of-type{padding-bottom:36px}
.sec-head{display:grid;grid-template-columns:92px minmax(0,1fr);gap:20px;align-items:start;margin-bottom:30px;padding-bottom:22px;border-bottom:1px solid var(--ink)}
.sec-num{font-family:var(--serif);font-size:60px;line-height:.85;color:transparent;-webkit-text-stroke:1px #c9bfae;font-variant-numeric:tabular-nums}
.sec-head h2{font-family:var(--serif);font-size:34px;line-height:1.2;margin:0 0 6px;letter-spacing:-.02em}
.sec-head p{margin:0;font-size:13px;color:var(--muted);line-height:1.7;max-width:620px}

/* ---------- chips ---------- */
.chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:20px}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:transparent;color:var(--ink-2);padding:6px 12px;border-radius:999px;font-size:12px;cursor:pointer;transition:.16s}
.chip:hover{border-color:var(--ink);color:var(--ink)}
.chip.active{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.chip-n{font-size:10px;opacity:.55;font-variant-numeric:tabular-nums}

/* ---------- news ---------- */
.news-tabs{margin-bottom:20px}
#news .sec-sub{max-width:780px}
.news-cats{margin-top:4px}
.news-scroll{position:relative}
@media (max-width:620px){.news-scroll{box-shadow:inset 0 0 0 1px var(--line);border-radius:2px}}
.news-cat{margin-bottom:34px}
.news-cat-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:0 2px 9px;border-bottom:1px solid var(--ink)}
.news-cat-head h3{font-family:var(--serif);font-size:21px;line-height:1.2;margin:0;letter-spacing:-.01em}
.news-cat-head span{font-size:10.5px;color:var(--muted);white-space:nowrap}
.news-cat-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0;background:transparent;border-top:1px solid var(--line);border-left:1px solid var(--line)}
.news-cat-grid.cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.news-cat-grid.cols-1{grid-template-columns:1fr}
.news-note{margin:4px 0 0;font-size:11.5px;color:var(--muted);line-height:1.8}
.news-card{background:var(--paper-2);border-right:1px solid var(--line);border-bottom:1px solid var(--line);padding:22px 22px 16px;display:flex;flex-direction:column;min-height:250px;position:relative;transition:background .18s,opacity .18s}
.news-card:hover{background:#fff}
.news-card.is-filtered{display:none}
.news-filler{background:var(--paper);border-right:1px solid var(--line);border-bottom:1px solid var(--line);padding:26px 24px;display:flex;flex-direction:column;justify-content:center;gap:10px;order:100}
.news-filler .filler-mark{font-family:var(--serif);font-size:66px;line-height:1;color:#cfc5b3}
.news-filler p{font-size:12.5px;line-height:1.85;color:var(--muted);margin:0;max-width:180px}
.card-top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:13px}
.cat{font-size:10.5px;letter-spacing:.12em;font-weight:600}
.cat[data-cat="财经"]{color:var(--red)}
.cat[data-cat="科技"]{color:var(--green)}
.cat[data-cat="体育"]{color:#a06418}
.cat[data-cat="文化"]{color:#6b4f7a}
.cat[data-cat="汽车"]{color:#3f5b73}
.cat[data-cat="美食"]{color:#8a5a2b}
.cat[data-cat="知识"]{color:#4e5a3a}
.cat[data-cat="社会"]{color:#4d5d6e}
.src{font-size:10px;color:var(--muted);letter-spacing:.02em}
.card-title{font-size:18px;line-height:1.48;font-weight:600;margin:0 0 9px;letter-spacing:-.012em}
.card-desc{font-size:13.5px;line-height:1.78;color:var(--text);margin:0 0 18px}
.card-bottom{margin-top:auto;padding-top:14px;border-top:1px solid var(--line-soft);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.card-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.src-link{font-size:11.5px;color:var(--ink-2);text-decoration:none;border-bottom:1px solid var(--line);padding-bottom:1px}
.src-link:hover{color:var(--red);border-bottom-color:var(--red)}
.state-pill{font-size:10px;color:var(--amber);letter-spacing:.02em}
.state-pill:empty{display:none}
.item.is-liked .state-pill{color:var(--green)}
.item.is-disliked .state-pill{color:var(--red)}

/* ---------- vote ---------- */
.vote{display:inline-flex;gap:5px;flex:0 0 auto}
.vote-btn{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--line);background:transparent;color:var(--muted);padding:4px 7px;border-radius:2px;font-size:10.5px;cursor:pointer;transition:.16s;line-height:1}
.vote-btn svg{width:13px;height:13px;fill:currentColor}
.vote-btn.dislike svg{transform:rotate(180deg)}
.vote-btn:hover{border-color:var(--ink);color:var(--ink);background:rgba(25,23,20,.04)}
.vote-btn.active[data-vote="like"]{background:var(--green);border-color:var(--green);color:#fff}
.vote-btn.active[data-vote="dislike"]{background:var(--red);border-color:var(--red);color:#fff}
.vote-btn.pop{animation:pop .28s ease}
@keyframes pop{0%{transform:scale(1)}35%{transform:scale(1.16)}100%{transform:scale(1)}}
.item.is-liked{box-shadow:inset 3px 0 0 var(--green)}
.news-card.is-liked,.repo-row.is-liked{background:#f4f8f4}
.item.is-disliked{opacity:.58}
.item.is-disliked:hover{opacity:.85}

/* ---------- github ---------- */
.repo-list,.tip-list,.history-list{display:flex;flex-direction:column;border-top:1px solid var(--line)}
.repo-row{display:grid;grid-template-columns:58px minmax(0,1fr) auto;gap:18px;align-items:start;padding:22px 6px;border-bottom:1px solid var(--line);background:transparent;transition:background .18s}
.repo-row:hover{background:rgba(255,253,248,.66)}
.repo-rank{font-family:var(--serif);font-size:26px;color:#c9bfae;line-height:1;padding-top:2px;font-variant-numeric:tabular-nums}
.repo-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.repo-name,.skill-name{font-family:var(--mono);font-size:16.5px;font-weight:600;text-decoration:none;letter-spacing:-.01em;border-bottom:1px solid transparent}
.repo-name:hover,.skill-name:hover{color:var(--red);border-bottom-color:var(--red)}
.repo-star{font-size:11.5px;color:var(--amber);font-variant-numeric:tabular-nums}
.repo-desc{margin:6px 0 8px;font-size:13.5px;line-height:1.72;color:var(--text)}
.repo-meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:10.5px;color:var(--muted)}
.lang{display:inline-flex;align-items:center;gap:5px}
.lang i{width:7px;height:7px;border-radius:50%;background:var(--green);display:inline-block}
.tag{letter-spacing:.04em}
.repo-vote{padding-top:4px}
.detail-link{font-size:10.5px;color:var(--red);text-decoration:none;border-bottom:1px solid rgba(178,58,43,.35);padding-bottom:1px;white-space:nowrap}
.detail-link:hover{border-bottom-color:var(--red)}

/* ---------- tips ---------- */
.tip-row{display:grid;grid-template-columns:58px minmax(0,1fr) auto;gap:18px;align-items:start;padding:26px 6px;border-bottom:1px solid var(--line)}
.tip-num{font-family:var(--serif);font-size:26px;color:var(--red);line-height:1;padding-top:2px;font-variant-numeric:tabular-nums}
.tip-body h3{font-size:18px;line-height:1.5;margin:0 0 7px;font-weight:600}
.tip-body p{margin:0;font-size:13.5px;line-height:1.8;color:var(--text);max-width:760px}
.try{display:flex;align-items:flex-start;gap:10px;margin:12px 0 6px;padding:9px 12px;background:#f1ece0;border-left:2px solid var(--red);max-width:760px}
.try span{flex:0 0 auto;font-size:9.5px;letter-spacing:.1em;color:var(--red);padding-top:2px}
.try code{font-family:var(--mono);font-size:11.5px;line-height:1.6;color:var(--ink-2);word-break:break-word}
.tip-meta{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;margin-top:9px}
.tip-vote{padding-top:2px}

/* ---------- skills ---------- */
.skill-list{display:flex;flex-direction:column;border-top:1px solid var(--line)}
.skill-row{display:grid;grid-template-columns:58px minmax(0,1fr) auto;gap:18px;align-items:start;padding:24px 6px;border-bottom:1px solid var(--line)}
.skill-rank{font-family:var(--serif);font-size:26px;color:var(--green);line-height:1;padding-top:2px;font-variant-numeric:tabular-nums}
.skill-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px}
.skill-head h3{font-family:var(--mono);font-size:16px;line-height:1.5;margin:0;font-weight:600;letter-spacing:-.01em}
.skill-source{font-size:9px;letter-spacing:.1em;color:var(--red);border:1px solid rgba(178,58,43,.3);border-radius:999px;padding:1px 6px}
.skill-body p{margin:0;font-size:13.5px;line-height:1.8;color:var(--text);max-width:780px}
.skill-meta{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;margin-top:9px;font-size:10.5px;color:var(--muted)}
.skill-vote{padding-top:2px}

/* ---------- dsh more ---------- */
.dsh-more{margin:6px 0 0 62px;padding:20px 0 2px;border-top:1px solid var(--line)}
.dsh-more-head{display:flex;align-items:baseline;gap:12px;margin-bottom:10px}
.dsh-more-head span{font-family:var(--serif);font-size:19px;letter-spacing:.01em}
.dsh-more-head small{font-size:10.5px;color:var(--muted);letter-spacing:.02em}
.dsh-more-links{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 26px}
.dsh-more-links a{display:flex;align-items:baseline;gap:9px;padding:7px 0;border-bottom:1px dotted var(--line);font-size:12px;line-height:1.5;color:var(--ink-2);text-decoration:none}
.dsh-more-links a:hover{color:var(--red)}
.dsh-more-links b{flex:0 0 84px;font-size:9.5px;font-weight:500;letter-spacing:.08em;color:var(--red);text-transform:uppercase;white-space:nowrap}
.dsh-more-links i{font-style:normal;color:var(--muted);font-size:10px}

/* ---------- history ---------- */
.history-row{display:grid;grid-template-columns:132px minmax(0,1fr) auto;gap:20px;align-items:start;padding:24px 6px;border-bottom:1px solid var(--line)}
.history-year{display:flex;align-items:center;gap:10px;padding-top:3px}
.history-year span{font-family:var(--serif);font-size:38px;line-height:1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.history-year i{width:22px;height:1px;background:var(--red);display:inline-block}
.history-body h3{font-size:17.5px;line-height:1.5;margin:0 0 5px;font-weight:600}
.history-body p{margin:0;font-size:13.5px;line-height:1.78;color:var(--text);max-width:780px}
.history-meta{display:flex;align-items:center;gap:10px;margin-top:7px;font-size:10.5px;color:var(--muted)}
.history-vote{padding-top:2px}

/* ---------- travel ---------- */
.travel-section{padding-top:78px}
.travel-card{border:1px solid var(--line);background:linear-gradient(180deg,#fbf7ee,#f3eddf);padding:0;overflow:hidden}
.travel-hero{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:0}
.travel-copy{padding:38px 34px 32px}
.travel-copy .kicker{margin-bottom:10px}
.travel-copy h2{font-family:var(--serif);font-size:38px;line-height:1.25;letter-spacing:-.025em;margin:0 0 8px;text-wrap:balance}
.travel-sub{font-size:12.5px;color:var(--muted);letter-spacing:.03em;margin:0 0 18px}
.travel-intro{font-size:14.5px;line-height:1.9;color:var(--text);margin:0 0 20px;max-width:520px}
.travel-meta{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px;padding:14px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin-bottom:16px}
.travel-meta span{font-size:10px;color:var(--muted);letter-spacing:.06em}
.travel-meta b{display:block;font-size:13px;color:var(--ink);font-weight:600;letter-spacing:0;margin-bottom:2px}
.travel-copy .vote{margin-top:12px}
.travel-photos{display:grid;grid-template-columns:1fr 1fr;gap:1px;background:var(--line);min-height:100%}
.ph{position:relative;margin:0;overflow:hidden;background:#d9d0be;min-height:420px}
.ph img{width:100%;height:100%;object-fit:cover;transition:transform .6s ease}
.ph:hover img{transform:scale(1.025)}
.ph figcaption{position:absolute;left:0;right:0;bottom:0;padding:26px 12px 10px;font-size:9.5px;color:#f6f2e9;background:linear-gradient(transparent,rgba(25,23,20,.72));letter-spacing:.02em}
.route{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(5,1fr);border-top:1px solid var(--line)}
.route li{padding:20px 18px 22px;border-right:1px solid var(--line);position:relative}
.route li:last-child{border-right:0}
.route-time{font-family:var(--mono);font-size:10.5px;color:var(--red);letter-spacing:.04em}
.route li h3{font-size:13.5px;line-height:1.5;margin:7px 0 6px;font-weight:600}
.route li p{font-size:11.5px;line-height:1.7;color:var(--text);margin:0}
.travel-foot{padding:20px 24px 24px;border-top:1px solid var(--line);display:grid;grid-template-columns:minmax(0,1fr) auto;gap:24px;align-items:end}
.travel-tips{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:6px 20px}
.travel-tips li{font-size:11.5px;line-height:1.65;color:var(--text);padding-left:12px;position:relative}
.travel-tips li::before{content:"";position:absolute;left:0;top:.68em;width:4px;height:4px;background:var(--amber);border-radius:50%}
.travel-src{font-size:9.5px;color:var(--muted);margin:0;max-width:230px;line-height:1.6;text-align:right}

/* ---------- oil ---------- */
.oil-section{padding-top:78px}
.oil-card{background:#1b1a17;color:#f3ecdd;padding:34px 36px 26px;border-radius:2px;position:relative;overflow:hidden}
.oil-card::before{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(700px 300px at 90% -10%,rgba(224,169,74,.1),transparent 70%)}
.oil-head{display:flex;align-items:flex-start;gap:24px;position:relative}
.oil-head>div:first-child{flex:1 1 auto}
.oil-kicker{font-size:10px;letter-spacing:.18em;color:#a49b8b;margin:0 0 8px;text-transform:uppercase}
.oil-head h2{font-family:var(--serif);font-size:34px;line-height:1.25;letter-spacing:-.02em;margin:0;text-wrap:balance}
.oil-stamp{flex:0 0 auto;border:1.5px solid #d4675a;color:#e69a8b;font-family:var(--serif);font-size:13px;letter-spacing:.12em;padding:8px 10px;transform:rotate(-3deg);border-radius:2px;margin-top:4px;white-space:nowrap}
.oil-vote{padding-top:2px}
.oil-card .vote-btn{border-color:#3d382f;color:#a49b8b}
.oil-card .vote-btn:hover{border-color:#f3ecdd;color:#f3ecdd;background:rgba(243,236,221,.06)}
.oil-card .vote-btn.active[data-vote="like"]{background:#3f6f5f;border-color:#3f6f5f;color:#fff}
.oil-card .vote-btn.active[data-vote="dislike"]{background:#a3453a;border-color:#a3453a;color:#fff}
.oil-prices{display:grid;grid-template-columns:repeat(3,1fr);margin:28px 0 26px;border-top:1px solid #3a352d;border-bottom:1px solid #3a352d;position:relative}
.price-col{padding:20px 24px 20px 0;border-right:1px solid #3a352d}
.price-col:last-child{border-right:0}
.price-col:nth-child(2),.price-col:nth-child(3){padding-left:24px}
.grade{font-size:11px;letter-spacing:.12em;color:#a49b8b}
.price-now{display:flex;align-items:baseline;gap:6px;margin:8px 0 4px}
.price-now span{font-family:var(--serif);font-size:54px;line-height:1;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.price-now small{font-size:11px;color:#a49b8b}
.price-old{font-size:11px;color:#7e7566;text-decoration:line-through;text-decoration-color:#6a6254}
.price-prev{margin-top:6px;font-size:11px;color:#8e8575;font-variant-numeric:tabular-nums}
.price-prev s{color:#6f6658;text-decoration-color:#6a6254}
.price-delta{display:inline-block;margin-top:8px;font-size:11px;color:#8fbfa8;border:1px solid rgba(143,191,168,.35);padding:2px 7px;border-radius:999px;font-variant-numeric:tabular-nums}
.price-delta.up{color:#e69a8b;border-color:rgba(230,154,139,.4)}
.price-delta.flat{color:#a49b8b;border-color:rgba(164,155,139,.35)}
.price-predict{display:flex;align-items:baseline;gap:5px;margin-top:10px;font-size:10px;color:#a49b8b;letter-spacing:.02em}
.price-predict b{font-family:var(--serif);font-size:20px;font-weight:400;color:#e0a94a;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.price-predict em{font-style:normal;color:#e0a94a;font-size:11px}
.price-predict.down b,.price-predict.down em{color:#8fbfa8}
.price-predict.flat b,.price-predict.flat em{color:#d2c8b6}
.oil-intl{margin:0 0 24px;padding:18px 20px;background:rgba(255,250,240,.035);border:1px solid #3a352d;border-radius:2px;position:relative}
.oil-intl-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:10.5px;letter-spacing:.08em;color:#a49b8b;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid #332f27}
.oil-intl-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.intl-box{padding-right:16px;border-right:1px solid #332f27}
.intl-box:last-child{border-right:0;padding-right:0}
.intl-label{font-size:10.5px;color:#a49b8b;letter-spacing:.06em;margin-bottom:6px}
.intl-val{display:flex;align-items:baseline;gap:5px;flex-wrap:wrap}
.intl-val b{font-family:var(--serif);font-size:26px;font-weight:400;line-height:1.1;color:#f3ecdd;font-variant-numeric:tabular-nums}
.intl-val small{font-size:10.5px;color:#8e8575}
.intl-chg{font-size:11px;font-variant-numeric:tabular-nums;padding:1px 6px;border-radius:999px;margin-left:2px}
.intl-chg.up{color:#e69a8b;background:rgba(212,103,90,.14)}
.intl-chg.down{color:#8fbfa8;background:rgba(143,191,168,.14)}
.intl-chg.flat{color:#e0a94a;background:rgba(224,169,74,.14)}
.intl-sub{margin-top:6px;font-size:11px;color:#9b9180;line-height:1.5;font-variant-numeric:tabular-nums}
.intl-sub em{font-style:normal}
.intl-sub em.up{color:#e69a8b}
.intl-sub em.down{color:#8fbfa8}
.intl-sub em.flat{color:#d2c8b6}
.oil-cycle-strip{margin-top:16px;padding-top:12px;border-top:1px dashed #3a352d}
.cycle-strip-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:10px;color:#8e8575;margin-bottom:10px}
.cycle-days{display:grid;grid-template-columns:repeat(auto-fit,minmax(108px,1fr));gap:8px}
.cycle-day{background:rgba(0,0,0,.22);border:1px solid #302c25;border-radius:2px;padding:7px 8px;font-variant-numeric:tabular-nums}
.cd-date{font-size:10px;color:#a49b8b;margin-bottom:4px;letter-spacing:.04em}
.cd-row{display:flex;align-items:baseline;justify-content:space-between;gap:4px;font-size:10.5px;line-height:1.55}
.cd-row span{color:#7e7566;font-size:9.5px}
.cd-row b{color:#e6decb;font-weight:500}
.cd-row em{font-style:normal;font-size:10px}
.cd-row em.up{color:#e69a8b}
.cd-row em.down{color:#8fbfa8}
.cd-row em.flat{color:#8e8575}
.oil-body .forecast-advice{margin-top:8px;padding:7px 10px;background:rgba(224,169,74,.1);border-left:2px solid #e0a94a;color:#f3ecdd;font-size:12px;line-height:1.65}
.oil-body .forecast-acc{margin-top:7px;font-size:10.5px;line-height:1.6;color:#a49b8b}
.oil-body .forecast-note{margin-top:6px;font-size:10.5px;color:#7e7566}
.oil-body .forecast-method{margin-top:7px;font-size:9.5px;line-height:1.65;color:#6f6658;border-left:2px solid #5b5347;padding-left:8px}
.oil-body{display:grid;grid-template-columns:1fr;gap:18px;position:relative}
.oil-body h3{font-size:11px;letter-spacing:.14em;color:#e0a94a;margin:0 0 6px;font-weight:500}
.oil-body p{font-size:12.5px;line-height:1.8;color:#c9c0b0;margin:0}
.oil-foot{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:22px;padding-top:14px;border-top:1px solid #3a352d;font-size:9.5px;color:#7e7566;position:relative}
.oil-card .state-pill{color:#e0a94a}

/* ---------- footer ---------- */
.footer{margin-top:64px;border-top:1px solid var(--ink);padding:44px 0 60px}
.footer-grid{display:grid;grid-template-columns:1.5fr .7fr;gap:44px;align-items:start}
.footer h3{font-size:10px;letter-spacing:.18em;color:var(--muted);margin:0 0 12px;font-weight:500;text-transform:uppercase}
.footer p,.footer li{font-size:11.5px;line-height:1.8;color:var(--text);margin:0}
.footer ul{list-style:none;padding:0;margin:0}
.footer li{margin-bottom:4px}
.footer a{text-decoration:none;border-bottom:1px solid var(--line)}
.footer a:hover{color:var(--red);border-bottom-color:var(--red)}
.footer .fine{font-size:10px;color:var(--muted);line-height:1.8;margin-top:14px}
.footer .next-time{margin-top:2px}
.footer .next-time b{font-family:var(--serif);font-size:30px;line-height:1;letter-spacing:-.02em;font-weight:400}
.footer-bottom{display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-top:38px;padding-top:16px;border-top:1px solid var(--line);font-size:10px;color:var(--muted);letter-spacing:.04em}
.footer-archive{color:var(--red);text-decoration:none;border-bottom:1px solid rgba(178,58,43,.35)}

/* ---------- dock ---------- */
.dock{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:14px;padding:9px 14px;background:#fffdf8;border:1px solid var(--line);box-shadow:0 20px 50px -22px rgba(25,23,20,.45);border-radius:3px;font-size:11.5px;white-space:nowrap}
.dock-stat{display:inline-flex;align-items:baseline;gap:4px;color:var(--muted)}
.dock-stat b{font-family:var(--serif);font-size:17px;color:var(--ink);font-variant-numeric:tabular-nums;line-height:1}
.dock-sep{width:1px;height:18px;background:var(--line)}
.dock button{border:0;background:transparent;color:var(--ink-2);font-size:11.5px;cursor:pointer;padding:4px 2px;border-bottom:1px solid transparent}
.dock button:hover{color:var(--red);border-bottom-color:var(--red)}
.dock button:disabled{color:#c3bbac;cursor:default;border-bottom-color:transparent}
.dock .dock-main{font-weight:600;border:1px solid var(--ink);padding:5px 10px;border-radius:2px}
.dock .dock-main:hover{background:var(--ink);color:var(--paper)}
body.modal-open{overflow:hidden}

/* ---------- modal ---------- */
.modal{position:fixed;inset:0;z-index:100;background:rgba(25,23,20,.55);display:grid;place-items:center;padding:20px}
.modal-panel{width:min(620px,100%);max-height:86vh;overflow:auto;background:var(--paper-2);border:1px solid var(--line);box-shadow:0 40px 100px -40px rgba(0,0,0,.6);padding:26px 28px 24px;position:relative}
.modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding-bottom:16px;border-bottom:1px solid var(--ink)}
.modal-head h2{font-family:var(--serif);font-size:26px;margin:0 0 4px;letter-spacing:-.02em}
.modal-head p{margin:0;font-size:11.5px;color:var(--muted)}
.modal-close{border:1px solid var(--line);background:transparent;width:30px;height:30px;border-radius:50%;cursor:pointer;color:var(--ink-2);font-size:16px;line-height:1;flex:0 0 auto}
.modal-close:hover{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.modal-note{font-size:11.5px;line-height:1.8;color:var(--text);margin:16px 0;padding:10px 12px;background:#f1ece0;border-left:2px solid var(--amber)}
.stat-table{border-top:1px solid var(--line);margin-bottom:16px}
.stat-row{display:grid;grid-template-columns:1.2fr .8fr 1fr 1fr;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line-soft);font-size:11.5px;color:var(--text)}
.stat-row .stat-num{color:var(--muted);font-variant-numeric:tabular-nums}
.stat-like{color:var(--green);font-variant-numeric:tabular-nums}
.stat-dislike{color:var(--red);font-variant-numeric:tabular-nums}
.modal-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.mbtn{border:1px solid var(--line);background:transparent;color:var(--ink-2);padding:7px 11px;border-radius:2px;font-size:11.5px;cursor:pointer}
.mbtn:hover{border-color:var(--ink);color:var(--ink)}
.mbtn.primary{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.mbtn.primary:hover{background:var(--red);border-color:var(--red)}
.mbtn.danger{color:var(--red);border-color:#e3c4bd}
.mbtn.danger:hover{background:var(--red);color:#fff}
.modal-foot{font-size:10px;color:var(--muted);margin-top:16px;line-height:1.7}

/* ---------- push settings ---------- */
.hero-next-btn{border:0;background:transparent;padding:0;font:inherit;color:inherit;cursor:pointer;border-bottom:1px dashed var(--line);transition:color .15s,border-color .15s}
.hero-next-btn:hover{color:var(--red);border-bottom-color:var(--red)}
.push-modes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:16px 0 18px}
.push-mode{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:12px 12px 11px;border:1px solid var(--line);background:var(--paper);border-radius:2px;cursor:pointer;text-align:left;transition:border-color .15s,background .15s}
.push-mode:hover{border-color:var(--ink)}
.push-mode.active{border-color:var(--ink);background:var(--ink);color:var(--paper)}
.push-mode b{font-size:13px;font-weight:600;line-height:1.3}
.push-mode span{font-size:10.5px;color:var(--muted);line-height:1.45}
.push-mode.active span{color:rgba(246,242,233,.76)}
.push-group{margin-bottom:16px}
.push-label{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:11.5px;font-weight:600;color:var(--ink-2);margin-bottom:8px}
.push-label small{font-weight:400;font-size:10.5px;color:var(--muted)}
.push-days{display:flex;flex-wrap:wrap;gap:6px}
.push-day{min-width:44px;height:32px;padding:0 10px;border:1px solid var(--line);background:var(--paper-2);color:var(--ink-2);border-radius:2px;font-size:11.5px;cursor:pointer;transition:all .15s}
.push-day:hover{border-color:var(--ink)}
.push-day.active{background:var(--red);border-color:var(--red);color:#fff}
.push-check{display:inline-flex;align-items:center;gap:7px;margin-top:10px;font-size:11.5px;color:var(--ink-2);cursor:pointer;user-select:none}
.push-check input{accent-color:var(--red);width:14px;height:14px;cursor:pointer}
.push-preview{padding:12px 14px;background:#f1ece0;border-left:2px solid var(--green);margin:14px 0 16px;font-size:11.5px;line-height:1.75;color:var(--ink-2)}
.push-preview-row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.push-preview-row+.push-preview-row{margin-top:4px;padding-top:4px;border-top:1px dashed rgba(25,23,20,.12)}
.push-preview code{font-family:var(--mono);font-size:10.5px;color:var(--muted);word-break:break-all}

/* ---------- toast ---------- */
.toast{position:fixed;left:50%;bottom:86px;transform:translateX(-50%) translateY(8px);z-index:90;background:var(--ink);color:var(--paper);padding:9px 15px;border-radius:3px;font-size:12px;opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;max-width:calc(100vw - 32px);text-align:center}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}

/* ---------- mobile back-to-top ---------- */
.back-top{display:none;position:fixed;right:16px;bottom:calc(20px + env(safe-area-inset-bottom,0px));z-index:80;width:44px;height:44px;padding:0;border-radius:50%;border:1px solid var(--line);background:rgba(255,253,248,.94);color:var(--ink);box-shadow:0 8px 22px -8px rgba(25,23,20,.32);align-items:center;justify-content:center;cursor:pointer;opacity:0;pointer-events:none;transform:translateY(10px);transition:opacity .2s,transform .2s,background .15s,color .15s,border-color .15s;-webkit-tap-highlight-color:transparent}
.back-top svg{width:20px;height:20px;display:block}
.back-top.show{opacity:1;pointer-events:auto;transform:translateY(0)}
.back-top:active,.back-top:hover{background:var(--ink);border-color:var(--ink);color:var(--paper)}

@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
.hero-main>.kicker,.hero-main h1,.hero-main .lede,.hero-main .hero-actions,.hero-main .hero-meta{animation:rise .7s both}
.hero-main h1{animation-delay:.05s}.hero-main .lede{animation-delay:.12s}.hero-main .hero-actions{animation-delay:.18s}.hero-main .hero-meta{animation-delay:.24s}
.weather-card{animation:rise .8s .1s both}

@media (max-width:1040px){
  .hero{grid-template-columns:1fr;gap:34px}
  .weather-card{max-width:520px}
  .stamp{right:8px}
  .news-cat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .news-cat-grid.cols-1{grid-template-columns:1fr}
  .footer-grid{grid-template-columns:1fr 1fr}
  .travel-hero{grid-template-columns:1fr}
  .ph{min-height:300px}
  .route{grid-template-columns:repeat(5,1fr)}
}
@media (max-width:820px){
  .wrap{padding-left:20px;padding-right:20px}
  .stat-strip{grid-template-columns:repeat(4,1fr)}
  .stat-strip a:nth-child(4n){border-right:0}
  .stat-strip a:nth-child(-n+4){border-bottom:1px solid var(--line-soft)}
  .sec-head{grid-template-columns:64px minmax(0,1fr);gap:14px}
  .sec-num{font-size:46px}
  .sec-head h2{font-size:28px}
  .repo-row,.tip-row,.skill-row,.history-row{grid-template-columns:42px minmax(0,1fr);gap:14px}
  .repo-vote,.tip-vote,.skill-vote,.history-vote{grid-column:2;padding-top:0}
  .dsh-more{margin-left:0;padding-top:18px}
  .dsh-more-links{grid-template-columns:1fr}
  .dsh-more-head span{font-size:18px}
  .history-row{grid-template-columns:1fr;gap:10px;padding-top:20px}
  .history-year,.history-body,.history-vote{grid-column:1}
  .history-year{grid-column:1/-1}
  .history-vote{padding-top:0}
  .history-year span{font-size:30px}
  .route{grid-template-columns:1fr 1fr;border-top:1px solid var(--line)}
  .route li{border-bottom:1px solid var(--line)}
  .route li:nth-child(2n){border-right:0}
  .route li:last-child{border-bottom:0}
  .travel-foot{grid-template-columns:1fr}
  .travel-src{text-align:left;max-width:none}
  .oil-body{grid-template-columns:1fr;gap:16px}
  .oil-intl-grid{grid-template-columns:1fr;gap:12px}
  .intl-box{border-right:0;border-bottom:1px solid #332f27;padding-right:0;padding-bottom:12px}
  .intl-box:last-child{border-bottom:0;padding-bottom:0}
  .oil-head{flex-wrap:wrap}
  .oil-head h2{font-size:26px}
  .oil-stamp{order:3}
  .oil-vote{order:4;margin-left:auto}
  .price-now span{font-size:44px}
  .dock{gap:10px;padding:8px 10px;font-size:10.5px}
  .dock-stat b{font-size:15px}
}
@media (max-width:620px){
  body{font-size:14px;padding-bottom:108px}
  .topline{align-items:flex-start;flex-direction:column;gap:6px}
  .hero{padding-top:38px}
  .toc .wrap{gap:0;justify-content:space-between}
  .toc a{font-size:11px;letter-spacing:.06em;padding:2px 0}
  .toc .toc-top{display:none}
  h1{font-size:clamp(32px,9.6vw,48px);margin-bottom:18px}
  .lede{font-size:15px}
  .stamp{display:none}
  .sec-head{grid-template-columns:minmax(0,1fr)}
  .sec-num{display:none}
  .sec-head h2{font-size:24px}
  .news-cat-grid,.news-cat-grid.cols-2,.news-cat-grid.cols-3{grid-template-columns:1fr}
  .news-tabs{margin-bottom:12px}
  .news-scroll{height:min(54vh,520px);overflow-y:auto;overscroll-behavior:contain;border-top:1px solid var(--line-soft);border-bottom:1px solid var(--line-soft);padding:0 4px 10px 0;scrollbar-width:thin;-webkit-overflow-scrolling:touch;background:rgba(255,253,248,.45)}
  .news-scroll::-webkit-scrollbar{width:4px}
  .news-scroll::-webkit-scrollbar-thumb{background:#cfc5b4;border-radius:4px}
  .news-cat{margin-bottom:18px}
  .news-tab{padding:5px 8px;font-size:10.5px;gap:4px}
  .news-card{min-height:0;padding:20px 18px 14px}
  .card-title{font-size:17px}
  .travel-copy{padding:28px 20px 24px}
  .travel-copy h2{font-size:30px}
  .travel-photos{grid-template-columns:1fr}
  .ph{min-height:280px}
  .ph-2{display:none}
  .route{grid-template-columns:1fr}
  .route li{border-right:0}
  .travel-tips{grid-template-columns:1fr}
  .oil-card{padding:26px 20px 20px}
  .oil-head h2{font-size:26px}
  .oil-prices{grid-template-columns:1fr;margin:20px 0}
  .oil-intl{padding:14px 14px}
  .cycle-days{grid-template-columns:repeat(2,1fr)}
  .price-col{border-right:0;border-bottom:1px solid #3a352d;padding:14px 0}
  .price-col:last-child{border-bottom:0}
  .price-col:nth-child(2),.price-col:nth-child(3){padding-left:0}
  .price-now span{font-size:46px}
  .price-predict b{font-size:19px}
  .oil-foot{font-size:9px}
  .footer-grid{grid-template-columns:1fr;gap:26px}
  .dock{left:10px;right:10px;bottom:10px;transform:none;justify-content:space-between;gap:6px;overflow-x:auto}
  .dock-sep{display:none}
  .dock .dock-main{padding:5px 8px}
  .toast{bottom:72px}
  .back-top{display:inline-flex}
  .modal-panel{padding:18px 16px}
  .push-modes{grid-template-columns:1fr;gap:6px;margin:12px 0 14px}
  .push-mode{padding:9px 11px;flex-direction:row;align-items:baseline;justify-content:space-between;gap:8px}
  .stat-row{grid-template-columns:1.1fr .7fr .9fr .9fr;font-size:10.5px}
}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important}
  html{scroll-behavior:auto}
}
@media print{
  body{background:#fff;padding:0}
  .toc,.dock,.vote,.toast,.back-top,.modal,.grain,.hero-actions,.travel-photos figcaption{display:none!important}
  .item.is-disliked{opacity:1}
  .section{padding-top:28px;break-inside:avoid}
  .news-grid{grid-template-columns:1fr 1fr}
  .news-filler{display:none}
}
`;

const client = String.raw`
(function () {
  'use strict';
  var DATA = window.__BRIEF__ || { date: '', issue: 1, issueKey: '', feedback: { votes: {} }, nextUpdates: [] };
  var CURRENT = DATA.issueKey || (DATA.date + '#' + (DATA.issue || 1));
  var KEY = 'dsh-daily-brief-feedback-v2';
  var store = loadStore();
  var toastTimer = null;
  var resetArmed = false;
  var resetTimer = null;

  var items = Array.prototype.slice.call(document.querySelectorAll('.item')).map(function (el) {
    return {
      el: el,
      id: el.getAttribute('data-id'),
      section: el.getAttribute('data-section'),
      tags: (el.getAttribute('data-tags') || '').split('|').filter(Boolean)
    };
  });
  var byId = {};
  items.forEach(function (it) { byId[it.id] = it; });

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function setText(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value;
  }
  function emptyStore() {
    return { version: 2, issueKey: CURRENT, votes: {}, history: {} };
  }
  function loadStore() {
    var s = emptyStore();
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.votes) {
          var oldIssue = parsed.issueKey || parsed.issue || 'legacy';
          if (oldIssue === CURRENT) {
            s.votes = parsed.votes;
          } else if (Object.keys(parsed.votes).length) {
            s.history[oldIssue] = parsed.votes;
          }
          if (parsed.history) {
            Object.keys(parsed.history).forEach(function (k) {
              if (!s.history[k]) s.history[k] = parsed.history[k];
            });
          }
        }
      }
    } catch (e) {}
    var seed = (DATA.feedback && DATA.feedback.votes) || {};
    var seedIssue = DATA.feedback && DATA.feedback.issueKey;
    if (seedIssue === CURRENT) {
      Object.keys(seed).forEach(function (id) {
        if (!s.votes[id]) s.votes[id] = seed[id];
      });
    }
    return s;
  }
  function saveStore() {
    store.version = 2;
    store.issueKey = CURRENT;
    try {
      localStorage.setItem(KEY, JSON.stringify(store));
    } catch (e) {
      toast('浏览器不让写本地存储，这次反馈只在当前页有效');
    }
  }
  function voteOf(id) { return store.votes[id] || null; }
  function syncPill(it, rec) {
    var pill = it.el.querySelector('[data-state]');
    if (!pill) return;
    var label = '';
    if (rec && rec.vote === 'like') label = '已喜欢';
    else if (rec && rec.vote === 'dislike') label = '已记录 · 下次少推';
    pill.textContent = label;
  }
  function apply() {
    items.forEach(function (it) {
      var rec = voteOf(it.id);
      var el = it.el;
      el.classList.remove('is-liked', 'is-disliked', 'is-hidden-feedback');
      var buttons = el.querySelectorAll('.vote-btn');
      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        var on = !!(rec && rec.vote === b.getAttribute('data-vote'));
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      if (rec && rec.vote === 'like') el.classList.add('is-liked');
      if (rec && rec.vote === 'dislike') el.classList.add('is-disliked');
      el.hidden = false;
      syncPill(it, rec);
    });
    updateCounts();
    updateDock();
    renderStats();
  }
  function updateCounts() {
    var counts = {};
    items.forEach(function (it) {
      counts[it.section] = counts[it.section] || { total: 0 };
      counts[it.section].total++;
    });
    Object.keys(counts).forEach(function (sec) {
      var totalEl = document.querySelector('[data-count="' + sec + '"]');
      if (totalEl) totalEl.textContent = counts[sec].total;
    });
    setText('totalCount', items.length);
  }
  function updateDock() {
    var like = 0, dislike = 0;
    Object.keys(store.votes).forEach(function (id) {
      if (!byId[id]) return;
      if (store.votes[id].vote === 'like') like++;
      if (store.votes[id].vote === 'dislike') dislike++;
    });
    setText('likeCount', like);
    setText('dislikeCount', dislike);
  }
  function renderStats() {
    var host = document.getElementById('statsBody');
    if (!host) return;
    var labels = { news: '新闻', skills: 'Skill', github: '开源项目', tips: 'DSH 攻略', history: '历史', travel: '旅行', oil: '油价' };
    var order = ['oil', 'travel', 'skills', 'github', 'tips', 'news', 'history'];
    var html = '';
    order.forEach(function (sec) {
      var list = items.filter(function (it) { return it.section === sec; });
      if (!list.length) return;
      var l = 0, d = 0;
      list.forEach(function (it) {
        var r = voteOf(it.id);
        if (r && r.vote === 'like') l++;
        if (r && r.vote === 'dislike') d++;
      });
      html += '<div class="stat-row"><span>' + labels[sec] + '</span><span class="stat-num">' + list.length + ' 条</span><span class="stat-like">喜欢 ' + l + '</span><span class="stat-dislike">不喜欢 ' + d + '</span></div>';
    });
    host.innerHTML = html || '<p class="muted">还没有内容。</p>';
    var total = Object.keys(store.votes).filter(function (id) { return byId[id]; }).length;
    setText('voteTotal', total);
  }
  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2600);
  }
  function handleVote(btn) {
    var card = btn.closest('.item');
    if (!card) return;
    var id = card.getAttribute('data-id');
    var vote = btn.getAttribute('data-vote');
    var rec = store.votes[id];
    if (rec && rec.vote === vote) {
      delete store.votes[id];
      toast('已取消');
    } else {
      store.votes[id] = { vote: vote, date: today(), ts: Date.now() };
      toast(vote === 'like' ? '记下了，之后多推这类' : '记下了，下次少推这类');
    }
    saveStore();
    apply();
    btn.classList.remove('pop');
    void btn.offsetWidth;
    btn.classList.add('pop');
  }
  function setNewsTab(cat) {
    var tabs = document.querySelectorAll('.news-tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute('data-cat') === cat;
      tabs[i].classList.toggle('active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    var panels = document.querySelectorAll('.news-cat');
    for (var j = 0; j < panels.length; j++) {
      panels[j].hidden = panels[j].getAttribute('data-cat-panel') !== cat;
    }
    var box = document.getElementById('newsScroll');
    if (box) box.scrollTop = 0;
  }

  var modal = document.getElementById('feedbackModal');
  function openModal() {
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    var c = document.getElementById('closeModal');
    if (c) c.focus();
  }
  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
  }

  document.addEventListener('click', function (e) {
    var target = e.target;
    var btn = target.closest ? target.closest('.vote-btn') : null;
    if (btn) { e.preventDefault(); handleVote(btn); return; }
    var tab = target.closest ? target.closest('.news-tab') : null;
    if (tab) { setNewsTab(tab.getAttribute('data-cat')); return; }
  });

  var openBtn = document.getElementById('openFeedback');
  if (openBtn) openBtn.addEventListener('click', openModal);
  var closeBtn = document.getElementById('closeModal');
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && modal && !modal.hidden) closeModal();
  });

  var exportBtn = document.getElementById('exportFeedback');
  if (exportBtn) {
    exportBtn.addEventListener('click', function () {
      var exportedUtc8 = new Date(Date.now() + 8 * 3600000).toISOString().replace('Z', '+08:00');
      var payload = { version: 2, exportedAt: exportedUtc8, issue: CURRENT, votes: store.votes, history: store.history };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'brief-feedback-' + DATA.date + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      toast('已导出，放进 briefing/feedback.json 就能影响下次生成');
    });
  }
  var importInput = document.getElementById('importFeedback');
  var importBtn = document.getElementById('importBtn');
  if (importBtn && importInput) {
    importBtn.addEventListener('click', function () { importInput.click(); });
    importInput.addEventListener('change', function () {
      var file = importInput.files && importInput.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = JSON.parse(String(reader.result));
          var importedIssue = parsed.issueKey || parsed.issue;
          if (!importedIssue || importedIssue !== CURRENT) {
            toast('这份反馈属于另一版，已忽略');
            importInput.value = '';
            return;
          }
          var votes = parsed.votes || parsed;
          var n = 0;
          Object.keys(votes).forEach(function (id) {
            var v = votes[id];
            if (v && (v.vote === 'like' || v.vote === 'dislike')) {
              store.votes[id] = { vote: v.vote, date: v.date || today(), ts: v.ts || Date.now() };
              n++;
            }
          });
          saveStore();
          apply();
          toast('导入 ' + n + ' 条反馈');
        } catch (err) {
          toast('这个文件读不了，换一个 JSON 试试');
        }
        importInput.value = '';
      };
      reader.readAsText(file);
    });
  }
  var resetBtn = document.getElementById('resetFeedback');
  if (resetBtn) {
    resetBtn.addEventListener('click', function () {
      if (!resetArmed) {
        resetArmed = true;
        resetBtn.textContent = '再点一次确认';
        clearTimeout(resetTimer);
        resetTimer = setTimeout(function () {
          resetArmed = false;
          resetBtn.textContent = '清空反馈';
        }, 3000);
        return;
      }
      store = emptyStore();
      saveStore();
      apply();
      resetArmed = false;
      resetBtn.textContent = '清空反馈';
      toast('已清空这台设备上的反馈');
    });
  }

  // 天气实况：页面打开时拉一次，避免早上生成、下午看时温度已经过时。
  var wxCard = document.querySelector('.weather-card');
  var wxTemp = document.getElementById('wxTemp');
  var wxCond = document.getElementById('wxCond');
  var wxFeels = document.getElementById('wxFeels');
  var wxHum = document.getElementById('wxHum');
  var wxWind = document.getElementById('wxWind');
  var wxSrc = document.getElementById('wxSrc');
  function wxText(code) {
    if (code === 0) return '晴';
    if (code === 1) return '晴间多云';
    if (code === 2) return '多云';
    if (code === 3) return '阴';
    if (code === 45 || code === 48) return '雾';
    if (code >= 51 && code <= 57) return '毛毛雨';
    if (code >= 61 && code <= 67) return '雨';
    if (code >= 71 && code <= 77) return '雪';
    if (code >= 80 && code <= 82) return '阵雨';
    if (code >= 85 && code <= 86) return '阵雪';
    if (code >= 95 && code <= 99) return '雷雨';
    return '多云';
  }
  if (wxCard && wxTemp && window.fetch) {
    fetch('https://api.open-meteo.com/v1/forecast?latitude=' + ((DATA.city && DATA.city.lat) || 30.67) + '&longitude=' + ((DATA.city && DATA.city.lon) || 104.07) + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&timezone=Asia%2FShanghai', {cache: 'no-store'})
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var c = d && d.current;
        if (!c || typeof c.temperature_2m !== 'number') return;
        wxTemp.textContent = c.temperature_2m.toFixed(1);
        if (wxCond) wxCond.textContent = wxText(c.weather_code);
        if (wxFeels && typeof c.apparent_temperature === 'number') wxFeels.textContent = c.apparent_temperature.toFixed(1) + '°';
        if (wxHum && typeof c.relative_humidity_2m === 'number') wxHum.textContent = Math.round(c.relative_humidity_2m) + '%';
        if (wxWind && typeof c.wind_speed_10m === 'number') wxWind.textContent = c.wind_speed_10m.toFixed(1) + ' km/h';
        if (wxSrc) wxSrc.textContent = 'Open-Meteo · 实况 ' + c.time.slice(11, 16) + ' · IP 定位可能有偏差';
        wxCard.setAttribute('data-wx-live', 'ok');
      })
      .catch(function () { wxCard.setAttribute('data-wx-live', 'fail'); });
  }

  var nexts = (DATA.nextUpdates && DATA.nextUpdates.length) ? DATA.nextUpdates : ['07:30'];
  var HOLIDAYS = DATA.holidays || {};
  var PUSH_KEY = 'dsh-daily-brief-push-settings-v2';
  var DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
  var DAY_NAMES = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 0: '周日' };

  function defaultPushSettings() {
    var seedCfg = DATA.pushSettings || {};
    return normalizePushSettings({
      mode: seedCfg.mode || 'daily',
      days: seedCfg.days || [1, 2, 3, 4, 5, 6, 0],
      times: (seedCfg.times && seedCfg.times.length) ? seedCfg.times : nexts,
      skipHolidays: seedCfg.skipHolidays
    });
  }
  var PUSH_TIME = (nexts && nexts[0]) || '07:30';
  function normalizePushSettings(raw) {
    raw = raw || {};
    var mode = raw.mode === 'weekdays' ? 'workdays' : raw.mode;
    if (mode !== 'daily' && mode !== 'workdays' && mode !== 'custom') mode = 'daily';
    var days, skipHolidays;
    if (mode === 'daily') {
      days = [1, 2, 3, 4, 5, 6, 0];
      skipHolidays = false;
    } else if (mode === 'workdays') {
      days = [1, 2, 3, 4, 5];
      skipHolidays = true;
    } else {
      var rawDays = Array.isArray(raw.days) ? raw.days : [];
      days = [];
      for (var j = 0; j < DAY_ORDER.length; j++) {
        var d = DAY_ORDER[j];
        if (rawDays.indexOf(d) >= 0 || rawDays.indexOf(String(d)) >= 0) days.push(d);
      }
      if (!days.length) days = [1, 2, 3, 4, 5];
      skipHolidays = !!raw.skipHolidays;
    }
    return { version: 2, mode: mode, days: days, times: [PUSH_TIME], skipHolidays: skipHolidays, updatedAt: raw.updatedAt || '' };
  }
  function loadPushSettings() {
    var base = defaultPushSettings();
    try {
      var raw = localStorage.getItem(PUSH_KEY);
      if (raw) {
        var local = normalizePushSettings(JSON.parse(raw));
        if (!base.updatedAt || (local.updatedAt && local.updatedAt >= base.updatedAt)) return local;
      }
    } catch (e) {}
    return base;
  }
  function savePushSettingsLocal(cfg) {
    try { localStorage.setItem(PUSH_KEY, JSON.stringify(cfg)); } catch (e) {}
  }
  function dateStrUtc8(ms) {
    var d = new Date(ms + 8 * 3600000);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  function isChinaWorkday(dateStr, weekday) {
    var rec = HOLIDAYS[dateStr];
    if (rec) return !rec.o;
    return weekday >= 1 && weekday <= 5;
  }
  function shouldPushOnDay(cfg, dateStr, weekday) {
    if (cfg.mode === 'daily') return true;
    if (cfg.mode === 'workdays') return isChinaWorkday(dateStr, weekday);
    var rec = HOLIDAYS[dateStr];
    if (cfg.skipHolidays && rec && rec.o) return false;
    return cfg.days.indexOf(weekday) >= 0;
  }
  function dayNoteChina(dateStr, weekday) {
    var rec = HOLIDAYS[dateStr];
    if (rec) return rec.o ? ('法定假日·' + (rec.n || '休')) : ('调休补班·' + (rec.n || '班'));
    return (weekday === 0 || weekday === 6) ? '周末' : '工作日';
  }
  function describePushRule(cfg) {
    var tStr = cfg.times.join(' / ');
    if (cfg.mode === 'daily') return '每天推送 · ' + tStr;
    if (cfg.mode === 'workdays') return '法定工作日（含调休补班）· ' + tStr;
    var isAll = cfg.days.length === 7;
    var isWork = cfg.days.length === 5 && [1, 2, 3, 4, 5].every(function (d) { return cfg.days.indexOf(d) >= 0; });
    var isWeekend = cfg.days.length === 2 && cfg.days.indexOf(6) >= 0 && cfg.days.indexOf(0) >= 0;
    var dStr = isAll ? '每天' : isWork ? '周一至周五' : isWeekend ? '周末' : cfg.days.map(function (d) { return DAY_NAMES[d]; }).join('、');
    return '自定义（' + dStr + (cfg.skipHolidays ? '，避开法定假日' : '') + '）· ' + tStr;
  }
  function computeNextPushText(cfg) {
    var nowMs = Date.now();
    var nowUtc8 = new Date(nowMs + 8 * 3600000);
    var curHm = pad(nowUtc8.getUTCHours()) + ':' + pad(nowUtc8.getUTCMinutes());
    for (var offset = 0; offset <= 30; offset++) {
      var targetMs = nowMs + offset * 86400000;
      var dUtc8 = new Date(targetMs + 8 * 3600000);
      var ds = dateStrUtc8(targetMs);
      var wd = dUtc8.getUTCDay();
      if (!shouldPushOnDay(cfg, ds, wd)) continue;
      for (var i = 0; i < cfg.times.length; i++) {
        var t = cfg.times[i];
        if (offset === 0 && t <= curHm) continue;
        var rec = HOLIDAYS[ds];
        var tag = (rec && !rec.o) ? '（调休补班）' : '';
        if (offset === 0) return t + '（今天）';
        if (offset === 1) return t + '（明天' + (tag ? '·补班' : '') + '）';
        if (offset <= 6) return DAY_NAMES[wd] + ' ' + t + tag;
        return (dUtc8.getUTCMonth() + 1) + '月' + dUtc8.getUTCDate() + '日 ' + t + tag;
      }
    }
    return (cfg.times[0] || '07:30') + '（明天）';
  }
  var pushSettings = loadPushSettings();
  function syncNextDisplay() {
    var nextText = computeNextPushText(pushSettings);
    var nextEls = document.querySelectorAll('[data-next]');
    for (var n = 0; n < nextEls.length; n++) nextEls[n].textContent = nextText;
  }
  syncNextDisplay();

  var pushModal = document.getElementById('pushModal');
  var pushDraft = null;
  function renderPushModal() {
    if (!pushModal || !pushDraft) return;
    var modeBtns = pushModal.querySelectorAll('[data-push-mode]');
    for (var i = 0; i < modeBtns.length; i++) {
      var on = modeBtns[i].getAttribute('data-push-mode') === pushDraft.mode;
      modeBtns[i].classList.toggle('active', on);
      modeBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var daysGroup = document.getElementById('pushDaysGroup');
    if (daysGroup) daysGroup.hidden = pushDraft.mode !== 'custom';
    var skipBox = document.getElementById('pushSkipHolidays');
    if (skipBox) skipBox.checked = !!pushDraft.skipHolidays;
    var dayBtns = pushModal.querySelectorAll('[data-push-day]');
    for (var j = 0; j < dayBtns.length; j++) {
      var d = Number(dayBtns[j].getAttribute('data-push-day'));
      var sel = pushDraft.days.indexOf(d) >= 0;
      dayBtns[j].classList.toggle('active', sel);
      dayBtns[j].setAttribute('aria-pressed', sel ? 'true' : 'false');
    }
    var normalized = normalizePushSettings(pushDraft);
    var nowDs = dateStrUtc8(Date.now());
    var nowWd = new Date(Date.now() + 8 * 3600000).getUTCDay();
    var todayRun = shouldPushOnDay(normalized, nowDs, nowWd);
    setText('pushSummaryText', describePushRule(normalized));
    setText('pushNextPreview', computeNextPushText(normalized));
    setText('pushTodayStatus', nowDs + ' ' + DAY_NAMES[nowWd] + '（' + dayNoteChina(nowDs, nowWd) + '）· ' + (todayRun ? '正常推送' : '今日跳过'));
  }
  function openPushModal() {
    if (!pushModal) return;
    pushDraft = normalizePushSettings(pushSettings);
    renderPushModal();
    pushModal.hidden = false;
    document.body.classList.add('modal-open');
    var c = document.getElementById('closePushModal');
    if (c) c.focus();
  }
  function closePushModal() {
    if (!pushModal) return;
    pushModal.hidden = true;
    document.body.classList.remove('modal-open');
  }
  var openPushBtn = document.getElementById('openPushSettings');
  if (openPushBtn) openPushBtn.addEventListener('click', openPushModal);
  var openPushNext = document.getElementById('openPushFromNext');
  if (openPushNext) openPushNext.addEventListener('click', openPushModal);
  var closePushBtn = document.getElementById('closePushModal');
  if (closePushBtn) closePushBtn.addEventListener('click', closePushModal);
  if (pushModal) {
    pushModal.addEventListener('click', function (e) {
      if (e.target === pushModal) { closePushModal(); return; }
      var modeBtn = e.target.closest ? e.target.closest('[data-push-mode]') : null;
      if (modeBtn && pushDraft) {
        var m = modeBtn.getAttribute('data-push-mode');
        pushDraft.mode = m;
        if (m === 'daily') { pushDraft.days = [1, 2, 3, 4, 5, 6, 0]; pushDraft.skipHolidays = false; }
        else if (m === 'workdays') { pushDraft.days = [1, 2, 3, 4, 5]; pushDraft.skipHolidays = true; }
        else if (!pushDraft.days || !pushDraft.days.length) { pushDraft.days = [1, 2, 3, 4, 5]; }
        renderPushModal();
        return;
      }
      var dayBtn = e.target.closest ? e.target.closest('[data-push-day]') : null;
      if (dayBtn && pushDraft) {
        var d = Number(dayBtn.getAttribute('data-push-day'));
        var idx = pushDraft.days.indexOf(d);
        if (idx >= 0) {
          if (pushDraft.days.length <= 1) { toast('至少保留 1 天'); return; }
          pushDraft.days.splice(idx, 1);
        } else {
          pushDraft.days.push(d);
          pushDraft.days = DAY_ORDER.filter(function (x) { return pushDraft.days.indexOf(x) >= 0; });
        }
        renderPushModal();
        return;
      }
    });
    pushModal.addEventListener('change', function (e) {
      var inp = e.target;
      if (inp && inp.id === 'pushSkipHolidays' && pushDraft) {
        pushDraft.skipHolidays = !!inp.checked;
        renderPushModal();
      }
    });
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && pushModal && !pushModal.hidden) closePushModal();
  });
  var savePushBtn = document.getElementById('savePushSettings');
  if (savePushBtn) {
    savePushBtn.addEventListener('click', function () {
      if (!pushDraft) return;
      var nowIso = new Date(Date.now() + 8 * 3600000).toISOString().replace('Z', '+08:00');
      pushSettings = normalizePushSettings({
        mode: pushDraft.mode,
        days: pushDraft.days,
        times: pushDraft.times,
        skipHolidays: pushDraft.skipHolidays,
        updatedAt: nowIso
      });
      savePushSettingsLocal(pushSettings);
      syncNextDisplay();
      closePushModal();
      if (window.fetch && /^https?:$/i.test(location.protocol)) {
        fetch('/api/push-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(pushSettings)
        }).then(function (r) {
          if (!r.ok) throw new Error('status ' + r.status);
          return r.json();
        }).then(function (saved) {
          pushSettings = normalizePushSettings(saved);
          savePushSettingsLocal(pushSettings);
          syncNextDisplay();
          toast('推送设置已同步保存：' + describePushRule(pushSettings));
        }).catch(function () {
          toast('已保存到本机浏览器：' + describePushRule(pushSettings));
        });
      } else {
        toast('已保存到本机浏览器：' + describePushRule(pushSettings));
      }
    });
  }
  var exportPushBtn = document.getElementById('exportPushSettings');
  if (exportPushBtn) {
    exportPushBtn.addEventListener('click', function () {
      var cfg = normalizePushSettings(pushDraft || pushSettings);
      cfg.updatedAt = new Date(Date.now() + 8 * 3600000).toISOString().replace('Z', '+08:00');
      var blob = new Blob([JSON.stringify(cfg, null, 2) + '\n'], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'push-settings.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      toast('已导出 push-settings.json');
    });
  }
  var resetPushBtn = document.getElementById('resetPushSettings');
  if (resetPushBtn) {
    resetPushBtn.addEventListener('click', function () {
      pushDraft = normalizePushSettings({ mode: 'daily', days: [1, 2, 3, 4, 5, 6, 0], times: ['07:30'], skipHolidays: false });
      renderPushModal();
      toast('已恢复为每天 07:30，点“保存设置”生效');
    });
  }
  if (window.fetch && /^https?:$/i.test(location.protocol)) {
    fetch('/api/push-settings', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (remote) {
        if (!remote || !remote.mode) return;
        var norm = normalizePushSettings(remote);
        if (!pushSettings.updatedAt || (norm.updatedAt && norm.updatedAt > pushSettings.updatedAt)) {
          pushSettings = norm;
          savePushSettingsLocal(pushSettings);
          syncNextDisplay();
        }
      })
      .catch(function () {});
  }
  var backTop = document.getElementById('backTop');
  if (backTop) {
    var syncBackTop = function () {
      var y = window.scrollY || document.documentElement.scrollTop || 0;
      backTop.classList.toggle('show', y > 320);
    };
    window.addEventListener('scroll', syncBackTop, { passive: true });
    backTop.addEventListener('click', function () {
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      try {
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
      } catch (err) {
        window.scrollTo(0, 0);
      }
    });
    syncBackTop();
  }
  apply();
})();
`;

const QUOTE_POOL = [
  '慢一点没关系，方向对就好。',
  '把今天过扎实，明天自然有答案。',
  '不急着赶路，先把脚下的这一步走稳。',
  '日子是过出来的，不是想出来的。',
  '心里有数，手上有活，脚下就不慌。',
  '认真吃一顿饭，也是把生活过好。',
  '允许自己慢半拍，但别停在原地。',
  '先把手边的事做好，远处的事会清楚起来。',
  '风大的时候，先把外套穿好。',
  '今天多走一步，明天就少绕一段。',
  '把复杂的事拆小，把小事做完。',
  '别和时间较劲，和它一起走。',
  '有些答案，要走着走着才遇见。',
  '照顾好自己，是长期主义的开始。'
];
const dayIndex = Math.floor(Date.parse(data.date + 'T00:00:00+08:00') / 86400000) || 0;
const dailyQuote = data.quote || QUOTE_POOL[(dayIndex + (data.issue || 0)) % QUOTE_POOL.length];
const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Cache-Control" content="no-store, max-age=0">
<title>每日简报 · ${dateLabel(data.date)} · ${esc(data.city.name)}</title>
<meta name="description" content="${esc(dateLabel(data.date))}的每日简报：${esc(data.city.name)}天气、${data.news.length} 条新闻、${data.github.length} 个 AI 开源项目、${data.tips.length} 条 DSH 攻略、${data.history.length} 个历史事件、1 条旅行路线和今日油价。">
<meta name="theme-color" content="#f6f2e9">
<meta property="og:title" content="每日简报 · ${dateLabel(data.date)} · ${esc(data.city.name)}">
<meta property="og:description" content="花十分钟，把今天该知道的过一遍。">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%23b23a2b'/%3E%3Ctext x='32' y='44' font-size='34' text-anchor='middle' fill='%23f6f2e9' font-family='serif'%3E%E7%AE%80%3C/text%3E%3C/svg%3E">
<style>${css}</style>
</head>
<body id="top">
<a class="skip" href="#news">跳到新闻</a>
<div class="grain" aria-hidden="true"></div>

<header class="masthead wrap">
  <div class="topline">
    <div class="brand"><span class="brand-cn">每日简报</span><span class="brand-en">DAILY BRIEF</span></div>
    <div class="topmeta"><span>${data.date.replace(/-/g, '.')}</span><span class="dot"></span><span>${esc(data.city.name)}</span><span class="dot"></span><button type="button" class="top-feedback" id="openPushSettings">推送设置</button><span class="dot"></span><button type="button" class="top-feedback" id="openFeedback">反馈</button><span class="dot"></span><a class="top-archive" data-archive href="__ARCHIVE_HREF__">归档 ↗</a></div>
  </div>

  <div class="hero">
    <div class="hero-main">
      <div class="stamp" aria-hidden="true">每日简报</div>
      <p class="kicker"><span class="kicker-line"></span>${dateLabel(data.date)} · ${esc(data.weekday)} <span class="kicker-quote"> · ${esc(dailyQuote)}</span></p>
      <h1>今天，<br><span class="nowrap">值得慢慢看的事</span></h1>
      <p class="lede">油价刚降、欧股反弹、银杏正黄。花十分钟，把今天该知道的过一遍。</p>
      <div class="hero-actions">
        <a class="btn-primary" href="#news">从新闻开始 <span aria-hidden="true">↓</span></a>
        <a class="btn-ghost" href="#travel">先去逛逛 <span aria-hidden="true">↗</span></a>
      </div>
      <div class="hero-meta">
        <span>更新于 ${updated}</span><span class="dot"></span><span>${total} 条内容</span><span class="dot"></span><span>7 个板块</span><span class="dot"></span><button type="button" class="hero-next-btn" id="openPushFromNext" title="修改推送设置">下次 <span data-next>${esc((data.nextUpdates && data.nextUpdates[0]) || '07:30')}</span></button>
      </div>
    </div>

    <aside class="weather-card" aria-label="${esc(data.city.name)}天气">
      <div class="wx-top">
        <div><span class="wx-city">${esc(data.city.name)}</span><span class="wx-prov">${esc(data.city.province)}</span></div>
        <span class="wx-badge">${esc(data.city.source)}</span>
      </div>
      <div class="wx-main">
        <div aria-hidden="true">${wxIcon(data.weather.code)}</div>
        <div class="wx-now">
          <div><span class="wx-temp" id="wxTemp">${fmt1(data.weather.current)}</span><span class="wx-deg">°</span><span class="wx-cond" id="wxCond">${esc(data.weather.condition)}</span></div>
        </div>
      </div>
      <div class="wx-range">最高 <b>${fmt1(data.weather.high)}°</b> · 最低 <b>${fmt1(data.weather.low)}°</b> · 体感 <b id="wxFeels">${fmt1(data.weather.feelsLike)}°</b></div>
      <div class="wx-grid">
        <div><span>湿度</span><b id="wxHum">${data.weather.humidity}%</b></div>
        <div><span>风</span><b id="wxWind">${fmt1(data.weather.wind)} km/h</b></div>
        <div><span>降水概率</span><b>${data.weather.rainChance || data.weather.precip || 0}%</b></div>
        <div><span>紫外线</span><b>${fmt1(data.weather.uv)}</b></div>
      </div>
      <div class="wx-foot">
        <span class="aqi">空气 <b>${data.weather.aqi}</b> ${esc(data.weather.aqiLabel)}</span>
        <span>日出 ${esc(data.weather.sunrise)} · 日落 ${esc(data.weather.sunset)}</span>
      </div>
      <p class="wx-advice">${esc(data.weather.advice)}</p>
      <div class="wx-src" id="wxSrc">${esc(data.weather.source)} · 实况 ${esc(data.weather.observedAt || "生成时")} · ${esc(data.city.note)}</div>
    </aside>
  </div>

  <nav class="stat-strip" aria-label="各板块数量">
    <a href="#oil"><b>1</b><span>油价</span></a>
    <a href="#travel"><b>1</b><span>旅行去处</span></a>
    <a href="#skills"><b>${(data.skills || []).length}</b><span>Skill</span></a>
    <a href="#github"><b>${data.github.length}</b><span>开源项目</span></a>
    <a href="#tips"><b>${data.tips.length}</b><span>DSH 攻略</span></a>
    <a href="#news"><b>${data.news.length}</b><span>新闻</span></a>
    <a href="#history"><b>${data.history.length}</b><span>历史</span></a>
  </nav>
</header>

<nav class="toc" aria-label="目录">
  <div class="wrap">
    <a href="#oil">01 油价</a>
    <a href="#travel">02 旅行</a>
    <a href="#skills">03 Skill</a>
    <a href="#github">04 开源</a>
    <a href="#tips">05 DSH</a>
    <a href="#news">06 新闻</a>
    <a href="#history">07 历史</a>
    <a class="toc-top" href="#top">回到顶部 ↑</a>
  </div>
</nav>

<main>
  <section class="section oil-section wrap" id="oil">
    <header class="sec-head">
      <div class="sec-num">01</div>
      <div><h2>今天加油多少钱</h2><p>已经出价格就直接引用，不猜。成都一价区，92 / 95 / 0 号柴油。</p></div>
    </header>
    ${oil}
  </section>

  <section class="section travel-section wrap" id="travel">
    <header class="sec-head">
      <div class="sec-num">02</div>
      <div><h2>周末去哪</h2><p>${esc(data.travel.subtitle)} · 不赶景点，按自己的节奏走。</p></div>
    </header>
    ${travel}
  </section>

  <section class="section wrap" id="skills">
    <header class="sec-head">
      <div class="sec-num">03</div>
      <div><h2>顺手好用的 ${(data.skills || []).length} 个 Skill</h2><p>从代码审查、排版、写作、看图到 Office，挑了 ${(data.skills || []).length} 个不同场景的。点名称直接去来源。</p></div>
    </header>
    <div class="skill-list" data-list="skills">${(data.skills || []).map(skillRow).join('')}</div>
  </section>

  <section class="section wrap" id="github">
    <header class="sec-head">
      <div class="sec-num">04</div>
      <div><h2>这周值得翻的仓库</h2><p>8 个最近活跃的 AI 项目，star 多不代表适合你，先看它到底解决什么问题。</p></div>
    </header>
    <div class="repo-list" data-list="github">${data.github.map(repoRow).join('')}</div>
  </section>

  <section class="section wrap" id="tips">
    <header class="sec-head">
      <div class="sec-num">05</div>
      <div><h2>把 DSH 用顺手的 ${data.tips.length} 个动作</h2></div>
    </header>
    <div class="tip-list" data-list="tips">${data.tips.map(tipRow).join('')}</div>
    ${dshMore(data.dshMore)}
  </section>

  

  <section class="section wrap" id="news">
    <header class="sec-head">
      <div class="sec-num">06</div>
      <div><h2>今天的热闹</h2><p>${data.news.length} 条，按财经、科技、汽车、体育、文化、知识、社会、美食分开。每条都能点“喜欢”或“不喜欢”。</p></div>
    </header>
    <div class="chips news-tabs" role="tablist" aria-label="新闻分类">${newsTabs}</div>
    <div class="news-cats"><div class="news-scroll" id="newsScroll">${newsSections}</div></div>
    <p class="news-note">这一栏看完了。点“不喜欢”，下一期会少推荐类似内容，不是把总数减一条。</p>
  </section>

  <section class="section wrap" id="history">
    <header class="sec-head">
      <div class="sec-num">07</div>
      <div><h2>同一天，别处发生过</h2><p>${data.history.length} 个 ${esc(dateLabel(data.date))} 的旧闻。有些改变了后来很多人的日子，有些只是刚好发生。</p></div>
    </header>
    <div class="history-list" data-list="history">${data.history.map(historyRow).join('')}</div>
  </section>

  
</main>





<div class="modal" id="pushModal" hidden>
  <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="pushSettingsTitle">
    <div class="modal-head">
      <div><h2 id="pushSettingsTitle">推送设置</h2><p>选择简报的推送日期策略，固定于每天 07:30 定时刷新。</p></div>
      <button type="button" class="modal-close" id="closePushModal" aria-label="关闭">×</button>
    </div>
    <div class="push-modes" role="group" aria-label="推送日期策略">
      <button type="button" class="push-mode" data-push-mode="daily" aria-pressed="false"><b>每天推送</b><span>周一至周日每天刷新</span></button>
      <button type="button" class="push-mode" data-push-mode="workdays" aria-pressed="false"><b>工作日推送</b><span>对齐中国法定节假日与调休</span></button>
      <button type="button" class="push-mode" data-push-mode="custom" aria-pressed="false"><b>自定义日期</b><span>自选星期与节假日规则</span></button>
    </div>
    <div class="push-group" id="pushDaysGroup" hidden>
      <div class="push-label"><span>推送星期</span><small>至少保留 1 天</small></div>
      <div class="push-days" role="group" aria-label="选择星期">
        <button type="button" class="push-day" data-push-day="1" aria-pressed="false">周一</button>
        <button type="button" class="push-day" data-push-day="2" aria-pressed="false">周二</button>
        <button type="button" class="push-day" data-push-day="3" aria-pressed="false">周三</button>
        <button type="button" class="push-day" data-push-day="4" aria-pressed="false">周四</button>
        <button type="button" class="push-day" data-push-day="5" aria-pressed="false">周五</button>
        <button type="button" class="push-day" data-push-day="6" aria-pressed="false">周六</button>
        <button type="button" class="push-day" data-push-day="0" aria-pressed="false">周日</button>
      </div>
      <label class="push-check"><input type="checkbox" id="pushSkipHolidays"><span>遇中国法定节假日自动跳过</span></label>
    </div>
    <div class="push-preview">
      <div class="push-preview-row"><span>当前规则</span><strong id="pushSummaryText">每天推送 · 07:30</strong></div>
      <div class="push-preview-row"><span>今日判定</span><strong id="pushTodayStatus">-</strong></div>
      <div class="push-preview-row"><span>预计下次</span><strong id="pushNextPreview">07:30（明天）</strong></div>
    </div>
    <div class="modal-actions">
      <button type="button" class="mbtn primary" id="savePushSettings">保存设置</button>
      <button type="button" class="mbtn" id="exportPushSettings">导出 JSON</button>
      <button type="button" class="mbtn" id="resetPushSettings">恢复默认</button>
    </div>
    <p class="modal-foot">保存后会写入本机 <code>push-settings.json</code>，Antigravity 定时任务每次执行前运行 <code>node is_workday.mjs</code> 会自动读取此处设置与国务院年度节假日表。</p>
  </div>
</div>

<div class="modal" id="feedbackModal" hidden>
  <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="feedbackTitle">
    <div class="modal-head">
      <div><h2 id="feedbackTitle">你的反馈</h2><p>存在本地浏览器，下次生成时读取。</p></div>
      <button type="button" class="modal-close" id="closeModal" aria-label="关闭">×</button>
    </div>
    <p class="modal-note">反馈按每一版单独记录，不会把上一版的按钮状态带到这一版。下次生成时会参考这一版的不喜欢，少推同类内容。共记录 <b id="voteTotal">${totalLikesSeed + totalDislikesSeed}</b> 条。</p>
    <div class="stat-table" id="statsBody"></div>
    <div class="modal-actions">
      <button type="button" class="mbtn primary" id="exportFeedback">导出 JSON</button>
      <button type="button" class="mbtn" id="importBtn">导入 JSON</button>
      <button type="button" class="mbtn danger" id="resetFeedback">清空反馈</button>
      <input type="file" id="importFeedback" accept="application/json,.json" hidden>
    </div>
    <p class="modal-foot">导出的文件带版本号；放到 <code>briefing/feedback.json</code> 后，只用于避开同类选题，不会把旧按钮状态套到新版本上。清空只影响这台设备。</p>
  </div>
</div>

<button type="button" class="back-top" id="backTop" aria-label="回到顶部" title="回到顶部"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>window.__BRIEF__ = ${JSON.stringify(payload).replace(/</g, '\\u003c')};</script>
<script>${client}</script>
</body>
</html>`;

// ---------- archive ----------
const archiveDir = path.join(root, 'archive');
const manifestFile = path.join(archiveDir, 'manifest.json');
const historyFile = path.join(root, 'history.html');

function archiveStamp(d) {
  const m = String(d.updatedAt || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (m) return { name: `${m[1]}-${m[2]}-${m[3]}_${m[4]}${m[5]}`, time: `${m[4]}:${m[5]}` };
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    name: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`
  };
}

function readManifest() {
  if (!fs.existsSync(manifestFile)) return [];
  try {
    const list = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (err) {
    console.warn('archive/manifest.json 读取失败，忽略：' + err.message);
    return [];
  }
}

function archivePage(list) {
  const rows = list.map((x) => {
    const d = x.date.split('-');
    const label = `${d[1]}.${d[2]}`;
    const counts = x.counts || {};
    const meta = [
      `${x.total || 0} 条`,
      `${counts.news || 0} 新闻`,
      `${counts.github || 0} 项目`,
      `${counts.skills || 0} Skill`
    ].join(' · ');
    return `<a class="issue-row" href="archive/${esc(x.file)}" data-date="${esc(x.date)}">
      <span class="issue-date"><b>${esc(label)}</b><small>${esc(x.time)}</small></span>
      <span class="issue-no">No.${String(x.issue).padStart(3, '0')}</span>
      <span class="issue-city">${esc(x.city || '')}</span>
      <span class="issue-meta">${esc(meta)}</span>
      <span class="issue-open">打开 ↗</span>
    </a>`;
  }).join('');

  const dates = [...new Set(list.map((x) => x.date))];
  const chips = dates.map((d) => {
    const [y, m, day] = d.split('-');
    const n = list.filter((x) => x.date === d).length;
    return `<button type="button" class="chip" data-filter="${esc(d)}">${esc(m)}.${esc(day)} <b>${n}</b></button>`;
  }).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Cache-Control" content="no-store, max-age=0">
<title>简报归档 · 每日简报</title>
<style>
:root{--paper:#f6f2e9;--paper-2:#fbf8f0;--ink:#191714;--ink-2:#3b352d;--muted:#786f62;--line:#d9cebb;--line-soft:#e7ddcc;--red:#b23a2b;--green:#2f5d50;--serif:"Songti SC","Noto Serif SC","STSong",serif;--sans:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;--mono:"SFMono-Regular",Menlo,Consolas,monospace}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--sans);-webkit-font-smoothing:antialiased}
.wrap{max-width:1080px;margin:0 auto;padding:0 40px}
header{padding:34px 0 0}.top{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid var(--ink);padding-bottom:14px;font-size:11px;letter-spacing:.12em;color:var(--muted)}
.brand{font-family:var(--serif);font-size:19px;letter-spacing:.04em;color:var(--ink)}
h1{font-family:var(--serif);font-size:clamp(34px,5vw,56px);line-height:1.2;letter-spacing:-.03em;margin:44px 0 8px;font-weight:700}
.lede{font-size:14px;line-height:1.8;color:var(--ink-2);margin:0 0 30px;max-width:620px}
.tools{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:14px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin-bottom:8px}
.tools label{font-size:11px;letter-spacing:.08em;color:var(--muted)}
input[type=date]{font:inherit;font-size:12px;color:var(--ink);background:var(--paper-2);border:1px solid var(--line);padding:7px 9px;border-radius:2px}
.chip{border:1px solid var(--line);background:transparent;color:var(--ink-2);font:inherit;font-size:11.5px;padding:6px 11px;border-radius:999px;cursor:pointer}
.chip b{font-weight:500;opacity:.55;margin-left:3px}.chip.active{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.count{margin-left:auto;font-size:11px;color:var(--muted)}
.list{border-top:1px solid var(--line)}
.issue-row{display:grid;grid-template-columns:86px 70px 70px minmax(0,1fr) auto;gap:16px;align-items:center;padding:18px 4px;border-bottom:1px solid var(--line);text-decoration:none;color:var(--ink);transition:background .16s}
.issue-row:hover{background:rgba(255,253,248,.75)}
.issue-date b{display:block;font-family:var(--serif);font-size:22px;line-height:1.1}
.issue-date small{display:block;font-family:var(--mono);font-size:10px;color:var(--red);margin-top:3px}
.issue-no{font-family:var(--mono);font-size:11px;color:var(--muted)}
.issue-city{font-size:12px;color:var(--ink-2)}
.issue-meta{font-size:11px;color:var(--muted);line-height:1.6}
.issue-open{font-size:11px;color:var(--red);white-space:nowrap}
.empty{padding:40px 4px;color:var(--muted);font-size:13px;display:none}
footer{padding:34px 0 46px;margin-top:20px;border-top:1px solid var(--ink);display:flex;justify-content:space-between;gap:20px;font-size:10.5px;color:var(--muted);line-height:1.7}
footer a{color:var(--red);text-decoration:none;border-bottom:1px solid rgba(178,58,43,.35)}
@media(max-width:760px){.wrap{padding:0 20px}.issue-row{grid-template-columns:64px 58px minmax(0,1fr);gap:10px}.issue-city{display:none}.issue-meta{grid-column:2/4;font-size:10.5px}.issue-open{grid-row:1;grid-column:3;justify-self:end}.count{width:100%;margin-left:0}.top{font-size:10px}h1{margin-top:34px}}
</style>
</head>
<body>
<header class="wrap">
  <div class="top"><span class="brand">每日简报 · 归档</span><span>ARCHIVE / ${esc(String(list.length))} ISSUES</span></div>
  <h1>按日期，翻回去看</h1>
  <p class="lede">每一期都是独立 HTML，图片和样式已经打包在文件里，断网也能打开。选一个日期，或者直接点最近的一期。</p>
  <div class="tools">
    <label for="dateFilter">按日期</label>
    <input type="date" id="dateFilter">
    <button type="button" class="chip active" data-filter="all">所有日期 <b>${list.length}</b></button>
    ${chips}
    <span class="count" id="count">共 ${list.length} 期</span>
  </div>
</header>
<main class="wrap">
  <div class="list" id="list">${rows}</div>
  <p class="empty" id="empty">这一天还没有存档，换个日期试试。</p>
</main>

<script>
(function(){
  var rows = Array.prototype.slice.call(document.querySelectorAll('.issue-row'));
  var input = document.getElementById('dateFilter');
  var count = document.getElementById('count');
  var empty = document.getElementById('empty');
  var chips = Array.prototype.slice.call(document.querySelectorAll('.chip'));
  function apply(date){
    var n = 0;
    rows.forEach(function(row){
      var show = !date || row.getAttribute('data-date') === date;
      row.style.display = show ? '' : 'none';
      if (show) n++;
    });
    count.textContent = date ? ('这一天 ' + n + ' 期') : ('共 ' + n + ' 期');
    empty.style.display = n ? 'none' : 'block';
    chips.forEach(function(c){ c.classList.toggle('active', c.getAttribute('data-filter') === (date || 'all')); });
    input.value = date || '';
  }
  chips.forEach(function(c){ c.addEventListener('click', function(){ apply(c.getAttribute('data-filter') === 'all' ? '' : c.getAttribute('data-filter')); }); });
  input.addEventListener('change', function(){ apply(input.value); });
})();
</script>
</body>
</html>`;
}


// ---------- single-file archive reader ----------
const archiveCss = `
body.arc-lock{overflow:hidden}
body.av-lock{overflow:hidden}
.av{position:fixed;inset:0;z-index:150;background:var(--paper);display:flex;flex-direction:column}
.av[hidden]{display:none}
.av-bar{height:46px;display:flex;align-items:center;gap:14px;padding:0 16px;border-bottom:1px solid var(--line);flex:0 0 auto;background:var(--paper)}
.av-btn{border:0;border-bottom:1px solid transparent;background:transparent;color:var(--muted);font:inherit;font-size:11px;padding:6px 0;cursor:pointer}
.av-btn:hover{color:var(--red);border-bottom-color:var(--red)}
.av-strong{color:var(--red)}
.av-strong:hover{color:var(--red);border-bottom-color:var(--red)}
.av-title{font-family:var(--mono);font-size:10px;letter-spacing:.06em;color:var(--muted);margin-left:auto}
.av-frame{flex:1;width:100%;border:0;background:#fff;min-height:0}
.arc{position:fixed;inset:0;z-index:200;display:grid;place-items:center;padding:24px;background:rgba(22,18,13,.58)}
.arc[hidden]{display:none}
.arc-panel{width:min(1180px,100%);height:auto;max-height:min(92vh,920px);background:var(--paper);color:var(--ink);border:1px solid #b9ad98;box-shadow:0 30px 80px rgba(0,0,0,.3);display:flex;flex-direction:column;overflow:hidden}
.arc-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding:18px 24px 14px;border-bottom:1px solid var(--ink)}
.arc-kicker{font-family:var(--mono);font-size:9px;letter-spacing:.18em;color:var(--muted);display:block;margin-bottom:4px}
.arc-head h2{font-family:var(--serif);font-size:28px;line-height:1.1;margin:0;letter-spacing:-.02em}
.arc-close{border:1px solid var(--line);background:transparent;color:var(--ink);width:32px;height:32px;border-radius:50%;font-size:18px;line-height:1;cursor:pointer;flex:0 0 auto}
.arc-close:hover{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.arc-listview{display:flex;flex-direction:column;min-height:0;flex:0 1 auto}
.arc-tools{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:12px 24px;border-bottom:1px solid var(--line-soft)}
.arc-tools label{font-size:10px;letter-spacing:.1em;color:var(--muted)}
.arc-tools input{font:inherit;font-size:11px;color:var(--ink);background:var(--paper-2);border:1px solid var(--line);padding:6px 8px;border-radius:2px}
.arc-chip{border:1px solid var(--line);background:transparent;color:var(--ink-2);font:inherit;font-size:10.5px;padding:5px 10px;border-radius:999px;cursor:pointer}
.arc-chip b{font-weight:500;opacity:.55;margin-left:3px}
.arc-chip.active{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.arc-count{margin-left:auto;font-size:10.5px;color:var(--muted)}
.arc-list{overflow:auto;min-height:0;padding:0 24px;max-height:calc(92vh - 250px)}
.arc-row{display:grid;grid-template-columns:82px 66px 64px minmax(0,1fr) auto;gap:14px;align-items:center;padding:15px 2px;border-bottom:1px solid var(--line-soft)}
.arc-date b{display:block;font-family:var(--serif);font-size:20px;line-height:1.1}
.arc-date small{display:block;font-family:var(--mono);font-size:9.5px;color:var(--red);margin-top:3px}
.arc-no{font-family:var(--mono);font-size:10px;color:var(--muted)}
.arc-city{font-size:11px;color:var(--ink-2)}
.arc-meta{font-size:10.5px;color:var(--muted);line-height:1.55}
.arc-open{border:1px solid var(--ink);background:transparent;color:var(--ink);font:inherit;font-size:10.5px;padding:6px 12px;border-radius:2px;cursor:pointer;white-space:nowrap}
.arc-open:hover{background:var(--ink);color:var(--paper)}
.arc-open:disabled{opacity:1;border-color:#d9cebb;color:#8a8174;background:#ece6d9;cursor:default}
.arc-open:disabled:hover{background:#ece6d9;color:#8a8174}
.arc-empty{padding:34px 0;color:var(--muted);font-size:12px;display:none}
.arc-pager{display:flex;align-items:center;justify-content:flex-end;gap:12px;padding:10px 24px;border-top:1px solid var(--line-soft);font-size:10.5px;color:var(--muted)}
.arc-pager button{border:1px solid var(--line);background:transparent;color:var(--ink-2);font:inherit;font-size:10.5px;padding:5px 10px;cursor:pointer}
.arc-pager button:disabled{opacity:.35;cursor:default}
.arc-panel.reading{height:min(92vh,920px)}
.arc-reader{display:none;flex:1;min-height:0;flex-direction:column}
.arc-reader.on{display:flex}
.arc-readerbar{display:flex;align-items:center;gap:14px;padding:9px 16px;border-bottom:1px solid var(--line);font-size:11px;color:var(--muted);flex:0 0 auto}
.arc-back{border:0;background:transparent;color:var(--red);font:inherit;font-size:11px;cursor:pointer;padding:2px 0}
.arc-reader-title{font-family:var(--mono);font-size:10.5px;color:var(--ink-2)}
.arc-frame{width:100%;flex:1;min-height:0;border:0;background:#fff}
@media(max-width:760px){
  .arc{padding:0}
  .arc-panel{height:100vh;max-height:100vh;width:100%;border:0}
  .arc-panel.reading{height:100vh}
  .arc-list{max-height:none;flex:1}
  .arc-head{padding:14px 16px 10px}
  .arc-head h2{font-size:22px}
  .arc-tools{padding:10px 16px}
  .arc-list{padding:0 16px}
  .arc-row{grid-template-columns:62px 54px minmax(0,1fr);gap:8px;padding:12px 0}
  .arc-city{display:none}
  .arc-meta{grid-column:2/4;font-size:10px}
  .arc-open{grid-row:1;grid-column:3;justify-self:end}
  .arc-pager{padding:8px 16px}
}
`;

const archiveClient = `
(function(){
  var items = window.__ARCHIVE_ITEMS__ || [];
  var blobs = window.__ARCHIVE_BLOBS__ || {};
  var CURRENT = window.__ARCHIVE_CURRENT__ || {};
  var box = document.getElementById('archive');
  if (!box) return;
  var listEl = document.getElementById('arcList');
  var emptyEl = document.getElementById('arcEmpty');
  var countEl = document.getElementById('arcCount');
  var pageEl = document.getElementById('arcPage');
  var prevEl = document.getElementById('arcPrev');
  var nextEl = document.getElementById('arcNext');
  var input = document.getElementById('arcDate');
  var chipBox = document.getElementById('arcChips');
  var av = document.getElementById('archiveView');
  var avFrame = document.getElementById('avFrame');
  var avTitle = document.getElementById('avTitle');
  var PAGE = 5;
  var page = 0;
  var date = '';
  var view = { date: CURRENT.date, issue: CURRENT.issue };

  function e(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function filtered(){ return items.filter(function(x){ return !date || x.date === date; }); }
  function decode(b64){
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }
  function renderChips(){
    var dates = [];
    items.forEach(function(x){ if (dates.indexOf(x.date) < 0) dates.push(x.date); });
    chipBox.innerHTML = '<button type="button" class="arc-chip" data-date="">全部 <b>' + items.length + '</b></button>' +
      dates.map(function(d){
        var p = d.split('-'), n = items.filter(function(x){ return x.date === d; }).length;
        return '<button type="button" class="arc-chip" data-date="' + e(d) + '">' + p[1] + '.' + p[2] + ' <b>' + n + '</b></button>';
      }).join('');
    Array.prototype.forEach.call(chipBox.querySelectorAll('button'), function(b){
      b.classList.toggle('active', (b.getAttribute('data-date') || '') === date);
      b.addEventListener('click', function(){ date = b.getAttribute('data-date') || ''; page = 0; input.value = date; render(); });
    });
  }
  function render(){
    var arr = filtered();
    var pages = Math.max(1, Math.ceil(arr.length / PAGE));
    if (page >= pages) page = pages - 1;
    if (page < 0) page = 0;
    var slice = arr.slice(page * PAGE, page * PAGE + PAGE);
    listEl.innerHTML = slice.map(function(x){
      var p = x.date.split('-');
      var current = x.date === view.date && x.issue === view.issue;
      var action = current
        ? '<button type="button" class="arc-open" disabled title="正在查看的就是这一期">当前</button>'
        : '<button type="button" class="arc-open" data-file="' + e(x.file) + '">打开</button>';
      return '<div class="arc-row"><span class="arc-date"><b>' + p[1] + '.' + p[2] + '</b><small>' + e(x.time) + '</small></span>' +
        '<span class="arc-no">No.' + String(x.issue).padStart(3, '0') + '</span><span class="arc-city">' + e(x.city || '') + '</span>' +
        '<span class="arc-meta">' + e(x.total || 0) + ' 条 · ' + e(x.counts && x.counts.news || 0) + ' 新闻 · ' + e(x.counts && x.counts.github || 0) + ' 项目 · ' + e(x.counts && x.counts.skills || 0) + ' Skill</span>' +
        action + '</div>';
    }).join('');
    emptyEl.style.display = arr.length ? 'none' : 'block';
    countEl.textContent = date ? ('这一天 ' + arr.length + ' 期') : ('共 ' + items.length + ' 期');
    pageEl.textContent = '第 ' + (page + 1) + ' / ' + pages + ' 页 · 每页 ' + PAGE + ' 期';
    prevEl.disabled = page <= 0;
    nextEl.disabled = page >= pages - 1;
    Array.prototype.forEach.call(listEl.querySelectorAll('button[data-file]'), function(b){
      b.addEventListener('click', function(){ openIssue(b.getAttribute('data-file')); });
    });
    Array.prototype.forEach.call(chipBox.querySelectorAll('button'), function(b){
      b.classList.toggle('active', (b.getAttribute('data-date') || '') === date);
    });
  }
  function openIssue(file){
    var item = null;
    for (var i=0;i<items.length;i++) if (items[i].file === file) { item = items[i]; break; }
    var b64 = blobs[file];
    if (!item || !b64) { emptyEl.textContent = '这份快照不在当前文件里。'; emptyEl.style.display = 'block'; return; }
    var doc = decode(b64);
    if (/<\\/head>/i.test(doc)) doc = doc.replace(/<\\/head>/i, '<style>.topmeta,.top-archive,.footer-archive,.dock{display:none!important}</style></head>');
    view = { date: item.date, issue: item.issue };
    av.hidden = false;
    avFrame.srcdoc = doc;
    avTitle.textContent = item.date.replace(/-/g, '.') + ' · ' + item.time;
    document.body.classList.add('av-lock');
    close();
  }
  function open(){
    box.hidden = false;
    document.body.classList.add('arc-lock');
    renderChips(); render();
  }
  function close(){
    box.hidden = true;
    document.body.classList.remove('arc-lock');
    if (location.hash === '#archive') {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (err) {}
    }
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-archive]'), function(a){
    a.addEventListener('click', function(ev){ ev.preventDefault(); open(); });
  });
  box.addEventListener('click', function(ev){ if (ev.target === box) close(); });
  document.getElementById('arcClose').addEventListener('click', close);
  document.getElementById('avArchive').addEventListener('click', open);
  document.getElementById('avBack').addEventListener('click', function(){
    av.hidden = true;
    avFrame.srcdoc = '';
    view = { date: CURRENT.date, issue: CURRENT.issue };
    document.body.classList.remove('av-lock');
    window.scrollTo(0, 0);
  });
  prevEl.addEventListener('click', function(){ if (page > 0) { page--; render(); } });
  nextEl.addEventListener('click', function(){ var pages = Math.max(1, Math.ceil(filtered().length / PAGE)); if (page < pages - 1) { page++; render(); } });
  input.addEventListener('change', function(){ date = input.value || ''; page = 0; renderChips(); render(); });
  document.addEventListener('keydown', function(ev){ if (ev.key === 'Escape' && !box.hidden) close(); });
  if (location.hash === '#archive') open();
})();
`;

function archiveOverlay(list, current) {
  const entries = list.filter((x) => fs.existsSync(path.join(archiveDir, x.file)));
  const blobs = {};
  for (const x of entries) blobs[x.file] = fs.readFileSync(path.join(archiveDir, x.file)).toString('base64');
  return `
<div class="av" id="archiveView" hidden>
  <div class="av-bar">
    <button type="button" class="av-btn" id="avBack">← 返回最新</button>
    <span class="av-title" id="avTitle"></span>
    <button type="button" class="av-btn av-strong" id="avArchive">归档 ↗</button>
  </div>
  <iframe class="av-frame" id="avFrame" title="历史简报"></iframe>
</div>
<div class="arc" id="archive" hidden>
  <div class="arc-panel" id="arcPanel" role="dialog" aria-modal="true" aria-label="历史归档">
    <div class="arc-head">
      <div><span class="arc-kicker">ARCHIVE / ${entries.length} ISSUES</span><h2>历史归档</h2></div>
      <button type="button" class="arc-close" id="arcClose" aria-label="关闭">×</button>
    </div>
    <div class="arc-listview" id="arcListView">
      <div class="arc-tools">
        <label for="arcDate">按日期</label>
        <input type="date" id="arcDate">
        <span id="arcChips"></span>
        <span class="arc-count" id="arcCount">共 ${entries.length} 期</span>
      </div>
      <div class="arc-list" id="arcList"></div>
      <p class="arc-empty" id="arcEmpty">这一天还没有存档，换个日期试试。</p>
      <div class="arc-pager"><button type="button" id="arcPrev">上一页</button><span id="arcPage">第 1 / 1 页</span><button type="button" id="arcNext">下一页</button></div>
    </div>
    <div class="arc-reader" id="arcReader">
      <div class="arc-readerbar"><button type="button" class="arc-back" id="arcBack">← 返回列表</button><span class="arc-reader-title" id="arcReaderTitle"></span></div>
      <iframe class="arc-frame" id="arcFrame" title="历史简报"></iframe>
    </div>
  </div>
</div>
<style>${archiveCss}</style>
<script>window.__ARCHIVE_ITEMS__ = ${JSON.stringify(entries)}; window.__ARCHIVE_BLOBS__ = ${JSON.stringify(blobs)}; window.__ARCHIVE_CURRENT__ = ${JSON.stringify(current || {})};</script>
<script>${archiveClient}</script>`;
}

function archiveRedirect() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Cache-Control" content="no-store, max-age=0">
<title>历史归档 · 每日简报</title>
<meta http-equiv="refresh" content="0; url=index.html#archive">
<style>body{margin:0;background:#f6f2e9;color:#191714;font-family:"PingFang SC","Microsoft YaHei",sans-serif;display:grid;place-items:center;min-height:100vh}main{text-align:center;font-size:14px;line-height:2}a{color:#b23a2b}</style>
</head>
<body><main><p>正在打开历史归档…</p><p><a href="index.html#archive">如果没有自动跳转，点这里</a></p></main></body>
</html>`;
}


const stamp = archiveStamp(data);
const snapshotName = stamp.name + '.html';
const snapshotFile = path.join(archiveDir, snapshotName);
fs.mkdirSync(archiveDir, { recursive: true });

const baseLatest = html.replace(/__ARCHIVE_HREF__/g, '#archive');
const snapshotHtml = html.replace(/__ARCHIVE_HREF__/g, '../archive.html').replace(/ data-archive/g, '');
fs.writeFileSync(snapshotFile, snapshotHtml, 'utf8');

const counts = {
  news: data.news.length,
  github: data.github.length,
  tips: data.tips.length,
  skills: (data.skills || []).length,
  history: data.history.length,
  travel: 1,
  oil: 1
};
const entry = {
  file: snapshotName,
  date: data.date,
  time: stamp.time,
  issue: data.issue,
  city: data.city.name,
  updatedAt: data.updatedAt || '',
  total,
  counts
};
const manifest = readManifest().filter((x) => x.file !== snapshotName && fs.existsSync(path.join(archiveDir, x.file)));
manifest.push(entry);
manifest.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

const archiveIndexHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Cache-Control" content="no-store, max-age=0"><title>历史归档 · 每日简报</title>
<style>
:root{--paper:#f6f2e9;--ink:#191714;--muted:#756e63;--red:#b23a2b;--line:#ddd4c6;--serif:"Songti SC","STSong","Noto Serif SC",serif;--sans:"PingFang SC","Microsoft YaHei",sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--sans);font-size:14px;line-height:1.7}
.wrap{max-width:900px;margin:0 auto;padding:40px 24px 70px}.top{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid var(--ink);padding-bottom:16px;font-size:12px;color:var(--muted)}.top b{font-family:var(--serif);font-size:17px;color:var(--ink);letter-spacing:.08em}
h1{font-family:var(--serif);font-size:44px;line-height:1.15;margin:44px 0 8px;letter-spacing:-.03em}p.sub{color:var(--muted);margin:0 0 30px}
.list{border-top:1px solid var(--line)}.row{display:grid;grid-template-columns:110px 80px 1fr 150px;gap:14px;align-items:center;padding:18px 4px;border-bottom:1px solid var(--line);text-decoration:none;color:inherit}
.row:hover{background:#fffdf8}.date{font-family:var(--serif);font-size:24px;line-height:1.1}.date small{display:block;font-family:var(--sans);font-size:11px;color:var(--red);margin-top:4px}.issue{font-size:12px;color:var(--muted)}.meta{font-size:12px;color:var(--muted)}.open{text-align:right;color:var(--red);font-size:12px}
.foot{margin-top:28px;display:flex;justify-content:space-between;gap:16px;font-size:12px;color:var(--muted)}.foot a{color:var(--red);text-decoration:none}
@media(max-width:620px){h1{font-size:34px}.row{grid-template-columns:82px 1fr}.issue{display:none}.meta{grid-column:2;font-size:11px}.open{grid-column:2;text-align:left;font-size:11px}.top b{font-size:15px}}
</style></head><body><main class="wrap">
<div class="top"><b>每日简报 · 归档</b><span>ARCHIVE / ${manifest.length} ISSUES</span></div>
<h1>按日期，翻回去看</h1><p class="sub">每期都是独立 HTML，图片和样式已经打包在文件里；点一期直接打开。</p>
<div class="list">${manifest.map((x) => `<a class="row" href="archive/${x.file}"><div class="date">${x.date.slice(5).replace('-', '.')}<small>${x.time}</small></div><div class="issue">No.${String(x.issue).padStart(3, '0')}</div><div class="meta">${esc(x.city)} · ${x.total} 条 · ${x.counts.news} 新闻 · ${x.counts.skills || 0} Skill</div><div class="open">打开 ↗</div></a>`).join('')}</div>
<div class="foot"><span>每日简报 · 历史归档</span><a href="./">回到最新一期 ↗</a></div>
</main></body></html>`;
fs.writeFileSync(path.join(root, 'archive.html'), archiveIndexHtml, 'utf8');
for (const x of manifest) {
  const f = path.join(archiveDir, x.file);
  if (!fs.existsSync(f)) continue;
  let h = fs.readFileSync(f, 'utf8');
  const fixed = h.replace(/\.\.\/history\.html/g, '../archive.html').replace(/href="history\.html"/g, 'href="archive.html"').replace(/\.\.\/index\.html#archive/g, '../archive.html').replace(/ data-archive/g, '');
  if (fixed !== h) fs.writeFileSync(f, fixed, 'utf8');
}
const latestHtml = baseLatest.replace('</body>', archiveOverlay(manifest, { date: data.date, issue: data.issue }) + '\n</body>');
fs.writeFileSync(outFile, latestHtml, 'utf8');

// Keep the standalone edition portable and give the site a cacheable layout.
const wechatHtml = baseLatest.replace(
  /<a class="top-archive" data-archive href="#archive">([\s\S]*?)<\/a>/,
  '<a class="top-archive" href="archive.html">$1</a>'
);
const wechatFile = path.join(root, 'wechat.html');
fs.writeFileSync(wechatFile, wechatHtml, 'utf8');

const webAssets = new Map();
function webAsset(name, extension, content) {
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16);
  const url = `web-assets/${name}.${hash}.${extension}`;
  webAssets.set(url, content);
  return url;
}

function resizeWebJpeg(image) {
  const sips = '/usr/bin/sips';
  if (image.length <= 512 * 1024 || !fs.existsSync(sips)) return image;
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'briefing-photo-'));
  try {
    const original = path.join(directory, 'original.jpg');
    const output = path.join(directory, 'web.jpg');
    fs.writeFileSync(original, image);
    execFileSync(sips, ['-Z', '1280', '-s', 'format', 'jpeg', '-s', 'formatOptions', '78', original, '--out', output]);
    const resized = fs.readFileSync(output);
    return resized.length < image.length ? resized : image;
  } catch (error) {
    console.warn('线上照片缩放失败，使用原图', error.message);
    return image;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const webHtml = wechatHtml
  .replace(`<style>${css}</style>`, () => `<link rel="stylesheet" href="${webAsset('layout', 'css', css)}">`)
  .replace(`<script>${client}</script>`, () => `<script defer src="${webAsset('briefing', 'js', client)}"></script>`)
  .replace(/<img src="data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=]+)"/g, (_, format, image) => {
    const extension = format === 'jpeg' ? 'jpg' : format;
    const original = Buffer.from(image, 'base64');
    const photo = format === 'jpeg' ? resizeWebJpeg(original) : original;
    return `<img loading="lazy" src="${webAsset('travel', extension, photo)}"`;
  });

function writeWebEdition(directory) {
  fs.mkdirSync(path.join(directory, 'web-assets'), { recursive: true });
  for (const [url, content] of webAssets) {
    const target = path.join(directory, url);
    const pending = `${target}.${process.pid}.tmp`;
    if (fs.existsSync(target)) continue;
    fs.writeFileSync(pending, content);
    fs.renameSync(pending, target);
  }
  const pending = path.join(directory, `web.html.${process.pid}.tmp`);
  fs.writeFileSync(pending, webHtml, 'utf8');
  fs.renameSync(pending, path.join(directory, 'web.html'));
}

writeWebEdition(root);
if (fs.existsSync(deployDir)) {
  fs.copyFileSync(outFile, path.join(deployDir, 'index.html'));
  fs.copyFileSync(wechatFile, path.join(deployDir, 'wechat.html'));
  fs.copyFileSync(path.join(root, 'archive.html'), path.join(deployDir, 'archive.html'));
  if (fs.existsSync(path.join(root, 'serve_briefing.py'))) {
    fs.copyFileSync(path.join(root, 'serve_briefing.py'), path.join(deployDir, 'serve.py'));
  }
  const deployArchive = path.join(deployDir, 'archive');
  fs.mkdirSync(deployArchive, { recursive: true });
  for (const x of manifest) {
    const src = path.join(archiveDir, x.file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(deployArchive, x.file));
  }
  writeWebEdition(deployDir);
}
if (fs.existsSync(historyFile)) { fs.rmSync(historyFile); console.log('  removed history.html (single entry)'); }

console.log('built ' + path.relative(process.cwd(), outFile));
console.log('  issue   ' + data.date + ' / ' + data.city.name);
console.log('  counts  ' + data.news.length + ' news, ' + data.github.length + ' repos, ' + data.tips.length + ' tips, ' + (data.skills || []).length + ' skills, ' + data.history.length + ' history, 1 travel, 1 oil = ' + total);
console.log('  archive ' + path.relative(process.cwd(), snapshotFile) + ' (single index, ' + manifest.length + ' issues)');
console.log('  seed    ' + Object.keys(seed.votes).length + ' feedback vote(s)');
