/* ==========================================================================
   二维码识别共用模块（js/qr-decode.js）
   --------------------------------------------------------------------------
   这个模块的价值是「一张图里的多个二维码都能找出来」。而 jsQR 本身
   一次只返回一个码 —— 图里有两个以上时，它会把不同码的定位图案当成
   同一个码的三个角，整图直接读不出来。所以套件的重点不是「能不能解出一个」，
   而是**多码场景一个都不能漏、也不能重复**。

   做法：用内置的 qrcode-generator 造出已知内容的码，按不同排布画进
   一张像素图（不经过 canvas —— 本模块一行 canvas 代码都没有，正是为了
   能在 jsdom 里直接跑），再把结果与预期内容逐个比对。

   断言里刻意用「内容集合 + 数量」而不是「第几个是什么」：
   扫描顺序是实现的细节，内容齐全才是需求。
   ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ok, section, ROOT } from './_harness.mjs';

/* --- 加载被测模块与被用作「生成器」的库 --------------------------------- */

function loadModule(file, globalName) {
  const w = {};
  new Function('window', fs.readFileSync(path.join(ROOT, file), 'utf8'))(w);
  if (!w.TOOLBOX || !w.TOOLBOX[globalName]) {
    throw new Error(file + ' 没有导出 TOOLBOX.' + globalName);
  }
  return w;
}

const decodeWin = loadModule('js/qr-decode.js', 'qrDecode');
const QRD = decodeWin.TOOLBOX.qrDecode;

/* qrcode-generator 的 UMD 产物在文件顶部就是 `var qrcode = …`，靠「顶层 var
   自动成为全局属性」挂到 window 上。`new Function(...)(w)` 里的 var 只是函数
   局部变量，挂不出去 —— 必须用 vm.createContext 建一个真正的全局对象。 */
function runInNewGlobal(file) {
  const ctx = { module: undefined, exports: undefined, define: undefined };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), ctx);
  return ctx;
}

function loadQrcode() {
  const g = runInNewGlobal('js/vendor/qrcode.umd.js');
  const q = g.qrcode;
  if (typeof q !== 'function') throw new Error('qrcode.umd.js 没有导出 qrcode');
  q.stringToBytes = q.stringToBytesFuncs['UTF-8'];
  return q;
}

const qrcode = loadQrcode();

/* --- jsQR 也要装到被测模块的 window 上 --------------------------------- */

function installLib() {
  const g = runInNewGlobal('js/vendor/jsqr.umd.js');
  if (typeof g.jsQR !== 'function') throw new Error('jsqr.umd.js 没有导出 jsQR');
  decodeWin.jsQR = g.jsQR;
  return g.jsQR;
}

/* --- 造图 --------------------------------------------------------------- */

function blank(w, h, fill) {
  const v = fill == null ? 255 : fill;
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < a.length; i += 4) {
    a[i] = a[i + 1] = a[i + 2] = v;
    a[i + 3] = 255;
  }
  return a;
}

function codeOf(text, ec) {
  const q = qrcode(0, ec || 'M');
  q.addData(text);
  q.make();
  return q;
}

/** 把一个码画进像素数组；(ox, oy) 是矩阵左上角（不含留白） */
function draw(img, W, H, q, cell, ox, oy, fg, bg) {
  const n = q.getModuleCount();
  const dark = fg == null ? 0 : fg;
  const light = bg == null ? 255 : bg;

  /* 先把这块铺成浅色，模拟真实图片里的留白 */
  const pad = cell * 4;
  for (let y = Math.max(0, oy - pad); y < Math.min(H, oy + n * cell + pad); y++) {
    for (let x = Math.max(0, ox - pad); x < Math.min(W, ox + n * cell + pad); x++) {
      const o = (y * W + x) * 4;
      img[o] = img[o + 1] = img[o + 2] = light;
      img[o + 3] = 255;
    }
  }

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!q.isDark(r, c)) continue;
      for (let dy = 0; dy < cell; dy++) {
        for (let dx = 0; dx < cell; dx++) {
          const x = ox + c * cell + dx;
          const y = oy + r * cell + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const o = (y * W + x) * 4;
          img[o] = img[o + 1] = img[o + 2] = dark;
          img[o + 3] = 255;
        }
      }
    }
  }
}

