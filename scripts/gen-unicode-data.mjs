#!/usr/bin/env node
/* ==========================================================================
   gen-unicode-data.mjs — 生成 js/vendor/unicode-data.js（维护脚本，不参与构建）
   --------------------------------------------------------------------------
   数据源是 Unicode 官方的 UCD（Unicode Character Database）纯文本文件，
   全部来自 https://www.unicode.org/Public/UCD/latest/ucd/ ：

     UnicodeData.txt     字符名称、类别、大小写映射（本工具只用名称）
     Blocks.txt          区块名与范围
     Scripts.txt         书写系统（脚本）与范围
     EastAsianWidth.txt  东亚宽度（只取 W / F 两类，判断「宽字符」）

   为什么要把名称表塞进仓库：浏览器没有「码位 → 字符名」的接口，
   而字符名恰恰是这个工具最常被查的东西（「这个符号叫什么」）。
   官方数据 2.2 MB，直接放进来太重，所以做了前缀压缩：
   按名称字典序排列，每行只存「与上一行的公共前缀长度 + 剩余部分」，
   39k 条名称从 1.2 MB 压到 600 KB 左右（gzip 后约 210 KB）。

   压缩是可逆的，解析在 js/unicode-utils.js 的 loadNames() 里，
   十行左右，没有黑盒。

   用法：
     node scripts/gen-unicode-data.mjs                    # 联网下载 latest
     node scripts/gen-unicode-data.mjs --dir /tmp/ucd      # 用本地已下载的文件
     node scripts/gen-unicode-data.mjs --version 18.0.0    # 固定版本（默认 latest）
   ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'js/vendor/unicode-data.js');

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : null;
};

const LOCAL_DIR = argOf('dir');
const VERSION = argOf('version') || 'latest';
const BASE = `https://www.unicode.org/Public/${VERSION === 'latest' ? 'UCD/latest' : VERSION + '/ucd'}/`;
const FILES = ['UnicodeData.txt', 'Blocks.txt', 'Scripts.txt', 'EastAsianWidth.txt'];

/* --- 1. 取文件 ----------------------------------------------------------- */
async function read(name) {
  if (LOCAL_DIR) return fs.readFileSync(path.join(LOCAL_DIR, name), 'utf8');
  const res = await fetch(BASE + name);
  if (!res.ok) throw new Error(`${BASE + name} → HTTP ${res.status}`);
  return res.text();
}

/* --- 2. 各类数据 --------------------------------------------------------- */

/* UnicodeData.txt 里成组出现的区间（CJK 扩展、谚文音节、私用区…）。
   这些字符没有逐条列出，名称是「算法生成」的，界面上要么拼出官方名，
   要么老实说「没有名称」。拼法只认有把握的几族（见 unicode-utils.js），
   其余（印章文字、女真文等新加入的族）宁可空着也不猜。 */
const ALGO_PREFIX = [
  [/^CJK Ideograph/, 'CJK UNIFIED IDEOGRAPH-'],
  [/^Tangut Ideograph/, 'TANGUT IDEOGRAPH-']
];

/** 解析 UnicodeData.txt → { names: [[cp, name]], algo: [[start, end, prefix]] } */
function parseUnicodeData(text) {
  const names = [];
  const algo = [];
  let pending = null;

  for (const line of text.split('\n')) {
    if (!line) continue;
    const f = line.split(';');
    const cp = parseInt(f[0], 16);
    const name = f[1];
    const oldName = f[10];

    if (name.startsWith('<') && name.endsWith('>')) {
      const inner = name.slice(1, -1);
      if (/,\s*First$/.test(inner)) {
        pending = { label: inner.replace(/,\s*First$/, ''), start: cp };
        continue;
      }
      if (/,\s*Last$/.test(inner) && pending) {
        algo.push([pending.start, cp, pending.label]);
        pending = null;
        continue;
      }
      /* <control> 是逐条列出的，官方名称就是 <control>，
         真正的可读名字在最后一列（Unicode 1.0 名称，如 NULL / LINE FEED） */
      if (inner === 'control') {
        names.push([cp, oldName || 'CONTROL']);
        continue;
      }
      continue;   /* 其他单条尖括号条目：跳过，界面显示「无名称」 */
    }

    if (name) names.push([cp, name]);
  }

  /* 区间条目 → 有把握的那几族给前缀，其余只记录范围（供界面说「属于 XX 区段」） */
  const algoOut = [];
  for (const [start, end, label] of algo) {
    const hit = ALGO_PREFIX.find(([re]) => re.test(label));
    if (hit) algoOut.push([start, end, hit[1]]);
  }

  return { names, algo: algoOut };
}

