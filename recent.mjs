#!/usr/bin/env node
// Print what the last few issues already pushed. Use it before curating a new day.
// Usage: node recent.mjs [days]   (default 7)
import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname);
const dataDir = path.join(root, 'data');
const days = Math.max(1, Number(process.argv[2]) || 7);
const files = fs.readdirSync(dataDir)
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .sort()
  .slice(-days);

if (!files.length) {
  console.log('data/ 下还没有内容');
  process.exit(0);
}

console.log('# 最近 ' + files.length + ' 天的已推送内容');
console.log('# 写新一期时：新闻 3 天内不重复 URL/同一事件；GitHub 7 天内不重复仓库；DSH 攻略 14 天内不重复主题；Skill 14 天内不重复；旅行 7 天内不重复路线。');
console.log('# 同一事件有新进展可以保留，但标题前加“更新：”，正文写清新在哪。\n');

for (const file of files) {
  const d = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
  console.log('## ' + d.date + '  No.' + String(d.issue || '').padStart(3, '0'));
  for (const n of d.news || []) console.log('news\t' + n.id + '\t' + n.url + '\t' + n.title);
  for (const r of d.github || []) console.log('github\t' + r.name + '\t' + r.url);
  for (const t of d.tips || []) console.log('tips\t' + t.title);
  for (const sk of d.skills || []) console.log('skill\t' + sk.name + '\t' + (sk.links && sk.links[0] ? sk.links[0].url : ''));
  console.log('travel\t' + (d.travel && d.travel.title ? d.travel.title : ''));
  console.log('');
}
