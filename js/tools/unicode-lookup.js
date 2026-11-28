/* ==========================================================================
   unicode-lookup.js — Unicode 字符查询（自研）
   --------------------------------------------------------------------------
   页面上只做三件事：把输入解析成码位、把码位渲染成可读的几块信息、
   让人能点着换着看。查询与数据解析都在 js/unicode-utils.js。

   设计取舍（自研工具，这一段是它唯一的「来源说明」）：
   1. **「输入 → 详情」是单向的，点选是旁路。** 点逐字表、区块格、搜索结果只换
      详情，不改输入框 —— 否则点一下表格里第二个字符，整张表就塌成一行，
      想说「这张表是刚才那段文本」就说不通了。状态行会说明「已选中 U+XXXX，
      输入未改动」。
   2. **看不见的字符要标出来。** 空格、零宽、控制字符、组合标记渲染出来都是
      「一片空白」，和「字体缺字」长得一样，但成因完全不同。这里能判断前三种，
      就在字形区给出虚线底、圆点底与文字说明，不让用户对着空白猜。
   3. **区块用格子铺，但只铺一屏。** CJK 一个区块两万多字，整块渲染会卡死；
      以当前字符为中心开 256 格的窗，并写明「共 N 个，这里是附近的 256 个」。
   4. **名称搜索只对拉丁字母生效。** 官方名称是英文的（GRINNING FACE），
      搜「笑脸」永远没有结果 —— 与其给一个空列表，不如直接说明这一点。
   5. 不用箭头函数 / 模板字符串 / `Array.prototype.at`：与站内其他工具保持一致，
      老引擎上这些是**解析期**错误，整个脚本会加载失败、页面白屏。
   ========================================================================== */
