/* ==========================================================================
   二维码解析（tools/qr-parse/）
   --------------------------------------------------------------------------
   测试的难点是 jsdom 里**没有 canvas**（getContext('2d') 返回 null），
   也没有 URL.createObjectURL，所以「真实图片 → 像素」这一步走不通。
   但被拒绝的只是那一步 —— 一旦拿到像素，剩下的解码、切框、渲染
   全是普通 DOM 操作。

   所以做法是**只替换两个最小的边界**：
     1. URL.createObjectURL 换成一个 data: URL（jsdom 能真的解码它）；
     2. canvas.getContext('2d') 换成一个替身，它的 getImageData 返回
        我们预先画好的像素（用内置的 qrcode-generator 生成）。
   从 Image.onload 之后的所有逻辑都是产品代码在跑，测的仍是真实路径。

   这样才能覆盖「单图多码」这个核心需求 —— 只测纯函数的话，
   「切出来的框有没有画到预览图上」「列表里的序号对不对」全都测不到。
   ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { ok, section, loadPage, count, sleep, ROOT } from './_harness.mjs';

const require = createRequire(import.meta.url);

/* --- 造像素用的二维码生成器 -------------------------------------------- */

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
  q.stringToBytes = q.stringToBytesFuncs['UTF-8'];
  return q;
}

const qrcode = loadQrcode();

function blank(w, h) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < a.length; i += 4) {
    a[i] = a[i + 1] = a[i + 2] = 255;
    a[i + 3] = 255;
  }
  return a;
}

/** 把若干个二维码画进同一张像素图 */
function buildImage(w, h, items, cell) {
  cell = cell || 4;
  const img = blank(w, h);

  items.forEach((it) => {
    const q = qrcode(0, it.ec || 'M');
    q.addData(it.text);
    q.make();

    const n = q.getModuleCount();
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!q.isDark(r, c)) continue;
        for (let dy = 0; dy < cell; dy++) {
          for (let dx = 0; dx < cell; dx++) {
            const x = it.x + c * cell + dx;
            const y = it.y + r * cell + dy;
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const o = (y * w + x) * 4;
            img[o] = img[o + 1] = img[o + 2] = 0;
          }
        }
      }
    }
  });

  return { data: img, width: w, height: h };
}

/* --- 伪造「浏览器解码图片」这一层 -------------------------------------- */

/**
 * jsdom 不会真的解码图片（Image 的 onload 永远不触发），也没有
 * URL.createObjectURL。这两个都属于**浏览器能力**，不是产品逻辑 ——
 * 所以只替换它们，让产品代码里 `new Image()` 之后的一切照常跑。
 *
 * @param {object} pixels  { data, width, height }
 * @returns {object} 记录 objectURL 创建与释放次数的日志
 */
function stubImage(w, pixels) {
  const log = { created: 0, revoked: 0 };

  w.URL.createObjectURL = function () {
    log.created++;
    return 'blob:fake-' + log.created;
  };
  w.URL.revokeObjectURL = function () { log.revoked++; };

  /* canvas.getContext('2d')：getImageData 返回我们准备好的像素 */
  w.HTMLCanvasElement.prototype.getContext = function (kind) {
    if (kind !== '2d') return null;
    return {
      canvas: this,
      fillStyle: '#fff',
      fillRect: function () {},
      drawImage: function () {},
      getImageData: function () {
        /* 返回拷贝：调用方可能改动它，也免得两次识别共享同一份 */
        return {
          data: pixels.data.slice(),
          width: pixels.width,
          height: pixels.height
        };
      }
    };
  };

  /* Image：设 src 之后异步触发 onload，尺寸取像素的尺寸 */
  function FakeImage() {
    const self = this;
    self.naturalWidth = pixels.width;
    self.naturalHeight = pixels.height;
    self.width = pixels.width;
    self.height = pixels.height;
    self.onload = null;
    self.onerror = null;
    let src = '';
    Object.defineProperty(self, 'src', {
      configurable: true,
      get: function () { return src; },
      set: function (v) {
        src = v;
        /* 真实浏览器是异步的，这里也跟着异步 —— 否则同步回调会把
           「先 paint 再算」那条路径测掉 */
        w.setTimeout(function () {
          if (typeof self.onload === 'function') self.onload();
        }, 0);
      }
    });
  }
  w.Image = FakeImage;

  return log;
}

