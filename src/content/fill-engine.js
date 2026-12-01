/* ============================================================
 * 腾讯表单助手 - fill-engine.js (MAIN world)
 * 核心引擎：页面探测、题干归一化匹配、类型化拟人填写、
 * 调度/提交状态机、可中止延时、进度上报。
 * 运行于页面主世界，可直接操作 React 受控组件的输入事件。
 * ============================================================ */
(function (root) {
  'use strict';

  // 幂等启动：扩展重载后 popup 会向旧页面自动补注入本脚本。
  // 若页面主世界已有一份在跑的引擎（监听器已挂载），直接跳过，避免重复挂载导致指令被执行两次。
  if (root.__TFEngineBooted) return;
  root.__TFEngineBooted = true;

  var NAMESPACE = 'tf-engine';
  var EXT_NAMESPACE = 'tf-extension';
  // 定时「到点先刷新页面」的待办存放键：引擎刷新前写入，刷新后由 content.js 取出并自动开始填写
  var SCHEDULED_START_KEY = 'tf_scheduled_start';
  var fastMode = false; // 极限模式（1 秒速填）：由 Engine.start 按 options.extremeMode 置位
  var overwriteMode = true; // 已填内容处理：true=覆盖重填，false=保留已填只补空；由 Engine.start 按 options.fillMode 置位

  /* ---------- 工具函数 ---------- */
  function normalizeText(s) {
    return String(s || '')
      .replace(/[*＊·•]/g, '')
      .replace(/[（(][单选多选复选][选]?题?[）)]/g, '')
      .replace(/[\[【](单选|多选|填空|判断|简答|问答|下拉|打分|评分|排序|矩阵|多项填空|日期|数字)[\]】]/g, '')
      .replace(/（必填）|(必填)|\(required\)|\*+|\s+/g, '')
      .replace(/\u3000/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function randRange(range) {
    if (!Array.isArray(range)) range = [0, 0];
    var min = Math.max(0, parseFloat(range[0]) || 0);
    var max = Math.max(min, parseFloat(range[1]) || min);
    return Math.floor(min * 1000 + Math.random() * (max - min) * 1000);
  }

  // 定时时刻“刚过”的宽限窗口：到点刷新后页面重新加载需要几秒～几十秒，
  // 此时重算定时会发现当前时间已过设定时刻，若直接顺延次日就要再等 24 小时。
  // 在窗口内一律视为“已到点、立即执行”（仅对刚过点有效，过期较久仍顺延次日）。
  var SCHEDULE_GRACE_MS = 5 * 60 * 1000;

  function parseScheduleTime(timeStr) {
    // 支持 HH:MM 与 HH:MM:SS（秒级定时）；旧配置只有 HH:MM，秒取 0
    var parts = String(timeStr || '').split(':');
    var h = parseInt(parts[0], 10) || 0;
    var m = parseInt(parts[1], 10) || 0;
    var s = parseInt(parts[2], 10) || 0;
    var d = new Date();
    d.setHours(h, m, s, 0);
    return d;
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(abortError());
      var timer = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener('abort', function () {
          clearTimeout(timer);
          reject(abortError());
        }, { once: true });
      }
    });
  }

  function abortError() {
    var e = new Error('已中止');
    e.name = 'AbortError';
    return e;
  }

  function dispatchInput(el) {
    var evt = new Event('input', { bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
  }

  function dispatchChange(el) {
    var evt = new Event('change', { bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
  }

  function dispatchFocus(el) {
    var evt = new FocusEvent('focus', { bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
    if (typeof el.focus === 'function') el.focus();
  }

  function dispatchBlur(el) {
    var evt = new FocusEvent('blur', { bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
    if (typeof el.blur === 'function') el.blur();
  }

  function setValueNative(el, value) {
    // React 受控组件：直接改 value 不触发更新；使用原生 setter。
    var proto = el.constructor.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  /* ---------- 选项元素统一抽象（兼容原生 input 与腾讯 div 化 role 控件） ---------- */
  function isOptionElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || '').toLowerCase();
    var role = (el.getAttribute && el.getAttribute('role')) || '';
    if (role === 'radio' || role === 'checkbox') return true;
    if (tag === 'input') {
      var t = (el.getAttribute && el.getAttribute('type')) || '';
      if (t === 'radio' || t === 'checkbox') return true;
    }
    if (tag === 'label' && el.querySelector('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]')) {
      return true;
    }
    return false;
  }

  // 收集题目块内去重后的选项元素（保留最外层，避免抓入内容层）
  function gatherOptionEls(block) {
    var list = Array.prototype.slice.call(block.querySelectorAll(
      'label, input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'
    ));
    var els = list.filter(function (el) {
      return isOptionElement(el);
    });
    return els.filter(function (el, idx) {
      return !els.some(function (other, j) {
        return j !== idx && other !== el && other.contains(el);
      });
    });
  }

  function optionTextOf(el) {
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input') {
      var wrap = (el.closest && (el.closest('label, [role="radio"], [role="checkbox"]'))) || el.parentElement;
      var t = (wrap && (wrap.innerText || wrap.textContent || '')) ||
              el.getAttribute('aria-label') || '';
      return t.replace(/\s+/g, ' ').trim();
    }
    return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function optionControl(el) {
    if ((el.tagName || '').toLowerCase() === 'input') return el;
    var inner = el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]');
    return inner || el;
  }

  function isOptionChecked(el) {
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input') return !!el.checked;
    var inner = el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]');
    if (inner) return !!inner.checked;
    var ar = el.getAttribute('aria-checked');
    if (ar === 'true') return true;
    // 部分组件用样式类而非 aria 标记选中，作二次检测兜底
    try {
      var raw = (el.className && el.className.baseVal !== undefined) ? el.className.baseVal : el.className;
      if (/checked|selected/i.test(String(raw || ''))) return true;
      if (el.querySelector && el.querySelector('[class*="checked"], [class*="selected"]')) return true;
    } catch (e) {}
    return false;
  }

  // 点击一个选项：可点击目标是整个选项行，也可能是其左侧圆形图标（form-*-option-normal）。
  // 逐组尝试不同事件形态/目标点，每组动作后轮询确认 aria/checked 真正生效再继续，
  // 避免“重复派发被组件当作开关切换、互相抵消”。
  async function clickOption(el, want) {
    want = want !== false; // 目标状态：true=点成选中，false=取消选中
    var ctrl = optionControl(el);
    if (!ctrl) return false;
    try { ctrl.scrollIntoView({ behavior: fastMode ? 'auto' : 'smooth', block: 'center' }); } catch (e) {}

    function nodeCenter(node) {
      try {
        var r = node.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      } catch (e) { return { x: 0, y: 0 }; }
    }

    function fire(node, type, extra) {
      var o = { bubbles: true, cancelable: true, view: root, detail: 1, button: 0, buttons: 1 };
      for (var k in (extra || {})) o[k] = extra[k];
      if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') {
        try { node.dispatchEvent(new PointerEvent(type, o)); return; } catch (e) {}
      }
      if (typeof MouseEvent === 'function') {
        try { node.dispatchEvent(new MouseEvent(type, o)); } catch (e) {}
      }
    }
    function fireKey(key) {
      ['keydown', 'keyup'].forEach(function (type) {
        if (typeof KeyboardEvent !== 'function') return;
        try {
          ctrl.dispatchEvent(new KeyboardEvent(type, {
            bubbles: true, cancelable: true, view: root, key: key,
            code: key === ' ' ? 'Space' : 'Enter', keyCode: key === ' ' ? 32 : 13, which: key === ' ' ? 32 : 13
          }));
        } catch (e) {}
      });
    }
    function poll() {
      return new Promise(function (resolve) {
        var waited = 0;
        var tickMs = fastMode ? 20 : 60;
        var capMs = fastMode ? 250 : 700;
        (function tick() {
          if (isOptionChecked(el) === want) return resolve(true);
          if (waited >= capMs) return resolve(false);
          waited += tickMs;
          setTimeout(tick, tickMs);
        })();
      });
    }
    function fullSeq(node) {
      var c = nodeCenter(node);
      fire(node, 'pointerdown', { clientX: c.x, clientY: c.y, pointerId: 1, pointerType: 'mouse', isPrimary: true });
      fire(node, 'pointerup',   { clientX: c.x, clientY: c.y, pointerId: 1, pointerType: 'mouse', isPrimary: true });
      fire(node, 'mousedown',   { clientX: c.x, clientY: c.y });
      fire(node, 'mouseup',     { clientX: c.x, clientY: c.y });
      fire(node, 'click',       { clientX: c.x, clientY: c.y });
    }
    // 直接调用节点上 React 绑定的事件处理器（__reactProps$.onClick/onPointerUp…），
    // 与真实点击走同一份 setState，可绕过对事件类型/顺序的猜测
    function reactPropsClick(node) {
      var props = null;
      try {
        for (var k in node) {
          if (k.indexOf('__reactProps') === 0) { props = node[k]; break; }
        }
      } catch (e) {}
      if (!props) return false;
      var ev = {
        type: 'click', target: node, currentTarget: node, nativeEvent: null,
        bubbles: true, cancelable: true, detail: 1, button: 0, buttons: 1,
        clientX: nodeCenter(node).x, clientY: nodeCenter(node).y,
        preventDefault: function () {}, stopPropagation: function () {},
        stopImmediatePropagation: function () {}
      };
      var names = ['onClick', 'onPointerUp', 'onPointerDown', 'onMouseUp', 'onMouseDown'];
      var fired = false;
      names.forEach(function (n) {
        if (typeof props[n] === 'function' && !fired) {
          try { props[n](ev); fired = true; } catch (e) {}
        }
      });
      return fired;
    }

    // 圆点图标优先（腾讯选项的可点击命中区），整个选项行其次
    var hitNodes = [];
    var icon = ctrl.querySelector && ctrl.querySelector(
      '.form-choice-option-normal, .form-radio-option-normal, .form-checkbox-option-normal,' +
      '[class*="option-normal"], [class*="option-icon"], [class*="option-check"]'
    );
    if (icon && icon !== ctrl) hitNodes.push(icon);
    hitNodes.push(ctrl);

    var actions = [];
    hitNodes.forEach(function (node) {
      actions.push(function () { fullSeq(node); }); // 带坐标完整序列（最接近真人）
      actions.push(function () { // 独立带坐标 click
        var c = nodeCenter(node);
        fire(node, 'click', { clientX: c.x, clientY: c.y });
      });
      actions.push(function () { reactPropsClick(node); }); // 直接调用 React 处理器
    });
    actions.push(function () { try { ctrl.click(); } catch (e) {} }); // 浏览器式 click()
    actions.push(function () { // 键盘 Space/Enter（role 控件键盘交互）
      try { ctrl.focus(); } catch (e) {}
      fireKey('Enter');
      fireKey(' ');
    });

    for (var i = 0; i < actions.length; i++) {
      if (isOptionChecked(el) === want) return true;
      actions[i]();
      if (await poll()) return true;
    }
    return isOptionChecked(el) === want;
  }

  /* ---------- 可信输入通道（CDP 真实鼠标事件，isTrusted=true） ----------
   * 部分组件会校验 isTrusted，合成事件一律被忽略。此时经 content.js 把
   * 坐标转发给 background，由 Chrome DevTools Protocol 注入真实点击。 */
  var _clickSeq = 0;
  var _clickWaiters = {};
  var _cdpLastError = null;

  function elementClientCenter(el) {
    try {
      var r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    } catch (e) { return null; }
  }

  // CDP 坐标点击安全校验：确认该坐标命中的最顶层元素确实是目标（或其内部）。
  // 收集表页顶部有「填写 / 统计 / 设置」tab 栏等悬浮元素：若目标中心坐标被它遮挡，
  // 直接按坐标点击会命中 tab 导致页面跳转（如误跳“统计”）。
  function hitTestOk(el, x, y) {
    var hit = null;
    try { hit = document.elementFromPoint(x, y); } catch (e) { return false; }
    if (!hit) return false;
    if (hit === el) return true;
    try { if (el.contains(hit) || hit.contains(el)) return true; } catch (e) {}
    return false;
  }

  // 在目标元素可视区域内找一个“确实命中目标本体”的点击点；全部被遮挡时返回 null
  function safeClickPoint(el) {
    var r = null;
    try { r = el.getBoundingClientRect(); } catch (e) { return null; }
    if (!r || (r.width <= 0 && r.height <= 0)) return null;
    var pts = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + r.width * 0.3, r.top + r.height / 2],
      [r.left + r.width * 0.7, r.top + r.height / 2],
      [r.left + r.width / 2, r.top + r.height * 0.3],
      [r.left + r.width / 2, r.top + r.height * 0.7],
      [r.left + r.width * 0.2, r.top + r.height * 0.2],
      [r.left + r.width * 0.8, r.top + r.height * 0.8],
      [r.left + r.width * 0.1, r.top + r.height * 0.5],
      [r.left + r.width * 0.9, r.top + r.height * 0.5]
    ];
    for (var i = 0; i < pts.length; i++) {
      var x = pts[i][0], y = pts[i][1];
      if (x < 0 || y < 0) continue;
      try {
        if (x > (window.innerWidth || 0) || y > (window.innerHeight || 0)) continue;
      } catch (e) {}
      if (hitTestOk(el, x, y)) return { x: x, y: y };
    }
    return null;
  }

  function requestTrustedClick(x, y, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'cc' + Date.now().toString(36) + (++_clickSeq);
      var settled = false;
      function finish(ok, err) {
        if (settled) return;
        settled = true;
        delete _clickWaiters[id];
        _cdpLastError = ok ? null : (err || '可信点击失败');
        resolve(!!ok);
      }
      _clickWaiters[id] = function (ok, err) { finish(ok, err); };
      try {
        root.postMessage({ source: NAMESPACE, type: 'cdp-click', id: id, x: x, y: y }, '*');
      } catch (e) { return finish(false, '消息发送失败'); }
      setTimeout(function () { finish(false, (Math.round((timeoutMs || 6000) / 100) / 10) + 's 内未收到后台应答（通道未启用？）'); }, timeoutMs || 6000);
    });
  }

  root.addEventListener('message', function (event) {
    var d = event.data;
    if (!d || d.source !== EXT_NAMESPACE || d.type !== 'cdp-click-result') return;
    var waiter = _clickWaiters[d.id];
    if (waiter) waiter(!!d.ok, d.error || null);
  });

  // 图片/文件题：请求 background 跨域下载图片，以 base64 回传（供主世界构建 File 写入上传框）
  var _fetchWaiters = {};
  var _fetchSeq = 0;
  function requestFetchFile(url, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'ff' + Date.now().toString(36) + (++_fetchSeq);
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        delete _fetchWaiters[id];
        resolve(res);
      }
      _fetchWaiters[id] = finish;
      try {
        root.postMessage({ source: NAMESPACE, type: 'fetch-file', id: id, url: String(url || '') }, '*');
      } catch (e) { return finish({ ok: false, error: '消息发送失败' }); }
      setTimeout(function () {
        finish({ ok: false, error: ((timeoutMs || 30000) / 1000) + 's 内未收到图片数据（URL 不可访问或扩展后台未响应？）' });
      }, timeoutMs || 30000);
    });
  }

  root.addEventListener('message', function (event) {
    var d = event.data;
    if (!d || d.source !== EXT_NAMESPACE || d.type !== 'fetch-file-result') return;
    var w = _fetchWaiters[d.id];
    if (w) w({ ok: !!d.ok, error: d.error || null, base64: d.base64 || null, mime: d.mime || '', size: d.size || 0 });
  });

  // 本地文件路径：请求 background 用 CDP 把磁盘文件直接注入 <input type="file">（无需下载/本地服务）
  var _uploadWaiters = {};
  var _uploadSeq = 0;
  function requestLocalUpload(path, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'lu' + Date.now().toString(36) + (++_uploadSeq);
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        delete _uploadWaiters[id];
        resolve(res);
      }
      _uploadWaiters[id] = finish;
      try {
        root.postMessage({ source: NAMESPACE, type: 'local-upload', id: id, path: String(path || '') }, '*');
      } catch (e) { return finish({ ok: false, error: '消息发送失败' }); }
      setTimeout(function () {
        finish({ ok: false, error: ((timeoutMs || 15000) / 1000) + 's 内未收到后台应答（本地上传通道不可用？）' });
      }, timeoutMs || 15000);
    });
  }

  root.addEventListener('message', function (event) {
    var d = event.data;
    if (!d || d.source !== EXT_NAMESPACE || d.type !== 'local-upload-result') return;
    var w = _uploadWaiters[d.id];
    if (w) w({ ok: !!d.ok, error: d.error || null });
  });

  // 附件式上传：把文件（磁盘路径 / base64 / http）连同点击坐标发给后台，
  // 由后台拦截“添加图片”弹出的系统文件选择框并注入文件
  var _attWaiters = {};
  var _attSeq = 0;
  function requestAttachmentUpload(msg, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'au' + Date.now().toString(36) + (++_attSeq);
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        delete _attWaiters[id];
        resolve(res);
      }
      _attWaiters[id] = finish;
      try {
        var out = Object.assign({ source: NAMESPACE, type: 'attachment-upload', id: id }, msg || {});
        root.postMessage(out, '*');
      } catch (e) { return finish({ ok: false, error: '消息发送失败' }); }
      setTimeout(function () {
        finish({ ok: false, error: ((timeoutMs || 45000) / 1000) + 's 内未收到后台应答（附件上传通道不可用？）' });
      }, timeoutMs || 45000);
    });
  }

  root.addEventListener('message', function (event) {
    var d = event.data;
    if (!d || d.source !== EXT_NAMESPACE || d.type !== 'attachment-upload-result') return;
    var w = _attWaiters[d.id];
    if (w) w({ ok: !!d.ok, error: d.error || null });
  });

  // 选项上“适合真实点击”的命中节点，按命中精度从高到低：选项文字 → 选项内容 → 圆形图标 → 整行
  function clickNodesOf(opt) {
    var nodes = [];
    var sel = [
      '[class*="option-text-content"]',
      '[class*="option-text"]',
      '[class*="option-content"]',
      '[class*="option-normal"]',
      '[role="radio"], [role="checkbox"]'
    ];
    var q = opt && opt.querySelector;
    if (q) {
      for (var si = 0; si < sel.length; si++) {
        var m = null;
        try { m = opt.querySelector(sel[si]); } catch (e) {}
        if (m && m !== opt && nodes.indexOf(m) === -1) nodes.push(m);
      }
    }
    if (nodes.indexOf(opt) === -1) nodes.push(opt);
    return nodes;
  }

  // 用「最新 DOM」判断某选项当前是否处于 want 状态：
  // 按文字重新定位同组选项，避免点击后 React 重建节点导致旧引用失效而误判。
  function optionStateNow(block, opt, want) {
    want = want !== false;
    var t = normalizeText(optionTextOf(opt));
    var target = opt;
    if (t && block) {
      var list = gatherOptionEls(block.element);
      for (var i = 0; i < list.length; i++) {
        if (normalizeText(optionTextOf(list[i])) === t) { target = list[i]; break; }
      }
    }
    return isOptionChecked(target) === want;
  }

  async function trustedClickOption(opt, want, block) {
    want = want !== false; // true=点成选中，false=点成取消
    // 先按当前文字重新取回同组选项节点（可能已被 React 重建），再在其上做真实点击
    var t = normalizeText(optionTextOf(opt));
    var fresh = opt;
    if (t && block) {
      var list = gatherOptionEls(block.element);
      for (var fi = 0; fi < list.length; fi++) {
        if (normalizeText(optionTextOf(list[fi])) === t) { fresh = list[fi]; break; }
      }
    }
    if (optionStateNow(block, fresh, want)) return true;
    var tries = clickNodesOf(fresh);
    var pollMs = fastMode ? 50 : 150;
    var capMs = fastMode ? 800 : 3000;
    for (var i = 0; i < tries.length; i++) {
      var node = tries[i];
      if (node !== fresh && !isElVisible(node)) continue;
      try { node.scrollIntoView({ behavior: fastMode ? 'auto' : 'smooth', block: 'center' }); } catch (e) {}
      await sleep(fastMode ? 20 : 300);
      // 坐标必须确实命中选项本体：被顶部 tab 栏等悬浮元素遮挡时绝不按坐标点击（防止误点跳页）
      var safe = safeClickPoint(node);
      if (!safe) continue;
      if (!(await requestTrustedClick(safe.x, safe.y, 6000))) continue;
      var waited = 0;
      while (waited < capMs) {
        await sleep(pollMs);
        if (optionStateNow(block, fresh, want)) return true;
        waited += pollMs;
      }
    }
    // 全部候选节点都被遮挡或 CDP 通道不可用：退回合成 click（直接点在节点上，不会误点遮挡元素）
    try { fresh.click(); } catch (e) { return false; }
    var waited2 = 0;
    while (waited2 < capMs) {
      await sleep(pollMs);
      if (optionStateNow(block, fresh, want)) return true;
      waited2 += pollMs;
    }
    return false;
  }

  // 在题目块内找「可见」的文本输入控件（跳过隐藏的备用渲染副本）
  function isElVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    try { return el.getClientRects().length > 0; } catch (e) { return true; }
  }

  function textInputOf(scope) {
    var els = Array.prototype.slice.call(scope.querySelectorAll(
      'input[type="text"], input[type="search"], input:not([type]), input[type="number"], ' +
      'input[type="tel"], input[type="email"], input[type="url"], textarea, .text-input'
    ));
    for (var i = 0; i < els.length; i++) {
      if (isElVisible(els[i])) return els[i];
    }
    return els[0] || null;
  }

  /* ---------- 图片/文件上传题（腾讯问卷“上传图片/文件”无文本框） ---------- */
  // 上传控件通常是块内隐藏的 <input type="file">；个别组件也支持把文件放进上传区。
  function uploadInputOf(scope) {
    if (!scope || scope.nodeType !== 1) return null;
    try {
      var els = Array.prototype.slice.call(scope.querySelectorAll('input[type="file"]'));
      for (var i = 0; i < els.length; i++) {
        if (isElVisible(els[i])) return els[i];
      }
      return els[0] || null;
    } catch (e) { return null; }
  }

  // 题目容器识别（腾讯上传控件常渲染在题目块外侧/兄弟层）
  var QCONTAINER_SEL = '.question[data-qid], div[data-qid], .question, .q[data-kind], ' +
                       '[class*="question-item"]:not([class*="question-item-root"]), ' +
                       '[class*="questionnaire-item"], [data-question-type], [class*="form-question"]';
  function qContainerOf(el) {
    if (!el || el.nodeType !== 1) return null;
    try { return el.closest(QCONTAINER_SEL); } catch (e) { return null; }
  }
  // 该文件输入框是否属于本题（或“孤儿”未归属任何题目块 —— 腾讯常见渲染方式）
  function uploadRelatedToBlock(fi, block) {
    var owner = qContainerOf(fi);
    if (!owner) return true; // 孤儿控件，通常就是当前上传题
    var el = (block && block.element) || block;
    if (!el || el.nodeType !== 1) return false;
    var blockOwner = qContainerOf(el) || el;
    if (owner === blockOwner) return true;
    try {
      if (owner.contains(el) || el.contains(owner)) return true;
    } catch (e) {}
    return false;
  }
  // 在更大的范围内寻找本题的上传控件：题目块 → 逐级祖先 → 全页孤儿/相邻控件
  function findUploadControl(block) {
    var el = (block && block.element) || block;
    if (!el || el.nodeType !== 1) return null;
    var loc = uploadInputOf(el);
    if (loc) return loc;
    var any = null;
    var upEl = el.parentElement;
    for (var depth = 0; upEl && depth < 5; upEl = upEl.parentElement, depth++) {
      var inps;
      try { inps = upEl.querySelectorAll('input[type="file"]'); } catch (e) { break; }
      for (var i = 0; i < inps.length; i++) {
        var fi = inps[i];
        if (fi === loc) continue;
        if (!uploadRelatedToBlock(fi, block)) continue;
        if (isElVisible(fi)) return fi;
        if (!any) any = fi;
      }
    }
    // 全页兜底：只接受“孤儿”或同属本题容器的文件输入
    var all;
    try { all = document.querySelectorAll('input[type="file"]'); } catch (e) { return any; }
    for (var j = 0; j < all.length; j++) {
      if (all[j] === loc || all[j] === any) continue;
      if (!uploadRelatedToBlock(all[j], block)) continue;
      if (isElVisible(all[j])) return all[j];
      if (!any) any = all[j];
    }
    return any || null;
  }

  // 成功预览的检测范围：题块 + 上传控件附近/所属容器（孤儿控件渲染在块外时也能看到缩略图）
  function uploadVisualDoneWide(block, inp) {
    var el = (block && block.element) || block;
    if (el && el.nodeType === 1 && uploadVisualDone(el)) return true;
    var scan = [];
    function push(n) { if (n && n.nodeType === 1 && scan.indexOf(n) === -1) scan.push(n); }
    if (inp) {
      var cur = inp.parentElement;
      for (var i = 0; cur && i < 4; cur = cur.parentElement, i++) push(cur);
      push(qContainerOf(inp));
    } else if (el) {
      var cur2 = el.parentElement;
      for (var k = 0; cur2 && k < 4; cur2 = cur2.parentElement, k++) push(cur2);
    }
    for (var s = 0; s < scan.length; s++) {
      if (uploadVisualDone(scan[s])) return true;
    }
    return false;
  }

  // 档案答案是否形如“图片来源”（本地路径/图片URL/data 图片）——用于被误判为 text 的上传题兜底
  function looksLikeImageAnswer(a) {
    var t = String(a || '').split(/\s+/)[0];
    if (/^data:image\//i.test(t)) return true;
    if (/^https?:\/\//i.test(t)) {
      var p = t.split(/[?#]/)[0].toLowerCase();
      return /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/.test(p) ||
             /(^|\/)(image|img|pic|photo|upload|attachment)\//i.test(p);
    }
    // 本地磁盘路径（Mac: / 开头；Windows: C:\ 开头；~ 开头）
    if (/^~?\//.test(t) || /^[A-Za-z]:[\\/]/.test(t)) {
      return /\.(png|jpe?g|gif|webp|bmp|svg|ico|heic|avif)$/i.test(t);
    }
    return false;
  }
  function looksLikeLocalPath(a) {
    var t = String(a || '').split(/\s+/)[0];
    return !/^https?:/i.test(t) && !/^data:/i.test(t) && (/^~?\//.test(t) || /^[A-Za-z]:[\\/]/.test(t));
  }

  // 上传是否已在页面上“上架”：出现缩略图 / 已上传列表 / 成功态样式中的任一种。
  // 上传完成前页面常见“上传中”转圈，缩略图/条目出现后才算成功。
  function uploadVisualDone(scope) {
    if (!scope || scope.nodeType !== 1) return false;
    try {
      var imgs = scope.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        if (!isElVisible(imgs[i])) continue;
        var src = imgs[i].getAttribute('src') || '';
        if (/^https?:/i.test(src)) return true; // 远程缩略图已渲染
      }
    } catch (e) {}
    var sel = '[class*="upload-item"], [class*="upload-list"], [class*="file-item"], [class*="image-item"], ' +
              '[class*="img-item"], [class*="upload-success"], [class*="upload-done"], [class*="uploaded"], ' +
              '[class*="file-done"], [class*="preview-item"], [class*="has-img"], [class*="has-file"]';
    try {
      var nodes = scope.querySelectorAll(sel);
      for (var j = 0; j < nodes.length; j++) {
        if (isElVisible(nodes[j])) return true;
      }
    } catch (e) {}
    return false;
  }

  // 上传区实时状态摘要（用于失败诊断）
  function uploadStateNote(block) {
    var el = block.element || block;
    var parts = [];
    try {
      var fis = el.querySelectorAll('input[type="file"]');
      parts.push('fileInput:' + fis.length);
      if (fis[0]) parts.push('files:' + (fis[0].files ? fis[0].files.length : 0));
    } catch (e) {}
    try {
      var vis = 0;
      var imgs = el.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) if (isElVisible(imgs[i])) vis++;
      parts.push('可见图片:' + vis);
    } catch (e) {}
    if (el.dataset && el.dataset.tfUploaded) parts.push('已标记完成');
    return parts.join(' ') || '(未发现上传控件)';
  }

  // 上传题卡的详细现场快照（用于“等待上架超时”时输出真实 DOM，帮助判断页面处于哪一步）
  function uploadCardInfo(b) {
    var el = (b && b.element) || b;
    if (!el || el.nodeType !== 1) return '(无题卡元素)';
    var parts = [];
    var cls = '';
    try {
      cls = (el.className && el.className.baseVal !== undefined) ? el.className.baseVal : el.className;
    } catch (e) {}
    parts.push('class=' + String(cls || '').replace(/\s+/g, ' ').slice(0, 120));
    try {
      var imgs = el.querySelectorAll('img');
      var imgInfo = [];
      for (var i = 0; i < imgs.length && imgInfo.length < 3; i++) {
        var im = imgs[i];
        var imSrc = (im.getAttribute('src') || '').slice(0, 60);
        var imVis = isElVisible(im);
        imgInfo.push((imVis ? '可见' : '隐藏') + ':' + ((im.naturalWidth || 0) + 'x' + (im.naturalHeight || 0)) + ':' + imSrc);
      }
      parts.push('img[' + imgs.length + ']=' + (imgInfo.join(' ') || '无'));
    } catch (e) {}
    try {
      var visText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      parts.push('文字="' + visText + '"');
    } catch (e) {}
    var def = null;
    try { def = el.querySelector('[class*="-default"], [class*="add-image"], [class*="upload-default"], [class*="empty-"]'); } catch (e) {}
    if (def) parts.push('存在默认空态占位(未上传)');
    var prog = null;
    try { prog = el.querySelector('[class*="progress"], [class*="loading"], [class*="spinner"], [class*="loading-"]'); } catch (e) {}
    if (prog) parts.push('存在进度/加载元素');
    return parts.join(' | ');
  }

  // 判断题卡是否“已接受文件”：默认“添加图片/上传”空态已消失，且没有明确的上传失败提示。
  // 页面接受文件后即使缩略图渲染方式无法被脚本识别，也可放行交由提交校验做最终仲裁。
  function uploadCardAcceptedState(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      var def = el.querySelector('[class*="-default"], [class*="add-image"], [class*="upload-default"]');
      if (def && isElVisible(def)) return false; // 仍是默认空态
      var pool = el.querySelectorAll('div, span, p, [role="alert"]');
      for (var i = 0; i < pool.length; i++) {
        if (!isElVisible(pool[i])) continue;
        var ft = (pool[i].innerText || '').replace(/\s+/g, '');
        if (/上传失败|上传出错|重新上传|上传不成功/.test(ft) && ft.length < 40) return false;
      }
      return true;
    } catch (e) { return false; }
  }

  // 主世界把 base64 构造成 File（供写入 <input type="file">；图片/文档通用）
  var MIME_EXT = {
    'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/gif': '.gif',
    'image/webp': '.webp', 'image/bmp': '.bmp', 'image/svg+xml': '.svg', 'image/x-icon': '.ico',
    'image/heic': '.heic', 'image/avif': '.avif',
    'application/pdf': '.pdf', 'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-powerpoint': '.ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'text/plain': '.txt', 'text/csv': '.csv', 'application/zip': '.zip',
    'application/x-rar-compressed': '.rar', 'application/x-7z-compressed': '.7z',
    'application/octet-stream': '.bin'
  };
  function mimeExtOf(mime) {
    var m = String(mime || '').split(';')[0].trim().toLowerCase();
    return MIME_EXT[m] ? MIME_EXT[m].replace(/^\./, '') : '';
  }
  function guessImageType(url, serverMime) {
    var m = String(serverMime || '').split(';')[0].trim().toLowerCase();
    if (/^image\//.test(m)) return m;
    var u = String(url || '').split(/[?#]/)[0].toLowerCase();
    if (/\.png$/.test(u)) return 'image/png';
    if (/\.gif$/.test(u)) return 'image/gif';
    if (/\.webp$/.test(u)) return 'image/webp';
    if (/\.jpe?g$/.test(u)) return 'image/jpeg';
    if (/\.svg$/.test(u)) return 'image/svg+xml';
    return 'image/jpeg';
  }
  function fileFromImageBytes(base64, url, serverMime) {
    try {
      var bin = atob(String(base64 || '').replace(/\s+/g, ''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var type = guessImageType(url, serverMime);
      var name = 'form_upload_' + Date.now().toString(36) + (MIME_EXT[type] || '.img');
      return new File([bytes], name, { type: type });
    } catch (e) { return null; }
  }
  function fileFromDataUrl(dataUrl) {
    try {
      var comma = String(dataUrl || '').indexOf(',');
      if (comma < 0) return null;
      var meta = String(dataUrl).slice(5, comma);
      var mime = (meta.split(';')[0] || 'application/octet-stream').toLowerCase();
      var ext = mimeExtOf(mime);
      if (!ext) {
        var m2 = /^data:[^/]+\/([a-z0-9.+-]+)/i.exec(String(dataUrl));
        ext = m2 ? m2[1] : 'bin';
      }
      if (ext === 'jpeg') ext = 'jpg';
      var name = 'form_upload_' + Date.now().toString(36) + '.' + ext;
      return new File([fileFromImageBytes(String(dataUrl).slice(comma + 1), '', mime)], name, { type: mime });
    } catch (e) { return null; }
  }

  // 附件式“添加图片/上传”入口：有些腾讯模板的题目块内没有 <input type="file">，
  // 上传靠页面全局附件控件弹出的系统文件选择框，引擎需找到那个可点击入口。
  function uploadTriggerEl(block) {
    var el = (block && block.element) || block;
    if (!el || el.nodeType !== 1 || typeof el.querySelectorAll !== 'function') return null;
    var nodes = el.querySelectorAll('div, button, a, label, span, [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!isElVisible(n)) continue;
      var tag = (n.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') continue;
      var cls = '';
      try {
        var rawCls = (n.className && n.className.baseVal !== undefined) ? n.className.baseVal : n.className;
        cls = String(rawCls || '');
      } catch (e) {}
      var role = '';
      try { role = String(n.getAttribute && n.getAttribute('role') || ''); } catch (e) {}
      var txt = '';
      try { txt = String((n.innerText || n.textContent || '')).replace(/\s+/g, ''); } catch (e) {}
      if (!txt || txt.length < 2 || txt.length > 48) continue;
      var classHit = /file-image|upload-image|form-file|file-upload|add-file|attachment|upload-trigger|upload-btn/i.test(cls);
      var textHit = /^添加(图片|附件|文件)|^上传|^选择(图片|文件)|^点击(上传|添加)|添加图片/.test(txt);
      if (classHit || textHit) return n;
    }
    return null;
  }

  // “其他”选项识别：文案为“其他/其它”，或自带 option-other/is-other 类
  function isOtherOptionEl(opt) {
    if (!opt || !opt.nodeType) return false;
    var t = '';
    try { t = normalizeText(optionTextOf(opt) || ''); } catch (e) {}
    if (t === '其他' || t === '其它') return true;
    var cls = '';
    try {
      var raw = (opt.className && opt.className.baseVal !== undefined) ? opt.className.baseVal : opt.className;
      cls = String(raw || '');
    } catch (e) {}
    return /(^|\s)is-other(\s|$)/.test(cls) || /option-other/.test(cls);
  }

  function findOtherOptionEl(block) {
    var el = (block && block.element) || block;
    if (!el) return null;
    var opts = gatherOptionEls(el);
    for (var i = 0; i < opts.length; i++) {
      if (isOtherOptionEl(opts[i])) return opts[i];
    }
    return null;
  }

  function optionMatchAnyOf(block, ansToken) {
    var el = (block && block.element) || block;
    if (!el) return false;
    var opts = gatherOptionEls(el);
    for (var i = 0; i < opts.length; i++) {
      if (optionMatchLevel(opts[i], [ansToken]) > 0) return true;
    }
    return false;
  }

  // 解析“选其他 + 补充文本”：档案里写「其他：文本」即可；若已选其他，档案中
  // 又出现无法匹配任何选项的杂余文本，也一并作为补充文本填入。
  function otherTextFromAnswer(block, answer) {
    var otherEl = findOtherOptionEl(block);
    if (!otherEl) return { hasOther: false, text: '' };
    var tokens = String(answer || '').split(/[,，、]/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!tokens.length) return { hasOther: false, text: '' };
    var pickOther = tokens.some(function (a) {
      var nt = a;
      try { nt = normalizeText(a); } catch (e) {}
      return /^其他|^其它/.test(nt) || optionMatchLevel(otherEl, [a]) > 0;
    });
    if (!pickOther) return { hasOther: false, text: '' };
    var parts = [];
    tokens.forEach(function (a) {
      var raw = String(a || '').trim();
      if (!raw) return;
      // 带分隔符的规范写法：其他：文本 / 其他-文本 …
      var m = raw.match(/^(?:其他|其它)\s*[:：,，;；、\-—]\s*(.+)$/);
      if (m) { var seg = m[1].trim(); if (seg) parts.push(seg); return; }
      var norm = raw.replace(/\s+/g, '');
      // 纯“其他/其它”本体（不带补充文字）→ 只需勾选
      if (/^(?:其他|其它)(?:[:：,，;；、\-—]*)$/i.test(norm)) return;
      // 该 token 精确等于某个“非其他”选项文案（例如某选项就叫“其他备注”），不属于补充文本
      var exactOtherOpt = false;
      try {
        var blkEl = (block && block.element) || block;
        exactOtherOpt = gatherOptionEls(blkEl).some(function (o) {
          return o !== otherEl && optionMatchLevel(o, [raw]) === 2;
        });
      } catch (e) {}
      if (exactOtherOpt) return;
      // 形如“其他123”：去掉“其他/其它”前缀后，剩余内容当作补充文本
      if (/^(?:其他|其它)/i.test(norm)) {
        var rest = raw.replace(/^(?:其他|其它)/i, '').replace(/^[:：,，;；、\-—\s]+/, '').trim();
        if (rest) { parts.push(rest); return; }
      }
      if (!optionMatchAnyOf(block, raw)) parts.push(raw);
    });
    return { hasOther: true, text: parts.join('、').trim() };
  }

  // 在“其他”选项的补充输入框中填入自由文本（该输入框随“其他”选中后才渲染）
  async function fillOtherTextAt(block, text, speedMs, sig) {
    for (var attempt = 0; attempt < 8; attempt++) {
      if (sig && sig.aborted) throw abortError();
      await sleep(attempt ? 250 : 140);
      var otherEl = findOtherOptionEl(block);
      if (!otherEl) continue;
      var input = otherEl.querySelector('textarea, input[type="text"], input:not([type]), [contenteditable="true"]');
      if (!input) continue;
      if (String(input.value || '').trim() === text) return true;
      await typeTextInto(input, text, speedMs || 120, sig, function () {});
      await sleep(200);
      if (String(input.value || '').trim()) return true;
    }
    return false;
  }

  /* ---------- 选择器策略（demo + 真实腾讯文档兼容） ---------- */
  var SELECTORS = {
    questionBlocks: [
      '.form-body .question[data-qid]', // 腾讯收集表（div 化控件）
      'div.question[data-qid]',
      '.question[data-qid]',
      '.q[data-kind]', // demo
      '[class*="question-item"]:not([class*="question-item-root"])',
      '[class*="questionnaire-item"]',
      '[data-question-type]',
      '[class*="form-question"]'
    ].join(','),
    title: [
      '.title', // demo
      '.question-title',
      '[class*="question-title"]',
      '[class*="question-label"]',
      'h3',
      'h4',
      'label'
    ].join(','),
    textInput: [
      'input[type="text"]',
      'input:not([type])',
      'textarea',
      '.text-input'
    ].join(','),
    radioInput: 'input[type="radio"]',
    checkboxInput: 'input[type="checkbox"]',
    option: [
      '.opt', // demo
      'label',
      '[class*="option"]',
      '[class*="radio-item"]',
      '[class*="checkbox-item"]'
    ].join(','),
    submitBtn: [
      '#btn-submit', // demo
      'button[type="submit"]',
      'button[class*="submit"]',
      '[class*="submit-button"]',
      'button:has-text(提交)'
    ].join(',')
  };

  function querySubmitButton() {
    var cands = [];
    function add(sel) {
      try {
        Array.prototype.forEach.call(document.querySelectorAll(sel), function (el) {
          if (el && el.nodeType === 1) cands.push(el);
        });
      } catch (e) {}
    }
    // 各类候选：演示页 / 原生 submit / 常见提交按钮 class
    add('#btn-submit');
    add('button[type="submit"]');
    add('button[class*="submit"]');
    add('[class*="submit-button"]');
    add('[class*="submit"] button');
    add('.question-commit button, .form-footer button, [class*="footer"] button, [class*="bottom-bar"] button, [class*="operate"] button');
    // 文本兜底：按钮 / role=button，文字含 提交/保存
    Array.prototype.forEach.call(document.querySelectorAll('button, [role="button"]'), function (b) {
      var t = (b.innerText || b.textContent || '').replace(/\s+/g, '');
      if (/提交|立即提交|确认提交|保存/.test(t)) cands.push(b);
    });

    // 过滤不可见；文本含“提交”的优先；同分取页面更靠下的（固定底部提交栏常为最后按钮）
    var best = null, bestScore = -1;
    cands.forEach(function (el) {
      // 不可点的按钮直接排除：如收集未开始时底部是 disabled 的「收集暂未开始」
      if (el.disabled) return;
      var st;
      try { st = getComputedStyle(el); } catch (e) { return; }
      if (st.display === 'none' || st.visibility === 'hidden') return;
      var r = null, hasSize = false;
      try {
        r = el.getBoundingClientRect();
        hasSize = !!(r && (r.width || r.height));
      } catch (e) {}
      if (!r) return;
      var text = (el.innerText || el.textContent || '').replace(/\s+/g, '');
      var s = 0;
      if (/提交|立即提交|确认提交/.test(text)) s += 100;      // 明确“提交”文案最优先
      else if (/保存/.test(text)) s += 40;
      if (el.tagName === 'BUTTON') s += 10;
      if (hasSize) {
        s += 20;
        s += r.top / window.innerHeight;                      // 越靠下分越高（≈归一化 top）
      }
      if (s > bestScore) { bestScore = s; best = el; }
    });
    return best;
  }

  // 二次确认：部分收集表点击「提交」后先弹出确认弹层
  // （如腾讯收集表「确认提交你的结果吗？」→ 确认），需要再点一次。
  function hasVisibleModalLayer() {
    var sels = [
      '[role="dialog"]', '[aria-modal="true"]',
      '[class*="modal"]', '[class*="dialog"]', '[class*="Dialog"]',
      '[class*="confirm"]', '[class*="popup"]', '[class*="Pop"]', '[class*="mask"]'
    ];
    for (var i = 0; i < sels.length; i++) {
      try {
        var list = document.querySelectorAll(sels[i]);
        for (var k = 0; k < list.length; k++) {
          var el = list[k];
          if (!el || el.nodeType !== 1) continue;
          var st;
          try { st = getComputedStyle(el); } catch (e) { continue; }
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          var r;
          try { r = el.getBoundingClientRect(); } catch (e) { continue; }
          if (r && r.width > 40 && r.height > 20) return true;
        }
      } catch (e) {}
    }
    return false;
  }

  // 查找“二次确认”按钮：命中「确认/确定/好的/是的」等正向文案即返回；
  // 弹层里的「提交/继续/再次」字样作为补充（此时已处于提交后轮询阶段，
  // 不会被当作主提交按钮）。
  function queryConfirmButton() {
    var inLayer = hasVisibleModalLayer();
    var best = null, bestScore = -1;
    var all;
    try { all = document.querySelectorAll('button, [role="button"]'); } catch (e) { return null; }
    Array.prototype.forEach.call(all, function (el) {
      if (!el || el.nodeType !== 1) return;
      var st;
      try { st = getComputedStyle(el); } catch (e) { return; }
      if (st.display === 'none' || st.visibility === 'hidden') return;
      var r;
      try { r = el.getBoundingClientRect(); } catch (e) { return; }
      if (!r || !(r.width || r.height)) return;
      var text = (el.innerText || el.textContent || '').replace(/\s+/g, '');
      if (!text || text.length > 14) return;
      if (/取消|关闭|返回|再想想|放弃|暂不|不需要|不要|算了|no/i.test(text)) return;
      // 「收集暂未开始」弹窗里的「好的」不是提交二次确认，别把它当确认按钮点
      if (inNotStartedModal(el)) return;
      var score = 0;
      // 正向确认文案（含“确认/确定”），优先级最高
      if (/确认|确定|好的|是的|知道了/.test(text)) score += 100;
      // 弹层里的“提交/继续/再次”字样也可视为二次确认的入口
      else if (inLayer && /提交|继续|再次|再点一次/.test(text)) score += 55;
      else return;
      var cls = '';
      try {
        cls = typeof el.className === 'string' ? el.className :
          (el.className && el.className.baseVal !== undefined ? el.className.baseVal : '');
      } catch (e) {}
      if (/modal-footer-ok|button-type-primary|primary|is-primary|confirm|ok/i.test(cls)) score += 40;
      if (score > bestScore) { bestScore = score; best = el; }
    });
    return best;
  }

  /* ---------- 「收集暂未开始」弹窗：检测并自动关闭 ---------- */
  // 腾讯收集表未到开始时间时会弹出 dui 弹窗：标题「收集暂未开始」、正文「本次收集暂未开始，开始时间为: ...」、
  // 底部一个「好的」按钮；同时底部提交位变成 disabled 的「收集暂未开始」按钮（此时题目只读，填了也提交不了）。
  var NOT_STARTED_TEXT_RE = /收集暂未开始|收集尚未开始|暂未开始|未开始收集/;
  var MODAL_SELS = [
    '.dui-modal-mask', '[class*="modal-mask"]', '[role="dialog"]', '[aria-modal="true"]',
    '[class*="modal"]', '[class*="Modal"]', '[class*="dialog"]', '[class*="Dialog"]',
    '[class*="popup"]', '[class*="Pop"]'
  ];

  function elText(el) {
    try { return String((el && (el.innerText || el.textContent)) || ''); } catch (e) { return ''; }
  }

  // 找到“可见且文案含「收集暂未开始」”的弹层（只认弹层，不认整页容器）
  function queryNotStartedModal() {
    for (var i = 0; i < MODAL_SELS.length; i++) {
      var list;
      try { list = document.querySelectorAll(MODAL_SELS[i]); } catch (e) { continue; }
      for (var k = 0; k < list.length; k++) {
        var el = list[k];
        if (!el || el.nodeType !== 1) continue;
        if (!isVisibleEl(el)) continue;
        var t = elText(el).replace(/\s+/g, '');
        if (!t || t.length > 300) continue; // 过长的多半是页面容器而非弹窗
        if (NOT_STARTED_TEXT_RE.test(t)) return el;
      }
    }
    return null;
  }

  // 按钮是否位于「收集暂未开始」弹窗内（避免把弹窗里的「好的」当成提交二次确认去点）
  function inNotStartedModal(el) {
    var node = el, hop = 0;
    while (node && node.nodeType === 1 && hop++ < 8) {
      var cls = '';
      try {
        cls = String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : (node.className || ''));
      } catch (e) {}
      if (/modal|dialog|popup|mask/i.test(cls)) {
        var t = elText(node).replace(/\s+/g, '');
        if (t && t.length <= 300 && NOT_STARTED_TEXT_RE.test(t)) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  // 弹窗里的“关闭”按钮：优先底部主按钮（dui-modal-footer-ok / 好的 / 确定），其次右上角关闭
  function pickModalCloseBtn(modal) {
    if (!modal) return null;
    var cands = [];
    try {
      cands = Array.prototype.slice.call(
        modal.querySelectorAll('button, [role="button"], [class*="modal-close"], [class*="close"]'));
    } catch (e) { return null; }
    var best = null, bestScore = -1;
    cands.forEach(function (el) {
      if (!el || !isVisibleEl(el)) return;
      var t = elText(el).replace(/\s+/g, '');
      var cls = '';
      try {
        cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || ''));
      } catch (e) {}
      var s = 0;
      if (/modal-footer-ok|footer-ok|button-type-primary|is-primary/i.test(cls)) s += 80;
      if (/好的|确定|确认|我知道了|知道了|关闭/.test(t)) s += (t.length <= 4 ? 60 : 30);
      if (/modal-close|close/i.test(cls)) s += 20;
      if (s <= 0) return;
      if (s > bestScore) { bestScore = s; best = el; }
    });
    return best;
  }

  // 点按钮：优先 CDP 可信真实点击（页面可能校验 isTrusted），失败再退回合成 click
  function clickTrustedBest(el) {
    var safe = null;
    try { safe = safeClickPoint(el); } catch (e) {}
    if (safe) {
      try {
        requestTrustedClick(safe.x, safe.y, 2000).then(function (ok) {
          if (!ok) { try { el.click(); } catch (e2) {} }
        }).catch(function () { try { el.click(); } catch (e2) {} });
        return true;
      } catch (e) {}
    }
    try { el.click(); return true; } catch (e) { return false; }
  }

  function pressEscape() {
    try {
      var ev = new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
      });
      var target = document.activeElement || document.body;
      if (target && target.dispatchEvent) target.dispatchEvent(ev);
      document.dispatchEvent(ev);
    } catch (e) {}
  }

  // 关闭「收集暂未开始」弹窗；返回是否命中过弹窗
  function dismissNotStartedModal(note) {
    var modal = queryNotStartedModal();
    if (!modal) return false;
    var text = elText(modal).replace(/\s+/g, ' ').trim().slice(0, 120);
    var btn = pickModalCloseBtn(modal);
    if (btn) clickTrustedBest(btn); else pressEscape();
    // 兜底：500ms 后仍在就再点一次；1.1s 后仍在则直接隐藏遮罩，避免长期挡住页面
    setTimeout(function () {
      var m2 = queryNotStartedModal();
      if (!m2) return;
      var b2 = pickModalCloseBtn(m2);
      if (b2) clickTrustedBest(b2); else pressEscape();
      setTimeout(function () {
        var m3 = queryNotStartedModal();
        if (!m3) return;
        try { m3.style.setProperty('display', 'none', 'important'); } catch (e) {}
        if (note) note('warn', '「收集暂未开始」弹窗点击后仍未关闭，已强制隐藏：' + text);
      }, 600);
    }, 500);
    if (note) note('warn', '检测到「收集暂未开始」弹窗，已自动关闭：' + text);
    return true;
  }

  // 写「刷新续填」待办并刷新页面（scheduleSkipWait=true：刷新后的那一轮不再重算定时等待）。
  // 页面只在加载时读取收集开始状态：到点后页面仍可能显示旧的「收集暂未开始」，
  // 唯一可靠的更新方式就是整页刷新，刷新后由 content 取待办自动接着填。
  function armReloadAndRefresh(profileData, options, logFn) {
    var reloadOptions = {};
    try { reloadOptions = JSON.parse(JSON.stringify(options || {})); } catch (e0) { reloadOptions = {}; }
    reloadOptions.scheduleSkipWait = true;
    var pending = { ts: Date.now(), options: reloadOptions, profileId: (profileData && profileData.id) || '', profile: null };
    var saved = false;
    try {
      try { pending.profile = JSON.parse(JSON.stringify(profileData || null)); } catch (e1) { pending.profile = null; }
      window.sessionStorage.setItem(SCHEDULED_START_KEY, JSON.stringify(pending));
      saved = true;
    } catch (e) {
      // 档案含大图超出 sessionStorage 限额：退化成只记 id，刷新后重新读档案
      try {
        pending.profile = null;
        window.sessionStorage.setItem(SCHEDULED_START_KEY, JSON.stringify(pending));
        saved = true;
      } catch (e2) {}
    }
    if (saved) {
      try { Engine.emit({ type: 'schedule-reload-armed', at: Date.now() }); } catch (e3) {}
      // logFn 可能是脱离调用方 this 的方法引用（如 self.log）：直接调用会因 this.emit 抛错，
      // 导致刷新流程中断（待办已写但页面不刷新，只能靠 background 兜底晚几秒拉起）
      try { if (logFn) logFn('info', '已登记刷新续填待办，正在刷新页面…'); } catch (e6) {}
      setTimeout(function () {
        try { window.location.reload(); }
        catch (e4) { try { window.location.href = window.location.href; } catch (e5) {} }
      }, 400);
    }
    return saved;
  }

  // 是否处于「收集暂未开始」状态：弹窗 / 底部 disabled 的「收集暂未开始」提交位 / 页面提示
  function collectNotStartedText() {
    var modal = queryNotStartedModal();
    if (modal) return elText(modal).replace(/\s+/g, ' ').trim().slice(0, 120);
    try {
      var btns = document.querySelectorAll('.question-commit button, button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var el = btns[i];
        if (!el || !isVisibleEl(el)) continue;
        var t = elText(el).replace(/\s+/g, '');
        if (t && t.length <= 20 && NOT_STARTED_TEXT_RE.test(t)) return t;
      }
    } catch (e) {}
    try {
      var body = document.body ? String(document.body.innerText || '') : '';
      if (NOT_STARTED_TEXT_RE.test(body)) {
        var line = body.split('\n').filter(function (s) { return NOT_STARTED_TEXT_RE.test(s); })[0] || '';
        return line.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    } catch (e) {}
    return '';
  }

  // 常驻监听：只要页面弹出「收集暂未开始」就自动关掉（填写中与空闲时都生效）
  var notStartedWatcherOn = false;
  function engineNote(level, msg) {
    try { if (typeof Engine !== 'undefined' && Engine && Engine.log) Engine.log(level, msg); } catch (e) {}
  }
  function startNotStartedWatcher() {
    if (notStartedWatcherOn) return;
    notStartedWatcherOn = true;
    var last = 0;
    function tick(force) {
      var now = Date.now();
      if (!force && now - last < 900) return; // 节流：页面高频 DOM 变更时避免反复扫描
      last = now;
      try { dismissNotStartedModal(engineNote); } catch (e) {}
    }
    try {
      var mo = new MutationObserver(function () { tick(false); });
      mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
    } catch (e) {}
    window.setInterval(function () { tick(false); }, 1200);
    tick(true);
  }
  if (document.body) startNotStartedWatcher();
  else root.addEventListener('DOMContentLoaded', startNotStartedWatcher, { once: true });

  /* ---------- 「再填一份」循环 ---------- */
  // 可见性 / 文案工具（结果页按钮与详情页操作条均为 div 文案按钮，非 <button>）
  function isVisibleEl(el) {
    if (!el || el.nodeType !== 1) return false;
    var st;
    try { st = getComputedStyle(el); } catch (e) { return false; }
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    var r;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    return !!(r && (r.width || r.height));
  }
  // 更强的“真在屏幕上可见”判断：额外过滤透明度≈0 / 穿透点击 / 完全在视口外的残留层
  function onScreenVisible(el) {
    if (!isVisibleEl(el)) return false;
    try { if (parseFloat(getComputedStyle(el).opacity || '1') < 0.05) return false; } catch (e) {}
    try { if (getComputedStyle(el).pointerEvents === 'none') return false; } catch (e) {}
    try {
      var r = el.getBoundingClientRect();
      var vw = window.innerWidth || document.documentElement.clientWidth;
      var vh = window.innerHeight || document.documentElement.clientHeight;
      if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) return false;
    } catch (e) {}
    return true;
  }
  function visibleTextOf(el) {
    if (!el || el.nodeType !== 1) return null;
    try { return isVisibleEl(el) ? (el.innerText || el.textContent || '').replace(/\s+/g, '') : null; } catch (e) { return null; }
  }
  // 从候选里找“整段文案精确命中 re”的可见元素，并取最内层（避免点到把多个按钮文案合并的外层容器）
  function visibleByText(pool, re) {
    if (!pool) return null;
    var hits = [];
    try {
      Array.prototype.forEach.call(pool, function (el) {
        var t = visibleTextOf(el);
        if (t && re.test(t)) hits.push(el);
      });
    } catch (e) {}
    if (!hits.length) return null;
    var leaf = null;
    for (var i = 0; i < hits.length; i++) {
      var outer = false;
      for (var j = 0; j < hits.length; j++) {
        if (hits[j] !== hits[i] && hits[j].contains && hits[j].contains(hits[i])) { outer = true; break; }
      }
      if (!outer) { leaf = hits[i]; break; }
    }
    if (!leaf) leaf = hits[0];
    return onScreenVisible(leaf) ? leaf : null;
  }
  // 兜底 ②'：不依赖已知容器 class，全文扫描“再填一份 / 再答一份 / 继续填写…”这类按钮文案。
  // 实测部分表单跳到“已提交 N 份”只读详情页后，按钮所在容器 class 不固定（不是
  // submit-result / dui-m-actionbar），用文案兜底找，能多点掉连续出现的每一层「再填一份」。
  var FILL_AGAIN_TEXT_RE = /^(再\s*填|再\s*答|继续填|继续作|再作\s*答)[^\d]{0,8}$/;
  function queryAnyFillAgain() {
    var pool = null;
    try { pool = document.body.querySelectorAll('button, div, span, a, [role="button"]'); } catch (e) { return null; }
    var hits = [];
    Array.prototype.forEach.call(pool, function (el) {
      var t = visibleTextOf(el);
      if (!t || t.length > 18) return;
      if (!FILL_AGAIN_TEXT_RE.test(t)) return;
      // 排除把多个按钮合并显示的大容器
      var r = null;
      try { r = el.getBoundingClientRect(); } catch (e) {}
      if (r && (r.width > 440 || r.height > 220)) return;
      hits.push(el);
    });
    if (!hits.length) return null;
    // 取最内层叶子，并要求真的在屏幕上
    var leaf = null;
    for (var i = 0; i < hits.length; i++) {
      var outer = false;
      for (var j = 0; j < hits.length; j++) {
        if (hits[j] !== hits[i] && hits[j].contains && hits[j].contains(hits[i])) { outer = true; break; }
      }
      if (!outer) { leaf = hits[i]; break; }
    }
    if (!leaf) leaf = hits[0];
    return onScreenVisible(leaf) ? leaf : null;
  }
  // 调试用：收集页面上可见的“再填/继续填”按钮文案样本（文本 + class），失败日志里输出便于定位
  function sampleFillAgainTexts() {
    var out = [];
    try {
      var pool = document.body.querySelectorAll('button, div, span, a, [role="button"]');
      Array.prototype.forEach.call(pool, function (el) {
        var t = visibleTextOf(el);
        if (!t || t.length > 18 || !FILL_AGAIN_TEXT_RE.test(t)) return;
        var r = null;
        try { r = el.getBoundingClientRect(); } catch (e) {}
        if (r && (r.width > 440 || r.height > 220)) return;
        var cls = '';
        try { cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || '')).replace(/\s+/g, ' ').slice(0, 60); } catch (e) {}
        var item = '“' + t + '”(' + cls + ')';
        if (out.indexOf(item) === -1) out.push(item);
        if (out.length >= 4) return;
      });
    } catch (e) {}
    return out.join(' ｜ ') || '(无)';
  }
  // 可见的、真正可写的输入类控件数量（textarea/input/select，且未被 disabled/readOnly/隐藏）：
  // 用于区分“残留只读头但内容其实可填的新空白表单”与“答案只读展示的详情页”。
  function writableInputCount() {
    var n = 0;
    try {
      var ctrls = document.querySelectorAll('textarea, input, select');
      for (var i = 0; i < ctrls.length; i++) {
        var c = ctrls[i];
        if (!isVisibleEl(c)) continue;
        if (c.disabled || c.readOnly) continue;
        if (c.type === 'hidden') continue;
        n++;
      }
    } catch (e) {}
    return n;
  }
  // ① 提交成功结果页（已提交 / 复制此表 / 查看详情 / 再填一份）里的「再填一份」
  function queryResultFillAgain() {
    var scope = null;
    try { scope = document.querySelector('[class*="submit-result-success"], .form-submit-result, [class*="submit-result"]'); } catch (e) {}
    if (!scope) return null;
    var pool = null;
    try { pool = scope.querySelectorAll('div, button, span, [role="button"], a'); } catch (e) {}
    return visibleByText(pool, /^再\s*填\s*一\s*份$/);
  }
  // ② 只读详情页（顶部“你已提交 N 份”+ 底部操作条「再填一份 / 修改我的结果」）中需要再点一次的「再填一份」
  function queryReviewFillAgain() {
    var bar = null;
    try {
      var bars = document.querySelectorAll('.dui-m-actionbar');
      for (var i = 0; i < bars.length; i++) {
        if (isVisibleEl(bars[i]) && bars[i].querySelector('[class*="resubmit"]')) { bar = bars[i]; break; }
      }
    } catch (e) {}
    if (!bar) return null;
    var pool = null;
    try { pool = bar.querySelectorAll('.dui-m-actionbar-item, .dui-m-actionbar-item-text, [role="button"], div'); } catch (e) {}
    return visibleByText(pool, /^再\s*填\s*一\s*份$/);
  }
  // ③ 是否仍停留在“已提交”只读详情视图（真正的空白新表单不会带这些结构）
  function isReadonlyDetailVisible() {
    try {
      if (queryReviewFillAgain()) return true;
      var heads = document.querySelectorAll('[class*="form-header-readonly"]');
      for (var i = 0; i < heads.length; i++) {
        if (onScreenVisible(heads[i])) return true;
      }
    } catch (e) {}
    return false;
  }
  // ④ 点击元素（优先 CDP 可信点击，失败退回合成 click）
  async function clickByPoint(el) {
    if (!el) return false;
    try { el.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
    await sleep(fastMode ? 15 : 250);
    var clicked = false;
    // 坐标须确实命中目标本体（防被顶部 tab 栏等遮挡时误点），否则退回合成 click
    var safe = safeClickPoint(el);
    if (safe) clicked = await requestTrustedClick(safe.x, safe.y, 2500);
    if (!clicked) {
      try { el.click(); clicked = true; } catch (e) { clicked = false; }
    }
    return clicked;
  }
  // 正向判据：页面上存在可编辑控件或未被 readonly/disabled 包裹的选项（空白可填表单才有；只读详情/结果页没有）
  function writableFillSignal() {
    try {
      var ctrls = document.querySelectorAll('textarea, input, select');
      for (var i = 0; i < ctrls.length; i++) {
        var c = ctrls[i];
        if (isVisibleEl(c) && !c.disabled && !c.readOnly && (c.type !== 'hidden')) return true;
      }
    } catch (e) {}
    try {
      var opts = document.querySelectorAll('[role="radio"], [role="checkbox"], [class*="form-option"], [class*="option-item"]');
      for (var j = 0; j < opts.length; j++) {
        var o = opts[j];
        if (!isVisibleEl(o)) continue;
        var n = o, guard = 0, ro = false;
        while (n && n !== document.body && guard++ < 12) {
          if (n.className && /(^|\s)(readonly|disabled)(\s|$)/i.test(String(n.className))) { ro = true; break; }
          n = n.parentElement;
        }
        if (!ro) return true;
      }
    } catch (e) {}
    return false;
  }
  // 排障用：汇总当前页面各关键状态
  function againStateDebug() {
    var d = { stage: '', clicks: 0, resultClicks: 0, reviewClicks: 0 };
    try { d.blocks = (probeQuestions() || []).length; } catch (e) { d.blocks = -1; }
    try { d.resultBtn = !!queryResultFillAgain(); } catch (e) { d.resultBtn = false; }
    try { d.reviewBtn = !!queryReviewFillAgain(); } catch (e) { d.reviewBtn = false; }
    try { d.anyFillAgain = !!queryAnyFillAgain(); } catch (e) { d.anyFillAgain = false; }
    try { d.readonly = isReadonlyDetailVisible(); } catch (e) { d.readonly = false; }
    try { d.writable = writableFillSignal(); } catch (e) { d.writable = false; }
    try { d.writableInputs = writableInputCount(); } catch (e) { d.writableInputs = 0; }
    // 只读详情头（顶部“你已提交 N 份”等）可见文字样本
    try {
      var hs = document.querySelectorAll('[class*="form-header-readonly"], [class*="header-readonly"], [class*="form-header"]');
      for (var i = 0; i < hs.length; i++) {
        if (!onScreenVisible(hs[i])) continue;
        var ht = (hs[i].innerText || hs[i].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (ht) { d.headerText = ht; break; }
      }
    } catch (e) {}
    try { d.fillAgainTexts = sampleFillAgainTexts(); } catch (e) { d.fillAgainTexts = '(无)'; }
    return d;
  }
  // 是否已进入可填写的全新空白表单：
  // 正向“可写控件”成立 + 没有待点的「再填一份」/结果页按钮 + （若仍残留只读头，必须确有可写输入框，
  // 因为新空白表单在切换瞬间可能短暂保留旧只读头节点，而真正的答案只读详情页不会出现可写输入框）。
  function blankFillReady() {
    try {
      var blk = probeQuestions();
      if (!blk.length) return false;
      if (!writableFillSignal()) return false;
      if (queryResultFillAgain()) return false;
      if (queryReviewFillAgain()) return false;
      if (queryAnyFillAgain()) return false;
      if (isReadonlyDetailVisible() && writableInputCount() === 0) return false;
      return true;
    } catch (e) { return false; }
  }
  // 循环续填：自动点掉连续出现的「再填一份」直到进入空白新表单。
  // 实测流程：成功结果页点 1 次 → 部分表单会跳到“你已提交 N 份”只读详情页 → 需再点 1 次该页
  // 的「再填一份」（操作条 resubmit / 结构 class 不固定时用全文文案兜底）→ 才会出现真正的空白新表单。
  // 每次点击后若页面没变化会补点重试；最终返回 {ok, debug}，debug 供失败时打日志定位。
  async function clickFillAgainThenWait(signal) {
    var deadline = Date.now() + (fastMode ? 15000 : 35000);
    var resultClicks = 0, reviewClicks = 0;
    var lastClick = { result: 0, review: 0 };
    while (Date.now() < deadline) {
      if (signal && signal.aborted) throw abortError();
      if (blankFillReady()) {
        var dbg0 = againStateDebug();
        dbg0.stage = 'blank-form-ready';
        dbg0.resultClicks = resultClicks;
        dbg0.reviewClicks = reviewClicks;
        return { ok: true, debug: dbg0 };
      }
      var cand = null, kind = '';
      var rb = null, rv = null, fa = null;
      try { rb = queryResultFillAgain(); } catch (e) {}
      try { rv = queryReviewFillAgain(); } catch (e) {}
      try { fa = queryAnyFillAgain(); } catch (e) {}
      if (rb) { cand = rb; kind = 'result'; }
      else if (rv) { cand = rv; kind = 'review'; }
      else if (fa) { cand = fa; kind = 'review'; } // 全文兜底按“确认页/详情页”统计
      if (cand) {
        var cap = kind === 'result' ? 2 : 3;
        var counts = kind === 'result' ? resultClicks : reviewClicks;
        if (counts < cap && (lastClick[kind] === 0 || Date.now() - lastClick[kind] > (fastMode ? 1800 : 3000))) {
          if (kind === 'result') resultClicks++; else reviewClicks++;
          lastClick[kind] = Date.now();
          await clickByPoint(cand);
          await sleep(fastMode ? 150 : 300);
        }
      }
      await sleep(fastMode ? 120 : 300);
    }
    // 超时给不出可用空白表单：带上现场状态便于排障
    var endState = againStateDebug();
    endState.stage = 'deadline';
    endState.resultClicks = resultClicks;
    endState.reviewClicks = reviewClicks;
    // 兜底：最终页面已可写（有题目块 + 可写控件 + 无任何待点的再填按钮）→ 按已进入空白表单处理
    if ((endState.blocks || 0) > 0 && endState.writable && writableInputCount() > 0 &&
        !endState.resultBtn && !endState.reviewBtn && !endState.anyFillAgain) {
      endState.stage = 'relaxed-blank-ready';
      return { ok: true, debug: endState };
    }
    return { ok: false, debug: endState };
  }

  // 开填前是否需要先点「再填一份」：
  // 定时刷新 / 重新打开页面后常停在“已提交”的结果页或“你已提交 N 份”的只读详情页，
  // 这些页面上的题目全部只读、填不进去，必须先点「再填一份」进入空白新表单。
  // 只有确认存在待点的「再填一份」时才返回 true，正常空白表单不会命中（避免多余点击）。
  function needsFillAgainBeforeFill() {
    try { if (queryResultFillAgain()) return true; } catch (e) {}
    try { if (queryReviewFillAgain()) return true; } catch (e) {}
    try {
      // 全文兜底命中的「再填一份」：只在确实停在只读态（只读详情头/无可写输入框）时才算数
      if (queryAnyFillAgain()) {
        if (isReadonlyDetailVisible()) return true;
        if (writableInputCount() === 0) return true;
      }
    } catch (e) {}
    return false;
  }

  // 是否停在「统计/设置」等非填写页：页头 tab 栏里「填写」未选中、且其他 tab 被选中。
  // 刷新后页面可能恢复在上次离开的 tab（如统计），此时题目渲染不出来，必须先切回「填写」。
  // 返回需要点击的「填写」tab 元素；已在填写页或无 tab 栏时返回 null。
  function needsSwitchToFillTab() {
    var tabs = null;
    try { tabs = document.querySelectorAll('[role="tab"]'); } catch (e) { return null; }
    if (!tabs || !tabs.length) return null;
    var fillEl = null, fillSelected = false, otherSelected = false;
    for (var i = 0; i < tabs.length; i++) {
      var el = tabs[i];
      if (!el || !isVisibleEl(el)) continue;
      var t = elText(el).replace(/\s+/g, '');
      if (!t || t.length > 6) continue;
      var sel = false;
      try { sel = el.getAttribute('aria-selected') === 'true'; } catch (e0) {}
      if (/^填写$/.test(t)) { fillEl = el; fillSelected = sel; }
      else if (sel) otherSelected = true;
    }
    return (fillEl && !fillSelected && otherSelected) ? fillEl : null;
  }

  /* ---------- 页面探测 ---------- */
  // 题干文本：优先取 title 容器里真正的题干（跳过 [多选] 等角标）
  function questionTitleText(block) {
    var titleEl = block.querySelector('.question-title .form-auto-ellipsis') ||
                  block.querySelector('.question-title') ||
                  block.querySelector(SELECTORS.title) ||
                  block;
    var raw = (titleEl.innerText || titleEl.textContent || '').split('\n')[0];
    return String(raw || '').replace(/[*＊]\s*$/, '').trim();
  }

  function probeQuestions() {
    var blocks = Array.from(document.querySelectorAll(SELECTORS.questionBlocks));
    if (!blocks.length) blocks = guessQuestionBlocks();

    return blocks.map(function (block, idx) {
      var titleText = questionTitleText(block);
      var kind = detectKind(block);
      var required = isRequired(block, titleText);
      var opts = [];

      if (kind === 'radio' || kind === 'checkbox') {
        gatherOptionEls(block).forEach(function (opt) {
          var text = optionTextOf(opt);
          if (!text) return;
          opts.push({ text: text, value: (optionControl(opt).value) || text });
        });
        // 选项去重（页面偶发重复渲染）
        var seen = {};
        opts = opts.filter(function (o) {
          var k = normalizeText(o.text);
          if (!k || seen[k]) return false;
          seen[k] = true;
          return true;
        });
      }

      return {
        index: idx + 1,
        titleRaw: titleText,
        titleNorm: normalizeText(titleText),
        kind: kind,
        required: required,
        options: opts,
        element: block
      };
    }).filter(function (q) { return q.titleNorm; });
  }

  function guessQuestionBlocks() {
    // 兜底：找任何包含题干特征（末尾有 * 或“必填”）且内部有输入/选项的元素
    var results = [];
    document.querySelectorAll('div, section, li').forEach(function (el) {
      if (el.querySelector('input, textarea') || el.querySelector('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]')) {
        var txt = (el.innerText || '').split('\n')[0];
        if (txt && (txt.length < 120)) results.push(el);
      }
    });
    // 按包含关系去重：只保留最外层
    return results.filter(function (a) {
      return !results.some(function (b) { return b !== a && b.contains(a); });
    });
  }

  function detectKind(block) {
    var dt = (block.getAttribute('data-kind') || block.getAttribute('data-type') || '').toLowerCase();
    if (dt === 'radio' || dt === 'checkbox') return dt;
    // 图片/文件上传题：无文本框，需按上传处理。
    // 腾讯 data-type 实际值是 fileimage / fileupload 等拼接词，须按包含关系识别（如 fileimage）
    if (dt && /upload|attach|fileimage|file|image|media|picture|photo|pic/i.test(dt)) return 'upload';
    if (['text', 'textarea', 'simple', 'fill', 'single', 'long', 'short', 'paragraph',
         'blank', 'dropdown', 'select', 'number', 'date', 'phone', 'email',
         'member', 'score', 'nps'].indexOf(dt) !== -1) {
      // simple / text 类统一按文本填写处理（腾讯用 textarea 承载单行填空）
      return dt === 'textarea' ? 'textarea' : 'text';
    }
    if (block.querySelector('input[type="radio"], [role="radio"]')) return 'radio';
    if (block.querySelector('input[type="checkbox"], [role="checkbox"]')) return 'checkbox';
    if (block.querySelector('input[type="file"]')) return 'upload';
    if (block.querySelector('textarea')) return 'textarea';
    if (block.querySelector('input')) return 'text';
    return 'text';
  }

  function isRequired(block, titleText) {
    if (block.querySelector('.req') || block.querySelector('[class*="required"]')) return true;
    if (titleText && /[*＊]|（必填）|(必填)|required/.test(titleText)) return true;
    return false;
  }

  /* ---------- 题目匹配 ---------- */
  function matchBlock(blocks, item) {
    var needle = normalizeText(item.question);
    if (!needle) return null;

    // 1. 精确匹配
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i].titleNorm === needle) return { block: blocks[i], confidence: 1 };
    }
    // 2. 子串双向匹配（题干在页面中 / 页面题干在题干中）
    var best = null;
    for (var j = 0; j < blocks.length; j++) {
      var t = blocks[j].titleNorm;
      if (t.indexOf(needle) !== -1 || needle.indexOf(t) !== -1) {
        var conf = t.indexOf(needle) !== -1 ? 0.9 : 0.75;
        if (!best || conf > best.confidence) best = { block: blocks[j], confidence: conf };
      }
    }
    return best;
  }

  /* ---------- 类型化填写 ---------- */
  function typeTextInto(el, text, speedMs, signal, onChar) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(abortError());
      dispatchFocus(el);
      setValueNative(el, '');
      dispatchInput(el);

      var chars = Array.from(String(text || ''));
      if (fastMode) {
        // 极限模式：整段文本一次性写入（非逐字），秒填
        try {
          setValueNative(el, String(text || ''));
          dispatchInput(el);
          if (onChar) onChar(null, chars.length);
          dispatchChange(el);
          dispatchBlur(el);
        } catch (e) { return reject(e); }
        return resolve();
      }

      var i = 0;

      function next() {
        if (signal && signal.aborted) return reject(abortError());
        if (i >= chars.length) {
          dispatchChange(el);
          dispatchBlur(el);
          return resolve();
        }
        var ch = chars[i++];
        setValueNative(el, (el.value || '') + ch);
        dispatchInput(el);
        if (onChar) onChar(ch, i);
        var jitter = Math.floor((Math.random() - 0.5) * 0.4 * speedMs);
        sleep(Math.max(20, speedMs + jitter), signal).then(next).catch(reject);
      }
      next();
    });
  }

  // 选项与答案的匹配级别：2=文本/值完全相等；1=双向子串命中；0=无。
  // 不能直接拿子串结果点选——答案「AB型」会同时子串命中「A型」「B型」「AB型」，
  // 若不优先精确项，第一个点成功的是谁就选谁，曾实测档案填 AB型、页面却选了 B型。
  function optionMatchLevel(opt, answers) {
    var t = normalizeText(optionTextOf(opt));
    var v = normalizeText(optionControl(opt).value || '');
    var best = 0;
    answers.forEach(function (a) {
      var na = normalizeText(a);
      if (!na) return;
      if ((t && t === na) || (v && v === na)) { best = 2; return; }
      if (best < 1 && t && (t.indexOf(na) !== -1 || (na.indexOf(t) !== -1 && na))) best = 1;
    });
    return best;
  }

  async function selectOption(block, answer, kind) {
    var answers = Array.from(new Set(String(answer || '').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean)));
    var result = { ok: false, matchedTargets: 0, cdpTried: false, cdpOk: false, cdpError: null, finalTexts: '', failText: '' };
    if (!answers.length) return result;

    // 收集当前组内选项并分级（2=完全相等 1=子串 0=无关）
    function leveled() {
      var exacts = [], fuzzies = [], all = [];
      gatherOptionEls(block.element).forEach(function (o) {
        var lv = optionMatchLevel(o, answers);
        var rec = { el: o, lv: lv, checked: isOptionChecked(o) };
        if (lv === 2) exacts.push(rec);
        else if (lv === 1) fuzzies.push(rec);
        all.push(rec);
      });
      return { exacts: exacts, fuzzies: fuzzies, all: all };
    }

    var snap = leveled();
    // 存在精确命中时只操作精确项；全部仅为子串命中时才退回子串项
    var useExact = snap.exacts.length > 0;
    var desired = useExact ? snap.exacts : snap.fuzzies;
    result.matchedTargets = desired.length;
    if (!desired.length) return result;

    var needAll = kind === 'checkbox';
    var maxNeed = needAll ? desired.length : 1;

    // 第 1 步：把“应选中但未选中”的目标选项逐个置为选中（合成点击 → input 兜底 → CDP 真实点击）
    for (var round = 0; round < 3; round++) {
      var todo = [];
      desired.forEach(function (r) {
        if (todo.length < maxNeed && !optionStateNow(block, r.el, true)) todo.push(r);
      });
      if (!todo.length) break;
      var changed = false;
      for (var i = 0; i < todo.length; i++) {
        var rec = todo[i];
        var did = await clickOption(rec.el, true);
        if (!did) {
          var inp = optionControl(rec.el);
          if (inp && inp.tagName === 'INPUT') { inp.checked = true; dispatchChange(inp); did = true; }
        }
        if (!did) {
          result.cdpTried = true;
          did = await trustedClickOption(rec.el, true, block);
          if (did) { result.cdpOk = true; result.cdpError = null; }
          else if (!result.cdpError) result.cdpError = _cdpLastError;
        }
        if (did) changed = true;
        else result.failText += (result.failText ? '；' : '') + '「' + optionTextOf(rec.el) + '」点击后未生效';
      }
      if (!changed) break;
      await sleep(fastMode ? 8 : 150);
    }

    // 第 2 步（覆盖/单选）：把“已选中但不在意图集合”的错误选项取消，
    // 兜住“点击被组件记录到邻近选项”（如意图 AB型 却勾到了 B型）这类异常。
    if (overwriteMode || kind === 'radio') {
      for (var u = 0; u < 3; u++) {
        var bad = [];
        leveled().all.forEach(function (r) {
          if (optionStateNow(block, r.el, true) && !(useExact ? r.lv === 2 : r.lv > 0)) bad.push(r);
        });
        if (!bad.length) break;
        var anyUn = false;
        for (var j = 0; j < bad.length; j++) {
          var unw = await clickOption(bad[j].el, false);
          if (!unw) {
            var inp3 = optionControl(bad[j].el);
            if (inp3 && inp3.tagName === 'INPUT') { inp3.checked = false; dispatchChange(inp3); unw = true; }
          }
          if (!unw) {
            result.cdpTried = true;
            unw = await trustedClickOption(bad[j].el, false, block);
            if (unw) result.cdpOk = true;
            else if (!result.cdpError) result.cdpError = _cdpLastError;
          }
          if (unw) anyUn = true;
        }
        if (!anyUn) break;
        await sleep(fastMode ? 8 : 150);
      }
    }

    // 第 3 步：用最新 DOM 终检，真实勾选集合必须 = 意图集合才算成功
    await sleep(fastMode ? 8 : 250);
    var checkedCount = 0, okCount = 0, hasWrong = false;
    leveled().all.forEach(function (r) {
      if (!optionStateNow(block, r.el, true)) return;
      checkedCount++;
      if (useExact ? r.lv === 2 : r.lv > 0) okCount++;
      else hasWrong = true;
      result.finalTexts += (result.finalTexts ? ' | ' : '') + optionTextOf(r.el);
    });
    result.ok = okCount > 0 && !hasWrong && (!needAll || okCount >= desired.length);
    return result;
  }

  // 选项实时状态摘要（用于失败诊断，打印每个选项是否被页面记录为选中及其 class 变化）
  function optionStateSummary(block) {
    function clsOf(node) {
      var raw = '';
      try {
        raw = (node.className && node.className.baseVal !== undefined) ? node.className.baseVal : node.className;
      } catch (e) {}
      return String(raw || '').split(/\s+/).filter(function (t) {
        return /check|radio|option|select|active|is-|cur|picked/.test(t);
      }).slice(0, 6).join('.');
    }
    var parts = gatherOptionEls(block.element).map(function (o) {
      var txt = (optionTextOf(o) || '?').replace(/\s+/g, '').slice(0, 16);
      var st = isOptionChecked(o) ? '[选中]' : '[未选]';
      var cl = clsOf(o);
      return txt + st + (cl ? '(' + cl + ')' : '');
    });
    return parts.join(' ') || '(未解析到选项)';
  }

  /* ---------- 成功/验证码检测 ---------- */

  // 是否已离开“填写视图”：页面上已看不到题目块、可见提交按钮。
  // 说明：收集表填表页顶部常显示“你已提交 N 份”角标，且题干/说明文字可能含
  // “感谢填写”等词，绝不能仅凭页面关键词判定成功（曾导致点完提交后把填表页
  // 误判为成功、漏掉二次确认）。真正的成功信号 = 填写表单消失、切到了结果页。
  // 注：二次确认弹窗打开时表单仍挂在页面上，此处会返回 false，无需再单独判断弹窗。
  function leftFillView() {
    // 1) 页面还有可见题目块
    try {
      var list = document.querySelectorAll(SELECTORS.questionBlocks.join(','));
      for (var i = 0; i < list.length; i++) {
        var st;
        try { st = getComputedStyle(list[i]); } catch (e) { continue; }
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        var r;
        try { r = list[i].getBoundingClientRect(); } catch (e) { continue; }
        if (r && (r.width || r.height)) return false;
      }
    } catch (e) {}
    // 2) 页面还有可见提交按钮
    try {
      if (querySubmitButton()) return false;
    } catch (e) {}
    return true;
  }

  function detectSuccess() {
    // 独立结果页地址（脱离 /fill 填写地址）
    var url = location.href;
    if (/success|result/i.test(url) && url.indexOf('/fill') === -1) return 'success';
    // 已离开填写视图即为提交成功
    try { if (leftFillView()) return 'success'; } catch (e) {}
    return null;
  }

  function detectCaptcha() {
    var text = document.body.innerText || '';
    if (/验证码|安全验证|人机验证|captcha|verify|slide/.test(text)) return true;
    var iframes = document.querySelectorAll('iframe');
    for (var i = 0; i < iframes.length; i++) {
      var src = iframes[i].src || '';
      if (/captcha|recaptcha|verify|slide/.test(src)) return true;
    }
    if (document.querySelector('[class*="captcha"], [id*="captcha"]')) return true;
    return false;
  }

  // 采集页面上最可能解释“没提交/没传完”的提示文本（toast/顶部校验错误等），
  // 用于提交失败时把页面真实原因写进日志与暂停理由。
  function pageNoticeText() {
    var sels = ['[class*="toast"]', '[role="alert"]', '[class*="Toast"]', '[class*="notification"]',
                '[class*="form-error"]', '[class*="form-error-"]', '[class*="error-message"]',
                '[class*="err-message"]', '[class*="validate"]', '[class*="check-error"]',
                '[class*="tip-error"]', '[class*="question-error"]', '[class*="required-hint"]'];
    var out = [];
    try {
      for (var i = 0; i < sels.length; i++) {
        var nodes = document.querySelectorAll(sels[i]);
        for (var j = 0; j < nodes.length; j++) {
          var n = nodes[j];
          if (!isElVisible(n)) continue;
          var t = (n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim();
          if (!t || out.indexOf(t) !== -1) continue;
          out.push(t.slice(0, 120));
          if (out.length >= 3) break;
        }
      }
    } catch (e) {}
    return out.join(' ｜ ');
  }

  /* ---------- 整页信息采集（诊断 / 校验用） ---------- */
  function elHint(el, depth) {
    if (!el || el.nodeType !== 1) return null;
    depth = depth == null ? 3 : depth;
    var cls = typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '';
    var hint = {
      tag: (el.tagName || '').toLowerCase(),
      id: el.id || '',
      cls: String(cls).split(/\s+/).filter(Boolean).slice(0, 4).join('.'),
      text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    };
    if (depth > 0 && el.parentElement) hint.parent = elHint(el.parentElement, depth - 1);
    return hint;
  }

  function inputHint(el) {
    var list = [];
    var nodes = el.querySelectorAll ? el.querySelectorAll('input,textarea,select') : [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      list.push({
        type: n.type || n.tagName.toLowerCase(),
        name: n.name || '',
        placeholder: n.placeholder || '',
        aria: n.getAttribute('aria-label') || n.getAttribute('placeholder') || '',
        value: (n.value || '').toString().slice(0, 40)
      });
      if (list.length >= 8) break;
    }
    return list;
  }

  function pageMeta() {
    return {
      url: location.href,
      origin: location.origin,
      path: location.pathname,
      title: document.title,
      readyState: document.readyState,
      userAgent: navigator.userAgent,
      referrer: document.referrer,
      isTencentForm: /docs\.qq\.com\/form\/(page|s|d\/)/.test(location.href)
    };
  }

  function countControls() {
    function q(s) { return document.querySelectorAll(s).length; }
    return {
      form: q('form'),
      questionBlockHits: q(SELECTORS.questionBlocks),
      input: q('input'),
      radio: q('input[type="radio"]'),
      checkbox: q('input[type="checkbox"]'),
      textarea: q('textarea'),
      select: q('select'),
      button: q('button'),
      titleHits: q(SELECTORS.title),
      roleRadio: q('[role="radio"]'),
      roleCheckbox: q('[role="checkbox"]')
    };
  }

  function collectIntel(profileForDiag) {
    var blocks = probeQuestions();
    var questions = blocks.map(function (q) {
      return {
        index: q.index,
        title: q.titleRaw,
        titleNorm: q.titleNorm,
        kind: q.kind,
        required: q.required,
        options: q.options.map(function (o) { return { text: o.text, value: o.value }; }),
        hint: elHint(q.element, 3),
        inputs: inputHint(q.element)
      };
    });
    var dom = countControls();

    var candidates = [];
    if (!blocks.length) {
      candidates = guessQuestionBlocks().slice(0, 12).map(function (el) { return elHint(el, 2); });
    }

    var bodyText = (document.body && document.body.innerText || '')
      .replace(/\n{3,}/g, '\n\n').trim();

    var diag = null;
    var coveredNorm = {};
    if (profileForDiag && profileForDiag.items && profileForDiag.items.length) {
      diag = profileForDiag.items.map(function (it) {
        var h = matchBlock(blocks, it);
        if (h) coveredNorm[h.block.titleNorm] = true;
        return {
          question: it.question,
          type: it.type,
          answer: it.answer,
          matched: !!h,
          confidence: h ? h.confidence : 0,
          pageTitle: h ? h.block.titleRaw : null,
          pageKind: h ? h.block.kind : null,
          pageRequired: h ? h.block.required : null,
          pageOptions: h ? h.block.options.map(function (o) { return o.text; }) : null
        };
      });
    }

    // 页面必填题中「档案未覆盖」或「未选中/未填写」的清单（帮用户发现漏配）
    var uncoveredRequired = blocks.filter(function (b) {
      return b.required && !coveredNorm[b.titleNorm] && !isBlockFilled(b);
    }).map(function (b) {
      return {
        title: b.titleRaw,
        titleNorm: b.titleNorm,
        kind: b.kind,
        options: b.options.map(function (o) { return o.text; })
      };
    });

    return {
      meta: pageMeta(),
      dom: dom,
      engineReady: true,
      questionCount: questions.length,
      questions: questions,
      candidates: candidates,
      diag: diag,
      uncoveredRequired: uncoveredRequired,
      textSample: bodyText.slice(0, 4000)
    };
  }

  /* ---------- 状态机引擎 ---------- */
  var Engine = {
    controller: null,
    phase: 'idle',
    state: {},

    emit: function (payload) {
      root.postMessage({ source: NAMESPACE, payload: payload }, '*');
    },

    log: function (level, msg, detail) {
      var entry = { t: Date.now(), level: level, msg: msg, detail: detail || null };
      Engine.emit({ type: 'log', entry: entry }); // 用闭包引用而非 this：方法被当作引用传递（丢 this）也不会炸
    },

    setPhase: function (phase, detail) {
      this.phase = phase;
      Engine.emit({ type: 'phase', phase: phase, detail: detail || {} });
    },

    abort: function () {
      if (this.controller) {
        this.controller.abort();
      }
      this.setPhase('aborted');
      this.log('warn', '已收到中止指令，当前动作停止');
    },

    start: async function (profile, options) {
      if (this.phase === 'running') {
        this.log('warn', '引擎已在运行中，忽略重复开始');
        return;
      }
      this.controller = new AbortController();
      var signal = this.controller.signal;
      var self = this;
      fastMode = !!(options && options.extremeMode); // 极限模式置位，供各填写路径压缩内部等待
      overwriteMode = !options || options.fillMode !== 'continue'; // 填写方式：默认覆盖重填；continue=保留已填只补空

      try {
        this.setPhase('running', { profileName: profile.name, total: profile.items.length });
        this.log('info', '开始填写，档案：' + profile.name);
        this.log('info', '配置：' + (fastMode ? '极限模式（1秒速填，忽略拟人化参数）' : '自动提交 ' + (options.autoSubmit === false ? '关闭（填完等人工）' : '开启')) +
          (fastMode ? '' : '，逐题间隔 [' + (options.stepDelay || []).join('~') + '] 秒，打字速度 ' + (options.typeSpeedMs || 120) + 'ms/字') +
          '，填写方式：' + (overwriteMode ? '覆盖已填内容' : '保留已填（只补空）'));

        // 定时开始（scheduleSkipWait：刷新续填那一轮已经到点，不再重复等待）
        if (options.scheduleEnabled && options.scheduleTime && !options.scheduleSkipWait) {
          var target = parseScheduleTime(options.scheduleTime);
          var msOffset = Math.max(0, Math.min(999, parseInt(options.scheduleTimeMs, 10) || 0));
          if (msOffset) target = new Date(target.getTime() + msOffset); // 0.1 秒级精度：HH:MM:SS + 毫秒偏移
          // 毫秒级精度与「到点先刷新页面」互斥：刷新加载需数秒，到点后再刷新不可能毫秒级提交
          if (msOffset && options.scheduleReload) {
            options.scheduleReload = false;
            this.log('warn', '已设置毫秒偏移（' + msOffset + 'ms），毫秒级精度与「到点先刷新页面」互斥：本次到点将直接填写（不刷新）。如需刷新请去掉毫秒偏移');
          }
          var now = new Date();
          var wait = target.getTime() - now.getTime();
          var fmtTarget = function (d) {
            var p = function (n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; };
            return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
          };
          var whenDesc = fmtTarget(target);
          if (wait < 0) {
            if (wait > -SCHEDULE_GRACE_MS) {
              // 刚过点（含“到点刷新页面”后重新加载的耗时）：立即开始，不要顺延到次日
              wait = 0;
              whenDesc = fmtTarget(target) + '（刚过，立即开始）';
            } else {
              wait += 24 * 60 * 60 * 1000; // 当日时刻已过较久，顺延至次日同一时刻
              whenDesc = '次日 ' + fmtTarget(target);
            }
          }
          var waitDesc = wait >= 60000
            ? '约 ' + Math.round(wait / 60000) + ' 分钟'
            : wait >= 1000
              ? '约 ' + Math.round(wait / 1000) + ' 秒'
              : '约 ' + Math.max(100, wait) + ' 毫秒';
          this.log('info', '定时已生效：' + whenDesc + ' 自动开始填写' +
            (options.scheduleReload ? '（到点会先刷新页面，刷新后自动接着填）' : '') +
            (wait > 0 ? '（还需等待' + waitDesc + '，请保持本页打开；毫秒级精度需页面保持前台）' : '（立即开始）'));
          // 小步等待并对照真实时钟：后台标签页的 timer 可能被浏览器节流，
          // 一次长 sleep 可能拖到很晚才醒；每 100ms 核对一次，保证 0.1 秒级定时精度
          var schedDeadline = Date.now() + wait;
          // 到点兜底（无论是否勾「到点刷新」）：页面被 Chrome 冻结（挂后台/内存节省）时
          // 页面定时器完全暂停、引擎到点醒不了。登记 background alarm（到点 +5s 后检查，
          // background 实际在 +8s 触发）：本页没响应 = 引擎没醒 = 强制 reload，刷新后按
          // 「刚过宽限窗口」立即续填。页面正常时 content 会应答“无待办”，alarm 不会动手。
          if (wait > 0) {
            try { this.emit({ type: 'schedule-reload-armed', at: Date.now() + wait + 5000 }); } catch (eArmed) {}
          }
          while (Date.now() < schedDeadline) {
            var schedStep = Math.max(25, Math.min(100, schedDeadline - Date.now()));
            await sleep(schedStep, signal);
          }
          // 「到点先刷新页面」：刷新会销毁当前引擎实例，所以先把“待办”写进 sessionStorage，
          // 刷新后由新页面的 content 脚本取出并自动下发开始指令，接着完成填写。
          if (options.scheduleReload) {
            // 刷新后由新页面接着填，那一轮已经到点：options 里打 scheduleSkipWait 标记，
            // 避免新引擎重算定时被顺延到次日；同时登记 background 强制刷新兜底
            var saved = armReloadAndRefresh(profile, options, function (lv, m) { self.log(lv, m); });
            if (saved) {
              this.log('info', '定时时间到：按设置先刷新页面，刷新完成后自动开始填写');
              return; // 本实例到此为止，填写交给刷新后的页面
            }
            this.log('warn', '「到点先刷新页面」登记待办失败（存储不可用），本次改为刷新前直接填写');
          }
          this.log('info', '定时时间到，开始填写');
        }

        // 首延迟（极限模式下跳过，直接开始）
        if (!fastMode) {
          var firstMs = randRange(options.firstDelay);
          this.log('info', '首次延迟 ' + (firstMs / 1000).toFixed(1) + ' 秒');
          await sleep(firstMs, signal);
        }

        // ======== 循环份数：1＝默认只填 1 份；N>1＝每份提交成功后自动点「再填一份」再填下一份 ========
        var totalCopies = Math.max(1, parseInt(options.loopCount, 10) || 1);
        if (totalCopies > 100) totalCopies = 100;
        if (options.autoSubmit === false && totalCopies > 1) {
          self.log('warn', '「循环份数」需要开启自动提交才能自动续填，当前已关闭自动提交，本轮按 1 份执行');
          totalCopies = 1;
        }
        if (totalCopies > 1) {
          self.log('info', '循环份数：共提交 ' + totalCopies + ' 份（每份成功后自动点「再填一份」继续）');
        }

        for (var copy = 1; copy <= totalCopies; copy++) {
          if (signal.aborted) throw abortError();
          if (copy > 1) {
            // 上一份已提交成功：在成功页点「再填一份」，等待新空白表单渲染完成
            self.log('info', '第 ' + (copy - 1) + '/' + totalCopies + ' 份已提交成功，点击「再填一份」（若出现“你已提交 N 份”确认页会自动再点一次）→ 开始第 ' + copy + '/' + totalCopies + ' 份');
            var againRes = await clickFillAgainThenWait(signal);
            if (!againRes.ok) {
              var ad = againRes.debug || {};
              self.log('error', '「再填一份」流程失败 stage=' + ad.stage +
                ' resultBtn=' + ad.resultBtn + ' reviewBtn=' + ad.reviewBtn +
                ' anyFillAgain=' + ad.anyFillAgain + ' readonly=' + ad.readonly +
                ' blocks=' + ad.blocks + ' writable=' + ad.writable +
                ' writableInputs=' + ad.writableInputs +
                ' 点击次数(结果页/确认页)=' + (ad.resultClicks || 0) + '/' + (ad.reviewClicks || 0) +
                (ad.headerText ? ' 页头="' + ad.headerText + '"' : '') +
                ' 再填文案=' + (ad.fillAgainTexts || '(无)'));
              self.setPhase('paused', {
                reason: '「再填一份」流程未完成：已点击 ' + ((ad.resultClicks || 0) + (ad.reviewClicks || 0)) + ' 次，仍未出现可填的空白表单。最终页面：题目' + ad.blocks + '、可写输入框' + (ad.writableInputs || 0) + '、可见“再填”按钮' + !!ad.anyFillAgain + '。' +
                  (ad.headerText ? '页头提示：“' + ad.headerText + '”。' : '') +
                  '可能按钮被安全策略拦截、或已达表单可填次数上限。请人工查看页面并点击「再填一份」后继续'
              });
              return;
            }
          }

        // 刷新后可能停在上次离开的「统计/设置」页（题目渲染不出来）：自动切回「填写」tab
        var fillTab = null;
        try { fillTab = needsSwitchToFillTab(); } catch (eTab) { fillTab = null; }
        if (fillTab) {
          self.log('info', '检测到当前不在填写页（统计/设置页），自动切回「填写」');
          var switched = false;
          for (var sw = 0; sw < 3; sw++) {
            var swOk = false;
            try { swOk = await clickByPoint(fillTab); } catch (eSw) { swOk = false; }
            await sleep(fastMode ? 150 : 600, signal);
            var remain = null;
            try { remain = needsSwitchToFillTab(); } catch (eSw2) { remain = null; }
            if (!remain) { switched = true; break; }
            if (!swOk) fillTab = remain;
          }
          if (switched) self.log('info', '已切回「填写」页，继续填写');
          else self.log('warn', '自动切回「填写」标签失败，请手动切回填写页后重试');
        }

        // 「收集暂未开始」：先关掉提示弹窗，并等收集真正开始。
        // 页面只在加载时读取收集状态（之后不会自动更新），所以等几秒仍是“未开始”
        // 就整页刷新拉取最新状态（刷新后自动续填），循环直到开始或达到刷新次数上限。
        var nsText = collectNotStartedText();
        if (nsText) {
          dismissNotStartedModal(function (lv, m) { self.log(lv, m); });
          var NS_REFRESH_MAX = 20;
          var nsCount = { n: 0, ts: 0 };
          try {
            var nsRaw = JSON.parse(window.sessionStorage.getItem('tf_ns_refresh_count') || 'null');
            if (nsRaw && nsRaw.n && (Date.now() - (Number(nsRaw.ts) || 0)) < 15 * 60 * 1000) nsCount = nsRaw;
          } catch (eNs) {}
          var startedOk = false;
          for (var nsw = 0; nsw < 20; nsw++) { // 每轮 3 秒；约 9 秒仍未开始则刷新页面
            await sleep(3000, signal);
            if (!collectNotStartedText()) { startedOk = true; break; }
            dismissNotStartedModal(function (lv, m) { self.log(lv, m); });
            if (nsw === 2) {
              if (nsCount.n >= NS_REFRESH_MAX) {
                self.setPhase('paused', {
                  reason: '本次收集暂未开始（' + nsText + '），已自动刷新 ' + nsCount.n + ' 次仍未开始，请核对收集的开始时间设置'
                });
                self.log('warn', '收集长时间未开始，已停止等待');
                return;
              }
              nsCount.n++; nsCount.ts = Date.now();
              try { window.sessionStorage.setItem('tf_ns_refresh_count', JSON.stringify(nsCount)); } catch (eNs2) {}
              self.log('info', '收集显示未开始，但页面状态可能未自动更新，刷新页面拉取最新状态（第 ' + nsCount.n + ' 次）');
              if (armReloadAndRefresh(profile, options, function (lv, m) { self.log(lv, m); })) return; // 刷新后续填交给新页面
              // 待办写入失败（存储不可用）时退化为纯等待
            }
            if (nsw % 4 === 3) self.log('info', '收集尚未开始，已等待约 ' + ((nsw + 1) * 3) + ' 秒…');
          }
          if (!startedOk) {
            self.setPhase('paused', {
              reason: '本次收集暂未开始（' + nsText + '），提示弹窗已自动关闭，请到开始时间后再运行'
            });
            self.log('warn', '收集暂未开始，已停止本次填写');
            return;
          }
          try { window.sessionStorage.removeItem('tf_ns_refresh_count'); } catch (eNs3) {}
          self.log('info', '收集已开始，继续填写');
        }

        // 等待题目渲染（腾讯表单为 SPA，首次打开可能未渲染完；点「再填一份」后同样等待新表单渲染）
        var blocks = [];
        for (var w = 0; w < 10; w++) {
          blocks = probeQuestions();
          // 出现「再填一份」说明停在结果页/已提交详情页，不再空等题目
          if (blocks.length || needsFillAgainBeforeFill()) break;
          if (w < 9) {
            self.log('info', '题目尚未渲染（第 ' + (w + 1) + ' 次探测为空），等待加载…');
            await sleep(randRange(fastMode ? [0.05, 0.1] : [0.5, 0.9]), signal);
          }
        }

        // 刷新/重开页面后若停在“已提交”的结果页或“你已提交 N 份”只读详情页（题目全部只读、
        // 填不进去），先点「再填一份」进入空白新表单，再开始填写。
        if (needsFillAgainBeforeFill()) {
          self.log('info', '当前是「已提交」页面，先点击「再填一份」再开始填写');
          var faRes = await clickFillAgainThenWait(signal);
          if (!faRes.ok) {
            var fd = faRes.debug || {};
            self.log('error', '开填前「再填一份」未完成 stage=' + fd.stage +
              ' resultBtn=' + fd.resultBtn + ' reviewBtn=' + fd.reviewBtn +
              ' anyFillAgain=' + fd.anyFillAgain + ' readonly=' + fd.readonly +
              ' blocks=' + fd.blocks + ' writableInputs=' + (fd.writableInputs || 0) +
              ' 点击次数=' + ((fd.resultClicks || 0) + (fd.reviewClicks || 0)) +
              ' 再填文案=' + (fd.fillAgainTexts || '(无)'));
            self.setPhase('paused', {
              reason: '页面停在「已提交」状态，点击「再填一份」（共 ' + ((fd.resultClicks || 0) + (fd.reviewClicks || 0)) +
                ' 次）后仍未出现可填的空白表单。' +
                (fd.headerText ? '页头提示：“' + fd.headerText + '”。' : '') +
                '请人工点击「再填一份」后继续'
            });
            return;
          }
          // 重新探测新空白表单的题目
          blocks = [];
          for (var rw = 0; rw < 10; rw++) {
            blocks = probeQuestions();
            if (blocks.length) break;
            await sleep(randRange(fastMode ? [0.05, 0.1] : [0.4, 0.8]), signal);
          }
          self.log('info', '已通过「再填一份」进入新的空白表单，探测到 ' + blocks.length + ' 道题目');
        }

        this.log('info', '探测到 ' + blocks.length + ' 道题目');
        if (!blocks.length) {
          this.setPhase('paused', { reason: '未探测到任何题目，请确认页面已加载完成或已进入填写态' });
          return;
        }

        var unmatched = [];
        var typeSpeed = parseInt(options.typeSpeedMs, 10) || 120;

        // 档案答案：优先使用「选择图片」产出的 base64（item.file），否则回退到手填文本/本地路径
        function itemAnswerText(it) {
          if (!it) return '';
          return String((it.file && it.file.dataUrl) || it.answer || '').trim();
        }

        // 忽略档案中的空白行（无题干且无答案，如新建档案遗留的默认空行），避免跳号与误拦截
        var fillItems = profile.items.filter(function (it) {
          return it && (String(it.question || '').trim() || itemAnswerText(it));
        });
        var stepTotal = fillItems.length;

        // 从档案中为某个页面题目块找可用答案：优先同题干精确匹配，其次子串双向匹配
        function answerForBlock(b) {
          var needle = b.titleNorm;
          if (!needle) return null;
          var best = null, bestConf = 0;
          profile.items.forEach(function (it) {
            if (!it) return;
            var q = normalizeText(it.question);
            var a = itemAnswerText(it);
            if (!q || !a) return;
            if (q === needle && bestConf < 1) { best = it; bestConf = 1; return; }
            if (needle.indexOf(q) !== -1 && bestConf < 0.9) { best = it; bestConf = 0.9; return; }
            if (q.indexOf(needle) !== -1 && bestConf < 0.75) { best = it; bestConf = 0.75; return; }
          });
          return best;
        }

        // 填写单个题目块：按页面实际题型分发，返回是否成功。
        // 覆盖模式：即使已填也按档案重填；保留模式：已填视为完成（避免重复触发）。
        // 等待页面上传完成（出现缩略图/上传条目，或文件滞留一定时间后兜底）
        async function waitUploadDone(b, upInp) {
          var cap = fastMode ? 9000 : 18000;
          var waited = 0;
          while (waited < cap) {
            if (signal.aborted) throw abortError();
            await sleep(300, signal);
            waited += 300;
            if (uploadVisualDoneWide(b, upInp)) return true;
            if (upInp && upInp.files && upInp.files.length && waited >= (fastMode ? 5000 : 12000)) {
              // 页面保留文件但没渲染预览缩略图：给足时间后按成功兜底。
              // 注意：这仅是“文件已交给输入框”的信号，并非页面上传成功的铁证；
              // 提交环节会在页面校验不过时自动补填并重提交，不会静默把没传完当完成。
              self.log('warn', '「' + b.titleRaw + '」未检测到缩略图，但文件已就位，视作上传完成（提交时若被页面拦截会自动重试）');
              return true;
            }
          }
          self.log('warn', '「' + b.titleRaw + '」等待页面上传完成超时，页面现场：' + uploadCardInfo(b));
          return false;
        }

        // 上传题填单：档案答案支持三类来源
        //  1) 本地磁盘路径（/Users/...、C:\...、file://...）→ 注入磁盘文件，无需本地服务/URL
        //  2) http(s):// 图片链接 → 后台取图后注入
        //  3) data:image 数据（popup「选择图片」压缩产物）→ 注入
        // 常规模板：题目块内有 <input type="file">，直接向它注入。
        // 附件式模板（如腾讯收集表「图片」题）：块内没有文件框，只有“添加图片/上传”
        // 入口——由后台拦截弹出的系统文件选择框，再把文件交给页面组件上传。
        function sourceFromRaw(raw) {
          var t = String(raw || '').trim();
          if (!t) return null;
          var u = t.split(/[\s\n]+/)[0];
          if (looksLikeLocalPath(u) || /^file:\/\//i.test(t)) {
            var p = t;
            if (/^file:\/\//i.test(p)) {
              try { p = decodeURIComponent(p.replace(/^file:\/\//i, '')); } catch (e) { p = p.replace(/^file:\/\//i, ''); }
            }
            // 还原 shell 风格的转义（如 Mobile\ Documents → Mobile Documents；\\ → \）
            p = p.replace(/\\\s/g, ' ').replace(/\\\\/g, '\\').trim();
            return { kind: 'path', path: p };
          }
          if (/^data:[^;,]+;base64,/i.test(u)) {
            var dm = /^data:([^;,]+);/.exec(u);
            var ext = mimeExtOf(dm && dm[1]);
            if (!ext) {
              var m3 = /^data:[^/]+\/([a-z0-9.+-]+);/i.exec(u);
              ext = m3 ? m3[1] : 'bin';
            }
            if (ext === 'jpeg') ext = 'jpg';
            return { kind: 'data', dataUrl: u, ext: ext };
          }
          if (/^https?:\/\//i.test(u)) return { kind: 'http', url: u };
          return null;
        }

        async function waitAttachmentUpload(b) {
          var cap = fastMode ? 24000 : 45000;
          var el = (b && b.element) || b;
          var waited = 0;
          var staleSince = null; // 卡片一直停留在“默认空态”的累计等待，用于识别“上传根本没开始”
          var changedAt = null;  // 卡片最后一次从默认空态离开的时刻（≈页面接受文件），用于软完成兜底
          while (waited < cap) {
            if (signal.aborted) throw abortError();
            await sleep(400, signal);
            waited += 400;
            if (!el || el.nodeType !== 1) return false;
            // 只看本题卡本身的上架状态（缩略图出现在卡内）。
            // 不要向祖先容器扩散查找，否则同列表里已上传的其它题会被误判为本题的成果。
            if (uploadVisualDone(el)) return true;
            // 跟踪卡内状态：空态占位是否还在、是否出现加载/进度元素
            var hasDef = false;
            var hasLoading = false;
            try {
              var defN = el.querySelector('[class*="-default"], [class*="add-image"], [class*="upload-default"], [class*="empty-"], [class*="placeholder"]');
              hasDef = !!(defN && isElVisible(defN));
              var loadN = el.querySelector('[class*="loading"], [class*="spinner"], [class*="progress"], [class*="uploading"], [class*="loading-"]');
              hasLoading = !!(loadN && isElVisible(loadN));
            } catch (e) {}
            if (hasDef && !hasLoading) {
              if (staleSince == null) staleSince = waited;
              // 注入后题卡长时间仍是“添加图片”默认空态 → 文件没有被页面接受、上传根本没开始，
              // 没有继续空等的意义：如实失败，由提交环节/补填重试接管。
              if (staleSince != null && waited >= 10000 && waited - staleSince >= 8000) {
                self.log('warn', '「' + b.titleRaw + '」注入文件后题卡始终是默认空态（上传未被页面接受/未开始）。页面现场：' + uploadCardInfo(b));
                return false;
              }
            } else {
              staleSince = null; // 卡片已离开空态（正在上传/已出预览）
              if (changedAt == null) changedAt = waited;
            }
            // 已离开空态较久但仍未识别到缩略图：页面已接受文件，只是预览渲染方式无法识别 →
            // 软完成，交由提交校验做最终仲裁（上传真没完成会被页面拦截，自动补填会重试并如实报告）。
            if (changedAt != null && waited - changedAt >= (fastMode ? 9000 : 16000) && uploadCardAcceptedState(el)) {
              self.log('warn', '「' + b.titleRaw + '」页面已接受文件但缩略图暂未被识别，按“已交页面仲裁”继续（卡片现场：' + uploadCardInfo(b) + '）');
              return true;
            }
            // 题卡出现明确失败态：提前结束等待并如实报失败，而不是空等到超时
            var failEl = null;
            try {
              var pool = el.querySelectorAll('div, span, p, [role="alert"]');
              for (var fi2 = 0; fi2 < pool.length; fi2++) {
                if (!isElVisible(pool[fi2])) continue;
                var ft = (pool[fi2].innerText || '').replace(/\s+/g, '');
                if (/上传失败|重新上传|上传出错|上传不成功|文件(过大|格式不对)|上传超时|请勿重复上传/.test(ft) && ft.length < 40) { failEl = pool[fi2]; break; }
              }
            } catch (e) {}
            if (failEl) {
              self.log('warn', '「' + b.titleRaw + '」题卡出现失败提示：“' + ((failEl.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80)) + '”（卡片现场：' + uploadCardInfo(b) + '）');
              return false;
            }
          }
          if (changedAt != null && uploadCardAcceptedState(el)) {
            self.log('warn', '「' + b.titleRaw + '」等待上架已达上限且页面已接受文件，按“已交页面仲裁”继续（卡片现场：' + uploadCardInfo(b) + '）');
            return true;
          }
          self.log('warn', '「' + b.titleRaw + '」等待图片在页面“上架”超时（' + Math.round(cap / 1000) + 's）——页面真实状态如下，供核对：' + uploadCardInfo(b));
          return false;
        }

        function markUploadDone(b) {
          try { if (b.element && b.element.dataset) b.element.dataset.tfUploaded = '1'; } catch (e) {}
        }

        async function uploadFill(b, item) {
          // 不再以脚本打的 data-tf-uploaded 标记判断“已完成”：页面二次作答（空卡/再填一份）时
          // 该标记会造成整题被跳过、实际没上传。是否已完成交给页面真实上架状态
          // （uploadVisualDoneWide / isBlockFilled），由外层 !overwriteMode 决定是否重填。
          // 覆盖模式下若图片已真实上架到本题卡内（存在缩略图），也不必重复上传
          //（否则会点到“已有图片”触发查看预览而非文件选择框）。
          var blkEl = (b && b.element) || b;
          if (blkEl && blkEl.nodeType === 1 && uploadVisualDone(blkEl)) return true;
          var raw = itemAnswerText(item);
          var src = sourceFromRaw(raw);
          if (!src) {
            self.log('warn', '「' + b.titleRaw + '」档案答案「' + raw + '」不是可用的图片来源（需为本地路径 / http(s):// / data:image）');
            return false;
          }
          var ctl = findUploadControl(b);
          var trig = uploadTriggerEl(b);
          if (!ctl && !trig) {
            self.log('warn', '「' + b.titleRaw + '」未在页面找到上传控件（无 <input type="file">，也无“添加图片/上传”入口；状态:' + uploadStateNote(b) + '）');
            return false;
          }
          // 腾讯模板的 fileimage/file 题：卡内没有可见文件框，真正的 <input type="file">
          // 是页面底部全局隐藏的 #dc-attachment-input。直接往全局框写文件不会让“本题”
          // 上传（各题共用一个框），必须点卡内“添加图片”入口 → 拦截系统文件框注入。
          // 仅当该框确实可见且位于本题卡内时才走“直写输入框”通道。
          var ctlVisible = !!(ctl && isElVisible(ctl));
          var ctlInBlock = !!(ctl && (function () {
            var ce = (b && b.element) || b;
            try { return ce.contains(ctl) || ctl.contains(ce); } catch (e) { return false; }
          })());
          var useDialog = !!trig && (!ctl || !ctlVisible || !ctlInBlock);

          // 附件式题卡若正处在上传/过渡中（默认“添加图片”空态已消失但缩略图还没出现），
          // 不要重复注入第二张图：等一小段让上传落定，出预览即为完成。
          if (useDialog && trig && blkEl && blkEl.nodeType === 1) {
            var busyA = false;
            try {
              var _defA = blkEl.querySelector('[class*="-default"], [class*="add-image"], [class*="upload-default"]');
              var _loadA = blkEl.querySelector('[class*="loading"], [class*="spinner"], [class*="progress"], [class*="uploading"], [class*="loading-"]');
              busyA = !!(_loadA && isElVisible(_loadA)) || !(_defA && isElVisible(_defA));
            } catch (e) {}
            if (busyA) {
              var bWait = 0;
              var bDone = false;
              while (bWait < 12000) {
                if (signal.aborted) throw abortError();
                await sleep(400, signal);
                bWait += 400;
                if (uploadVisualDone(blkEl)) { bDone = true; break; }
                try {
                  var d2 = blkEl.querySelector('[class*="-default"], [class*="add-image"]');
                  if (d2 && isElVisible(d2)) { busyA = false; break; } // 回到默认空态：可重新注入
                } catch (e) {}
              }
              if (bDone) return true;
              if (busyA) {
                // 卡已离开空态（页面接受过文件）但就是识别不出缩略图：打“已交页面仲裁”标记后放行，
                // 提交时若真没传完，页面会拦截，由自动补填/重试接管并如实报告。
                if (uploadCardAcceptedState(blkEl)) {
                  markUploadDone(b);
                  self.log('warn', '「' + b.titleRaw + '」题卡已接受文件但缩略图暂未识别，按“已交页面仲裁”继续：' + uploadCardInfo(b));
                  return true;
                }
                self.log('warn', '「' + b.titleRaw + '」题卡仍在上传/过渡中且迟迟未上架，跳过本次重复注入：' + uploadCardInfo(b));
                return false;
              }
            }
          }

          // —— 附件式上传：点击“添加图片/上传”，后台拦截系统文件选择并注入 ——
          if (useDialog) {
            self.log('info', '「' + b.titleRaw + '」按附件式上传处理（点击“添加图片/上传”，后台注入所选文件）');
            try { trig.scrollIntoView({ behavior: fastMode ? 'auto' : 'smooth', block: 'center' }); } catch (e) {}
            await sleep(randRange(fastMode ? [0.15, 0.3] : [0.4, 0.9]), signal);
            var pt = safeClickPoint(trig) || elementClientCenter(trig);
            if (!pt) {
              self.log('warn', '「' + b.titleRaw + '」无法定位“添加图片/上传”入口的位置');
              return false;
            }
            self.log('info', '注入附件图片：「' + b.titleRaw + '」来源=' + (src.kind === 'path' ? '本地文件' : src.kind === 'data' ? '已选图片' : '远程图片'));
            var ar = await requestAttachmentUpload({
              x: Math.round(pt.x),
              y: Math.round(pt.y),
              kind: src.kind,
              path: src.path || '',
              dataUrl: src.dataUrl || '',
              url: src.url || '',
              ext: src.ext || 'img'
            }, 45000);
            if (!ar.ok) {
              self.log('warn', '「' + b.titleRaw + '」附件图片注入失败：' + (ar.error || '未知错误'));
              return false;
            }
            self.log('info', '文件已交给页面附件上传，等待上传完成：「' + b.titleRaw + '」');
            if (await waitAttachmentUpload(b)) {
              markUploadDone(b);
              self.log('info', '图片上传完成：「' + b.titleRaw + '」');
              return true;
            }
            self.log('warn', '「' + b.titleRaw + '」等待附件上传完成超时（状态:' + uploadStateNote(b) + '），请检查页面是否出现上传失败提示');
            return false;
          }

          // —— 常规模板：块内有文件输入框 ——
          if (src.kind === 'path') {
            self.log('info', '本地图片上传：「' + b.titleRaw + '」→ ' + src.path);
            try { ctl.setAttribute('data-tf-local-upload', '1'); } catch (e) {}
            var lr = await requestLocalUpload(src.path, 15000);
            if (!lr.ok) {
              self.log('warn', '「' + b.titleRaw + '」本地图片注入失败：' + (lr.error || '未知错误'));
              return false;
            }
            self.log('info', '已把本地图片注入上传框，等待页面上传完成：「' + b.titleRaw + '」');
            if (await waitUploadDone(b, ctl)) {
              markUploadDone(b);
              self.log('info', '图片上传完成：「' + b.titleRaw + '」');
              return true;
            }
            self.log('warn', '「' + b.titleRaw + '」等待上传完成超时（状态:' + uploadStateNote(b) + '）');
            return false;
          }

          // data / http：构造 File 写入输入框
          var fileObj = null;
          if (src.kind === 'data') {
            fileObj = fileFromDataUrl(src.dataUrl);
            if (!fileObj) {
              self.log('warn', '「' + b.titleRaw + '」的 data 图片解析失败');
              return false;
            }
          } else if (src.kind === 'http') {
            self.log('info', '下载图片：「' + b.titleRaw + '」→ ' + src.url);
            var dl = await requestFetchFile(src.url, 30000);
            if (!dl.ok) {
              self.log('warn', '「' + b.titleRaw + '」图片下载失败：' + (dl.error || '未知错误'));
              return false;
            }
            fileObj = fileFromImageBytes(dl.base64, src.url, dl.mime);
            if (!fileObj) {
              self.log('warn', '「' + b.titleRaw + '」下载内容不是有效图片（大小 ' + dl.size + 'B，类型 ' + (dl.mime || '?') + '）');
              return false;
            }
          }
          try {
            var dt = new DataTransfer();
            dt.items.add(fileObj);
            ctl.files = dt.files;
          } catch (e) {
            self.log('warn', '「' + b.titleRaw + '」把图片写入上传框失败（浏览器安全限制，请人工上传）');
            return false;
          }
          dispatchChange(ctl);
          self.log('info', '已把图片放入上传框，等待页面上传完成：「' + b.titleRaw + '」');
          if (await waitUploadDone(b, ctl)) {
            markUploadDone(b);
            self.log('info', '图片上传完成：「' + b.titleRaw + '」');
            return true;
          }
          self.log('warn', '「' + b.titleRaw + '」等待上传完成超时（状态:' + uploadStateNote(b) + '）');
          return false;
        }

        async function fillBlockOnce(b, item) {
          var kind = b.kind;
          if (!overwriteMode && isBlockFilled(b)) return true;
          try { b.element.scrollIntoView({ behavior: fastMode ? 'auto' : 'smooth', block: 'center' }); } catch (e) {}
          await sleep(randRange(fastMode ? [0.004, 0.01] : [0.2, 0.6]), signal); // 滚动后略作停顿

          if (kind === 'radio' || kind === 'checkbox') {
            var ansText = itemAnswerText(item);
            var isRadio = kind === 'radio';
            var hit = await selectOption(b, ansText, isRadio ? 'radio' : 'checkbox');
            if (!hit.ok) {
              var note = hit.matchedTargets === 0 ? '未找到匹配选项' : '点选后页面未记录';
              if (hit.cdpTried) {
                note += hit.cdpOk ? '（CDP 可信点击成功但页面仍未选中）' : '（CDP 可信点击失败：' + (hit.cdpError || '未知') + '）';
              }
              note += hit.failText ? '；' + hit.failText : '';
              self.log('warn', (isRadio ? '单选' : '多选') + note + '：「' + b.titleRaw + '」答案「' + ansText + '」 最终勾中:' + (hit.finalTexts || '（无）') + ' 实时状态:' + optionStateSummary(b));
              return false;
            }
            self.log('info', (isRadio ? '单选' : '多选') + '完成：「' + b.titleRaw + '」→ ' + ansText + (hit.cdpOk ? '（经 CDP 可信点击）' : ''));
            // “其他”被选中且档案带补充文本 → 填入“其他”的补充输入框
            var otherInfo = otherTextFromAnswer(b, ansText);
            if (otherInfo.hasOther && otherInfo.text) {
              var oDone = await fillOtherTextAt(b, otherInfo.text, typeSpeed, signal);
              if (!oDone) {
                self.log('warn', '「' + b.titleRaw + '」已选中「其他」，但未能在补充输入框填入「' + otherInfo.text + '」');
                return false;
              }
              self.log('info', '「其他」补充文本已填：「' + b.titleRaw + '」→ ' + otherInfo.text);
            }
            return true;
          }

          // 图片/文件上传题
          if (kind === 'upload') return uploadFill(b, item);

          var inputEl = textInputOf(b.element);
          if (!inputEl) {
            // 该块可能是被探测成 text 的图片上传题：块内无文本框但有上传控件/入口，且答案像图片引用 → 改走上传
            var fbUp = findUploadControl(b) || uploadTriggerEl(b);
            if (fbUp && (looksLikeImageAnswer(itemAnswerText(item)) || looksLikeLocalPath(itemAnswerText(item)) || (item.file && item.file.dataUrl))) {
              self.log('warn', '「' + b.titleRaw + '」块内无文本框，检测到上传入口，改走图片上传通道');
              return uploadFill(b, item);
            }
            self.log('warn', '未找到文本输入框或可用的上传控件：「' + b.titleRaw + '」');
            return false;
          }
          // 档案在 popup 里选了图片/文件（item.file）而此题块有文本框：
          // 有上传入口则按上传处理；否则明确提示，避免把整段 base64 当作文本键入
          if (item.file && item.file.dataUrl) {
            var fbMi = findUploadControl(b) || uploadTriggerEl(b);
            if (fbMi) {
              self.log('warn', '「' + b.titleRaw + '」档案带已选文件，改走上传通道');
              return uploadFill(b, item);
            }
            self.log('warn', '「' + b.titleRaw + '」档案已选图片/文件，但该题没有上传入口，无法按文本填入；请核对题干，或改填图片 URL/本地路径');
            return false;
          }
          await typeTextInto(inputEl, itemAnswerText(item), typeSpeed, signal, function (ch, idx) {
            self.emit({ type: 'typing', char: ch, index: idx });
          });
          self.log('info', '文本填写完成：「' + b.titleRaw + '」');
          return true;
        }

        for (var i = 0; i < fillItems.length; i++) {
          if (signal.aborted) throw abortError();
          var item = fillItems[i];
          self.emit({ type: 'progress', stepIndex: i + 1, stepTotal: stepTotal, item: item.question });
          self.setPhase('running', { stepIndex: i + 1, stepTotal: stepTotal, item: item.question });

          // 档案中答案为空的题跳过，避免清空页面已填内容；是否影响提交由下方校验判定
          if (!itemAnswerText(item)) {
            self.log('warn', '档案中「' + item.question + '」答案为空，跳过填写');
            continue;
          }

          var hit = matchBlock(blocks, item);
          if (!hit) {
            unmatched.push(item.question);
            self.log('warn', '未匹配到题目：「' + item.question + '」');
            continue;
          }

          // 同一题干在页面中出现多处时（如重复区块）一并填写，避免只填第一处导致漏填无法提交
          var targets = [hit.block];
          if (hit.confidence === 1) {
            blocks.forEach(function (b) {
              // 覆盖模式：同题干各处（含已填）一律重填；保留模式：只补仍为空的
              if (b !== hit.block && b.titleNorm === hit.block.titleNorm && (overwriteMode || !isBlockFilled(b))) targets.push(b);
            });
          }
          self.log('info', '填写第 ' + (i + 1) + '/' + stepTotal + ' 题：「' + item.question + '」置信度 ' + hit.confidence +
            (targets.length > 1 ? '（同题干共 ' + targets.length + ' 处）' : ''));

          var allOk = true;
          for (var t = 0; t < targets.length; t++) {
            if (signal.aborted) throw abortError();
            if (!(await fillBlockOnce(targets[t], item))) allOk = false;
          }
          if (!allOk) unmatched.push(item.question);

          if (i < fillItems.length - 1 && !fastMode) {
            var stepMs = randRange(options.stepDelay);
            self.log('info', '下一题前停顿 ' + (stepMs / 1000).toFixed(1) + ' 秒');
            await sleep(stepMs, signal);
          }
        }

        // 让最后一次填写在页面落定（等待 React 提交）后重探测
        await sleep(randRange(fastMode ? [0.02, 0.04] : [0.15, 0.3]), signal);
        blocks = probeQuestions();

        // 兜底复填：极速模式或长表单下可能因 React 提交时序漏选/漏填个别必填题，
        // 对仍为空的必填题按档案答案再补填（最多 2 轮；同题干多处也借此补齐）。
        for (var pass = 0; pass < 2; pass++) {
          if (signal.aborted) throw abortError();
          await sleep(randRange(fastMode ? [0.03, 0.06] : [0.2, 0.4]), signal);
          blocks = probeQuestions();
          var pending = [];
          blocks.forEach(function (b) { if (b.required && !isBlockFilled(b)) pending.push(b); });
          if (!pending.length) break;
          var refilledAny = false;
          for (var pj = 0; pj < pending.length; pj++) {
            if (signal.aborted) throw abortError();
            var pb = pending[pj];
            var ansIt = answerForBlock(pb);
            if (!ansIt) continue; // 档案确实无该题答案 → 交由下方校验提示
            self.log('warn', '补填第 ' + (pass + 1) + ' 轮：「' + pb.titleRaw + '」→ ' + itemAnswerText(ansIt));
            if (await fillBlockOnce(pb, ansIt)) refilledAny = true;
          }
          if (!refilledAny) break;
        }

        await sleep(randRange(fastMode ? [0.03, 0.06] : [0.15, 0.3]), signal);
        blocks = probeQuestions();

        // 档案中有答案、但页面找不到对应题的旧题：仅提示，不拦截提交
        profile.items.forEach(function (it) {
          if (!it || !String(it.question || '').trim()) return;
          var h = matchBlock(blocks, it);
          if (!h && itemAnswerText(it)) {
            self.log('warn', '档案题目「' + it.question + '」在页面未找到（不影响提交，如需核对请调整档案）');
          }
        });

        // 提交前校验：逐题检查页面上的必填题，凡仍未填写一律拦截——
        //   档案有对应答案却仍为空 → 填写/点选未生效（多为页面拒绝脚本事件或时序竞态）；
        //   档案没有对应答案       → 提示同步补题。同题干多处会逐处检查，不再漏检。
        var missing = [];
        blocks.forEach(function (b) {
          if (!b.required || isBlockFilled(b)) return;
          var uploadish = isUploadishBlock(b);
          var hasAnswer = !!answerForBlock(b);
          var reason;
          if (uploadish) {
            var upAnsRaw = answerForBlock(b);
            reason = upAnsRaw
              ? '图片上传未完成（详见上方日志：注入失败或页面上传后仍未就绪）'
              : '图片上传题未填写，请在档案中为该题选择本地图片或填图片地址';
          } else {
            reason = hasAnswer ? '档案有答案但填写后仍未生效' : '档案中无此题，请同步补题后重试';
          }
          var stateNote = '';
          if (b.kind === 'radio' || b.kind === 'checkbox') stateNote = '，实时选项状态:' + optionStateSummary(b);
          if (uploadish) stateNote = '，上传区状态:' + uploadStateNote(b);
          missing.push({ q: b.titleRaw + '（页面必填）', reason: reason + stateNote });
        });

        if (missing.length) {
          var seen = {};
          missing = missing.filter(function (m) {
            var k = m.q + m.reason;
            if (seen[k]) return false;
            seen[k] = true;
            return true;
          });
          var names = missing.map(function (m) { return m.q + '(' + m.reason + ')'; }).join('、');
          self.setPhase('paused', { reason: '存在未填写项：' + names, missing: missing });
          self.log('error', '提交前校验失败：' + names);
          return;
        }

        // 已关闭自动提交：仅填写，由用户在页面上人工提交
        if (options.autoSubmit === false) {
          self.setPhase('paused', {
            reason: '全部题目填写完成（已关闭自动提交），请核对页面后手动点击「提交」',
            filled: true
          });
          self.log('success', '全部题目填写完成。自动提交已关闭，请在页面上核对后人工提交');
          return;
        }

        // 提交前停顿：只保留保证按钮可点的最小缓冲，整轮快慢由面板参数控制
        await sleep(randRange(fastMode ? [0.01, 0.02] : [0.2, 0.5]), signal);

        // 收集仍未开始时提交位是 disabled 的「收集暂未开始」，点了也不会提交
        var nsText2 = collectNotStartedText();
        if (nsText2) {
          dismissNotStartedModal(function (lv, m) { self.log(lv, m); });
          await sleep(600, signal);
          if (collectNotStartedText()) {
            self.setPhase('paused', {
              reason: '本次收集暂未开始（' + nsText2 + '），提示弹窗已自动关闭，暂无法提交'
            });
            self.log('warn', '收集暂未开始，取消本次提交');
            return;
          }
        }

        // 提交：页面可能忽略合成点击（isTrusted 校验），提交同样优先走 CDP 可信真实点击
        var btn = querySubmitButton();
        if (!btn) {
          self.setPhase('paused', { reason: '未找到提交按钮' });
          self.log('error', '未找到提交按钮');
          return;
        }
        self.log('info', '点击提交');
        try { btn.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
        await sleep(randRange(fastMode ? [0.01, 0.02] : [0.08, 0.2]), signal);

        var submitPt = safeClickPoint(btn);
        var submitCdp = false;
        if (submitPt) {
          submitCdp = await requestTrustedClick(submitPt.x, submitPt.y, 2500);
        }
        if (!submitCdp) {
          // 通道不可用（非扩展/演示环境等）时退回合成 click
          try { btn.click(); } catch (e) { self.log('warn', '点击提交按钮时异常：' + ((e && e.message) || e)); }
        }
        self.log('info', submitCdp ? '提交按钮已通过 CDP 可信点击触发' : '已触发提交按钮点击（合成事件）');

        // 轮询结果（成功 / 验证码 / 二次确认弹窗）。
        // 部分收集表点击「提交」后还会弹出二次确认（如腾讯收集表的「确认提交你的结果吗？」），需再点一次。
        // 成功判定统一用“二次确认弹窗关闭 + 填写表单从页面消失”：
        // 填表页顶部“你已提交 N 份”角标会含「已提交」字样，若按页面关键词判断会提前误报成功，
        // 导致确认弹窗一直没人点。
        var outcome = null;
        var confirmClicked = false;
        var confirmTries = 0;
        var goneStreak = 0; // 连续几轮都看不到填写表单（切到结果页的标志）
        for (var wc = 0; wc < 26; wc++) {
          await sleep(randRange(fastMode ? [0.1, 0.16] : [0.25, 0.4]), signal);
          if (detectCaptcha()) { outcome = 'captcha'; break; }

          // ① 二次确认弹窗：每轮先看它，命中就点
          var confirmBtn = queryConfirmButton();
          if (confirmBtn) {
            goneStreak = 0;
            confirmClicked = true;
            confirmTries++;
            var cText = (confirmBtn.innerText || confirmBtn.textContent || '').replace(/\s+/g, '') || '确认';
            self.log('info', '检测到二次确认，第 ' + confirmTries + ' 次点击「' + cText + '」' +
              (confirmTries > 1 ? '（弹窗未关闭，自动重试）' : ''));
            var cPt = safeClickPoint(confirmBtn);
            var cCdp = false;
            if (cPt) cCdp = await requestTrustedClick(cPt.x, cPt.y, 2500);
            if (!cCdp) {
              try { confirmBtn.click(); } catch (e) { self.log('warn', '点击二次确认按钮时异常：' + ((e && e.message) || e)); }
            }
            if (cCdp) self.log('info', '二次确认按钮已通过 CDP 可信点击触发');
            if (confirmTries >= 4) break; // 连续点击无效则停手，交下方超时提示
            continue;
          }

          // ② 没有弹窗：看表单是否已消失（切到结果页）
          var isGone = false;
          try { isGone = leftFillView(); } catch (e) {}
          if (isGone) goneStreak++; else goneStreak = 0;
          if (goneStreak >= 2) { outcome = 'success'; break; } // 连续两轮消失才判定，避免过渡动画误判
          if (detectSuccess()) { outcome = 'success'; break; }
        }

        // 点过二次确认后，再给一段缓冲轮询最终结果（成功 / 验证码），最长约 6 秒
        if (confirmClicked && !outcome) {
          for (var wc2 = 0; wc2 < 22; wc2++) {
            await sleep(randRange(fastMode ? [0.1, 0.16] : [0.3, 0.45]), signal);
            if (detectCaptcha()) { outcome = 'captcha'; break; }
            if (detectSuccess()) { outcome = 'success'; break; }
            // 弹窗已关闭且填写表单已消失 → 提交成功
            var isLeft = false;
            try { isLeft = leftFillView(); } catch (e) {}
            if (isLeft) { outcome = 'success'; break; }
          }
        }
        if (outcome === 'success') {
          if (copy < totalCopies) {
            // 非最后一份：保持运行态，循环顶部会自动点「再填一份」续填
            self.log('success', '第 ' + copy + '/' + totalCopies + ' 份提交成功');
          } else {
            self.setPhase('success');
            self.log('success', totalCopies > 1 ? '全部 ' + totalCopies + ' 份已提交成功' : '提交成功');
          }
        } else if (outcome === 'captcha') {
          self.setPhase('paused', { reason: '出现人机验证/验证码，请人工处理' });
          self.log('warn', '检测到验证码或安全验证，已暂停等待人工处理');
          return;
        } else if (confirmClicked) {
          self.setPhase('paused', {
            reason: '已点击二次确认（共 ' + confirmTries + ' 次）仍未检测到成功页。请检查页面提示（漏填/格式错误 / 需要验证码），必要时人工完成提交'
          });
          self.log('warn', '二次确认后仍未检测到成功状态，已暂停等待人工确认');
          return;
        } else {
          // 没有离开填写视图：先做“最终离开确认”——结果页可能比本地超时晚一点才渲染，
          // 确认确实还停在填写页，才进入自动修复+重提交，避免“已成功却被误判为失败反复点提交”。
          var outcome2 = null;
          var goneFin = 0;
          for (var fw = 0; fw < 10 && !outcome2; fw++) {
            if (signal.aborted) throw abortError();
            await sleep(randRange(fastMode ? [0.12, 0.18] : [0.35, 0.5]), signal);
            if (detectCaptcha()) { outcome2 = 'captcha'; break; }
            var gOk = false;
            try { gOk = leftFillView(); } catch (e) {}
            if (gOk) goneFin++; else goneFin = 0;
            if (goneFin >= 2) { outcome2 = 'success'; }
          }
          if (outcome2 === 'captcha') {
            self.setPhase('paused', { reason: '出现人机验证/验证码，请人工处理' });
            self.log('warn', '检测到验证码或安全验证，已暂停等待人工处理');
            return;
          }
          if (outcome2 === 'success') {
            if (copy < totalCopies) {
              self.log('success', '第 ' + copy + '/' + totalCopies + ' 份提交成功');
            } else {
              self.setPhase('success');
              self.log('success', totalCopies > 1 ? '全部 ' + totalCopies + ' 份已提交成功' : '提交成功');
            }
          } else {
            // 仍停留在填写页 → 几乎可以确定被页面校验拦下（漏填 / 图片没真正上传完成）。
            // 自动补填必填项（图片题会重新走附件上传）并重新点击提交，最多 2 轮；
            // 只有页面真实离开填写视图（leftFillView 连续为真）才算成功。
            var healed = null;
            for (var hr = 0; hr < 2 && !healed; hr++) {
              if (signal.aborted) throw abortError();
              self.log('warn', '提交未通过：页面仍停留在填写视图' + (pageNoticeText() ? '（页面提示：' + pageNoticeText() + '）' : '') + '，第 ' + (hr + 1) + ' 轮自动补填后重提交');
              await sleep(randRange(fastMode ? [0.5, 0.8] : [1.4, 2.0]), signal); // 等页面上传/校验落定
              if (signal.aborted) throw abortError();
              var blocksH = probeQuestions();
              var anyHeal = false;
              for (var hj = 0; hj < blocksH.length; hj++) {
                if (signal.aborted) throw abortError();
                var hb = blocksH[hj];
                if (!hb.required || isBlockFilled(hb)) continue;
                var hIt = answerForBlock(hb);
                if (!hIt) continue; // 档案确无答案，交给下方拦截提示
                self.log('warn', '重试补填「' + hb.titleRaw + '」→ ' + itemAnswerText(hIt));
                if (await fillBlockOnce(hb, hIt)) anyHeal = true;
              }
              if (!anyHeal) self.log('info', '必填项均已就绪或无法补填，直接重新点击提交');
              var btnH = querySubmitButton();
              if (!btnH) { healed = 'no-button'; break; }
              try { btnH.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
              await sleep(randRange(fastMode ? [0.01, 0.02] : [0.1, 0.2]), signal);
              var ptH = safeClickPoint(btnH);
              var okH = false;
              if (ptH) okH = await requestTrustedClick(ptH.x, ptH.y, 2500);
              if (!okH) {
                try { btnH.click(); } catch (e) { self.log('warn', '重新点击提交按钮时异常：' + ((e && e.message) || e)); }
              }
              self.log('info', '第 ' + (hr + 1) + ' 轮重新点击提交');
              var goneH = 0;
              var seenConfH = false;
              for (var hw2 = 0; hw2 < 18; hw2++) {
                await sleep(randRange(fastMode ? [0.1, 0.16] : [0.25, 0.4]), signal);
                if (signal.aborted) throw abortError();
                if (detectCaptcha()) { healed = 'captcha'; break; }
                var confH = queryConfirmButton();
                if (confH) {
                  seenConfH = true;
                  goneH = 0;
                  var cp2 = safeClickPoint(confH);
                  var cok2 = false;
                  if (cp2) cok2 = await requestTrustedClick(cp2.x, cp2.y, 2500);
                  if (!cok2) { try { confH.click(); } catch (e) {} }
                  continue;
                }
                var lvH = false;
                try { lvH = leftFillView(); } catch (e) {}
                if (lvH) goneH++; else goneH = 0;
                if (goneH >= 2) { healed = 'success'; break; }
              }
              if (!healed && seenConfH) healed = 'confirm-stuck';
              if (!healed) {
                // 仍未定论：再观察一小段，兜底“结果页延迟切换”的情况
                var g2h = 0;
                for (var fh2 = 0; fh2 < 6; fh2++) {
                  await sleep(randRange(fastMode ? [0.1, 0.15] : [0.3, 0.45]), signal);
                  if (signal.aborted) throw abortError();
                  var okL = false;
                  try { okL = leftFillView(); } catch (e) {}
                  if (okL) g2h++; else g2h = 0;
                  if (g2h >= 2) { healed = 'success'; break; }
                }
              }
            }
            if (healed === 'success') {
              if (copy < totalCopies) {
                self.log('success', '第 ' + copy + '/' + totalCopies + ' 份提交成功');
              } else {
                self.setPhase('success');
                self.log('success', totalCopies > 1 ? '全部 ' + totalCopies + ' 份已提交成功' : '提交成功');
              }
            } else if (healed === 'captcha') {
              self.setPhase('paused', { reason: '重试时出现人机验证/验证码，请人工处理' });
              self.log('warn', '重试提交时检测到验证码，已暂停等待人工处理');
              return;
            } else if (healed === 'confirm-stuck') {
              self.setPhase('paused', { reason: '重试中出现了二次确认但未能完成提交，请检查页面后人工处理' });
              self.log('warn', '重试时二次确认弹窗无法完成，已暂停等待人工确认');
              return;
            } else {
              var nText = pageNoticeText();
              self.setPhase('paused', {
                reason: '提交最终未成功：多次点击提交后页面仍停留在填写视图。' + (nText ? '页面提示：“' + nText + '”。' : '') + '请查看页面上方红色校验提示（如“该问题为必填”/图片上传失败），必要时人工完成提交'
              });
              self.log('error', '提交最终未成功：页面始终未离开填写视图' + (nText ? '；页面提示：“' + nText + '”' : '') + '（请参考日志中的卡片现场排查图片上传）');
              return;
            }
          }
        }
        } // for copy：循环份数结束

      } catch (e) {
        if (e.name === 'AbortError') {
          this.setPhase('aborted');
          this.log('warn', '填写已中止');
        } else {
          this.setPhase('error', { reason: e.message });
          this.log('error', '填写异常：' + e.message);
          console.error(e);
        }
      }
    },

    probeAndReport: function () {
      var self = this;
      var tries = 0;
      function attempt() {
        var questions = probeQuestions().map(function (q) {
          return {
            index: q.index,
            title: q.titleRaw,
            titleNorm: q.titleNorm,
            kind: q.kind,
            required: q.required,
            options: q.options
          };
        });
        if (questions.length || tries >= 5) {
          self.emit({ type: 'probed', questions: questions });
          return;
        }
        tries++;
        setTimeout(attempt, 600); // SPA 渲染重试
      }
      attempt();
    }
  };

  // 是否为“上传题”（含被探测成 text、但块内无文本框且页面存在归属它的文件上传控件的题目）
  function isUploadishBlock(b) {
    if (!b) return false;
    if (b.kind === 'upload') return true;
    if (b.kind !== 'text') return false;
    var el = b.element;
    if (!el || el.nodeType !== 1) return false;
    if (textInputOf(el)) return false; // 有文本框仍按文本题处理
    return !!(findUploadControl(b) || uploadTriggerEl(b));
  }

  function isBlockFilled(block) {
    var el = (block && block.element) || block;
    if (block.kind === 'radio') {
      return gatherOptionEls(el).some(isOptionChecked);
    }
    if (block.kind === 'checkbox') {
      return gatherOptionEls(el).some(isOptionChecked);
    }
    if (block.kind === 'upload') {
      // 已填与否优先看页面真实状态，按以下顺序判定：
      // 1) 缩略图/上传条目已在卡内上架 → 已填；
      // 2) 本脚本注入后页面已“接受文件”（默认空态消失且无失败提示）→ 也算已填。
      //    data-tf-uploaded 只在“确认上架 / 页面接受文件”后才打，不再出现旧版那种
      //    “文件塞进全局隐藏输入框、题卡仍是空的也标记完成”的假完成。
      // 3) 本题卡内可见的文件框仍留着文件 → 视为待上传（不算已填）。
      if (uploadVisualDoneWide(block, uploadInputOf(el))) return true;
      if (el && el.dataset && el.dataset.tfUploaded === '1' && uploadCardAcceptedState(el)) return true;
      var fi = findUploadControl(block);
      // 文件还在输入框可视为“待上传”，但仅限本题卡内可见的框；
      // 腾讯模板全局隐藏的 #dc-attachment-input 残留文件不代表本题已上传。
      if (fi && fi.files && fi.files.length && (isElVisible(fi) || (el && el.contains(fi)))) return true;
      return false;
    }
    var inp = textInputOf(el);
    if (inp) return !!(String(inp.value || '').trim());
    // 块内无文本框：可能是被误判为 text 的图片上传题
    var fb = findUploadControl(block);
    if (fb) {
      if (fb.files && fb.files.length && (isElVisible(fb) || (el && el.contains(fb)))) return true;
      if (uploadVisualDoneWide(block, fb)) return true;
      if (el && el.dataset && el.dataset.tfUploaded === '1' && uploadCardAcceptedState(el)) return true;
    }
    return false;
  }

  /* ---------- 监听外部命令 ---------- */
  root.addEventListener('message', function (event) {
    if (!event.data || event.data.source !== EXT_NAMESPACE) return;
    var cmd = event.data;
    switch (cmd.type) {
      case 'start':
        Engine.start(cmd.profile || {}, cmd.options || {});
        break;
      case 'abort':
        Engine.abort();
        break;
      case 'probe':
        Engine.probeAndReport();
        break;
      case 'collect-intel':
        // 同步采集，结果经消息通道回传（携带 id 便于请求方匹配）
        var intel = collectIntel(cmd.profile || null);
        Engine.emit({ type: 'intel', intel: intel, id: cmd.id || null });
        break;
      case 'ping':
        root.postMessage({ source: NAMESPACE, type: 'pong' }, '*');
        break;
    }
  });

  /* ---------- 页面异常监听（写回日志便于排障） ---------- */
  var _lastPageErrAt = 0;
  function pageErrorHandler(raw) {
    // 忽略页面自身良性噪音：
    //  - ResizeObserver loop completed with undelivered notifications：布局循环抖动提示，
    //    腾讯文档/浏览器自身经常触发，不影响功能，之前一直作为 ERROR 刷屏误导排障；
    //  - Script error.：跨域脚本报错拿不到详情，同样无意义。
    if (/ResizeObserver loop|Script error/i.test(String(raw || ''))) return;
    var now = Date.now();
    if (now - _lastPageErrAt < 1500) return; // 限频，避免页面自身噪音刷屏
    _lastPageErrAt = now;
    if (Engine && typeof Engine.log === 'function') {
      Engine.log('error', raw);
    }
  }
  root.addEventListener('error', function (e) {
    pageErrorHandler('页面脚本异常：' + (e.message || e.type) +
      (e.filename ? '  @' + e.filename.split('/').pop() + ':' + e.lineno : ''));
  });
  root.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    pageErrorHandler('未处理的 Promise 异常：' + (r && r.message ? r.message : String(r || e)));
  });

  root.__TFEngine = Engine;
})(typeof globalThis !== 'undefined' ? globalThis : window);
