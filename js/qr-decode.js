/* ==========================================================================
   qr-decode.js — 二维码识别（像素 → 文本），共用模块
   --------------------------------------------------------------------------
   和 qr-utils.js（矩阵 → 图形）互为反向。这里只处理「像素」这一层，
   不碰 DOM、不碰 canvas：拿到的永远是 { data, width, height } 这样的
   ImageData 形状的对象。好处是**可以在 Node 里直接跑测试** ——
   canvas 在 jsdom 里是 null，但本模块一行 canvas 代码都没有。

   API（window.TOOLBOX.qrDecode）：
     MAX_SCAN_SIDE / MAX_RETRY_SIDE / MIN_REGION_SIDE
     scan(image, opts)        识别一张图里的所有二维码
     crop(image, rect, pad)   抠一块（含外扩），返回新的 image 对象
     downsample(image, side)  等比缩小到最长边不超过 side
     classify(text)           判断内容类型（网址 / WiFi / 名片…）

     scan 返回 { codes, stats }，codes 每项：
       { text, bytes, version, rect, points, inverted }
       rect   —— 在原图坐标系里的位置（不是抠图后的局部坐标）
       points —— 四个角点，用于在预览图上画框

   设计取舍：
   1. **必须自己切图，不能指望库一次给出多个码。** jsQR 的 locate() 会把
      全图打分最高的三个定位图案当成「同一个码」的三个角，图里有两个以上
      二维码时，这三个角往往来自不同的码，于是整图解码直接失败（实测：
      2×2 排布四个码，整图返回 null，逐块解则全部正确）。所以流程是
      「整图先试一次（单码的常见情况，最快）→ 失败就切块逐个试」。
   2. **切块用「行 / 列深色像素密度投影」，不用固定滑窗。** 二维码内部
      深色像素密集，码与码之间为了能被扫描必然留白，所以「密集行区间 ×
      密集列区间」天然就是候选框。实测九宫格 9 个码只切出 9 个框、
      调用 10 次 jsQR；固定滑窗（256/320/440 三档都试了）在同场景下
      只能找到 1–3 个，因为窗口大小没法同时适配不同尺寸的码。
   3. **投影得到的框解不出时要继续细分。** 两个码斜着摆时，它们的行区间
      与列区间都会重叠，投影只能给出一个大框。所以框内解码失败会再切成
      四块（带重叠）递归试，深度有限（默认 2 层），并且全程有调用次数上限，
      避免病态图片把页面拖死。
   4. **阈值用 Otsu 自适应，不是写死 128。** 手机拍的图经常整体偏暗或
      偏亮，固定阈值下「深色模块」与「背景」会整片粘连，投影就切不出框。
   5. **反色（浅色模块 + 深色底）默认也试。** 这是真实存在的码
      （深色主题的截图、某些贴纸），jsQR 原生支持，代价只是失败时多扫一遍。
   ========================================================================== */