/** 合并相邻且同值的区间，减少行数（Scripts 有几千条原始区间） */
function merge(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e, v] of ranges) {
    const last = out[out.length - 1];
    if (last && last[2] === v && s === last[1] + 1) last[1] = e;
    else out.push([s, e, v]);
  }
  return out;
}

/** "0000..007F ; Basic Latin" → [[0, 127, 'Basic Latin']] */
function parseBlocks(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body) continue;
    const m = body.match(/^([0-9A-F]+)\.\.([0-9A-F]+)\s*;\s*(.+)$/i);
    if (m) out.push([parseInt(m[1], 16), parseInt(m[2], 16), m[3].trim()]);
  }
  return out;
}

/** Scripts.txt：0000..001F ; Common */
function parseScripts(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body) continue;
    const m = body.match(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*(\w+)$/i);
    if (m) {
      const s = parseInt(m[1], 16);
      out.push([s, m[2] ? parseInt(m[2], 16) : s, m[3]]);
    }
  }
  return merge(out);
}

/** EastAsianWidth.txt：只留 W（宽）/ F（全角），它们占两格；
    A（歧义）在中文环境下也常常算两格，但这个工具不猜环境，单列成提示。 */
function parseWide(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body) continue;
    const m = body.match(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*(\w+)/i);
    if (!m) continue;
    const w = m[3];
    if (w !== 'W' && w !== 'F' && w !== 'A') continue;
    const s = parseInt(m[1], 16);
    out.push([s, m[2] ? parseInt(m[2], 16) : s, w === 'A' ? 'A' : 'W']);
  }
  return merge(out);
}

/* --- 3. 名称表：字典序 + 前缀压缩 --------------------------------------- */

/** base36，越短越好：39k 个码位的十六进制要 4–6 个字符，base36 只要 3–5 个 */
const b36 = (n) => n.toString(36).toUpperCase();

