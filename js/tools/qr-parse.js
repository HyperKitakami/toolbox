/* ==========================================================================
   qr-parse.js — 二维码解析
   --------------------------------------------------------------------------
   自研工具（不是移植）。上游 Praticulus 只有 qr-generator，没有解码器。

   设计取舍：
   1. **图片走 canvas 取像素，不依赖任何 ImageBitmap / OffscreenCanvas 之类的
      新接口。** 一条 Image → <canvas> → getImageData 的路径在所有浏览器里
      都一样，而且 jsdom 里 getContext('2d') 返回 null 时能干净地降级成
      「这个环境不能解码」而不是抛一堆错。
   2. **主线程同步解码，但先让出一帧。** 解码一张 1600px 的图约 0.5 秒，
      不先 paint 一次的话用户会看到点了按钮「什么都没发生」然后突然出结果。
      所以先写「正在识别…」再 setTimeout(…, 0) 开始算。
   3. **不做自动轮询/重复识别。** 每换一张图只认一次；想再识别一次就重新
      投放图片。省得在用户没要求的时候白白重算。
   4. **粘贴监听挂在整个文档上，但输入框里不抢。** 用户在搜索框里
      Ctrl+V 粘文字时不该触发识别。判据是 event.target 是否可输入。
   ========================================================================== */
