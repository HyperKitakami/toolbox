/* ==========================================================================
   unicode-utils.js — Unicode 字符数据查询（共用模块，仅 unicode-lookup 使用）
   --------------------------------------------------------------------------
   数据在 js/vendor/unicode-data.js（由 scripts/gen-unicode-data.mjs 从 UCD 生成），
   这里只负责「查」与「算」，不写页面。

   API（window.TOOLBOX.unicode）：
     version                   数据版本（如 '18.0.0'）
     parseQuery(raw)           把输入解析成 { kind, cp, literal, via, note }
     info(cp)                  一个码位的全部信息（名称 / 类别 / 脚本 / 区块 / 编码…）
     encodings(cp)             各种写法（U+ / UTF-8 / HTML / JS / CSS / URL…）
     chars(text)               按码点拆字符，孤立代理项单独标出
     searchNames(q, limit)     按名称搜索（全表扫描，40k 条约 4ms）
     blockOf(cp)               所属区块
     blockChars(block, cp, n)  区块内的一屏字符（大区块以 cp 为中心开窗）

   几条设计取舍：
   1. **名称表是前缀压缩的**，必须按文件顺序还原（见 unicode-data.js 头部）。
      还原后存成普通对象（40k 个键），比 Map 更省事，老引擎也认。
   2. **汉字 / 谚文的名称是算法生成的**，不在名称表里：CJK 统一表意文字拼
      `CJK UNIFIED IDEOGRAPH-4E00`（这是 Unicode 的正式名称），谚文按 Jamo 拼
      `HANGUL SYLLABLE GA`。其余算法族（印章文字、女真文）不给名称 —— 猜错的
      名称比没有名称更糟。
   3. **类别用正则的 Unicode 属性转义**（`\p{Lu}` 等），脚本 / 区块 / 宽度用数据。
      属性转义由浏览器实现，版本可能比数据（UCD 18）旧一两个版本：新加入的字符
      会显示成「未分配」。这一点在页面说明区写明了，不让它悄悄发生。
   4. **不猜字体**。一个字符显示成方框，可能是字体缺字，也可能是它本来就不可见
      （零宽、组合标记、控制字符）。后者能判断，前者不能 —— 所以只有后者会提示。
   5. **不改写用户的输入**。要查一个空格，输入框里就得能放住一个空格；首尾空白
      只在解析码位写法时 trim，文本解释一律用原串。
   ========================================================================== */
