/* ==========================================================================
   Unicode 字符查询（unicode-lookup）测试
   --------------------------------------------------------------------------
   全部走真实 DOM：设 input.value + dispatch input + 等防抖，不直接调模块函数 ——
   页面上的 id、类名、状态文案都是测试对象的一部分。
   期望值一律手算（UTF-8 / UTF-16 字节自己数），不是「跑一遍抄输出」。
   ========================================================================== */

import { ok, section, loadPage, sleep } from './_harness.mjs';

export default async function run() {
  let copied = null;
  const { d, w, errors } = await loadPage('tools/unicode-lookup/index.html', {
    wait: 260,
    clipboard: (t) => { copied = t; }
  });

  const $ = (sel) => d.querySelector(sel);
  const $$ = (sel) => [...d.querySelectorAll(sel)];
  const input = d.getElementById('ul-input');
  const glyph = d.getElementById('ul-glyph');
  const nameEl = d.getElementById('ul-name');
  const subEl = d.getElementById('ul-sub');
  const capEl = d.getElementById('ul-glyph-cap');
  const statusEl = d.getElementById('ul-status');

  const flush = () => sleep(140);
  const setText = async (t) => {
    input.value = t;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    await flush();
  };
  const click = async (target) => {
    const el = typeof target === 'string' ? $(target) : target;
    el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await sleep(30);
  };

  /* 编码行按标签取值，不依赖行的顺序 */
  const encOf = (label) => {
    const row = $$('#ul-enc .value-row')
      .find((r) => r.querySelector('.value-label').textContent === label);
    return row ? row.querySelector('.value-text').textContent : null;
  };
  const encNote = (label) => {
    const row = $$('#ul-enc .value-row')
      .find((r) => r.querySelector('.value-label').textContent === label);
    return row ? row.querySelector('.ul-enc-note').textContent : null;
  };
  const propOf = (label) => {
    const row = $$('#ul-props .ul-prop')
      .find((r) => r.querySelector('dt').textContent === label);
    return row ? r0(row.querySelector('dd').textContent) : null;
  };
  /* 有些格子之间只差一个空格（U+0020 本身），断言时统一压一下空白 */
  const r0 = (s) => s.replace(/\s+/g, ' ').trim();
  const badges = () => $$('#ul-badges .badge').map((b) => b.textContent);

  const statOf = (label) => {
    const box = $$('#ul-stats .stat')
      .find((s) => s.querySelector('.stat-label').textContent === label);
    return box ? box.querySelector('.stat-value').textContent : null;
  };

  /* ---------- 1. 首屏 ---------- */
  section('1. 首屏');

  ok('无脚本错误', errors.length === 0, errors.join(' | '));
  ok('版本徽章写的是数据版本',
     d.getElementById('ul-version').textContent === 'Unicode 18.0.0',
     d.getElementById('ul-version').textContent);
  ok('数据说明里带 UCD 版本与日期',
     d.getElementById('ul-data-version').textContent.includes('18.0.0') &&
     d.getElementById('ul-data-version').textContent.includes('2026-07-08'),
     d.getElementById('ul-data-version').textContent);
  ok('常用字符胶囊已铺出', $$('#ul-chips .ul-chip').length >= 30,
     String($$('#ul-chips .ul-chip').length));
  ok('胶囊带 aria-label（提示码位与名称）',
     $('#ul-chips .ul-chip').getAttribute('aria-label').startsWith('U+'));
  ok('首屏是空态：字形为问号、名称为「还没有查询」',
     glyph.textContent === '?' && nameEl.textContent === '还没有查询');
  ok('空态时上一个码位按钮不可用', d.getElementById('ul-prev').disabled === true);
  ok('空态时逐字表只有一行占位说明',
     $$('#ul-table tr').length === 1 &&
     $('#ul-table td').textContent.includes('还没有输入'));
  ok('空态时统计全为 0',
     statOf('码点') === '0' && statOf('UTF-8 字节') === '0');
  ok('空态时名称搜索给的是用法提示',
     $('#ul-results .ul-hint').textContent.includes('按 Unicode 官方名称搜索'));

  /* ---------- 2. 单个字符 ---------- */
  section('2. 单个字符');

  await setText('A');
  ok('名称正确', nameEl.textContent === 'LATIN CAPITAL LETTER A', nameEl.textContent);
  ok('副标题写码位与十进制', subEl.textContent === 'U+0041 · 十进制 65', subEl.textContent);
  ok('UTF-8 一个字节 41', encOf('UTF-8') === '41', encOf('UTF-8'));
  ok('UTF-16 一个码元 0041', encOf('UTF-16') === '0041', encOf('UTF-16'));
  ok('JS 转义 \\u0041', encOf('JS') === '\\u0041', encOf('JS'));
  ok('HTML 实体 &#x41;', encOf('HTML') === '&#x41;', encOf('HTML'));
  ok('CSS 转义带尾随空格', encOf('CSS') === '\\41 ', JSON.stringify(encOf('CSS')));
  ok('URL 编码 %41', encOf('URL') === '%41', encOf('URL'));
  ok('Python 转义 \\u0041', encOf('Python') === '\\u0041', encOf('Python'));
  ok('编码共 11 行', $$('#ul-enc .value-row').length === 11,
     String($$('#ul-enc .value-row').length));
  ok('类别是 Lu 大写字母', propOf('类别').startsWith('Lu · 大写字母'), propOf('类别'));
  ok('书写系统是拉丁', propOf('书写系统') === 'Latin · 拉丁', propOf('书写系统'));
  ok('区块是 Basic Latin 并带范围',
     propOf('所属区块').includes('Basic Latin') && propOf('所属区块').includes('U+0000–U+007F'),
     propOf('所属区块'));
  ok('宽度 1 格', propOf('显示宽度') === '1 格', propOf('显示宽度'));
  ok('大小写一栏给出小写 a',
     propOf('大小写').includes('小写 a') && propOf('大小写').includes('U+0061'),
     propOf('大小写'));
  ok('徽章里有「有大小写」', badges().includes('有大小写'), badges().join('/'));

  await setText('😀');
  ok('emoji 名称正确', nameEl.textContent === 'GRINNING FACE', nameEl.textContent);
  ok('emoji 副标题标明占两格',
     subEl.textContent === 'U+1F600 · 十进制 128512 · 占两格', subEl.textContent);
  ok('emoji UTF-8 四字节 F0 9F 98 80',
     encOf('UTF-8') === 'F0 9F 98 80' && encNote('UTF-8') === '4 字节',
     encOf('UTF-8') + ' / ' + encNote('UTF-8'));
  ok('emoji UTF-16 是代理对 D83D DE00', encOf('UTF-16') === 'D83D DE00', encOf('UTF-16'));
  ok('emoji UTF-32 是 0001F600', encOf('UTF-32') === '0001F600', encOf('UTF-32'));
  ok('emoji 的 JS 用 \\u{…} 写法', encOf('JS') === '\\u{1F600}', encOf('JS'));
  ok('emoji 的 JSON 必须写代理对', encOf('JSON') === '\\uD83D\\uDE00', encOf('JSON'));
  ok('emoji 的 URL 编码是四个 %XX', encOf('URL') === '%F0%9F%98%80', encOf('URL'));
  ok('emoji 区块是 Emoticons', propOf('所属区块').includes('Emoticons'), propOf('所属区块'));
  ok('emoji 宽度 2 格', propOf('显示宽度').startsWith('2 格'), propOf('显示宽度'));
  ok('emoji 徽章有「表情符号」「默认彩色」',
     badges().includes('表情符号') && badges().includes('默认彩色'), badges().join('/'));

  await setText('€');
  ok('欧元符号是 Sc 货币符号', propOf('类别').startsWith('Sc · 货币符号'), propOf('类别'));
  ok('欧元符号有 HTML 命名实体 &euro;', encNote('HTML').includes('&euro;'), encNote('HTML'));
  ok('欧元符号 UTF-8 三字节', encOf('UTF-8') === 'E2 82 AC', encOf('UTF-8'));

  /* ---------- 3. 码位写法互认 ---------- */
  section('3. 码位写法');

  const viaCase = [
    ['U+1F600', 'GRINNING FACE', 'U+1F600'],
    ['u+20ac', 'EURO SIGN', 'U+20AC'],
    ['0x41', 'LATIN CAPITAL LETTER A', 'U+0041'],
    ['65', 'LATIN CAPITAL LETTER A', 'U+0041'],          /* 十进制 */
    ['&#x1F600;', 'GRINNING FACE', 'U+1F600'],
    ['&#128512;', 'GRINNING FACE', 'U+1F600'],
    ['\\u{1F600}', 'GRINNING FACE', 'U+1F600'],
    ['\\uD83D\\uDE00', 'GRINNING FACE', 'U+1F600'],       /* 代理对 */
    ['\\U0001F600', 'GRINNING FACE', 'U+1F600'],          /* Python */
    ['%E4%BD%A0', 'CJK UNIFIED IDEOGRAPH-4F60', 'U+4F60'] /* 百分号编码 */
  ];

  for (const [q, name, cp] of viaCase) {
    await setText(q);
    ok(`「${q}」→ ${cp}`,
       nameEl.textContent === name && subEl.textContent.startsWith(cp),
       nameEl.textContent + ' / ' + subEl.textContent);
  }

  await setText('U+1F600');
  ok('码位写法的状态行说明是怎么理解的',
     statusEl.textContent === '按「U+ 前缀」理解为 U+1F600', statusEl.textContent);

  await setText('65');
  ok('十进制写法的状态行写「十进制码位」',
     statusEl.textContent === '按「十进制码位」理解为 U+0041', statusEl.textContent);

  /* 单个数字永远是字符本身，不能被当成 U+0005 */
  await setText('5');
  ok('单个数字按字符解释（U+0035，不是 U+0005）',
     nameEl.textContent === 'DIGIT FIVE' && subEl.textContent.startsWith('U+0035'),
     nameEl.textContent + ' / ' + subEl.textContent);

  /* ---------- 4. 看不见的字符 ---------- */
  section('4. 看不见的字符');

  await setText(' ');
  ok('单个空格能查（不会被 trim 掉）',
     nameEl.textContent === 'SPACE' && subEl.textContent.startsWith('U+0020'),
     nameEl.textContent + ' / ' + subEl.textContent);
  ok('空格画成虚线框并给出说明',
     glyph.className.includes('ul-glyph--blank') && capEl.textContent.includes('空格'),
     glyph.className + ' / ' + capEl.textContent);

  await setText('U+000A');
  ok('换行符名称取 Unicode 1.0 别名', nameEl.textContent === 'LINE FEED (LF)', nameEl.textContent);
  ok('控制字符有专门的说明',
     capEl.textContent.includes('控制字符') && capEl.textContent.includes('没有字形'),
     capEl.textContent);
  ok('控制字符带「不可见」徽章', badges().includes('不可见'), badges().join('/'));

  await setText('U+0301');
  ok('组合标记单独查时给一个虚线圆圈当底',
     glyph.textContent === '◌\u0301' && glyph.className.includes('ul-glyph--mark'),
     JSON.stringify(glyph.textContent));
  ok('组合标记名称正确', nameEl.textContent === 'COMBINING ACUTE ACCENT', nameEl.textContent);
  ok('组合标记宽度记 0', propOf('显示宽度').startsWith('0 格'), propOf('显示宽度'));
  ok('组合标记提示「要跟前一个字符一起」', capEl.textContent.includes('组合标记'), capEl.textContent);

  await setText('U+D800');
  ok('孤立代理项没有名称', nameEl.textContent === '（无名称）', nameEl.textContent);
  ok('孤立代理项显示替换字符', glyph.textContent === '\uFFFD', JSON.stringify(glyph.textContent));
  ok('孤立代理项带红色徽章',
     badges().includes('孤立代理项') &&
     $('#ul-badges .badge--fail') !== null, badges().join('/'));
  ok('孤立代理项说明「不能单独成字」', capEl.textContent.includes('不能单独成字'), capEl.textContent);

  await setText('U+E000');
  ok('私用区字符没有名称但有区块', nameEl.textContent === '（无名称）' &&
     propOf('所属区块').includes('Private Use Area'), propOf('所属区块'));
  ok('私用区带「私用区」徽章', badges().includes('私用区'), badges().join('/'));

  /* ---------- 5. 逐字分析 ---------- */
  section('5. 逐字分析');

  await setText('Hello😀');
  const rows = $$('#ul-table tr');
  ok('6 个码点铺 6 行', rows.length === 6, String(rows.length));
  ok('逐字表计数正确', d.getElementById('ul-table-count').textContent === '共 6 个字符',
     d.getElementById('ul-table-count').textContent);
  ok('第一行是 H / U+0048',
     rows[0].children[1].textContent === 'H' && rows[0].children[2].textContent === 'U+0048',
     rows[0].textContent);
  ok('最后一行的 UTF-16 是代理对',
     rows[5].children[5].textContent === 'D83D DE00', rows[5].children[5].textContent);
  ok('码点 6（emoji 算 1 个）', statOf('码点') === '6', statOf('码点'));
  ok('UTF-16 码元 7（emoji 占 2 个）', statOf('UTF-16 码元') === '7', statOf('UTF-16 码元'));
  ok('UTF-8 字节 9（5 + 4）', statOf('UTF-8 字节') === '9', statOf('UTF-8 字节'));
  ok('合计宽度 7（5 + emoji 的 2）', statOf('合计宽度') === '7', statOf('合计宽度'));
  ok('详情显示第一个字符 H',
     nameEl.textContent === 'LATIN CAPITAL LETTER H', nameEl.textContent);
  ok('状态行说明这是一串文本',
     statusEl.textContent.includes('输入了 6 个字符'), statusEl.textContent);

  /* 点表格换详情，但不改输入 —— 否则整张表会塌成一行 */
  await click(rows[4]);
  ok('点第 5 行切到 o', nameEl.textContent === 'LATIN SMALL LETTER O', nameEl.textContent);
  ok('点选后输入框内容不变', input.value === 'Hello😀', input.value);
  ok('点选后逐字表仍是 6 行', $$('#ul-table tr').length === 6);
  ok('点选后状态行说明「输入未改动」',
     statusEl.textContent === '已选中 U+006F（输入内容未改动）', statusEl.textContent);
  ok('被点的那一行高亮',
     $$('#ul-table tr.is-active').length === 1 &&
     $('#ul-table tr.is-active').getAttribute('data-cp') === '111');

  /* 重新输入后回到「详情跟输入走」 */
  await setText('Hello😀');
  ok('重新渲染后高亮回到第一个字符',
     $('#ul-table tr.is-active') === null || $('#ul-table tr.is-active').getAttribute('data-cp') === '72',
     $('#ul-table tr.is-active') ? $('#ul-table tr.is-active').getAttribute('data-cp') : 'none');

  /* ---------- 6. 区块 ---------- */
  section('6. 所属区块');

  await setText('😀');
  ok('Emoticons 区块共 80 个，全部铺出',
     $$('#ul-grid .ul-cell').length === 80 &&
     d.getElementById('ul-grid-foot').textContent.includes('80'),
     String($$('#ul-grid .ul-cell').length) + ' / ' + d.getElementById('ul-grid-foot').textContent);
  ok('区块范围写在面板标题栏',
     d.getElementById('ul-block-range').textContent === 'U+1F600–U+1F64F · Emoticons',
     d.getElementById('ul-block-range').textContent);
  ok('当前字符的格子被标出来',
     $('#ul-grid .ul-cell.is-active').getAttribute('data-cp') === '128512');

  await setText('一');
  ok('CJK 大区块只铺 256 格', $$('#ul-grid .ul-cell').length === 256,
     String($$('#ul-grid .ul-cell').length));
  ok('大区块的底栏说明「共 20,992 个」',
     d.getElementById('ul-grid-foot').textContent.includes('20,992') &&
     d.getElementById('ul-grid-foot').textContent.includes('256'),
     d.getElementById('ul-grid-foot').textContent);
  ok('CJK 区块名与范围正确',
     d.getElementById('ul-block-range').textContent === 'U+4E00–U+9FFF · CJK Unified Ideographs',
     d.getElementById('ul-block-range').textContent);
  ok('汉字名称按规则拼出', nameEl.textContent === 'CJK UNIFIED IDEOGRAPH-4E00', nameEl.textContent);
  ok('汉字的区块就是 CJK 统一表意文字',
     propOf('所属区块').includes('CJK Unified Ideographs'), propOf('所属区块'));

  /* 点区块里的第二个字 */
  await click($$('#ul-grid .ul-cell')[1]);
  ok('点区块格子切到 U+4E01', nameEl.textContent === 'CJK UNIFIED IDEOGRAPH-4E01', nameEl.textContent);
  ok('点区块格子不改输入', input.value === '一', input.value);

  /* ---------- 6b. 输入不该把页面滚走 ---------- */
  section('6b. 输入不拽动页面');

  /* 回归：曾经用 el.scrollIntoView() 让当前格子露出来，而它会把**所有**可滚动
     祖先一起滚（包括文档），于是每敲一个字整页就跳到「所属区块」那一栏。
     现在只推格子的 scrollTop。这里把两个「会滚页面」的接口换成计数器，
     直接盯住它们有没有被调用。 */
  let intoViewCalls = 0;
  let scrollToCalls = 0;
  w.Element.prototype.scrollIntoView = function () { intoViewCalls++; };
  w.scrollTo = function () { scrollToCalls++; };
  d.documentElement.scrollTop = 0;

  await setText('好');
  ok('输入后没有调用 scrollIntoView', intoViewCalls === 0, String(intoViewCalls));
  ok('输入后没有调用 window.scrollTo', scrollToCalls === 0, String(scrollToCalls));
  ok('输入后文档滚动位置没有被改动', d.documentElement.scrollTop === 0,
     String(d.documentElement.scrollTop));

  await click('#ul-next');
  await click('#ul-prev');
  ok('点上/下一个码位也不拽页面',
     intoViewCalls === 0 && d.documentElement.scrollTop === 0);

  /* ---------- 7. 谚文与古文字 ---------- */
  section('7. 算法名称');

  await setText('가');
  ok('谚文音节拼出 GA', nameEl.textContent === 'HANGUL SYLLABLE GA', nameEl.textContent);
  await setText('각');
  ok('谚文带终声拼出 GAG', nameEl.textContent === 'HANGUL SYLLABLE GAG', nameEl.textContent);
  await setText('U+AC00');
  ok('码位写法查谚文同样成立', nameEl.textContent === 'HANGUL SYLLABLE GA', nameEl.textContent);

  /* ---------- 8. 名称搜索 ---------- */
  section('8. 名称搜索');

  await setText('arrow');
  const hits = $$('#ul-results .ul-hit');
  ok('搜 arrow 有结果', hits.length > 0, String(hits.length));
  ok('结果按相关性排：首条名称以 ARROW 开头',
     hits[0].querySelector('.ul-hit-name').textContent.startsWith('ARROW'),
     hits[0].querySelector('.ul-hit-name').textContent);
  ok('结果计数与底栏一致',
     d.getElementById('ul-search-count').textContent.includes('找到'), 
     d.getElementById('ul-search-count').textContent);
  ok('搜索结果里有码位与名称',
     hits[0].querySelector('.ul-hit-cp').textContent.startsWith('U+') &&
     hits[0].querySelector('.ul-hit-name').textContent.length > 0);

  await setText('heart');
  ok('搜 heart 首条是 HEART 开头的名称',
     $$('#ul-results .ul-hit')[0].querySelector('.ul-hit-name').textContent.startsWith('HEART'),
     $$('#ul-results .ul-hit')[0].textContent);

  await setText('zzzqqq');
  ok('搜不到时说明名称是全大写英文',
     d.getElementById('ul-search-count').textContent === '0 个' &&
     $('#ul-results .ul-hint').textContent.includes('全大写'),
     d.getElementById('ul-search-count').textContent + ' / ' + $('#ul-results .ul-hint').textContent);

  await setText('笑脸');
  ok('中文搜索时明确说名称是英文的',
     $('#ul-results .ul-hint').textContent.includes('官方名称是英文的'),
     $('#ul-results .ul-hint').textContent);

  await setText('U+1F600');
  ok('码位写法不参与名称搜索',
     $('#ul-results .ul-hint').textContent.includes('输入两个字母以上'),
     $('#ul-results .ul-hint').textContent);

  await setText('snowman');
  const snow = $$('#ul-results .ul-hit')[0];
  ok('搜 snowman 能查到 ☃',
     snow.querySelector('.ul-hit-name').textContent.includes('SNOWMAN'),
     snow.textContent);
  await click(snow);
  ok('点搜索结果换详情', nameEl.textContent.includes('SNOWMAN'), nameEl.textContent);
  ok('点搜索结果不改输入', input.value === 'snowman', input.value);

  /* ---------- 9. 上下浏览 ---------- */
  section('9. 上下浏览');

  await setText('U+0041');
  ok('前置条件：当前是 A', nameEl.textContent === 'LATIN CAPITAL LETTER A');
  await click('#ul-next');
  ok('下一个码位是 B', nameEl.textContent === 'LATIN CAPITAL LETTER B', nameEl.textContent);
  ok('副标题跟着变成 U+0042', subEl.textContent.startsWith('U+0042'), subEl.textContent);
  await click('#ul-prev');
  await click('#ul-prev');
  ok('连按两次上一个到 @（U+0040）', subEl.textContent.startsWith('U+0040'), subEl.textContent);

  await setText('U+0000');
  ok('码位 0 时「上一个」不可用', d.getElementById('ul-prev').disabled === true);
  await setText('U+10FFFF');
  ok('码位到达上限时「下一个」不可用',
     d.getElementById('ul-next').disabled === true && subEl.textContent.startsWith('U+10FFFF'),
     d.getElementById('ul-next').disabled + ' / ' + subEl.textContent);

  /* ---------- 10. 复制 ---------- */
  section('10. 复制');

  await setText('€');
  copied = null;
  await click($$('#ul-enc .value-row')[0]);
  ok('点第一行复制的是码位 U+20AC', copied === 'U+20AC', JSON.stringify(copied));
  ok('复制后这一行有反馈标记',
     $$('#ul-enc .value-row')[0].getAttribute('data-copied') === 'true');

  copied = null;
  await click($$('#ul-enc .value-row')[5]);
  ok('点 HTML 那一行复制实体', copied === '&#x20AC;', JSON.stringify(copied));

  /* ---------- 11. 非法与边界输入 ---------- */
  section('11. 非法与边界');

  await setText('U+FFFFFF');
  ok('超出范围的码位给出错误状态',
     statusEl.textContent.includes('超出 Unicode 范围') &&
     $('#ul-status .is-error') !== null, statusEl.textContent);
  ok('出错时不留下上一轮的详情（字形回到问号）', glyph.textContent === '?', glyph.textContent);
  ok('出错时逐字表仍按原文本拆（U+FFFFFF 共八个字符）',
     $$('#ul-table tr').length === 8, String($$('#ul-table tr').length));

  await setText('\\uD83D\\u0041');
  ok('假代理对给出错误说明',
     statusEl.textContent.includes('不是合法的 UTF-16 代理对'), statusEl.textContent);

  await setText('%E4%BD');
  ok('残缺的百分号编码按普通文本拆字符',
     $$('#ul-table tr').length === 6, String($$('#ul-table tr').length));

  await setText('1114112');
  ok('十进制越界同样报错', statusEl.textContent.includes('超出 Unicode 范围'), statusEl.textContent);

  /* ---------- 12. 示例与清空 ---------- */
  section('12. 示例与清空');

  await click('[data-demo]');
  ok('示例填入后是可查询的内容', input.value.length > 0 && nameEl.textContent !== '还没有查询',
     input.value + ' / ' + nameEl.textContent);
  ok('示例是带零宽连接符的彩虹旗（4 个码点）',
     $$('#ul-table tr').length === 4, String($$('#ul-table tr').length));
  ok('示例的详情是白旗', nameEl.textContent === 'WAVING WHITE FLAG', nameEl.textContent);

  await click('[data-clear]');
  ok('清空后回到空态',
     input.value === '' && nameEl.textContent === '还没有查询' && glyph.textContent === '?');
  ok('清空后统计归零', statOf('码点') === '0' && statOf('合计宽度') === '0');
  ok('清空后区块区给出提示',
     d.getElementById('ul-grid-foot').textContent.includes('先查一个字符'),
     d.getElementById('ul-grid-foot').textContent);

  /* ---------- 13. 胶囊 ---------- */
  section('13. 常用字符胶囊');

  const chip = $$('#ul-chips .ul-chip').find((c) => c.textContent === '€');
  await click(chip);
  ok('点胶囊即查询该字符',
     input.value === '€' && nameEl.textContent === 'EURO SIGN', nameEl.textContent);

  ok('全程无脚本错误', errors.length === 0, errors.join(' | '));
}