(function () {
  'use strict';

  var T = window.TOOLBOX;
  if (!T) return;

  var U = T.unicode;
  var util = T.util;

  /* --- 0. 取元素 ---------------------------------------------------------- */
  var input    = document.getElementById('ul-input');
  var chipsEl  = document.getElementById('ul-chips');
  var statusEl = document.getElementById('ul-status');
  var glyphEl  = document.getElementById('ul-glyph');
  var glyphCap = document.getElementById('ul-glyph-cap');
  var nameEl   = document.getElementById('ul-name');
  var subEl    = document.getElementById('ul-sub');
  var badgesEl = document.getElementById('ul-badges');
  var encEl    = document.getElementById('ul-enc');
  var propsEl  = document.getElementById('ul-props');
  var gridEl   = document.getElementById('ul-grid');
  var rangeEl  = document.getElementById('ul-block-range');
  var gridFoot = document.getElementById('ul-grid-foot');
  var statsEl  = document.getElementById('ul-stats');
  var tableEl  = document.getElementById('ul-table');
  var tableCnt = document.getElementById('ul-table-count');
  var resultsEl = document.getElementById('ul-results');
  var searchCnt = document.getElementById('ul-search-count');
  var searchFoot = document.getElementById('ul-search-foot');
  var prevBtn  = document.getElementById('ul-prev');
  var nextBtn  = document.getElementById('ul-next');
  var demoBtn  = document.querySelector('[data-demo]');
  var clearBtn = document.querySelector('[data-clear]');

  if (!input || !glyphEl) return;

  /* 依赖缺失要吵，不要静默 return —— 静默退出的表现是「页面一片空白、
     控制台一行错都没有」，用户完全无从下手。 */
  function bail(title, detail) {
    var box = document.createElement('div');
    box.className = 'code-empty';
    var strong = document.createElement('strong');
    strong.textContent = title;
    box.appendChild(strong);
    box.appendChild(document.createTextNode(detail));
    input.parentNode.insertBefore(box, input);
    input.disabled = true;
  }

  if (!util || typeof util.setStatus !== 'function') {
    bail('工具没能初始化', '页面加载到的 js/site.js 是旧版本，缺少这个工具需要的公共方法。请强制刷新（Ctrl+F5）后重试。');
    return;
  }
  if (!U || !U.available) {
    bail('字符数据没有加载', '页面引用的 js/vendor/unicode-data.js 没找到或已损坏，请强制刷新（Ctrl+F5）重试。');
    return;
  }

  /* --- 1. 常量 ------------------------------------------------------------ */

  var MAX_CP = 0x10FFFF;
  var GRID_CAP = 256;      /* 区块格子最多铺这么多 */
  var TABLE_CAP = 400;     /* 逐字分析最多列这么多行 */
  var HIT_CAP = 60;        /* 名称搜索最多显示这么多条 */

  /* 常用字符，点一下直接查。挑的是「中文输入法里打不出来、但每天都在用」的那批：
     版权号、破折号、箭头、勾、货币符号，以及几个手边没有键盘的 emoji。 */
  var CHIPS = ['©', '®', '™', '€', '¥', '°', '±', '×', '÷', 'µ', '§', '¶',
    '№', '…', '—', '·', '•', '→', '←', '↑', '↓', '∞', '√', '≈', '∑',
    '✓', '★', '♥', '☀', '☂', '⌘', '↵', '␣', '😀', '🎉', '🔥', '🚀', '🏳️‍🌈'];

  var DEMO = '🏳️‍🌈';

  var state = { cp: -1, res: null, literal: '' };

  /* --- 2. 小工具 ---------------------------------------------------------- */

  function hex(cp, pad) {
    var s = cp.toString(16).toUpperCase();
    while (s.length < (pad || 4)) s = '0' + s;
    return s;
  }

  /** 按码点拆字符串，孤立代理项也算一个（不能丢，丢了用户就看不到它了） */
  function splitCps(s) {
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.codePointAt(i);
      out.push(c);
      if (c > 0xFFFF) i++;
    }
    return out;
  }

  var invisibleCache = {};

  /**
   * 这个字符「本来就看不出形状」吗？
   * 注意这和「字体缺字」不是一回事：缺字画成豆腐块，这里是根本没有字形。
   */
  function invisibleOf(cp, info) {
    if (invisibleCache[cp] !== undefined) return invisibleCache[cp];
    var cat = info.cat.code;
    var v = false;
    if (info.space) v = true;
    else if (cat === 'Cc' || cat === 'Cf' || cat === 'Cs') v = true;
    else if (cat.charAt(0) === 'M') v = true;
    else if (cp === 0x2800) v = true;          /* 盲文空白 */
    invisibleCache[cp] = v;
    return v;
  }

  /** 单独展示一个字符：组合标记要先给个虚线圆圈当底，否则它贴在别的东西上 */
  function showChar(cp, info) {
    if (info.lone) return '\uFFFD';
    if (info.cat.code.charAt(0) === 'M') return '◌' + info.ch;
    return info.ch;
  }

  function fmt(n) {
    return n.toLocaleString('zh-CN');
  }

  /* --- 3. 状态行 ---------------------------------------------------------- */

  function setStatus(level, text) {
    util.setStatus(statusEl, level, text);
  }

  function statusFor(res) {
    if (res.kind === 'empty') return ['', ''];
    if (res.kind === 'error') return ['error', res.error];
    if (res.kind === 'cp') {
      return ['', '按「' + res.via + '」理解为 U+' + hex(res.cp, 4)];
    }
    if (res.single) return ['', ''];
    if (res.via === 'URL 编码') {
      return ['', '百分号编码已还原成「' + res.text + '」，' +
        splitCps(res.text).length + ' 个字符'];
    }
    var n = splitCps(res.literal).length;
    return ['', '输入了 ' + n + ' 个字符，详情显示第一个；其余见「逐字分析」'];
  }

  /* --- 4. 详情卡 ---------------------------------------------------------- */

  function renderCard() {
    var info = U.info(state.cp);
    if (!info) return;

    /* 字形 */
    glyphEl.textContent = showChar(state.cp, info);
    var invisible = invisibleOf(state.cp, info);
    glyphEl.className = 'ul-glyph' +
      (info.cat.code.charAt(0) === 'M' ? ' ul-glyph--mark' : '') +
      (invisible && info.cat.code.charAt(0) !== 'M' ? ' ul-glyph--blank' : '');

    glyphCap.textContent = capFor(info, invisible);

    /* 名称 */
    nameEl.textContent = info.name || '（无名称）';
    nameEl.className = 'ul-name' + (info.name ? '' : ' ul-name--none');
    subEl.textContent = 'U+' + hex(state.cp, 4) + ' · 十进制 ' + state.cp +
      (info.widthKind === 'W' ? ' · 占两格' : '');

    /* 徽章：只放「状态类」的信息，类别 / 脚本 / 区块在下面的属性表里 */
    var badges = [];
    if (info.emoji) badges.push(['表情符号', '']);
    if (info.emojiPresentation) badges.push(['默认彩色', '']);
    if (invisible) badges.push(['不可见', 'warn']);
    if (info.cat.code.charAt(0) === 'M') badges.push(['组合标记', 'warn']);
    if (info.lone) badges.push(['孤立代理项', 'fail']);
    if (info.cat.code === 'Co') badges.push(['私用区', 'warn']);
    if (info.cat.code === 'Cn') badges.push(['未分配', 'warn']);
    if (info.upper || info.lower) badges.push(['有大小写', '']);

    badgesEl.textContent = '';
    badges.forEach(function (b) {
      var span = document.createElement('span');
      span.className = 'badge' + (b[1] ? ' badge--' + b[1] : '');
      span.textContent = b[0];
      badgesEl.appendChild(span);
    });

    renderEncodings();
    renderProps(info);
  }

  function capFor(info, invisible) {
    if (info.lone) return '孤立代理项：UTF-16 里的半截，不能单独成字';
    if (info.cat.code === 'Cs') return '代理项：UTF-16 里的半截，不能单独成字';
    if (info.cat.code === 'Cc') return '控制字符：没有字形，只对光标 / 设备有意义';
    if (info.cat.code === 'Cf') return '格式字符：本身不显示，用来控制排版方向等';
    if (info.cat.code.charAt(0) === 'M') return '组合标记：要跟前一个字符一起才成形';
    if (info.cp === 0x20) return '这是空格，本身看不见';
    if (info.space && invisible) return '空白字符，本身看不见';
    if (info.cat.code === 'Co') return '私用区：画成什么样由字体决定';
    if (info.cat.code === 'Cn') return '未分配的码位，任何字体都不该有它';
    return '';
  }

  function renderEncodings() {
    var rows = U.encodings(state.cp);
    encEl.textContent = '';
    rows.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'value-row ul-enc-row';
      row.setAttribute('data-copy-value', r.value);
      row.setAttribute('title', '点击复制：' + r.value);

      var label = document.createElement('span');
      label.className = 'value-label';
      label.textContent = r.label;

      var value = document.createElement('span');
      value.className = 'value-text ul-enc-value';
      value.textContent = r.value;

      var note = document.createElement('span');
      note.className = 'ul-enc-note';
      note.textContent = r.note || '';

      row.appendChild(label);
      row.appendChild(value);
      row.appendChild(note);
      encEl.appendChild(row);
    });
  }

  function renderProps(info) {
    var rows = [];

    rows.push(['类别', info.cat.code + ' · ' + info.cat.name +
      (info.cat.en ? '（' + info.cat.en + '）' : '')]);

    rows.push(['书写系统', info.script.name +
      (info.script.zh ? ' · ' + info.script.zh : '')]);

    rows.push(['所属区块', info.block
      ? info.block.name + '（U+' + hex(info.block.start, 4) + '–U+' + hex(info.block.end, 4) + '）'
      : '不属于任何区块（Unicode 的区块只覆盖已分配的区域）']);

    var w = info.width;
    var wText = w === 0 ? '0 格（组合标记，不占位）'
      : w === 2 ? '2 格（东亚宽度 W / 全角）'
      : info.widthKind === 'A' ? '1 格（东亚宽度 A，中日韩排版里常按 2 格）'
      : '1 格';
    rows.push(['显示宽度', wText]);

    if (info.upper || info.lower) {
      var parts = [];
      if (info.upper) parts.push('大写 ' + info.upper + '（U+' + hex(info.upper.codePointAt(0), 4) + '）');
      if (info.lower) parts.push('小写 ' + info.lower + '（U+' + hex(info.lower.codePointAt(0), 4) + '）');
      rows.push(['大小写', parts.join('，')]);
    }

    if (info.nfd) {
      rows.push(['分解（NFD）', decompText(info.nfd)]);
    }
    if (info.nfkd && (!info.nfd || info.nfkd.join(',') !== info.nfd.join(','))) {
      rows.push(['兼容分解（NFKD）', decompText(info.nfkd)]);
    }

    propsEl.textContent = '';
    rows.forEach(function (r) {
      var wrap = document.createElement('div');
      wrap.className = 'ul-prop';
      var dt = document.createElement('dt');
      dt.textContent = r[0];
      var dd = document.createElement('dd');
      dd.textContent = r[1];
      wrap.appendChild(dt);
      wrap.appendChild(dd);
      propsEl.appendChild(wrap);
    });
  }

  /** 「e (U+0065) + ◌́ (U+0301)」—— 组合标记一律带虚线底，不然它会贴到加号上 */
  function decompText(cps) {
    return cps.map(function (cp) {
      var info = U.info(cp);
      return showChar(cp, info) + ' (U+' + hex(cp, 4) + ')';
    }).join(' + ');
  }

  /* --- 5. 区块格子 -------------------------------------------------------- */

  function renderGrid() {
    var info = U.info(state.cp);
    var block = info ? info.block : null;

    gridEl.textContent = '';
    if (!block) {
      rangeEl.textContent = '';
      gridFoot.textContent = '这个码位不在任何区块里';
      return;
    }

    var res = U.blockChars(block, state.cp, GRID_CAP);
    rangeEl.textContent = 'U+' + hex(block.start, 4) + '–U+' + hex(block.end, 4) + ' · ' + block.name;

    var frag = document.createDocumentFragment();
    var active = null;

    res.cps.forEach(function (cp) {
      var i = U.info(cp);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ul-cell';
      btn.setAttribute('data-cp', String(cp));
      btn.setAttribute('title', 'U+' + hex(cp, 4) + (i && i.name ? ' ' + i.name : ''));
      btn.setAttribute('aria-label', 'U+' + hex(cp, 4) + (i && i.name ? ' ' + i.name : ''));
      if (i && invisibleOf(cp, i)) {
        btn.classList.add('ul-cell--blank');
        btn.textContent = i.cat.code.charAt(0) === 'M' ? '◌' : '·';
      } else {
        btn.textContent = i ? showChar(cp, i) : '\uFFFD';
      }
      if (cp === state.cp) { btn.classList.add('is-active'); active = btn; }
      frag.appendChild(btn);
    });

    gridEl.appendChild(frag);
    if (active) keepCellVisible(active);

    gridFoot.textContent = res.windowed
      ? '区块共 ' + fmt(res.total) + ' 个码位，这里只铺当前字符附近的 ' + GRID_CAP + ' 个'
      : '区块共 ' + fmt(res.total) + ' 个码位，已全部铺出';
  }

  /**
   * 让当前格子在区块容器里露出来 —— **只动容器的 scrollTop / scrollLeft**。
   *
   * 这里不能用 `el.scrollIntoView()`：它会把**所有**能滚的祖先一起滚，
   * 包括文档本身。输入框在上、区块面板在下，于是每敲一个字整页就被拽到
   * 「所属区块」那一栏，而光标还留在输入框里 —— 看起来就像页面自己乱跳。
   * 用两个 getBoundingClientRect 的差值推容器，页面位置一点不动。
   */
  function keepCellVisible(cell) {
    var box = gridEl.getBoundingClientRect();
    var r = cell.getBoundingClientRect();
    if (!box.height) return;      /* 容器还没布局（无头环境没有尺寸）时什么都不做 */

    var dy = 0;
    var dx = 0;
    if (r.top < box.top) dy = r.top - box.top;
    else if (r.bottom > box.bottom) dy = r.bottom - box.bottom;
    if (r.left < box.left) dx = r.left - box.left;
    else if (r.right > box.right) dx = r.right - box.right;

    if (dy) gridEl.scrollTop += dy;
    if (dx) gridEl.scrollLeft += dx;
  }

  /* --- 6. 逐字分析 -------------------------------------------------------- */

  function renderTable() {
    var all = splitCps(state.literal || '');
    /* 粘贴一整篇文档时不能逐字建信息对象：一次 info() 要做 30 个类别的属性判定，
       两万个字符约 200ms，再长就会明显卡手。超出部分不分析，并在计数里写明。 */
    var capped = all.length > 20000;
    var cps = capped ? all.slice(0, 20000) : all;

    tableEl.textContent = '';

    if (!cps.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td');
      td0.colSpan = 6;
      td0.className = 'ul-table-empty';
      td0.textContent = '还没有输入 —— 上面填一个字符或码位，这里会逐字列出';
      tr0.appendChild(td0);
      tableEl.appendChild(tr0);
      tableCnt.textContent = '';
      renderStats([]);
      return;
    }

    var stats = { cp: 0, units: 0, bytes: 0, width: 0 };
    var frag = document.createDocumentFragment();

    cps.forEach(function (cp, idx) {
      var info = U.info(cp);
      var u8 = U.utf8(cp);
      var u16 = U.utf16(cp);
      stats.cp += 1;
      stats.units += u16.length;
      stats.bytes += u8.length;
      stats.width += info ? info.width : 0;

      if (idx >= TABLE_CAP) return;

      var tr = document.createElement('tr');
      tr.setAttribute('data-cp', String(cp));
      if (cp === state.cp) tr.className = 'is-active';

      var tdN = document.createElement('td');
      tdN.className = 'ul-num';
      tdN.textContent = String(idx + 1);

      var tdCh = document.createElement('td');
      tdCh.className = 'ul-ch';
      if (info && invisibleOf(cp, info)) {
        tdCh.classList.add('ul-ch--blank');
        tdCh.textContent = info.cat.code.charAt(0) === 'M' ? '◌' : '·';
      } else {
        tdCh.textContent = info ? showChar(cp, info) : '\uFFFD';
      }

      var tdCp = document.createElement('td');
      tdCp.className = 'mono';
      tdCp.textContent = 'U+' + hex(cp, 4);

      var tdName = document.createElement('td');
      tdName.className = 'ul-name-cell';
      tdName.textContent = info && info.name ? info.name : (info ? shortMissing(info) : '—');

      var td8 = document.createElement('td');
      td8.className = 'mono ul-bytes';
      td8.textContent = u8.map(function (b) { return hex(b, 2); }).join(' ');

      var td16 = document.createElement('td');
      td16.className = 'mono ul-bytes';
      td16.textContent = u16.map(function (u) { return hex(u, 4); }).join(' ');

      tr.appendChild(tdN);
      tr.appendChild(tdCh);
      tr.appendChild(tdCp);
      tr.appendChild(tdName);
      tr.appendChild(td8);
      tr.appendChild(td16);
      frag.appendChild(tr);
    });

    tableEl.appendChild(frag);

    var total = capped ? fmt(all.length) : fmt(cps.length);
    var tail = [];
    if (capped) tail.push('只分析前 20,000 个');
    if (cps.length > TABLE_CAP) tail.push('只列前 ' + TABLE_CAP + ' 个');
    tableCnt.textContent = '共 ' + total + ' 个字符' +
      (tail.length ? '，' + tail.join('、') : '');

    renderStats(stats);
  }

  function shortMissing(info) {
    if (info.cat.code === 'Co') return '私用区';
    if (info.cat.code === 'Cs') return '代理项';
    if (info.cat.code === 'Cn') return '未分配';
    return '—';
  }

  function renderStats(s) {
    var rows = [
      ['码点', s.cp === undefined ? '0' : fmt(s.cp)],
      ['UTF-16 码元', s.units === undefined ? '0' : fmt(s.units)],
      ['UTF-8 字节', s.bytes === undefined ? '0' : fmt(s.bytes)],
      ['合计宽度', s.width === undefined ? '0' : fmt(s.width)]
    ];
    statsEl.textContent = '';
    rows.forEach(function (r) {
      var box = document.createElement('div');
      box.className = 'stat';
      var label = document.createElement('div');
      label.className = 'stat-label';
      label.textContent = r[0];
      var value = document.createElement('div');
      value.className = 'stat-value';
      value.textContent = r[1];
      box.appendChild(label);
      box.appendChild(value);
      statsEl.appendChild(box);
    });
  }

  /* --- 7. 名称搜索 -------------------------------------------------------- */

  function renderSearch() {
    var res = state.res;
    var q = res && res.literal ? res.literal : '';
    var searchable = res && res.kind === 'text' && q.length >= 2 && /[A-Za-z]/.test(q);

    resultsEl.textContent = '';
    searchCnt.textContent = '';

    if (!searchable) {
      var hint = document.createElement('div');
      hint.className = 'ul-hint';
      hint.textContent = res && res.kind === 'text' && q.length >= 2
        ? 'Unicode 的官方名称是英文的（如 GRINNING FACE），中文和 emoji 搜不到 —— 换个英文词试试，比如 arrow、heart、snowman。'
        : '输入两个字母以上会按 Unicode 官方名称搜索，比如 arrow、heart、snowman、greek。';
      resultsEl.appendChild(hint);
      return;
    }

    var found = U.searchNames(q, HIT_CAP);
    if (!found.total) {
      var none = document.createElement('div');
      none.className = 'ul-hint';
      none.textContent = '没有名称包含「' + q + '」。名称是全大写的英文单词，试试更短的片段，比如 STAR、FACE。';
      resultsEl.appendChild(none);
      searchCnt.textContent = '0 个';
      return;
    }

    var frag = document.createDocumentFragment();
    found.hits.forEach(function (hit) {
      var info = U.info(hit.cp);
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'ul-hit';
      row.setAttribute('data-cp', String(hit.cp));
      if (hit.cp === state.cp) row.classList.add('is-active');

      var g = document.createElement('span');
      g.className = 'ul-hit-ch';
      if (info && invisibleOf(hit.cp, info)) {
        g.classList.add('ul-hit-ch--blank');
        g.textContent = info.cat.code.charAt(0) === 'M' ? '◌' : '·';
      } else {
        g.textContent = info ? showChar(hit.cp, info) : '\uFFFD';
      }

      var cp = document.createElement('span');
      cp.className = 'ul-hit-cp mono';
      cp.textContent = 'U+' + hex(hit.cp, 4);

      var nm = document.createElement('span');
      nm.className = 'ul-hit-name';
      nm.textContent = hit.name;

      row.appendChild(g);
      row.appendChild(cp);
      row.appendChild(nm);
      frag.appendChild(row);
    });
    resultsEl.appendChild(frag);

    searchCnt.textContent = found.total > HIT_CAP
      ? '找到 ' + fmt(found.total) + ' 个，显示前 ' + HIT_CAP + ' 个'
      : '找到 ' + fmt(found.total) + ' 个';
  }

  /* --- 8. 选中 ------------------------------------------------------------ */

  /** 详情换到某个码位；输入框不动（见文件头第 1 条） */
  function select(cp) {
    if (!(cp >= 0 && cp <= MAX_CP) || cp === state.cp) return;
    state.cp = cp;
    renderCard();
    renderGrid();
    syncActive();
    setStatus('', '已选中 U+' + hex(cp, 4) + '（输入内容未改动）');
  }

  /** 表格 / 格子 / 搜索结果里的 .is-active 跟着走，不重排 DOM */
  function syncActive() {
    var boxes = [gridEl, tableEl, resultsEl];
    boxes.forEach(function (box) {
      var nodes = box.querySelectorAll('[data-cp]');
      for (var i = 0; i < nodes.length; i++) {
        var cp = parseInt(nodes[i].getAttribute('data-cp'), 10);
        var on = cp === state.cp;
        if (nodes[i].classList.contains('is-active') !== on) {
          nodes[i].classList.toggle('is-active', on);
        }
      }
    });
  }

  /* --- 9. 主渲染 ---------------------------------------------------------- */

  function render() {
    var res = U.parseQuery(input.value);
    state.res = res;
    state.literal = res.literal || '';

    var target = -1;
    if (res.kind === 'cp') target = res.cp;
    else if (res.kind === 'text') {
      target = res.cp !== undefined ? res.cp : (splitCps(res.text)[0] || -1);
    }

    var st = statusFor(res);
    setStatus(st[0], st[1]);

    if (target >= 0) {
      state.cp = target;
      renderCard();
      renderGrid();
    } else {
      clearCard();
    }

    renderTable();
    renderSearch();

    if (prevBtn) prevBtn.disabled = state.cp <= 0;
    if (nextBtn) nextBtn.disabled = state.cp >= MAX_CP || state.cp < 0;
  }

  function clearCard() {
    state.cp = -1;
    glyphEl.textContent = '?';
    glyphEl.className = 'ul-glyph ul-glyph--empty';
    glyphCap.textContent = '';
    nameEl.textContent = '还没有查询';
    nameEl.className = 'ul-name ul-name--none';
    subEl.textContent = '在上面填一个字符，或 U+1F600 这样的码位';
    badgesEl.textContent = '';
    encEl.textContent = '';
    propsEl.textContent = '';
    gridEl.textContent = '';
    rangeEl.textContent = '';
    gridFoot.textContent = '先查一个字符，这里会铺出它所在的区块';
  }

  /* --- 10. 事件 ------------------------------------------------------------ */

  var renderSoon = util.debounce(render, 80);

  input.addEventListener('input', renderSoon);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      render();
    }
  });

  /* 通用复制按钮在 site.js 里按 data-copy-target 处理；这里是一行一个值，
     所以自己代理一遍，复用 `.value-row[data-copied]` 的反馈样式。 */
  encEl.addEventListener('click', function (e) {
    var row = e.target.closest ? e.target.closest('[data-copy-value]') : null;
    if (!row) return;
    util.copy(row.getAttribute('data-copy-value'), null);
    row.setAttribute('data-copied', 'true');
    clearTimeout(row._t);
    row._t = setTimeout(function () { row.removeAttribute('data-copied'); }, 1200);
  });

  /* 三处点选共用一套逻辑：找到最近的 [data-cp] 就切详情 */
  [gridEl, tableEl, resultsEl].forEach(function (box) {
    if (!box) return;
    box.addEventListener('click', function (e) {
      var node = e.target.closest ? e.target.closest('[data-cp]') : null;
      if (!node) return;
      select(parseInt(node.getAttribute('data-cp'), 10));
    });
  });

  function step(delta) {
    if (state.cp < 0) return;
    var cp = state.cp + delta;
    if (cp < 0 || cp > MAX_CP) return;
    select(cp);
  }

  if (prevBtn) prevBtn.addEventListener('click', function () { step(-1); });
  if (nextBtn) nextBtn.addEventListener('click', function () { step(1); });

  if (demoBtn) {
    demoBtn.addEventListener('click', function () {
      input.value = DEMO;
      render();
      input.focus();
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', function () {
      input.value = '';
      render();
      input.focus();
    });
  }

  /* --- 11. 常用字符胶囊 ---------------------------------------------------- */

  chipsEl.textContent = '';
  CHIPS.forEach(function (ch) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ul-chip';
    btn.textContent = ch;
    var info = U.info(ch.codePointAt(0));
    btn.setAttribute('title', 'U+' + hex(ch.codePointAt(0), 4) +
      (info && info.name ? ' ' + info.name : ''));
    btn.setAttribute('aria-label', btn.getAttribute('title'));
    btn.addEventListener('click', function () {
      input.value = ch;
      render();
      input.focus();
    });
    chipsEl.appendChild(btn);
  });

  /* --- 12. 首屏 ------------------------------------------------------------ */

  var versionBadge = document.getElementById('ul-version');
  if (versionBadge) versionBadge.textContent = 'Unicode ' + U.version;

  var dataVersion = document.getElementById('ul-data-version');
  if (dataVersion) {
    dataVersion.textContent = 'UCD ' + U.version + (U.date ? '（' + U.date + '）' : '');
  }

  if (searchFoot) {
    searchFoot.textContent = '名称来自 Unicode 字符库，共 ' + fmt(U.nameCount) +
      ' 条；汉字与谚文按规则命名，不在这张表里';
  }

  render();
})();