(function () {
  'use strict';

  var T = (window.TOOLBOX = window.TOOLBOX || {});
  var DATA = window.TOOLBOX_UNICODE;

  var MAX_CP = 0x10FFFF;
  var SUR_START = 0xD800;
  var SUR_END = 0xDFFF;

  if (!DATA || typeof DATA.names !== 'string') {
    /* 数据文件没加载：给出可用性标记，页面据此显示一条明确的错误，而不是白屏 */
    T.unicode = { available: false, version: '' };
    return;
  }

  /* --- 1. 解析数据（首次用到才做） --------------------------------------- */

  var cache = { names: null, blocks: null, scripts: null, wide: null, algo: null };

  /** 把 "起始 结束 值" 的行表解析成区间数组（数据本身已排序且合并过） */
  function parseRanges(text) {
    var out = [];
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var f = lines[i].split('\t');
      if (f.length < 2) continue;
      out.push({ start: parseInt(f[0], 16), end: parseInt(f[1], 16), value: f[2] || '' });
    }
    return out;
  }

  /** 二分查找命中的区间；区间是左闭右闭 */
  function findRange(list, cp) {
    var lo = 0;
    var hi = list.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var r = list[mid];
      if (cp < r.start) hi = mid - 1;
      else if (cp > r.end) lo = mid + 1;
      else return r;
    }
    return null;
  }

  function blocks() {
    if (!cache.blocks) cache.blocks = parseRanges(DATA.blocks);
    return cache.blocks;
  }
  function scripts() {
    if (!cache.scripts) cache.scripts = parseRanges(DATA.scripts);
    return cache.scripts;
  }
  function wides() {
    if (!cache.wide) cache.wide = parseRanges(DATA.wide);
    return cache.wide;
  }
  function algos() {
    if (!cache.algo) cache.algo = parseRanges(DATA.algo);
    return cache.algo;
  }

  /**
   * 还原名称表：每行「码位 base36 / 与上一条的公共前缀长度 / 剩余部分」。
   * 解析一次约 25–40ms（40k 行），之后所有查询都是对象取值。
   */
  function names() {
    if (cache.names) return cache.names;
    var map = Object.create(null);
    var lines = DATA.names.split('\n');
    var prev = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var a = line.indexOf('\t');
      if (a < 0) continue;
      var b = line.indexOf('\t', a + 1);
      if (b < 0) continue;
      var cp = parseInt(line.slice(0, a), 36);
      var plen = b > a + 1 ? parseInt(line.slice(a + 1, b), 36) : 0;
      var name = prev.slice(0, plen) + line.slice(b + 1);
      map[cp] = name;
      prev = name;
    }
    cache.names = map;
    return map;
  }

  /* --- 2. 类别 / 脚本 / 宽度 --------------------------------------------- */

  /* 顺序无所谓：30 个类别互斥，命中即止。name 是给人看的中文，
     en 是 Unicode 的英文全称（界面上并排显示，方便对照规范）。 */
  var CATEGORIES = [
    ['Lu', '大写字母', 'Uppercase Letter'],
    ['Ll', '小写字母', 'Lowercase Letter'],
    ['Lt', '词首大写字母', 'Titlecase Letter'],
    ['Lm', '修饰字母', 'Modifier Letter'],
    ['Lo', '其他字母', 'Other Letter'],
    ['Mn', '非间距组合标记', 'Nonspacing Mark'],
    ['Mc', '间距组合标记', 'Spacing Mark'],
    ['Me', '包围组合标记', 'Enclosing Mark'],
    ['Nd', '十进制数字', 'Decimal Number'],
    ['Nl', '字母数字', 'Letter Number'],
    ['No', '其他数字', 'Other Number'],
    ['Pc', '连接标点', 'Connector Punctuation'],
    ['Pd', '破折标点', 'Dash Punctuation'],
    ['Ps', '开括号标点', 'Open Punctuation'],
    ['Pe', '闭括号标点', 'Close Punctuation'],
    ['Pi', '前引号', 'Initial Punctuation'],
    ['Pf', '后引号', 'Final Punctuation'],
    ['Po', '其他标点', 'Other Punctuation'],
    ['Sm', '数学符号', 'Math Symbol'],
    ['Sc', '货币符号', 'Currency Symbol'],
    ['Sk', '修饰符号', 'Modifier Symbol'],
    ['So', '其他符号', 'Other Symbol'],
    ['Zs', '空格分隔符', 'Space Separator'],
    ['Zl', '行分隔符', 'Line Separator'],
    ['Zp', '段分隔符', 'Paragraph Separator'],
    ['Cc', '控制字符', 'Control'],
    ['Cf', '格式字符', 'Format'],
    ['Cs', '代理项', 'Surrogate'],
    ['Co', '私用区字符', 'Private Use'],
    ['Cn', '未分配', 'Unassigned']
  ];

  var catRes = null;

  /** 正则的 Unicode 属性转义可不可用（Safari 11.1 之前没有） */
  function hasPropEscapes() {
    if (catRes === false) return false;
    try {
      new RegExp('\\p{Lu}', 'u');
      return true;
    } catch (e) {
      catRes = false;
      return false;
    }
  }

  function categoryOf(cp) {
    if (!hasPropEscapes()) return null;
    if (!catRes) {
      catRes = [];
      for (var i = 0; i < CATEGORIES.length; i++) {
        catRes.push(new RegExp('\\p{' + CATEGORIES[i][0] + '}', 'u'));
      }
    }
    var ch = String.fromCodePoint(cp);
    for (var k = 0; k < catRes.length; k++) {
      if (catRes[k].test(ch)) return CATEGORIES[k][0];
    }
    return 'Cn';
  }

  function catInfo(code) {
    for (var i = 0; i < CATEGORIES.length; i++) {
      if (CATEGORIES[i][0] === code) {
        return { code: code, name: CATEGORIES[i][1], en: CATEGORIES[i][2] };
      }
    }
    return { code: code || '?', name: '未知', en: 'Unknown' };
  }

  /* 常见脚本的中文名。整张表 170 多个，其余不译 —— 认不出来的英文名
     至少是准确的，硬翻成中文反而查不到规范里的对应条目。 */
  var SCRIPT_ZH = {
    Common: '通用', Inherited: '继承（跟随前一字符）', Unknown: '未知',
    Latin: '拉丁', Greek: '希腊', Cyrillic: '西里尔', Armenian: '亚美尼亚',
    Hebrew: '希伯来', Arabic: '阿拉伯', Syriac: '叙利亚', Thaana: '塔安娜',
    Devanagari: '天城文', Bengali: '孟加拉', Gurmukhi: '古木基', Gujarati: '古吉拉特',
    Oriya: '奥里亚', Tamil: '泰米尔', Telugu: '泰卢固', Kannada: '卡纳达',
    Malayalam: '马拉雅拉姆', Sinhala: '僧伽罗', Thai: '泰文', Lao: '老挝',
    Tibetan: '藏文', Myanmar: '缅甸', Georgian: '格鲁吉亚', Hangul: '谚文',
    Ethiopic: '埃塞俄比亚', Cherokee: '切罗基', Canadian_Aboriginal: '加拿大原住民',
    Ogham: '欧甘', Runic: '卢恩', Tagalog: '他加禄', Hanunoo: '哈努诺',
    Buhid: '布希德', Tagbanwa: '塔格班瓦', Khmer: '高棉', Mongolian: '蒙古',
    Limbu: '林布', Tai_Le: '傣仂', New_Tai_Lue: '新傣仂', Buginese: '布吉',
    Balinese: '巴厘', Sundanese: '巽他', Batak: '巴塔克', Lepcha: '雷布查',
    Ol_Chiki: '奥尔奇基', Glagolitic: '格拉哥里', Coptic: '科普特', Gothic: '哥特',
    Deseret: '德瑟雷特', Shavian: '萧伯纳', Osmanya: '奥斯曼亚', Braille: '盲文',
    Han: '汉字', Hiragana: '平假名', Katakana: '片假名', Bopomofo: '注音',
    Yi: '彝文', Vai: '瓦伊', Nko: '恩科', Samaritan: '撒马利亚',
    Tifinagh: '提非纳', Adlam: '阿德拉姆', Javanese: '爪哇', Meetei_Mayek: '曼尼普尔',
    Lisu: '傈僳', Bamum: '巴姆穆', Tai_Viet: '傣越', Cham: '占',
    Old_Italic: '古意大利', Phoenician: '腓尼基', Lydian: '吕底亚',
    Kharoshthi: '佉卢', Cuneiform: '楔形文字', Egyptian_Hieroglyphs: '圣书体',
    Linear_B: '线形文字 B', Ugaritic: '乌加里特', oldsoutharabian: '古南阿拉伯',
    Old_South_Arabian: '古南阿拉伯', Old_North_Arabian: '古北阿拉伯',
    Imperial_Aramaic: '帝国阿拉米', Avestan: '阿维斯陀', Pahlavi: '巴列维'
  };

  function scriptOf(cp) {
    var r = findRange(scripts(), cp);
    if (!r) return { name: 'Unknown', zh: SCRIPT_ZH.Unknown };
    return { name: r.value, zh: SCRIPT_ZH[r.value] || '' };
  }

  /**
   * 显示宽度：组合标记 0、宽/全角 2、其余 1。
   * A（歧义）在终端里按 1 格算，在中日韩排版里常常按两格 —— 两种都有人用，
   * 所以这里返回 1 并带上标记，由界面说明，不替用户做决定。
   */
  function widthOf(cp, cat) {
    if (cat && cat.charAt(0) === 'M') return { width: 0, kind: 'M' };
    var r = findRange(wides(), cp);
    if (!r) return { width: 1, kind: 'N' };
    if (r.value === 'W') return { width: 2, kind: 'W' };
    return { width: 1, kind: 'A' };
  }

  /* --- 3. 名称 ------------------------------------------------------------ */

  /* 谚文音节的名称是拼出来的：HANGUL SYLLABLE + 初声 + 中声 + 终声。
     三个表来自 Unicode 的 Jamo.txt，顺序不能改。 */
  var JAMO_L = ['G', 'GG', 'N', 'D', 'DD', 'R', 'M', 'B', 'BB', 'S', 'SS', '',
    'J', 'JJ', 'C', 'K', 'T', 'P', 'H'];
  var JAMO_V = ['A', 'AE', 'YA', 'YAE', 'EO', 'E', 'YEO', 'YE', 'O', 'WA', 'WAE',
    'OE', 'YO', 'U', 'WEO', 'WE', 'WI', 'YU', 'EU', 'YI', 'I'];
  var JAMO_T = ['', 'G', 'GG', 'GS', 'N', 'NJ', 'NH', 'D', 'L', 'LG', 'LM', 'LB',
    'LS', 'LT', 'LP', 'LH', 'M', 'B', 'BS', 'S', 'SS', 'NG', 'J', 'C', 'K', 'T',
    'P', 'H'];

  function hangulName(cp) {
    var s = cp - 0xAC00;
    var l = Math.floor(s / 588);
    var v = Math.floor((s % 588) / 28);
    var t = s % 28;
    return 'HANGUL SYLLABLE ' + JAMO_L[l] + JAMO_V[v] + JAMO_T[t];
  }

  /**
   * 取名称。返回 { name, kind }：
   *   'db'    名称表里逐条列出的名字
   *   'algo'  按算法拼出来的（CJK / 谚文 / 西夏）
   *   'none'  没有名字（私用区、代理项、未分配）
   */
  function nameOf(cp) {
    var n = names()[cp];
    if (n) {
      /* 控制字符在 UnicodeData 里叫 <control>，表里存的是 Unicode 1.0 别名 */
      return { name: n, kind: 'db' };
    }
    var a = findRange(algos(), cp);
    if (a) {
      if (a.value === 'HANGUL SYLLABLE') return { name: hangulName(cp), kind: 'algo' };
      return { name: a.value + hex(cp, 4), kind: 'algo' };
    }
    return { name: '', kind: 'none' };
  }

  /* --- 4. 编码 ------------------------------------------------------------ */

  function hex(n, pad) {
    var s = n.toString(16).toUpperCase();
    while (s.length < (pad || 0)) s = '0' + s;
    return s;
  }

  function bytesHex(arr, sep) {
    var out = [];
    for (var i = 0; i < arr.length; i++) out.push(hex(arr[i], 2));
    return out.join(sep === undefined ? ' ' : sep);
  }

  /** UTF-16 码元写成四位（0041 / D83D），和 UTF-8 的两位字节区分开 */
  function unitsHex(arr) {
    var out = [];
    for (var i = 0; i < arr.length; i++) out.push(hex(arr[i], 4));
    return out.join(' ');
  }

  /** UTF-8 字节（自己算，不依赖 TextEncoder：无头环境、老引擎里它不一定有） */
  function utf8(cp) {
    if (cp < 0x80) return [cp];
    if (cp < 0x800) return [0xC0 | (cp >> 6), 0x80 | (cp & 0x3F)];
    if (cp < 0x10000) {
      return [0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F)];
    }
    return [0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F),
      0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F)];
  }

  /** UTF-16 码元：BMP 一个，辅助平面两个（代理对） */
  function utf16(cp) {
    if (cp < 0x10000) return [cp];
    var v = cp - 0x10000;
    return [0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF)];
  }

  /* 最常用的 HTML 命名实体。不追求全集（2200 多个），只收网页上真会写到的那些 —
     查一个字符时能顺带告诉你「其实有 &mdash; 这个写法」就够用了。 */
  var ENTITIES = {
    0x22: 'quot', 0x26: 'amp', 0x27: 'apos', 0x3C: 'lt', 0x3E: 'gt',
    0xA0: 'nbsp', 0xA1: 'iexcl', 0xA2: 'cent', 0xA3: 'pound', 0xA4: 'curren',
    0xA5: 'yen', 0xA7: 'sect', 0xA9: 'copy', 0xAB: 'laquo', 0xAE: 'reg',
    0xB0: 'deg', 0xB1: 'plusmn', 0xB5: 'micro', 0xB6: 'para', 0xB7: 'middot',
    0xBB: 'raquo', 0xBC: 'frac14', 0xBD: 'frac12', 0xBE: 'frac34',
    0xBF: 'iquest', 0xD7: 'times', 0xF7: 'divide',
    0x2013: 'ndash', 0x2014: 'mdash', 0x2018: 'lsquo', 0x2019: 'rsquo',
    0x201C: 'ldquo', 0x201D: 'rdquo', 0x2020: 'dagger', 0x2021: 'Dagger',
    0x2022: 'bull', 0x2026: 'hellip', 0x2030: 'permil', 0x2032: 'prime',
    0x2033: 'Prime', 0x2039: 'lsaquo', 0x203A: 'rsaquo', 0x20AC: 'euro',
    0x2122: 'trade', 0x2190: 'larr', 0x2191: 'uarr', 0x2192: 'rarr',
    0x2193: 'darr', 0x2194: 'harr', 0x21D2: 'rArr', 0x21D4: 'hArr',
    0x2200: 'forall', 0x2202: 'part', 0x2205: 'empty', 0x2207: 'nabla',
    0x2208: 'isin', 0x2209: 'notin', 0x220F: 'prod', 0x2211: 'sum',
    0x2212: 'minus', 0x221A: 'radic', 0x221D: 'prop', 0x221E: 'infin',
    0x2220: 'ang', 0x2227: 'and', 0x2228: 'or', 0x2229: 'cap', 0x222A: 'cup',
    0x222B: 'int', 0x2234: 'there4', 0x223C: 'sim', 0x2248: 'asymp',
    0x2260: 'ne', 0x2261: 'equiv', 0x2264: 'le', 0x2265: 'ge', 0x2282: 'sub',
    0x2283: 'sup', 0x2286: 'sube', 0x2287: 'supe', 0x2295: 'oplus',
    0x2297: 'otimes', 0x22A5: 'perp', 0x22C5: 'sdot',
    0x2308: 'lceil', 0x2309: 'rceil', 0x230A: 'lfloor', 0x230B: 'rfloor',
    0x2329: 'lang', 0x232A: 'rang',
    0x25A0: 'squf', 0x25B2: 'utri', 0x25B3: 'triangle', 0x25B6: 'rtrif',
    0x25BC: 'dtri', 0x25C0: 'ltrif', 0x25CA: 'loz', 0x25CB: 'cir',
    0x2605: 'starf', 0x2606: 'star', 0x2660: 'spades', 0x2663: 'clubs',
    0x2665: 'hearts', 0x2666: 'diams', 0x266A: 'sung',
    0x2713: 'check', 0x2717: 'cross'
  };

  function htmlEntities(cp) {
    var name = ENTITIES[cp];
    return name ? '&' + name + ';' : '';
  }

  /**
   * 各种写法。每项 { label, value, note }，value 是拿去复制的那一段。
   * 数值型的东西一律大写十六进制 —— 和 Unicode 文档、规范里的写法一致。
   */
  function encodings(cp) {
    var u8 = utf8(cp);
    var u16 = utf16(cp);
    var out = [];

    out.push({ label: '码位', value: 'U+' + hex(cp, 4) });
    out.push({ label: '十进制', value: String(cp) });

    out.push({
      label: 'UTF-8',
      value: bytesHex(u8),
      note: u8.length + ' 字节'
    });

    out.push({
      label: 'UTF-16',
      value: unitsHex(u16),
      note: u16.length === 1 ? '1 个码元' : '2 个码元（代理对）'
    });

    out.push({ label: 'UTF-32', value: hex(cp, 8) });

    var ent = htmlEntities(cp);
    out.push({
      label: 'HTML',
      value: '&#x' + hex(cp) + ';',
      note: '&#x' + hex(cp) + '; 或 &#' + cp + ';' + (ent ? '，也可以写 ' + ent : '')
    });

    if (cp > 0xFFFF) {
      out.push({
        label: 'JS',
        value: '\\u{' + hex(cp) + '}',
        note: 'ES6 写法；旧环境要写 \\u' + hex(u16[0], 4) + '\\u' + hex(u16[1], 4)
      });
      out.push({
        label: 'JSON',
        value: '\\u' + hex(u16[0], 4) + '\\u' + hex(u16[1], 4),
        note: 'JSON 只认代理对，不认 \\u{…}'
      });
    } else {
      out.push({ label: 'JS', value: '\\u' + hex(cp, 4) });
      out.push({ label: 'JSON', value: '\\u' + hex(cp, 4) });
    }

    out.push({
      label: 'CSS',
      value: '\\' + hex(cp) + ' ',
      note: '末尾的空格是分隔符，不能省'
    });

    out.push({
      label: 'URL',
      value: '%' + bytesHex(u8, '%')
    });

    out.push({
      label: 'Python',
      value: cp > 0xFFFF ? '\\U' + hex(cp, 8) : '\\u' + hex(cp, 4)
    });

    return out;
  }

  /* --- 5. 一个码位的全部信息 --------------------------------------------- */

  function info(cp) {
    if (!(cp >= 0 && cp <= MAX_CP)) return null;

    var cat = categoryOf(cp);
    var catMeta = catInfo(cat);
    var block = blockOf(cp);
    var w = widthOf(cp, cat);
    var n = nameOf(cp);

    var lone = cp >= SUR_START && cp <= SUR_END;
    var ch = String.fromCodePoint(cp);

    var upper = '';
    var lower = '';
    if (!lone) {
      var u = ch.toUpperCase();
      var l = ch.toLowerCase();
      if (u !== ch) upper = u;
      if (l !== ch) lower = l;
    }

    /* 分解：只有真的能拆开才算（é → e + ́），拆不开时给 null，界面不写一行「无」 */
    var nfd = null;
    var nfkd = null;
    if (!lone && typeof ch.normalize === 'function') {
      var d = ch.normalize('NFD');
      if (d !== ch) nfd = toCps(d);
      var k = ch.normalize('NFKD');
      if (k !== ch) nfkd = toCps(k);
    }

    return {
      cp: cp,
      ch: ch,
      lone: lone,
      name: n.name,
      nameKind: n.kind,
      cat: catMeta,
      script: scriptOf(cp),
      block: block,
      width: w.width,
      widthKind: w.kind,
      upper: upper,
      lower: lower,
      nfd: nfd,
      nfkd: nfkd,
      emoji: isProp(ch, 'Extended_Pictographic'),
      emojiPresentation: isProp(ch, 'Emoji_Presentation'),
      space: isProp(ch, 'White_Space'),
      assigned: cat ? cat !== 'Cn' : null
    };
  }

  function toCps(s) {
    var arr = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.codePointAt(i);
      arr.push(c);
      if (c > 0xFFFF) i++;
    }
    return arr;
  }

  var propRe = {};

  /** 二分属性转义的可空封装：环境不支持时返回 false，不抛错 */
  function isProp(ch, prop) {
    if (!hasPropEscapes()) return false;
    if (!propRe[prop]) {
      try {
        propRe[prop] = new RegExp('\\p{' + prop + '}', 'u');
      } catch (e) {
        propRe[prop] = false;
      }
    }
    return propRe[prop] ? propRe[prop].test(ch) : false;
  }

  /* --- 6. 区块 ------------------------------------------------------------ */

  function blockOf(cp) {
    var list = blocks();
    var r = findRange(list, cp);
    if (!r) return null;
    return { start: r.start, end: r.end, name: r.value };
  }

  /**
   * 区块内的一屏字符。CJK 一个区块两万多字，不能整块渲染：
   * 超过 limit 时以 cp 为中心开一个 limit 宽的窗口，并按 limit 对齐。
   */
  function blockChars(block, cp, limit) {
    if (!block) return { cps: [], windowed: false, total: 0 };
    var total = block.end - block.start + 1;
    if (total <= limit) {
      return { cps: range(block.start, block.end), windowed: false, total: total };
    }
    var half = Math.floor(limit / 2);
    var start = cp - half;
    if (start < block.start) start = block.start;
    if (start + limit - 1 > block.end) start = block.end - limit + 1;
    return { cps: range(start, start + limit - 1), windowed: true, total: total };
  }

  function range(a, b) {
    var out = [];
    for (var i = a; i <= b; i++) out.push(i);
    return out;
  }

  /* --- 7. 名称搜索 -------------------------------------------------------- */

  /**
   * 全表扫描（40k 条 indexOf 约 4ms，输入防抖之后完全够用；
   * 建倒排索引要多占 1MB 内存，不值）。
   *
   * 结果按相关性排，再按码位：搜 arrow 时人想看的是 →（LEFTWARDS ARROW），
   * 而不是按码位排在最前面的某个 …ARROWHEAD。所以先看名称是不是以关键词开头、
   * 关键词是不是出现在词首，最后才是不分位置的首尾命中。
   */
  function searchNames(q, limit) {
    var needle = String(q == null ? '' : q).trim().toUpperCase();
    if (needle.length < 2) return { hits: [], total: 0 };

    var map = names();
    var all = [];
    for (var k in map) {
      var name = map[k];
      var at = name.indexOf(needle);
      if (at < 0) continue;
      var score = at === 0 ? (name.length === needle.length ? 0 : 1)
        : (name.charAt(at - 1) === ' ' ? 2 : 3);
      all.push({ cp: +k, name: name, score: score });
    }

    all.sort(function (a, b) { return a.score - b.score || a.cp - b.cp; });

    var cap = limit || 100;
    var hits = all.slice(0, cap).map(function (h) {
      return { cp: h.cp, name: h.name };
    });
    return { hits: hits, total: all.length };
  }

  /* --- 8. 输入解析 -------------------------------------------------------- */

  function cpResult(cp, via, literal) {
    if (cp > MAX_CP) {
      return {
        kind: 'error',
        literal: literal,
        error: '码位超出 Unicode 范围（最大 U+10FFFF）'
      };
    }
    return { kind: 'cp', cp: cp, via: via, literal: literal };
  }

  /**
   * 把输入框里的一串东西解析成「要查哪个码位」。
   * 支持的写法见页面说明区；解析顺序就是下面的顺序 ——
   * **单个字符优先于十进制**，否则输入「5」会被当成 U+0005 而不是数字 5。
   *
   * @returns {{kind:'empty'|'cp'|'text'|'error', cp?:number, text?:string,
   *            literal:string, via?:string, error?:string}}
   */
  function parseQuery(raw) {
    var text = String(raw == null ? '' : raw);

    /* 单个字符（含一个空格、一个 emoji）永远按字符本身解释 ——
       这一步必须在 trim 之前：查 U+0020 的人就是把一个空格粘进来，
       trim 掉就什么都不剩了。 */
    var rawCps = toCps(text);
    if (rawCps.length === 1) {
      return { kind: 'text', text: text, literal: text, single: true, cp: rawCps[0] };
    }

    var t = text.trim();
    if (!t) return { kind: 'empty', literal: '' };

    var m;
    var cp;

    /* U+1F600 */
    m = t.match(/^u\+([0-9a-f]{1,6})$/i);
    if (m) return cpResult(parseInt(m[1], 16), 'U+ 前缀', t);

    /* 0x1F600 */
    m = t.match(/^0x([0-9a-f]{1,6})$/i);
    if (m) return cpResult(parseInt(m[1], 16), '0x 前缀', t);

    /* \u{1F600} */
    m = t.match(/^\\u\{([0-9a-f]{1,6})\}$/i);
    if (m) return cpResult(parseInt(m[1], 16), 'JS 转义', t);

    /* \U0001F600 */
    m = t.match(/^\\U([0-9a-f]{8})$/i);
    if (m) return cpResult(parseInt(m[1], 16), 'Python 转义', t);

    /* \uD83D\uDE00 —— 代理对要合起来看，单独一个 \uD83D 只是半个字符 */
    m = t.match(/^\\u([0-9a-f]{4})\\u([0-9a-f]{4})$/i);
    if (m) {
      var hi = parseInt(m[1], 16);
      var lo = parseInt(m[2], 16);
      if (hi >= SUR_START && hi <= 0xDBFF && lo >= 0xDC00 && lo <= SUR_END) {
        return cpResult(0x10000 + ((hi - SUR_START) << 10) + (lo - 0xDC00), '代理对', t);
      }
      return { kind: 'error', literal: t, error: '这两段不是合法的 UTF-16 代理对' };
    }
    m = t.match(/^\\u([0-9a-f]{4})$/i);
    if (m) return cpResult(parseInt(m[1], 16), 'JS 转义', t);

    /* &#x1F600; / &#128512; */
    m = t.match(/^&#x([0-9a-f]{1,6});?$/i);
    if (m) return cpResult(parseInt(m[1], 16), 'HTML 实体', t);
    m = t.match(/^&#(\d{1,7});?$/);
    if (m) return cpResult(parseInt(m[1], 10), 'HTML 实体', t);

    /* 中间有空白、首尾也有的单个字符（粘贴时常带上） */
    var tCps = toCps(t);
    if (tCps.length === 1) {
      return { kind: 'text', text: t, literal: t, single: true, cp: tCps[0] };
    }

    /* 百分号编码：%E4%BD%A0 → 你 */
    if (/^%[0-9a-f]{2}(?:%[0-9a-f]{2})*$/i.test(t)) {
      try {
        var decoded = decodeURIComponent(t);
        return { kind: 'text', text: decoded, literal: decoded, via: 'URL 编码' };
      } catch (e) {
        /* 解不开就按普通文本处理，下面会照常拆字符 */
      }
    }

    /* 纯十进制码位（两位以上；一位数字已经被上面的「单个字符」接走了） */
    if (/^\d{2,7}$/.test(t)) {
      return cpResult(parseInt(t, 10), '十进制码位', t);
    }

    return { kind: 'text', text: t, literal: t };
  }

  /* --- 9. 导出 ------------------------------------------------------------ */

  T.unicode = {
    available: true,
    version: DATA.version,
    date: DATA.date,
    nameCount: DATA.nameCount || 0,   /* 生成数据时就数好了，不必为了显示数字建整张表 */
    parseQuery: parseQuery,
    info: info,
    encodings: encodings,
    searchNames: searchNames,
    blockOf: blockOf,
    blockChars: blockChars,
    hex: hex,
    utf8: utf8,
    utf16: utf16,
    /* 需要时再建表：页面首屏不希望为一个用不到的数字等 40ms */
    load: function () {
      var map = names();
      blocks(); scripts(); wides(); algos();
      return map ? DATA.nameCount : 0;
    }
  };
})();