/**
 * 造一张场景图。
 * @param {object} sc { w, h, texts, cell, pos, fg, bg, canvasFill }
 */
function scene(sc) {
  const W = sc.w, H = sc.h;
  const img = blank(W, H, sc.canvasFill);
  const codes = sc.texts.map((t) => codeOf(t));
  codes.forEach((q, i) => {
    const p = sc.pos[i];
    draw(img, W, H, q, sc.cell || 4, p[0], p[1], sc.fg, sc.bg);
  });
  return { data: img, width: W, height: H };
}

/** 抽取「解出内容」的多重集，便于比对（不关心顺序） */
const bag = (list) => {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return m;
};
const sameBag = (a, b) => {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
};

/* --- 套件 --------------------------------------------------------------- */

export default async function run() {
  installLib();

  const scan = QRD.scan;

  section('1. 基本：单个二维码');
  {
    const img = scene({
      w: 400, h: 300, cell: 5,
      texts: ['https://example.com/hello'],
      pos: [[100, 60]]
    });
    const r = scan(img);
    ok('解出 1 个', r.codes.length === 1, JSON.stringify(r.codes.map((c) => c.text)));
    ok('内容与原文一致', r.codes[0].text === 'https://example.com/hello',
      JSON.stringify(r.codes[0] && r.codes[0].text));
    ok('给出了版本号', r.codes[0].version > 0, String(r.codes[0].version));
    ok('给出了矩形位置与尺寸', r.codes[0].rect.w > 0 && r.codes[0].rect.h > 0,
      JSON.stringify(r.codes[0].rect));
    ok('rect 落在原图范围内',
      r.codes[0].rect.x >= 0 && r.codes[0].rect.y >= 0 &&
      r.codes[0].rect.x + r.codes[0].rect.w <= img.width + 1 &&
      r.codes[0].rect.y + r.codes[0].rect.h <= img.height + 1,
      JSON.stringify(r.codes[0].rect));
  }

  section('2. 多码：一张图里放好几个');
  {
    /* 2×2 网格。这是 jsQR 单次调用必然失败的排布 ——
       整图解码会返回 null，所以这条是「切框逻辑真的起作用了」的证据。 */
    const texts = ['https://example.com/a', '你好世界', 'WIFI:T:WPA;S:Net;P:pw;;', '第四段'];
    const img = scene({
      w: 360, h: 360, cell: 4,
      texts,
      pos: [[24, 24], [184, 24], [24, 184], [184, 184]]
    });

    const whole = decodeWin.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
    ok('前提：jsQR 整图直接解不出来（所以必须自己切框）', whole === null,
      whole ? '整图竟然解出了 ' + JSON.stringify(whole.data) : '');

    const r = scan(img);
    ok('2×2 四个码全部解出', r.codes.length === 4, JSON.stringify(r.codes.map((c) => c.text)));
    ok('内容集合完全一致', sameBag(bag(r.codes.map((c) => c.text)), bag(texts)),
      JSON.stringify(r.codes.map((c) => c.text)));
    ok('序号是 1..n', r.codes.every((c, i) => c.index === i + 1));
  }

  section('3. 多码：横排、竖排、大小不一');
  {
    const texts = ['小', 'https://example.com/a/much/longer/path?x=1&y=2', '中间那个'];
    const img = scene({
      w: 660, h: 240, cell: 4,
      texts,
      pos: [[24, 40], [250, 40], [500, 40]]
    });
    const r = scan(img);
    ok('横排三个全部解出', sameBag(bag(r.codes.map((c) => c.text)), bag(texts)),
      JSON.stringify(r.codes.map((c) => c.text)));
    ok('顺序按从左到右', r.codes.length === 3 &&
      r.codes[0].rect.x < r.codes[1].rect.x && r.codes[1].rect.x < r.codes[2].rect.x,
      JSON.stringify(r.codes.map((c) => Math.round(c.rect.x))));
  }

  section('4. 多码：九宫格（9 个）');
  {
    const texts = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];
    const pos = [];
    for (let rw = 0; rw < 3; rw++) {
      for (let c = 0; c < 3; c++) pos.push([16 + c * 160, 16 + rw * 160]);
    }
    const img = scene({ w: 480, h: 480, cell: 3, texts, pos });
    const r = scan(img);
    ok('九宫格 9 个全部解出', sameBag(bag(r.codes.map((c) => c.text)), bag(texts)),
      r.codes.length + ' 个：' + JSON.stringify(r.codes.map((c) => c.text)));
    ok('结果没有重复', new Set(r.codes.map((c) => c.text)).size === r.codes.length);
  }

  section('5. 斜着摆的两个码（投影会给出一个包住两者的大框）');
  {
    const texts = ['diagonal-A', 'diagonal-B'];
    const img = scene({ w: 420, h: 420, cell: 4, texts, pos: [[40, 40], [230, 230]] });
    const r = scan(img);
    ok('两个都解出（靠框内继续细分）', sameBag(bag(r.codes.map((c) => c.text)), bag(texts)),
      JSON.stringify(r.codes.map((c) => c.text)));
  }

  section('6. 反色码（浅色模块 + 深色底）');
  {
    const img = scene({
      w: 400, h: 400, cell: 5, canvasFill: 0,
      texts: ['https://inverted.example/'],
      pos: [[70, 70]], fg: 255, bg: 0
    });
    const r = scan(img);
    ok('反色码也能解出', r.codes.length === 1 && r.codes[0].text === 'https://inverted.example/',
      JSON.stringify(r.codes.map((c) => c.text)));
    ok('标出了这是反色码', r.codes.length === 1 && r.codes[0].inverted === true,
      String(r.codes[0] && r.codes[0].inverted));
  }

  section('7. 大图：需要升级扫描尺寸才认得出的小码');
  {
    /* 一张 3000×2000 的图，码只占 300 像素。首轮按 1600 边长缩下去后
       这个码只剩 160 像素左右（版本 2 的码约 25 模块 → 每模块 6 像素），
       仍然可读；但再小一档就不行了。这里验证「升级扫描」真的会发生。 */
    const img = scene({
      w: 3000, h: 2000, cell: 10,
      texts: ['https://tiny-in-huge.example/'],
      pos: [[1400, 900]]
    });
    const r = scan(img);
    ok('大图里的小码能解出', r.codes.length === 1 &&
      r.codes[0].text === 'https://tiny-in-huge.example/',
      JSON.stringify(r.codes.map((c) => c.text)));
    ok('坐标按比例换算回了原图尺寸（rect 落在右下区域，不是左上角）',
      r.codes.length === 1 && r.codes[0].rect.x > 1000,
      JSON.stringify(r.codes[0] && r.codes[0].rect));
  }

  section('8. 没有码的图不该崩、也不该瞎报');
  {
    const W = 400, H = 300;
    const img = { data: blank(W, H), width: W, height: H };
    /* 画一条深色横杠，它有「深色像素」但显然不是二维码 */
    for (let y = 100; y < 130; y++) {
      for (let x = 60; x < 340; x++) {
        const o = (y * W + x) * 4;
        img.data[o] = img.data[o + 1] = img.data[o + 2] = 30;
      }
    }
    const r = scan(img);
    ok('一条横杠不算二维码', r.codes.length === 0, JSON.stringify(r.codes.map((c) => c.text)));

    const white = { data: blank(300, 300), width: 300, height: 300 };
    ok('纯白图返回空', scan(white).codes.length === 0);

    const one = { data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 };
    let threw = null;
    try { scan(one); } catch (e) { threw = e; }
    ok('1×1 像素不抛异常', threw === null, threw && threw.message);
  }

  section('9. 输入校验');
  {
    let msg = '';
    try { scan(null); } catch (e) { msg = e.message; }
    ok('没有像素对象时明确报错', /像素对象/.test(msg), msg);

    let msg2 = '';
    try { scan({ data: new Uint8ClampedArray(4), width: 4, height: 4 }); } catch (e) { msg2 = e.message; }
    ok('数据长度与尺寸不符时明确报错', /长度与尺寸不符/.test(msg2), msg2);
  }

  section('10. crop：外扩补白、越界不崩');
  {
    const img = scene({ w: 200, h: 200, cell: 4, texts: ['x'], pos: [[40, 40]] });
    const c = QRD.crop(img, { x: 50, y: 50, w: 40, h: 40 }, 10);
    ok('外扩后尺寸正确', c.width === 60 && c.height === 60, c.width + '×' + c.height);
    ok('记录了偏移', c.offsetX === 40 && c.offsetY === 40, c.offsetX + ',' + c.offsetY);

    const edge = QRD.crop(img, { x: 0, y: 0, w: 10, h: 10 }, 30);
    ok('越界时不扩展到负数坐标', edge.offsetX === 0 && edge.offsetY === 0,
      edge.offsetX + ',' + edge.offsetY);
    ok('越界时抠出来的块仍以白填充', edge.data[0] === 255 && edge.data[1] === 255);
  }

  section('11. downsample：等比缩小');
  {
    const img = { data: blank(800, 400), width: 800, height: 400 };
    const s = QRD.downsample(img, 400);
    ok('长边收到 400', s.width === 400, String(s.width));
    ok('保持纵横比', s.height === 200, String(s.height));

    const same = QRD.downsample(img, 1600);
    ok('目标比原图大时原样返回', same === img);
  }

  section('12. 内容类型判别');
  {
    const cases = [
      ['https://example.com', 'url'],
      ['http://a.b', 'url'],
      ['WIFI:T:WPA;S:net;P:pw;;', 'wifi'],
      ['BEGIN:VCARD\nFN:x\nEND:VCARD', 'vcard'],
      ['BEGIN:VEVENT\nSUMMARY:x\nEND:VEVENT', 'event'],
      ['otpauth://totp/x?secret=abc', 'otpauth'],
      ['mailto:a@b.c', 'email'],
      ['SMSTO:13800138000:hi', 'sms'],
      ['tel:13800138000', 'phone'],
      ['geo:39.9,116.4', 'geo'],
      ['就是一段普通文字', 'text'],
      ['', 'text']
    ];
    let bad = [];
    for (const [text, kind] of cases) {
      const got = QRD.classify(text);
      if (got.kind !== kind) bad.push(JSON.stringify(text) + ' → ' + got.kind + '（期望 ' + kind + '）');
    }
    ok('11 种输入都判对了类型', bad.length === 0, bad.join(' | '));
    ok('每种类型都有中文标签',
      cases.every(([t]) => (QRD.classify(t).label || '').length > 0));
  }

  section('13. 调用预算：病态图片不会无限细算');
  {
    /* 一整片随机黑白噪声。它会让投影切出很多框、每框又都解不出，
       正是最坏情况。断言「有上限」而不是「多快」。 */
    const W = 400, H = 400;
    const img = { data: blank(W, H), width: W, height: H };
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < img.data.length; i += 4) {
      const v = rnd() < 0.5 ? 0 : 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    }
    const r = scan(img);
    ok('噪声图上调用次数没超过上限', r.stats.calls <= QRD.MAX_CALLS,
      r.stats.calls + ' > ' + QRD.MAX_CALLS);
    ok('噪声图给出的码数不可能很多（噪声里没有真码）', r.codes.length <= 4,
      String(r.codes.length));
  }

  section('14. 去重：同一个码不该被报两次');
  {
    /* 单个大码占满整张图 —— 整图能解出，切框路径不该再补一遍 */
    const img = scene({ w: 400, h: 400, cell: 8, texts: ['only-once'], pos: [[40, 40]] });
    const r = scan(img);
    ok('只报一次', r.codes.length === 1, JSON.stringify(r.codes.map((c) => c.text)));
  }

  section('15. 结果结构完整');
  {
    const img = scene({ w: 300, h: 300, cell: 5, texts: ['struct'], pos: [[60, 60]] });
    const r = scan(img);
    const c = r.codes[0];
    ok('每项都有 text', typeof c.text === 'string');
    ok('每项都有 rect{x,y,w,h}',
      c.rect && typeof c.rect.x === 'number' && typeof c.rect.w === 'number');
    ok('每项都有 points 四个角', Array.isArray(c.points) && c.points.length === 4,
      c.points && c.points.length);
    ok('points 在原图坐标系里（非负、不超出太多）',
      c.points.every((p) => p.x >= -2 && p.y >= -2 &&
        p.x <= img.width + 2 && p.y <= img.height + 2),
      JSON.stringify(c.points));
    ok('stats 里有调用次数与扫描尺寸',
      typeof r.stats.calls === 'number' && r.stats.scanWidth > 0,
      JSON.stringify(r.stats));
  }
}