function encodeNames(names) {
  /* 按名称排序，前缀才够长（LATIN CAPITAL LETTER A / B / C…） */
  const sorted = names.slice().sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const lines = [];
  let prev = '';
  for (const [cp, name] of sorted) {
    if (/[^\x20-\x7E]/.test(name)) throw new Error('名称里出现非 ASCII 字符：' + name);
    if (/[\\']/.test(name)) throw new Error('名称里出现要转义的字符：' + name);
    let p = 0;
    while (p < prev.length && p < name.length && prev.charCodeAt(p) === name.charCodeAt(p)) p++;
    lines.push(b36(cp) + '\t' + (p ? b36(p) : '') + '\t' + name.slice(p));
    prev = name;
  }
  return { text: lines.join('\n'), count: sorted.length };
}

const hex = (n) => n.toString(16).toUpperCase().padStart(4, '0');
const enc = (ranges) => ranges.map((r) => hex(r[0]) + '\t' + hex(r[1]) + (r[2] !== undefined ? '\t' + r[2] : '')).join('\n');

/* 拼进单引号 JS 字面量：换行与制表符写成转义序列，反斜杠与单引号一起转义掉，
   否则数据里一个撇号就能把整个文件变成语法错误 */
const lit = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\t/g, '\\t').replace(/\n/g, '\\n');

/* --- 4. 主流程 ----------------------------------------------------------- */
async function main() {
  console.log(`数据源：${LOCAL_DIR || BASE}`);

  const [ud, bl, sc, ea] = await Promise.all(FILES.map(read));

  const sums = {};
  for (const [name, text] of FILES.map((f, i) => [f, [ud, bl, sc, ea][i]])) {
    sums[name] = crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  }

  const version = (bl.match(/^#\s*Blocks-([\d.]+)\.txt/m) || [])[1] || VERSION;
  const date = (bl.match(/^#\s*Date:\s*(.+)$/m) || [])[1] || '';

  const { names, algo } = parseUnicodeData(ud);
  const blocks = parseBlocks(bl);
  const scripts = parseScripts(sc);
  const wide = parseWide(ea);
  const encNames = encodeNames(names);

  const algoAll = [
    ...algo,
    /* 谚文音节：官方名称由字母拼成（HANGUL SYLLABLE GA），不属于「前缀 + 码位」，
       由运行时按 Jamo 规则拼；这里只记录范围，让界面知道它有名字。 */
    [0xAC00, 0xD7A3, 'HANGUL SYLLABLE']
  ].sort((a, b) => a[0] - b[0]);

  const body = `/* ==========================================================================
   unicode-data.js — Unicode 字符数据（自托管，非手写）
   --------------------------------------------------------------------------
   由 scripts/gen-unicode-data.mjs 从 Unicode 官方 UCD 生成，请勿手改。
   数据版本：Unicode ${version}${date ? '（' + date + '）' : ''}
   来源：${BASE}

     UnicodeData.txt     名称（${encNames.count} 条）与算法命名区间
     Blocks.txt          区块（${blocks.length} 个）
     Scripts.txt         书写系统（${scripts.length} 段连续区间）
     EastAsianWidth.txt  宽字符（W / F / A，${wide.length} 段）

   许可：Unicode License v3.0（见 THIRD-PARTY.md）
   --------------------------------------------------------------------------
   名称表的存法是「按名称字典序 + 前缀压缩」：每行
     <码位 base36> TAB <与上一行名称的公共前缀长度 base36> TAB <剩余部分>
   所以必须按文件里的顺序还原，不能重排。解析见 js/unicode-utils.js。
   ========================================================================== */
(function () {
  'use strict';

  window.TOOLBOX_UNICODE = {
    version: '${version}',
    date: '${date}',
    nameCount: ${encNames.count},

    /* 名称：前缀压缩，约 ${(Buffer.byteLength(encNames.text) / 1024).toFixed(0)} KB */
    names: '${lit(encNames.text)}',

    /* 有算法名称的区间：起始码位 结束码位 前缀（末尾的码位十六进制由运行时拼上） */
    algo: '${lit(encAlgo(algoAll))}',

    /* 区块：起始 结束 名称 */
    blocks: '${lit(enc(blocks))}',

    /* 书写系统：起始 结束 名称（已合并相邻同值区间） */
    scripts: '${lit(enc(scripts))}',

    /* 东亚宽度：起始 结束 宽度（W = 宽 / 全角，A = 歧义） */
    wide: '${lit(enc(wide))}'
  };
})();
`;

  fs.writeFileSync(OUT, body, 'utf8');

  const size = fs.statSync(OUT).size;
  console.log(`\n写入 ${path.relative(ROOT, OUT)}`);
  console.log(`  名称 ${encNames.count} 条 / 区块 ${blocks.length} 个 / 脚本 ${scripts.length} 段 / 宽度 ${wide.length} 段`);
  console.log(`  文件 ${(size / 1024).toFixed(0)} KB`);
  console.log(`  sha256 ${crypto.createHash('sha256').update(fs.readFileSync(OUT)).digest('hex')}`);
  console.log('\n源文件 sha256：');
  for (const k of FILES) console.log(`  ${k.padEnd(20)} ${sums[k]}`);
}

function encAlgo(ranges) {
  return ranges.map((r) => hex(r[0]) + '\t' + hex(r[1]) + '\t' + r[2]).join('\n');
}

main().catch((e) => {
  console.error('生成失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});