(function () {
  'use strict';

  var T = (window.TOOLBOX = window.TOOLBOX || {});

  /* 首轮扫描的最长边，以及找不到时的升级档位。
     实测（jsQR 1.4.0，本机 Node）：整图扫一次 1600 边长约 0.5s、2400 约 1.1s、
     3000 约 1.7s。一张普通手机照片缩到 1600 之后，常见尺寸的码都还认得出来，
     所以从 1600 起步；真是「小码藏在大图里」时才往上升，
     而不是一上来就按原图尺寸扫三秒。 */
  var SCAN_TIERS = [1600, 3200];
  /* 投影切出来的框，短边小于这个就不再尝试（比一个版本 1 的码还小） */
  var MIN_REGION_SIDE = 24;
  /* 一次 scan 里 jsQR 的最大调用次数，防止病态图片无休止细分 */
  var MAX_CALLS = 40;
  /* 抠图时向外扩的比例：jsQR 需要码四周留白（quiet zone）才能定位 */
  var MARGIN_RATIO = 0.35;

  /* --- 0. 像素小工具 ----------------------------------------------------- */

  /** BT.601 整数亮度，0–255。用整数乘加避免几十万次浮点运算 */
  function lum(r, g, b) {
    return (r * 77 + g * 150 + b * 29) >> 8;
  }

  function assertImage(img) {
    if (!img || !img.data || !img.width || !img.height) {
      throw new Error('qrDecode: 需要一个 { data, width, height } 的像素对象');
    }
    if (img.data.length < img.width * img.height * 4) {
      throw new Error('qrDecode: 像素数据长度与尺寸不符');
    }
    return img;
  }

  /**
   * 抠一块图，向外扩 pad 像素（越界部分补白）。
   * 返回 { data, width, height, offsetX, offsetY }。
   */
  function crop(img, rect, pad) {
    assertImage(img);
    pad = pad == null ? 0 : Math.round(pad);

    var x0 = Math.max(0, Math.floor(rect.x) - pad);
    var y0 = Math.max(0, Math.floor(rect.y) - pad);
    var x1 = Math.min(img.width, Math.ceil(rect.x + rect.w) + pad);
    var y1 = Math.min(img.height, Math.ceil(rect.y + rect.h) + pad);
    var w = Math.max(1, x1 - x0);
    var h = Math.max(1, y1 - y0);

    var out = new Uint8ClampedArray(w * h * 4);
    /* 先铺白（含 alpha）：越界区域必须是白，否则 jsQR 会在黑边上找定位图案 */
    for (var i = 0; i < out.length; i += 4) {
      out[i] = out[i + 1] = out[i + 2] = out[i + 3] = 255;
    }

    for (var y = 0; y < h; y++) {
      var sy = y0 + y;
      if (sy < 0 || sy >= img.height) continue;
      for (var x = 0; x < w; x++) {
        var sx = x0 + x;
        if (sx < 0 || sx >= img.width) continue;
        var s = (sy * img.width + sx) * 4;
        var d = (y * w + x) * 4;
        out[d] = img.data[s];
        out[d + 1] = img.data[s + 1];
        out[d + 2] = img.data[s + 2];
        out[d + 3] = 255;
      }
    }

    return { data: out, width: w, height: h, offsetX: x0, offsetY: y0 };
  }

  /**
   * 等比缩小到最长边不超过 side。
   * 用面积平均而不是最近邻 —— 缩小 3 倍以上时最近邻会把 1 像素宽的模块
   * 整个丢掉（抽样恰好落在白色格子上），二维码就变得不可读了。
   */
  function downsample(img, side) {
    assertImage(img);
    var longest = Math.max(img.width, img.height);
    if (!side || longest <= side) return img;

    var k = side / longest;
    var w = Math.max(1, Math.round(img.width * k));
    var h = Math.max(1, Math.round(img.height * k));
    var out = new Uint8ClampedArray(w * h * 4);

    for (var y = 0; y < h; y++) {
      var sy0 = Math.floor((y * img.height) / h);
      var sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * img.height) / h));
      for (var x = 0; x < w; x++) {
        var sx0 = Math.floor((x * img.width) / w);
        var sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * img.width) / w));

        var sr = 0, sg = 0, sb = 0, n = 0;
        for (var sy = sy0; sy < sy1 && sy < img.height; sy++) {
          var base = (sy * img.width) * 4;
          for (var sx = sx0; sx < sx1 && sx < img.width; sx++) {
            var o = base + sx * 4;
            sr += img.data[o];
            sg += img.data[o + 1];
            sb += img.data[o + 2];
            n++;
          }
        }
        if (!n) n = 1;

        var d = (y * w + x) * 4;
        out[d] = sr / n;
        out[d + 1] = sg / n;
        out[d + 2] = sb / n;
        out[d + 3] = 255;
      }
    }

    return { data: out, width: w, height: h, offsetX: 0, offsetY: 0 };
  }

  /* --- 1. Otsu 阈值 ------------------------------------------------------ */

  /**
   * 用大津法（Otsu）从灰度直方图里选一个把「深色 / 浅色」分得最开的值。
   * 全图纯色（没有对比度）时返回 -1，调用方据此直接判定「图里没有码」。
   */
  function otsuThreshold(img) {
    var hist = new Uint32Array(256);
    var n = img.width * img.height;
    var d = img.data;
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      hist[lum(d[o], d[o + 1], d[o + 2])]++;
    }

    var total = n, sum = 0, t;
    for (t = 0; t < 256; t++) sum += t * hist[t];

    var sumB = 0, wB = 0, best = -1, thr = -1;
    for (t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      var wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB;
      var mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }

    /* 直方图只有一个灰度级（全白 / 全黑）时 best 为 0，按「没有对比度」处理 */
    return best > 0 ? thr : -1;
  }

  /* --- 2. 投影切框 ------------------------------------------------------- */

  /**
   * 一维布尔序列 → 连续段。段长不足 minLen 的丢掉。
   * 收尾用「末尾补一个 false」而不是在循环里特判最后一项，
   * 免得漏掉一直持续到末尾的那一段。
   */
  function runs(flags, minLen) {
    var out = [];
    var start = -1;
    for (var i = 0; i <= flags.length; i++) {
      var on = i < flags.length && flags[i];
      if (on && start < 0) start = i;
      if (!on && start >= 0) {
        if (i - start >= minLen) out.push([start, i - 1]);
        start = -1;
      }
    }
    return out;
  }

  /**
   * 按行、列深色密度切出候选框。
   * 每行深色像素数超过 width * minRatio 就算「这一行有内容」，
   * 连续的行区间再按列切一次，得到矩形。
   */
  function projectRegions(img, opts) {
    var threshold = otsuThreshold(img);
    if (threshold < 0) return { regions: [], threshold: -1 };

    var w = img.width, h = img.height, d = img.data;
    var minRatio = opts.minRatio == null ? 0.008 : opts.minRatio;
    var minSide = opts.minSide == null ? MIN_REGION_SIDE : opts.minSide;

    /* 每行深色像素数 */
    var rowDark = new Uint32Array(h);
    var rowMin = Math.max(1, Math.floor(w * minRatio));
    for (var y = 0; y < h; y++) {
      var base = y * w * 4;
      var cnt = 0;
      for (var x = 0; x < w; x++) {
        var o = base + x * 4;
        if (lum(d[o], d[o + 1], d[o + 2]) <= threshold) cnt++;
      }
      rowDark[y] = cnt;
    }

    var rowFlags = new Array(h);
    for (y = 0; y < h; y++) rowFlags[y] = rowDark[y] >= rowMin;

    var regions = [];
    var rowRuns = runs(rowFlags, minSide);

    for (var r = 0; r < rowRuns.length; r++) {
      var y0 = rowRuns[r][0], y1 = rowRuns[r][1];
      var bandH = y1 - y0 + 1;

      /* 这一条带里，每列有多少深色像素 */
      var colDark = new Uint32Array(w);
      for (y = y0; y <= y1; y++) {
        var b2 = y * w * 4;
        for (x = 0; x < w; x++) {
          var o2 = b2 + x * 4;
          if (lum(d[o2], d[o2 + 1], d[o2 + 2]) <= threshold) colDark[x]++;
        }
      }

      var colMin = Math.max(1, Math.floor(bandH * minRatio));
      var colFlags = new Array(w);
      for (x = 0; x < w; x++) colFlags[x] = colDark[x] >= colMin;

      var colRuns = runs(colFlags, minSide);
      for (var c = 0; c < colRuns.length; c++) {
        regions.push({
          x: colRuns[c][0],
          y: y0,
          w: colRuns[c][1] - colRuns[c][0] + 1,
          h: bandH
        });
      }
    }

    return { regions: regions, threshold: threshold };
  }

  /* --- 3. 解码 ----------------------------------------------------------- */

  function readLib() {
    return typeof window.jsQR === 'function' ? window.jsQR : null;
  }

  /**
   * 对一块像素调一次 jsQR。
   * budget.calls 是整次 scan 共享的调用计数器（上限 MAX_CALLS）。
   */
  function decodePixels(pix, opts, budget) {
    var lib = readLib();
    if (!lib || budget.calls >= MAX_CALLS) return null;
    budget.calls++;

    var res;
    try {
      res = lib(pix.data, pix.width, pix.height, {
        inversionAttempts: opts.inversionAttempts || 'attemptBoth'
      });
    } catch (e) {
      return null;   /* 库内部偶尔会在畸形数据上抛错，不该让整个识别中断 */
    }
    if (!res || typeof res.data !== 'string') return null;

    /* jsQR 在「反色尝试」里解出来时，图形是白码黑底 —— 用结果里的
       location 判断不了，只能靠「解出来的内容在未反色时是否存在深色边框」…
       这里不去猜：反色与否对用户只影响提示文案，统一在 scan 里按
       「原图该区域深色占比低」推断。
    */
    return res;
  }

  /** 把 jsQR 的局部坐标结果换算成原图坐标 */
  function toResult(res, cropPix, labelRect, inverted) {
    var pts = null;
    var loc = res.location;
    if (loc) {
      pts = [
        { x: loc.topLeftCorner.x + cropPix.offsetX, y: loc.topLeftCorner.y + cropPix.offsetY },
        { x: loc.topRightCorner.x + cropPix.offsetX, y: loc.topRightCorner.y + cropPix.offsetY },
        { x: loc.bottomRightCorner.x + cropPix.offsetX, y: loc.bottomRightCorner.y + cropPix.offsetY },
        { x: loc.bottomLeftCorner.x + cropPix.offsetX, y: loc.bottomLeftCorner.y + cropPix.offsetY }
      ];
    }

    /* rect 用**四个角的外接框**，而不是被扫描的那块区域。
       整图一次就解出来时，区域是整个画布，直接拿它当位置会让预览图上
       画出一个占满全图的框 —— 看不出码到底在哪。角点是 jsQR 真正
       定位到的码边界，贴近得多；拿不到角点时才回落到区域。 */
    var rect = labelRect;
    if (pts) {
      var x0 = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
      var y0 = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
      var x1 = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
      var y1 = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
      /* 角点可能因为透视略小于实际码，外扩一点点让框把码圈住 */
      var padX = (x1 - x0) * 0.06;
      var padY = (y1 - y0) * 0.06;
      rect = {
        x: x0 - padX,
        y: y0 - padY,
        w: (x1 - x0) + padX * 2,
        h: (y1 - y0) + padY * 2
      };
    }

    return {
      text: res.data,
      bytes: res.binaryData || null,
      version: res.version || 0,
      rect: rect,
      points: pts,
      inverted: !!inverted
    };
  }

  /** 判断某块区域是不是「深色当背景」（反色码）。深色占比超过 55% 就算 */
  function looksInverted(pix, threshold) {
    if (threshold < 0) return false;
    var n = pix.width * pix.height;
    var dark = 0;
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      if (lum(pix.data[o], pix.data[o + 1], pix.data[o + 2]) <= threshold) dark++;
    }
    return dark / n > 0.55;
  }

  /** 把一个框切成四块（各向外重叠一点，避免正好切开某个码） */
  function quarters(rect) {
    var hw = Math.ceil(rect.w / 2);
    var hh = Math.ceil(rect.h / 2);
    var ox = Math.round(hw * 0.2);
    var oy = Math.round(hh * 0.2);

    var out = [
      { x: rect.x, y: rect.y, w: hw + ox, h: hh + oy },
      { x: rect.x + hw - ox, y: rect.y, w: rect.w - hw + ox, h: hh + oy },
      { x: rect.x, y: rect.y + hh - oy, w: hw + ox, h: rect.h - hh + oy },
      { x: rect.x + hw - ox, y: rect.y + hh - oy, w: rect.w - hw + ox, h: rect.h - hh + oy }
    ];

    var keep = [];
    for (var i = 0; i < out.length; i++) {
      var q = out[i];
      /* 夹到原图范围内，并丢掉过小的块 */
      var x0 = Math.max(0, q.x);
      var y0 = Math.max(0, q.y);
      var x1 = Math.min(rect.x + rect.w, q.x + q.w);
      var y1 = Math.min(rect.y + rect.h, q.y + q.h);
      if (x1 - x0 < MIN_REGION_SIDE || y1 - y0 < MIN_REGION_SIDE) continue;
      keep.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    return keep;
  }

  /**
   * 在一个框里找码：先整框试，失败就切四块递归。
   * 递归是必要的 —— 两个码斜着摆时投影只能给出一个包住两者的大框。
   */
  function collectFrom(img, rect, opts, budget, threshold, depth, out) {
    var pad = Math.round(Math.max(rect.w, rect.h) * opts.margin);
    var sub = crop(img, rect, pad);
    var res = decodePixels(sub, opts, budget);

    if (res) {
      out.push(toResult(res, sub, rect, looksInverted(sub, threshold)));
      return;
    }
    if (depth <= 0) return;

    var parts = quarters(rect);
    for (var i = 0; i < parts.length; i++) {
      if (budget.calls >= MAX_CALLS) return;
      collectFrom(img, parts[i], opts, budget, threshold, depth - 1, out);
    }
  }

  /** 同一内容 + 位置相近的结果只留一个（细分路径会重复解出同一个码） */
  function dedupe(list) {
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var cx = Math.round((it.rect.x + it.rect.w / 2) / 8);
      var cy = Math.round((it.rect.y + it.rect.h / 2) / 8);
      var key = it.text + '\u0000' + cx + ',' + cy;
      if (seen[key]) continue;
      seen[key] = 1;
      out.push(it);
    }
    return out;
  }

  /** 一轮完整识别（在给定像素上） */
  function scanPixels(img, opts, budget) {
    var codes = [];

    /* 先整图试一次：单码是最常见的情况，能省掉投影与多次调用 */
    var whole = decodePixels(img, opts, budget);
    if (whole) {
      var thr = otsuThreshold(img);
      codes.push(toResult(whole, { offsetX: 0, offsetY: 0 },
        { x: 0, y: 0, w: img.width, h: img.height }, looksInverted(img, thr)));
      return codes;
    }

    var proj = projectRegions(img, opts);
    if (!proj.regions.length) return codes;

    for (var i = 0; i < proj.regions.length; i++) {
      if (budget.calls >= MAX_CALLS) break;
      collectFrom(img, proj.regions[i], opts, budget, proj.threshold, opts.depth, codes);
    }
    return codes;
  }

  /**
   * 识别一张图里的所有二维码。
   *
   * @param {object} image  { data, width, height }（ImageData 或同形状对象）
   * @param {object} [opts]
   *        inversionAttempts  'attemptBoth'（默认）| 'dontInvert'
   *        depth              失败后继续细分的层数，默认 2
   *        margin             抠图外扩比例，默认 0.35
   *        minSide            投影框的最小边长，默认 24
   * @returns {{codes: Array, stats: object}}
   */
  function scan(image, opts) {
    assertImage(image);
    opts = opts || {};

    var budget = { calls: 0 };
    var o = {
      inversionAttempts: opts.inversionAttempts || 'attemptBoth',
      depth: opts.depth == null ? 2 : opts.depth,
      margin: opts.margin == null ? MARGIN_RATIO : opts.margin,
      minSide: opts.minSide == null ? MIN_REGION_SIDE : opts.minSide
    };

    if (!readLib()) {
      return { codes: [], stats: { error: 'no-library', calls: 0 } };
    }

    /* 渐进升级：先用较小的边长扫（快），一无所获再换更大的边长。
       小码藏在大图里时确实需要更高的分辨率，但那是少数情况，
       不该让每张图都先付三秒的代价。 */
    var codes = [];
    var used = null;
    var tiers = [];
    for (var t = 0; t < SCAN_TIERS.length; t++) {
      var side = SCAN_TIERS[t];
      var pix = downsample(image, side);
      /* 上一档已经就是这个尺寸了（原图本身很小），不重复扫 */
      if (used && pix.width === used.width && pix.height === used.height) continue;
      used = pix;
      tiers.push(pix.width);

      codes = scanPixels(pix, o, budget);
      if (codes.length) break;
      if (budget.calls >= MAX_CALLS) break;
    }

    if (!used) {
      used = downsample(image, SCAN_TIERS[0]);
      tiers.push(used.width);
    }

    /* 原图坐标：识别用的是缩小图时要按比例放大回来 */
    var k = used.width ? image.width / used.width : 1;
    if (k !== 1) {
      codes = codes.map(function (c) {
        return {
          text: c.text, bytes: c.bytes, version: c.version, inverted: c.inverted,
          rect: { x: c.rect.x * k, y: c.rect.y * k, w: c.rect.w * k, h: c.rect.h * k },
          points: c.points && c.points.map(function (p) {
            return { x: p.x * k, y: p.y * k };
          })
        };
      });
    }

    codes = dedupe(codes);

    /* 按从上到下、从左到右排，结果列表的序号才好对得上图 */
    codes.sort(function (a, b) {
      var ay = a.rect.y + a.rect.h / 2, by = b.rect.y + b.rect.h / 2;
      if (Math.abs(ay - by) > Math.max(a.rect.h, b.rect.h) * 0.4) return ay - by;
      return a.rect.x - b.rect.x;
    });

    codes.forEach(function (c, i) { c.index = i + 1; });

    return {
      codes: codes,
      stats: {
        calls: budget.calls,
        scanWidth: used.width,
        scanHeight: used.height,
        scaled: k !== 1,
        tiers: tiers
      }
    };
  }

  /* --- 4. 内容类型判断 --------------------------------------------------- */

  var KINDS = [
    { kind: 'wifi', label: 'WiFi 配置', test: /^WIFI:/i },
    { kind: 'vcard', label: '名片（vCard）', test: /^BEGIN:VCARD/i },
    { kind: 'event', label: '日程（iCalendar）', test: /^BEGIN:VEVENT/i },
    { kind: 'otpauth', label: '动态口令（otpauth）', test: /^otpauth:\/\//i },
    { kind: 'email', label: '邮件', test: /^mailto:/i },
    { kind: 'sms', label: '短信', test: /^(?:SMSTO|SMS):/i },
    { kind: 'phone', label: '电话', test: /^tel:/i },
    { kind: 'geo', label: '位置坐标', test: /^geo:/i },
    { kind: 'url', label: '网址', test: /^https?:\/\//i }
  ];

  /** @returns {{kind: string, label: string}} */
  function classify(text) {
    var s = String(text == null ? '' : text);
    for (var i = 0; i < KINDS.length; i++) {
      if (KINDS[i].test.test(s)) return { kind: KINDS[i].kind, label: KINDS[i].label };
    }
    return { kind: 'text', label: '文本' };
  }

  T.qrDecode = {
    SCAN_TIERS: SCAN_TIERS,
    MIN_REGION_SIDE: MIN_REGION_SIDE,
    MAX_CALLS: MAX_CALLS,
    MARGIN_RATIO: MARGIN_RATIO,
    scan: scan,
    crop: crop,
    downsample: downsample,
    classify: classify,
    /* 下面几个是给测试与预览用的内部工具，外部不该依赖它们的具体行为 */
    _internal: {
      lum: lum,
      otsuThreshold: otsuThreshold,
      projectRegions: projectRegions,
      runs: runs,
      quarters: quarters
    }
  };
})();