(function () {
  'use strict';

  var T = window.TOOLBOX;
  if (!T) return;

  var esc = T.util.esc;
  var setStatus = T.util.setStatus;

  /* --- 1. 取元素 --------------------------------------------------------- */
  var dropEl = document.getElementById('qp-drop');
  var fileEl = document.getElementById('qp-file');
  var pickBtn = document.getElementById('qp-pick');
  var pasteBtn = document.getElementById('qp-paste');
  var clearBtn = document.getElementById('qp-clear');

  var wrapEl = document.getElementById('qp-preview-wrap');
  var previewEl = document.getElementById('qp-preview');
  var imageEl = document.getElementById('qp-image');
  var boxesEl = document.getElementById('qp-boxes');

  var statusEl = document.getElementById('qp-status');
  var emptyEl = document.getElementById('qp-empty');
  var listEl = document.getElementById('qp-results');
  var footEl = document.getElementById('qp-foot-note');

  var copyAllBtn = document.getElementById('qp-copy-all');
  var saveBtn = document.getElementById('qp-save');

  if (!dropEl || !fileEl || !listEl) return;

  /* 依赖缺失要吵，不要静默退出 —— 浏览器拿到旧版 site.js 时
     这里会一行都不显示，光看页面完全看不出原因。 */
  function bail(detail) {
    if (!statusEl) return;
    setStatus(statusEl, 'error',
      '这个页面没有正常加载：' + detail + '。请强制刷新（Ctrl+F5）后重试。');
  }
  if (typeof setStatus !== 'function' || typeof esc !== 'function') {
    bail('公共方法缺失');
    return;
  }
  if (!T.qrDecode || typeof T.qrDecode.scan !== 'function') {
    bail('js/qr-decode.js 未加载');
    return;
  }
  if (typeof window.jsQR !== 'function') {
    bail('js/vendor/jsqr.umd.js 未加载');
    return;
  }

  var QRD = T.qrDecode;

  /* --- 2. 状态 ----------------------------------------------------------- */
  var state = {
    fileName: '',
    image: null,       /* 正在展示的 Image 对象 */
    previewUrl: '',    /* 预览 <img> 用的 objectURL，换图 / 清空时撤销 */
    natural: { w: 0, h: 0 },
    codes: [],
    active: -1,
    busy: false
  };

  /* 单张图的像素上限：超过就直接拒绝，免得拿一张 1 亿像素的图去占内存。
     2 亿字节 = 5000 万像素左右，比常见手机原图还宽裕一点。 */
  var MAX_PIXELS = 50000000;

  /* --- 3. 读图与取像素 --------------------------------------------------- */

  /**
   * 从 File / Blob 建一个已解码的 Image。用 createObjectURL，不用 data: URL。
   *
   * **不要在 onload 里就把 URL 撤销掉** —— 预览用的 `<img>` 也是拿这个 URL
   * 去加载的，撤销之后预览图会变成一张坏图（真浏览器里表现为一条细线，
   * 而 jsdom 里因为不真的解码图片，看不出来）。URL 交给调用方，
   * 换图或清空时再撤销。
   *
   * @returns {Promise<{img: Image, url: string}>}
   */
  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url;
      try {
        url = URL.createObjectURL(file);
      } catch (e) {
        reject(new Error('这个浏览器不支持 createObjectURL'));
        return;
      }

      var img = new Image();

      function drop() {
        if (!url) return;
        try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
        url = null;
      }

      img.onload = function () {
        var keep = url;
        url = null;          /* 移交所有权，这里不再撤销 */
        resolve({ img: img, url: keep });
      };
      img.onerror = function () {
        drop();
        reject(new Error('这张图片读不出来（可能不是有效的图片文件）'));
      };
      img.src = url;
    });
  }

  /** 释放上一张预览图占着的 objectURL */
  function releasePreviewUrl() {
    if (!state.previewUrl) return;
    try { URL.revokeObjectURL(state.previewUrl); } catch (e) { /* 忽略 */ }
    state.previewUrl = '';
  }

  /**
   * 把 Image 画到 canvas 并取像素。
   * 返回 { data, width, height }（就是 ImageData 的形状）。
   */
  function pixelsOf(img) {
    var w = img.naturalWidth || img.width;
    var h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('图片尺寸为 0');
    if (w * h > MAX_PIXELS) {
      throw new Error('图片太大了（' + w + '×' + h + '），请先缩小到 2000 万像素以内');
    }

    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;

    var ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('这个环境拿不到 canvas 2d 上下文，无法读取像素');
    }

    /* 先铺白：PNG 的透明区域默认是 (0,0,0,0)，按 rgba 直接取会被当成纯黑，
       而二维码周围应该是白 —— 不铺白会把留白变成黑边，定位就失败了。 */
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

    return ctx.getImageData(0, 0, w, h);
  }

  /* --- 4. 结果渲染 ------------------------------------------------------- */

  /* 每种内容类型一个配色，让列表一眼能分出「这是个网址」还是「这是段文字」 */
  var KIND_CLASS = {
    url: 'is-url',
    wifi: 'is-wifi',
    vcard: 'is-vcard',
    event: 'is-event',
    otpauth: 'is-otpauth',
    email: 'is-email',
    sms: 'is-sms',
    phone: 'is-phone',
    geo: 'is-geo',
    text: 'is-text'
  };

  function kindOf(text) {
    var k = QRD.classify(text);
    return { kind: k.kind, label: k.label, cls: KIND_CLASS[k.kind] || 'is-text' };
  }

  /** 把内容里不可见的字符标出来，免得用户以为「看起来一样但复制出来不对」 */
  function readable(text) {
    return String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, function (ch) {
      return '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0');
    });
  }

  function renderResults() {
    if (!state.codes.length) {
      listEl.hidden = true;
      emptyEl.hidden = false;
      copyAllBtn.hidden = true;
      saveBtn.hidden = true;
      return;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;
    copyAllBtn.hidden = false;
    saveBtn.hidden = false;

    /* 用建节点而不是 innerHTML 拼：二维码里装的是任意文本，
       拼 HTML 就是一个口子（这条内容是别人做的码，完全不可信）。 */
    listEl.textContent = '';

    state.codes.forEach(function (code, i) {
      var k = kindOf(code.text);

      var li = document.createElement('li');
      li.className = 'qp-result';
      li.setAttribute('data-index', String(i));
      li.setAttribute('data-active', String(i === state.active));

      var head = document.createElement('div');
      head.className = 'qp-result-head';

      var num = document.createElement('span');
      num.className = 'qp-result-num';
      num.textContent = String(i + 1);
      head.appendChild(num);

      var badge = document.createElement('span');
      badge.className = 'qp-kind ' + k.cls;
      badge.textContent = k.label;
      head.appendChild(badge);

      var meta = document.createElement('span');
      meta.className = 'qp-result-meta';
      var bits = [];
      bits.push(String(code.text.length) + ' 字符');
      if (code.version) bits.push('版本 ' + code.version);
      if (code.inverted) bits.push('反色码');
      meta.textContent = bits.join(' · ');
      head.appendChild(meta);

      var copyBtn = document.createElement('button');
      copyBtn.className = 'btn btn--sm qp-result-copy';
      copyBtn.type = 'button';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        T.util.copy(code.text, copyBtn);
      });
      head.appendChild(copyBtn);

      li.appendChild(head);

      var body = document.createElement('p');
      body.className = 'qp-result-text';
      body.textContent = readable(code.text);
      li.appendChild(body);

      /* 网址与 otpauth 这类能直接打开的，给一个「在新标签打开」的入口。
         只对 http(s) 放行 —— javascript: 之类的协议绝不能做成可点的链接。 */
      if (/^https?:\/\//i.test(code.text)) {
        var link = document.createElement('a');
        link.className = 'qp-result-link';
        link.href = code.text;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = '在新标签页打开';
        li.appendChild(link);
      }

      li.addEventListener('click', function () { setActive(i); });

      listEl.appendChild(li);
    });
  }

  /** 预览图上的框 */
  function renderBoxes() {
    boxesEl.textContent = '';

    var w = state.natural.w, h = state.natural.h;
    if (!w || !h) return;

    state.codes.forEach(function (code, i) {
      var r = code.rect;
      var box = document.createElement('span');
      box.className = 'qp-box';
      box.setAttribute('data-index', String(i));
      box.setAttribute('data-active', String(i === state.active));
      /* 用百分比定位：预览图是自适应缩放的，绝对像素对不上 */
      box.style.left = (r.x / w * 100) + '%';
      box.style.top = (r.y / h * 100) + '%';
      box.style.width = (r.w / w * 100) + '%';
      box.style.height = (r.h / h * 100) + '%';

      var tag = document.createElement('span');
      tag.className = 'qp-box-num';
      tag.textContent = String(i + 1);
      box.appendChild(tag);

      boxesEl.appendChild(box);
    });
  }

  function setActive(i) {
    state.active = i;

    var items = listEl.querySelectorAll('.qp-result');
    for (var n = 0; n < items.length; n++) {
      items[n].setAttribute('data-active', String(n === i));
    }

    var boxes = boxesEl.querySelectorAll('.qp-box');
    for (var b = 0; b < boxes.length; b++) {
      boxes[b].setAttribute('data-active', String(b === i));
    }
  }

  /* --- 5. 状态文案 ------------------------------------------------------- */

  function describeResult(res, ms) {
    var n = res.codes.length;
    if (!n) return null;

    var parts = ['找到 ' + n + ' 个二维码'];
    if (n > 1) parts[0] = '找到 ' + n + ' 个二维码（一张图里有多个）';
    if (res.stats.tiers && res.stats.tiers.length > 1) {
      parts.push('按 ' + Math.max.apply(null, res.stats.tiers) + ' 像素边长重新扫过一次');
    }
    parts.push('用时 ' + (ms / 1000).toFixed(1) + ' 秒');
    return parts.join('，');
  }

  function setFootNote(text) {
    if (footEl) footEl.textContent = text;
  }

  /* --- 6. 主流程 --------------------------------------------------------- */

  function handleFile(file) {
    if (!file) return;

    if (file.type && file.type.indexOf('image/') !== 0) {
      setStatus(statusEl, 'error', '这不是图片文件（类型 ' + file.type + '）。请选一张图片。');
      return;
    }

    state.fileName = file.name || 'clipboard.png';
    state.active = -1;

    setStatus(statusEl, '', '正在读取图片…');

    loadImage(file).then(function (got) {
      var img = got.img;

      /* 换图前先把上一张的 URL 释放掉，否则一直在内存里堆着 */
      releasePreviewUrl();
      state.previewUrl = got.url;

      state.image = img;
      state.natural.w = img.naturalWidth || img.width;
      state.natural.h = img.naturalHeight || img.height;

      imageEl.src = got.url;
      imageEl.alt = '待识别的图片：' + state.fileName;
      wrapEl.hidden = false;
      clearBtn.hidden = false;

      /* 先 paint 一次再算：1600px 的图解码要几百毫秒，
         不先让出这一帧用户会以为按钮没响应 */
      setStatus(statusEl, '', '正在识别…（' + state.natural.w + '×' + state.natural.h + '）');

      setTimeout(function () {
        decodeCurrent();
      }, 0);
    }).catch(function (err) {
      setStatus(statusEl, 'error', err && err.message ? err.message : '读取图片失败');
    });
  }

  function decodeCurrent() {
    if (!state.image) return;

    var started = Date.now();
    var pixels;

    try {
      pixels = pixelsOf(state.image);
    } catch (e) {
      setStatus(statusEl, 'error', (e && e.message) || '读取像素失败');
      return;
    }

    var res;
    try {
      res = QRD.scan(pixels);
    } catch (e) {
      setStatus(statusEl, 'error', '识别过程出错：' + ((e && e.message) || e));
      return;
    }

    var ms = Date.now() - started;
    state.codes = res.codes || [];

    renderResults();
    renderBoxes();
    setActive(state.codes.length ? 0 : -1);

    if (!state.codes.length) {
      setStatus(statusEl, 'warn',
        '这张图里没有找到二维码（用时 ' + (ms / 1000).toFixed(1) + ' 秒）。' +
        '如果图上确实有，多半是太小、太糊、四周留白被裁掉，或者对比度太低。');
      setFootNote('换个更清晰、更大的版本再试');
      return;
    }

    setStatus(statusEl, 'ok', describeResult(res, ms));
    setFootNote(state.codes.length > 1
      ? '点任意一条，预览图上对应的框会高亮'
      : '图片与内容都只在本机处理');
  }

  /* 空状态回到初始 */
  function reset() {
    releasePreviewUrl();

    state.image = null;
    state.natural.w = 0;
    state.natural.h = 0;
    state.codes = [];
    state.active = -1;
    state.fileName = '';

    imageEl.removeAttribute('src');
    wrapEl.hidden = true;
    boxesEl.textContent = '';
    clearBtn.hidden = true;
    fileEl.value = '';

    listEl.textContent = '';
    listEl.hidden = true;
    emptyEl.hidden = false;
    copyAllBtn.hidden = true;
    saveBtn.hidden = true;

    setStatus(statusEl, '', '');
    setFootNote('识别到的每个二维码都会列出内容、类型与在图上位置');
  }

  /* --- 7. 事件 ----------------------------------------------------------- */

  /* 7a. 文件选择 */
  pickBtn.addEventListener('click', function () { fileEl.click(); });
  dropEl.addEventListener('click', function () { fileEl.click(); });
  dropEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileEl.click();
    }
  });

  fileEl.addEventListener('change', function () {
    if (fileEl.files && fileEl.files[0]) handleFile(fileEl.files[0]);
  });

  /* 7b. 拖放 */
  var dragDepth = 0;

  function dragOn(e) {
    if (!e.dataTransfer) return;
    var types = e.dataTransfer.types;
    if (!types) return;
    var hasFiles = false;
    for (var i = 0; i < types.length; i++) {
      if (types[i] === 'Files') { hasFiles = true; break; }
    }
    if (!hasFiles) return;

    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dragDepth++;
    dropEl.classList.add('drop-zone--active');
  }

  function dragOff() {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropEl.classList.remove('drop-zone--active');
  }

  dropEl.addEventListener('dragenter', dragOn);
  dropEl.addEventListener('dragover', dragOn);
  dropEl.addEventListener('dragleave', dragOff);
  dropEl.addEventListener('drop', function (e) {
    if (!e.dataTransfer) return;
    e.preventDefault();
    dragDepth = 0;
    dropEl.classList.remove('drop-zone--active');
    var f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  /* 7c. 粘贴 */
  function imageFromClipboard(data) {
    if (!data) return null;

    /* 有些环境只有 items（截图），有些只有 files（复制的文件） */
    if (data.items && data.items.length) {
      for (var i = 0; i < data.items.length; i++) {
        var it = data.items[i];
        if (it.kind === 'file' && it.type && it.type.indexOf('image/') === 0) {
          var f = it.getAsFile();
          if (f) return f;
        }
      }
    }
    if (data.files && data.files.length) {
      for (var k = 0; k < data.files.length; k++) {
        if (data.files[k].type && data.files[k].type.indexOf('image/') === 0) {
          return data.files[k];
        }
      }
    }
    return null;
  }

  function isTypingTarget(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!el.isContentEditable;
  }

  document.addEventListener('paste', function (e) {
    /* 在输入框里粘贴不该触发识别 —— 用户可能只是把一段文字粘进搜索框 */
    if (isTypingTarget(e.target)) return;

    var file = imageFromClipboard(e.clipboardData);
    if (!file) return;

    e.preventDefault();
    handleFile(file);
  });

  /* 「粘贴」按钮：能直读剪贴板就读，读不到就告诉用户按 Ctrl+V。
     浏览器出于安全限制，read() 需要用户授权，被拒绝是正常情况。 */
  pasteBtn.addEventListener('click', function () {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      setStatus(statusEl, 'warn', '这个浏览器不允许脚本直接读剪贴板，请按 Ctrl+V 粘贴。');
      return;
    }

    setStatus(statusEl, '', '正在读取剪贴板…');

    navigator.clipboard.read().then(function (items) {
      for (var i = 0; i < items.length; i++) {
        var types = items[i].types || [];
        for (var j = 0; j < types.length; j++) {
          if (types[j].indexOf('image/') === 0) {
            return items[i].getType(types[j]).then(function (blob) {
              handleFile(blob);
            });
          }
        }
      }
      setStatus(statusEl, 'warn', '剪贴板里没有图片。先截图（Win+Shift+S / ⌘⇧4），再点这个按钮或直接按 Ctrl+V。');
    }).catch(function () {
      setStatus(statusEl, 'warn', '没有拿到剪贴板权限。按 Ctrl+V 粘贴也可以，效果一样。');
    });
  });

  /* 7d. 清空 */
  clearBtn.addEventListener('click', reset);

  /* 7e. 复制全部 / 保存 TXT */
  copyAllBtn.addEventListener('click', function () {
    if (!state.codes.length) return;
    var text = state.codes.map(function (c) { return c.text; }).join('\n');
    T.util.copy(text, copyAllBtn);
  });

  saveBtn.addEventListener('click', function () {
    if (!state.codes.length) return;

    /* 带序号与类型，方便把结果贴进工单或笔记 */
    var lines = state.codes.map(function (c, i) {
      var k = kindOf(c.text);
      return '#' + (i + 1) + ' [' + k.label + ']\n' + c.text;
    });
    var head = '来源图片：' + (state.fileName || '未命名') +
      '\n尺寸：' + state.natural.w + '×' + state.natural.h +
      '\n二维码数：' + state.codes.length + '\n\n';

    var ok = T.util.download('二维码解析.txt', head + lines.join('\n\n'));
    if (!ok) T.util.toast('这个浏览器不支持直接下载，请用「复制全部」');
  });

  /* --- 8. 首屏 ----------------------------------------------------------- */
  reset();
})();