/* --- 交互辅助 ----------------------------------------------------------- */

async function sendFile(w, d, file, wait) {
  const input = d.getElementById('qp-file');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(wait || 700);
}

/* --- 套件 --------------------------------------------------------------- */

export default async function run() {
  /* 场景一：一张图里 4 个二维码（2×2）。这是需求里明确要求的「单图多码」。 */
  const multi = buildImage(360, 360, [
    { text: 'https://example.com/a', x: 24, y: 24 },
    { text: '一段中文内容', x: 184, y: 24 },
    { text: 'WIFI:T:WPA;S:MyNet;P:pass123;;', x: 24, y: 184 },
    { text: 'mailto:hi@example.com', x: 184, y: 184 }
  ], 4);

  const ctx = await loadPage('tools/qr-parse/index.html', { wait: 150 });
  const { w, d, errors } = ctx;

  const urlLog = stubImage(w, multi);

  section('1. 首屏');
  {
    ok('加载无脚本错误', errors.length === 0, errors.join(' | '));
    ok('页面声明了 data-tool', d.body.getAttribute('data-tool') === 'qr-parse');
    ok('页面声明了分类 converters', d.body.getAttribute('data-hub') === 'converters');
    ok('有虚线投放区', !!d.getElementById('qp-drop'));
    ok('有文件输入框且是 image/*',
      d.getElementById('qp-file').getAttribute('accept') === 'image/*');
    ok('初始显示空状态', d.getElementById('qp-empty').hidden === false);
    ok('初始结果列表隐藏', d.getElementById('qp-results').hidden === true);
    ok('初始预览区隐藏', d.getElementById('qp-preview-wrap').hidden === true);
    ok('初始没有复制全部按钮可见',
      d.getElementById('qp-copy-all').hidden === true);
    ok('初始清空按钮隐藏', d.getElementById('qp-clear').hidden === true);
  }

  section('2. 文件选择 → 识别出图里全部 4 个二维码');
  {
    /* 用一个假的「图片文件」。名字随便，类型必须是 image/ */
    const file = new w.File([new Uint8Array([1, 2, 3])], 'multi.png', { type: 'image/png' });
    await sendFile(w, d, file, 800);

    ok('创建了 objectURL', urlLog.created >= 1, String(urlLog.created));

    /* 回归：预览 <img> 用的就是这个 URL。onload 里立刻撤销的话，
       真实浏览器拿到的是已失效的 blob，预览会变成一张坏图
       （表现为一条细线），而 jsdom 不真的解码图片、看不出来。
       所以「展示期间不能撤销」这条必须断言出来。 */
    const previewImg = d.getElementById('qp-image');
    ok('预览图有 src', !!previewImg.getAttribute('src'),
      String(previewImg.getAttribute('src')));
    ok('展示期间没有撤销 objectURL（撤销了预览就是坏图）',
      urlLog.revoked === 0, 'revoked=' + urlLog.revoked);

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    ok('列出了 4 条结果', items.length === 4, '实际 ' + items.length);

    const texts = items.map((li) => li.querySelector('.qp-result-text').textContent);
    ok('网址解出来了', texts.includes('https://example.com/a'), JSON.stringify(texts));
    ok('中文内容解出来了', texts.includes('一段中文内容'), JSON.stringify(texts));
    ok('WiFi 配置解出来了', texts.includes('WIFI:T:WPA;S:MyNet;P:pass123;;'), JSON.stringify(texts));
    ok('mailto 解出来了', texts.includes('mailto:hi@example.com'), JSON.stringify(texts));

    /* 序号按 1..4 */
    const nums = items.map((li) => li.querySelector('.qp-result-num').textContent);
    ok('序号是 1、2、3、4', nums.join(',') === '1,2,3,4', nums.join(','));

    /* 类型标签 */
    const kinds = items.map((li) => li.querySelector('.qp-kind').textContent);
    ok('网址被标成「网址」', kinds.includes('网址'), JSON.stringify(kinds));
    ok('WiFi 被标成「WiFi 配置」', kinds.includes('WiFi 配置'), JSON.stringify(kinds));
    ok('邮件被标成「邮件」', kinds.includes('邮件'), JSON.stringify(kinds));
    ok('普通文本被标成「文本」', kinds.includes('文本'), JSON.stringify(kinds));
  }

  section('3. 预览图上的框');
  {
    const boxes = [...d.querySelectorAll('#qp-boxes .qp-box')];
    ok('画了 4 个框', boxes.length === 4, '实际 ' + boxes.length);
    ok('每个框都写了序号',
      boxes.map((b) => b.querySelector('.qp-box-num').textContent).join(',') === '1,2,3,4');

    /* 框用百分比定位 —— 断言它在 0–100 之间且不是 0 宽 */
    const okRange = boxes.every((b) => {
      const left = parseFloat(b.style.left);
      const top = parseFloat(b.style.top);
      const width = parseFloat(b.style.width);
      const height = parseFloat(b.style.height);
      return left >= 0 && left <= 100 && top >= 0 && top <= 100 &&
        width > 0 && width <= 100 && height > 0 && height <= 100;
    });
    ok('框的位置与尺寸都是合法百分比', okRange,
      boxes.map((b) => b.style.left + '/' + b.style.top + ' ' + b.style.width).join(' | '));

    ok('预览区已显示', d.getElementById('qp-preview-wrap').hidden === false);
    ok('清空按钮已出现', d.getElementById('qp-clear').hidden === false);
  }

  section('4. 点列表项 → 高亮对应框');
  {
    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    const boxes = [...d.querySelectorAll('#qp-boxes .qp-box')];

    ok('默认第 1 条是 active', items[0].getAttribute('data-active') === 'true');
    ok('默认第 1 个框是 active', boxes[0].getAttribute('data-active') === 'true');

    items[2].dispatchEvent(new w.Event('click', { bubbles: true }));
    await sleep(30);

    ok('点了第 3 条之后它是 active', items[2].getAttribute('data-active') === 'true');
    ok('第 1 条不再是 active', items[0].getAttribute('data-active') === 'false');
    ok('第 3 个框跟着 active', boxes[2].getAttribute('data-active') === 'true');
    ok('第 1 个框取消 active', boxes[0].getAttribute('data-active') === 'false');
  }

  section('5. 状态行与页脚');
  {
    const status = d.getElementById('qp-status').textContent;
    ok('状态行说明找到了 4 个', /找到 4 个二维码/.test(status), status);
    ok('多个码时有「一张图里有多个」的说明', /一张图里有多个/.test(status), status);
    ok('状态行带语义色（ok）',
      !!d.querySelector('#qp-status .is-ok'), d.getElementById('qp-status').innerHTML);
    ok('页脚提示点了会高亮',
      /高亮/.test(d.getElementById('qp-foot-note').textContent),
      d.getElementById('qp-foot-note').textContent);
  }

  section('6. 复制单条 / 复制全部');
  {
    let copied = null;
    /* copy 走 T.util.copy → navigator.clipboard.writeText */
    Object.defineProperty(w.navigator, 'clipboard', {
      value: { writeText: (t) => { copied = t; return Promise.resolve(); } },
      configurable: true
    });

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    items[1].querySelector('.qp-result-copy')
      .dispatchEvent(new w.Event('click', { bubbles: true }));
    await sleep(40);
    ok('单条复制给出该条原文', copied === items[1].querySelector('.qp-result-text').textContent,
      JSON.stringify(copied));

    copied = null;
    d.getElementById('qp-copy-all').dispatchEvent(new w.Event('click', { bubbles: true }));
    await sleep(40);
    ok('复制全部是 4 行', (copied || '').split('\n').length === 4,
      JSON.stringify(copied));
    ok('复制全部包含每一条', [
      'https://example.com/a', '一段中文内容',
      'WIFI:T:WPA;S:MyNet;P:pass123;;', 'mailto:hi@example.com'
    ].every((t) => (copied || '').includes(t)), JSON.stringify(copied));
    ok('单条复制按钮没把点击冒泡成「切换选中」',
      items[1].getAttribute('data-active') === 'false');
  }

  section('7. 清空');
  {
    d.getElementById('qp-clear').dispatchEvent(new w.Event('click', { bubbles: true }));
    await sleep(40);

    ok('结果列表清空', d.querySelectorAll('#qp-results .qp-result').length === 0);
    ok('结果列表重新隐藏', d.getElementById('qp-results').hidden === true);
    ok('空状态回来', d.getElementById('qp-empty').hidden === false);
    ok('框全部清掉', d.querySelectorAll('#qp-boxes .qp-box').length === 0);
    ok('预览区隐藏', d.getElementById('qp-preview-wrap').hidden === true);
    ok('清空按钮又藏起来', d.getElementById('qp-clear').hidden === true);
    ok('状态行清空', d.getElementById('qp-status').textContent === '');
    ok('清空后撤销了 objectURL（不再占着内存）', urlLog.revoked >= 1,
      'revoked=' + urlLog.revoked);
  }

  section('8. 非图片文件要拒绝并说明');
  {
    const txt = new w.File([new Uint8Array([1])], 'a.txt', { type: 'text/plain' });
    await sendFile(w, d, txt, 100);

    const status = d.getElementById('qp-status').textContent;
    ok('提示这不是图片', /不是图片文件/.test(status), status);
    ok('错误用语义色',
      !!d.querySelector('#qp-status .is-error'), d.getElementById('qp-status').innerHTML);
    ok('没有产生结果', d.querySelectorAll('#qp-results .qp-result').length === 0);
  }

  section('9. 图里没有二维码时给出可操作的说明');
  {
    /* 换成一张纯白图 */
    const W2 = 300, H2 = 300;
    stubImage(w, { data: blank(W2, H2), width: W2, height: H2 });

    const file = new w.File([new Uint8Array([9])], 'blank.png', { type: 'image/png' });
    await sendFile(w, d, file, 500);

    const status = d.getElementById('qp-status').textContent;
    ok('明确说没找到二维码', /没有找到二维码/.test(status), status);
    ok('给出排查方向', /太小|糊|留白|对比度/.test(status), status);
    ok('用的是警示色而不是错误色',
      !!d.querySelector('#qp-status .is-warn'), d.getElementById('qp-status').innerHTML);
    ok('没有结果项', d.querySelectorAll('#qp-results .qp-result').length === 0);
    ok('空状态仍在',
      d.getElementById('qp-empty').hidden === false);
  }

  section('10. 单码场景（最常见的情况）');
  {
    /* 一张 400×400 里只有一个码 */
    const one = buildImage(400, 400, [{ text: 'https://only.example/one', x: 100, y: 100 }], 6);
    stubImage(w, one);

    const file = new w.File([new Uint8Array([7])], 'single.png', { type: 'image/png' });
    await sendFile(w, d, file, 600);

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    ok('解出 1 个', items.length === 1, String(items.length));
    ok('内容正确', items.length === 1 &&
      items[0].querySelector('.qp-result-text').textContent === 'https://only.example/one',
      items.length ? items[0].querySelector('.qp-result-text').textContent : '');

    const status = d.getElementById('qp-status').textContent;
    ok('状态行没有「多个」的说法', !/一张图里有多个/.test(status), status);

    ok('网址给了「在新标签页打开」链接',
      !!d.querySelector('#qp-results .qp-result-link'));
    const link = d.querySelector('#qp-results .qp-result-link');
    ok('链接的 href 就是原文', link && link.getAttribute('href') === 'https://only.example/one',
      link && link.getAttribute('href'));
    ok('链接带 noopener',
      link && /noopener/.test(link.getAttribute('rel') || ''),
      link && link.getAttribute('rel'));
  }

  section('11. 粘贴（最常用的截图路径）');
  {
    const W3 = 320, H3 = 320;
    const pasted = buildImage(W3, H3, [{ text: '来自粘贴', x: 80, y: 80 }], 5);
    stubImage(w, pasted);

    const file = new w.File([new Uint8Array([5])], 'image.png', { type: 'image/png' });

    /* 伪造一个 clipboardData：jsdom 没有 DataTransfer，手搓形状即可 */
    const evt = new w.Event('paste', { bubbles: true, cancelable: true });
    evt.clipboardData = {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      files: [file]
    };
    d.dispatchEvent(evt);

    await sleep(700);

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    ok('粘贴的图片被识别了', items.length === 1, String(items.length));
    ok('内容正确', items.length === 1 &&
      items[0].querySelector('.qp-result-text').textContent === '来自粘贴',
      items.length ? items[0].querySelector('.qp-result-text').textContent : '');
    ok('粘贴时 preventDefault 了（否则浏览器会把图贴到别处）', evt.defaultPrevented);
  }

  section('12. 在输入框里粘贴不该触发识别');
  {
    /* 现在页面上有结果（来自上一节）。用搜索框当「输入框」 */
    const search = d.createElement('input');
    search.type = 'text';
    d.body.appendChild(search);

    const before = d.querySelectorAll('#qp-results .qp-result').length;
    const file = new w.File([new Uint8Array([3])], 'x.png', { type: 'image/png' });

    const evt = new w.Event('paste', { bubbles: true, cancelable: true });
    evt.clipboardData = {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      files: [file]
    };
    search.dispatchEvent(evt);
    await sleep(400);

    ok('结果没有变化', d.querySelectorAll('#qp-results .qp-result').length === before,
      before + ' → ' + d.querySelectorAll('#qp-results .qp-result').length);
    ok('没有 preventDefault（让输入框正常粘贴）', !evt.defaultPrevented);
    search.remove();
  }

  section('13. 内容渲染不信任二维码里的文本');
  {
    /* 二维码里完全可以装 HTML/脚本 —— 那是别人做的码。
       用 textContent 建节点，绝不能让标签生效。 */
    const payload = '<img src=x onerror="window.__xss=1">';
    const W4 = 400, H4 = 400;
    const evil = buildImage(W4, H4, [{ text: payload, x: 80, y: 80 }], 4);
    stubImage(w, evil);

    const file = new w.File([new Uint8Array([4])], 'evil.png', { type: 'image/png' });
    await sendFile(w, d, file, 600);

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    ok('解出了一条', items.length === 1, String(items.length));
    ok('内容按纯文本显示（标签没变成元素）',
      items.length === 1 &&
      items[0].querySelector('.qp-result-text').textContent === payload,
      items.length ? items[0].querySelector('.qp-result-text').textContent : '');
    ok('没有被注入的 img 元素', d.querySelectorAll('#qp-results img').length === 0,
      String(d.querySelectorAll('#qp-results img').length));
    ok('没有执行脚本', w.__xss === undefined, String(w.__xss));
  }

  section('14. 保存 TXT');
  {
    /* 换回一个网址码，才有内容可存 */
    const W5 = 400, H5 = 400;
    const named = buildImage(W5, H5, [{ text: 'https://save.example/', x: 100, y: 100 }], 5);
    stubImage(w, named);

    const file = new w.File([new Uint8Array([6])], 'named.png', { type: 'image/png' });
    await sendFile(w, d, file, 600);

    const items = [...d.querySelectorAll('#qp-results .qp-result')];
    ok('前提：先解出一条', items.length === 1, String(items.length));

    /* 拦下下载：createObjectURL 拿到 Blob，a.click 记下来 */
    let blob = null;
    let clickedName = null;
    w.URL.createObjectURL = function (b) { blob = b; return 'blob:download'; };
    w.HTMLAnchorElement.prototype.click = function () {
      if (this.download) clickedName = this.download;
    };

    d.getElementById('qp-save').dispatchEvent(new w.Event('click', { bubbles: true }));
    await sleep(60);

    ok('触发了下载（拿到了 Blob）', !!blob, String(blob));
    ok('文件名是「二维码解析.txt」', clickedName === '二维码解析.txt', String(clickedName));

    /* 读回文件内容：Blob.text() 在 jsdom 里可用 */
    const text = blob && typeof blob.text === 'function' ? await blob.text() : '';
    ok('内容里带来源图片名', text.includes('named.png'), text.slice(0, 80));
    ok('内容里带图片尺寸', /400×400/.test(text), text.slice(0, 120));
    ok('内容里带二维码数量', /二维码数：1/.test(text), text.slice(0, 160));
    ok('内容里带类型标签', /\[网址\]/.test(text), text);
    ok('内容里有原文', text.includes('https://save.example/'), text);
  }

  section('15. 依赖缺失时要吵，不能静默空白');
  {
    /* 单独加载一个删掉 jsQR 的页面：应当看到明确的错误提示。
       jsdom 是 CJS 包，这里跟 _harness 一样用 createRequire 加载。 */
    const html = fs.readFileSync(path.join(ROOT, 'tools/qr-parse/index.html'), 'utf8')
      .replace(/<script src="[^"]*jsqr\.umd\.js[^"]*"[^>]*><\/script>/, '');

    const { JSDOM, VirtualConsole } = require('jsdom');
    const errs = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errs.push(e.message));

    const dom = new JSDOM(html, {
      url: 'http://localhost:8080/tools/qr-parse/',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole: vc
    });
    const w2 = dom.window;
    w2.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });

    const srcs = [...html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)]
      .map((m) => m[1].split('?')[0]);
    for (const s of srcs) {
      const p = path.resolve(path.dirname(path.join(ROOT, 'tools/qr-parse/index.html')), s);
      w2.eval(fs.readFileSync(p, 'utf8'));
    }
    w2.document.dispatchEvent(new w2.Event('DOMContentLoaded', { bubbles: true }));
    await sleep(60);

    const status = w2.document.getElementById('qp-status').textContent;
    ok('给出了明确的错误提示', status.length > 0, JSON.stringify(status));
    ok('提示里点名了缺失的脚本', /jsqr|jsQR|未加载/.test(status), status);
    ok('提示用户强制刷新', /刷新/.test(status), status);
  }

  section('16. 源码层面的约定');
  {
    const js = fs.readFileSync(path.join(ROOT, 'js/tools/qr-parse.js'), 'utf8');
    ok('没有内联 onclick', !/\son[a-z]+\s*=/i.test(js), '发现内联事件属性');
    /* 文件头是注释块，所以不能锚在开头；找 IIFE 开头与紧随其后的 use strict */
    ok('IIFE + use strict',
      /\(function \(\) \{\s*'use strict';/.test(js));
    ok('用 textContent 构建结果（不做 innerHTML 拼接）',
      /\.textContent\s*=/.test(js) && !/results\.innerHTML/.test(js));

    /* 二维码内容是外部输入，拼进 innerHTML 就是 XSS 口子 */
    ok('没有把二维码文本拼进 innerHTML',
      !/innerHTML\s*=\s*[^;]*code\.text/.test(js));

    const html = fs.readFileSync(path.join(ROOT, 'tools/qr-parse/index.html'), 'utf8');
    ok('页面上没有内联事件属性', !/\son(click|input|change|load)\s*=/i.test(html));

    /* 只比对 <script src> 的顺序 —— 说明区正文里也提到了这些文件名，
       拿整份 HTML 的 indexOf 去比会命中正文，测的就不是加载顺序了。 */
    const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1].split('?')[0]);
    const at = (needle) => srcs.findIndex((s) => s.indexOf(needle) >= 0);

    ok('页面按 registry → site → vendor → 工具脚本的顺序加载',
      at('js/registry.js') >= 0 && at('js/site.js') >= 0 &&
      at('js/vendor/jsqr.umd.js') >= 0 && at('js/tools/qr-parse.js') >= 0 &&
      at('js/registry.js') < at('js/site.js') &&
      at('js/site.js') < at('js/vendor/jsqr.umd.js') &&
      at('js/vendor/jsqr.umd.js') < at('js/tools/qr-parse.js'),
      srcs.join(' → '));

    ok('共用模块在工具脚本之前', at('js/qr-decode.js') < at('js/tools/qr-parse.js'),
      srcs.join(' → '));

    ok('所有外部脚本都带 defer（theme-init 除外）',
      [...html.matchAll(/<script src="([^"]+)"([^>]*)><\/script>/g)].every(
        (m) => /theme-init/.test(m[1]) || /\bdefer\b/.test(m[2])),
      [...html.matchAll(/<script src="([^"]+)"([^>]*)><\/script>/g)]
        .map((m) => m[1] + (/\bdefer\b/.test(m[2]) ? ' ✓' : ' ✗')).join(' | '));
  }
}
