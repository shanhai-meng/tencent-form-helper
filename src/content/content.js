/* ============================================================
 * 腾讯表单助手 - content.js (isolated world)
 * 页面侧入口：
 *  - 把 popup 指令转发给 MAIN world 的 fill-engine
 *  - 接收引擎的日志/状态/探测/整页情报并回传 popup + 持久化
 *  - 响应「collect-intel」：采集整页 HTML/结构线索，供诊断导出
 * ============================================================ */
(function () {
  'use strict';

  // 幂等启动：与 fill-engine 配套，自动补注入时避免重复挂载桥接监听
  if (window.__TFContentBooted) return;
  window.__TFContentBooted = true;

  var EXT_NAMESPACE = 'tf-extension';
  var ENGINE_NAMESPACE = 'tf-engine';
  var MAX_HTML = 1500000; // 整页快照上限字符

  var Storage = typeof window !== 'undefined' && window.TFStorage;
  var intelWaiters = {}; // id -> { includeHtml, timer, cb }

  function toMain(data) {
    window.postMessage(Object.assign({ source: EXT_NAMESPACE }, data), '*');
  }

  function toPopup(payload) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'engine-progress', payload: payload }).catch(function () {});
      }
    } catch (e) {}
  }

  function logEntry(level, msg, detail) {
    if (Storage && Storage.appendLog) {
      var text = msg;
      if (detail && detail.reason) text += ' | ' + detail.reason;
      Storage.appendLog(level, text).catch(function () {});
    }
  }

  function persistState(phase, detail) {
    if (Storage && Storage.setState) {
      var patch = { phase: phase, updatedAt: Date.now() };
      if (detail) patch.summary = detail;
      Storage.setState(patch).catch(function () {});
    }
  }

  /* ---------- intel 响应组装 ---------- */
  function forwardCdpClick(payload) {
    var id = payload.id;
    function reply(resp) {
      try {
        toMain({
          type: 'cdp-click-result',
          id: id,
          ok: !!(resp && resp.ok),
          error: (resp && resp.error) || null
        });
      } catch (e) {}
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          { type: 'cdp-click', x: payload.x || 0, y: payload.y || 0 },
          function (resp) {
            var err = chrome.runtime.lastError;
            if (err) { reply({ ok: false, error: err.message }); return; }
            reply(resp);
          }
        );
      } else {
        reply({ ok: false, error: 'chrome.runtime 不可用' });
      }
    } catch (e) {
      reply({ ok: false, error: (e && e.message) || String(e) });
    }
  }

  function forwardFetchFile(payload) {
    var id = payload.id;
    function reply(resp) {
      try {
        toMain({
          type: 'fetch-file-result',
          id: id,
          ok: !!(resp && resp.ok),
          error: (resp && resp.error) || null,
          base64: (resp && resp.base64) || null,
          mime: (resp && resp.mime) || '',
          size: (resp && resp.size) || 0
        });
      } catch (e) {}
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          { type: 'fetch-file', url: payload.url || '' },
          function (resp) {
            var err = chrome.runtime.lastError;
            if (err) { reply({ ok: false, error: err.message }); return; }
            reply(resp);
          }
        );
      } else {
        reply({ ok: false, error: 'chrome.runtime 不可用' });
      }
    } catch (e) {
      reply({ ok: false, error: (e && e.message) || String(e) });
    }
  }

  function forwardLocalUpload(payload) {
    var id = payload.id;
    function reply(resp) {
      try {
        toMain({
          type: 'local-upload-result',
          id: id,
          ok: !!(resp && resp.ok),
          error: (resp && resp.error) || null
        });
      } catch (e) {}
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          { type: 'upload-local-file', path: String(payload.path || '') },
          function (resp) {
            var err = chrome.runtime.lastError;
            if (err) { reply({ ok: false, error: err.message }); return; }
            reply(resp);
          }
        );
      } else {
        reply({ ok: false, error: 'chrome.runtime 不可用' });
      }
    } catch (e) {
      reply({ ok: false, error: (e && e.message) || String(e) });
    }
  }

  function forwardAttachmentUpload(payload) {
    var id = payload.id;
    function reply(resp) {
      try {
        toMain({
          type: 'attachment-upload-result',
          id: id,
          ok: !!(resp && resp.ok),
          error: (resp && resp.error) || null
        });
      } catch (e) {}
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          {
            type: 'attachment-upload',
            x: Math.round(payload.x) || 0,
            y: Math.round(payload.y) || 0,
            kind: payload.kind || 'path',
            path: String(payload.path || ''),
            dataUrl: String(payload.dataUrl || ''),
            url: String(payload.url || ''),
            ext: String(payload.ext || '')
          },
          function (resp) {
            var err = chrome.runtime.lastError;
            if (err) { reply({ ok: false, error: err.message }); return; }
            reply(resp);
          }
        );
      } else {
        reply({ ok: false, error: 'chrome.runtime 不可用' });
      }
    } catch (e) {
      reply({ ok: false, error: (e && e.message) || String(e) });
    }
  }

  function settleIntel(payload) {
    var id = payload.id;
    var waiter = id && intelWaiters[id];
    var intel = payload.intel || null;

    if (waiter) {
      clearTimeout(waiter.timer);
      delete intelWaiters[id];
      var body = { ok: !!intel, intel: intel || null };
      if (waiter.includeHtml && intel) {
        try {
          var raw = document.documentElement ? document.documentElement.outerHTML : '';
          body.htmlTruncated = raw.length > MAX_HTML;
          body.html = raw.length > MAX_HTML ? raw.slice(0, MAX_HTML) : raw;
        } catch (e) {
          body.error = '整页 HTML 采集失败：' + (e && e.message);
        }
      }
      try { waiter.cb(body); } catch (e) {}
    }
  }

  /* ---------- 来自 MAIN world 引擎的消息 ---------- */
  window.addEventListener('message', function (event) {
    if (!event.data || event.data.source !== ENGINE_NAMESPACE) return;
    var payload = event.data.payload || event.data;

    if (payload.type === 'log') {
      var entry = payload.entry || { level: 'info', msg: '' };
      logEntry(entry.level, entry.msg, entry.detail);
      toPopup(payload);
    } else if (payload.type === 'cdp-click') {
      // 转发给 background 注入可信鼠标事件，再把结果回传 MAIN world 引擎
      forwardCdpClick(payload);
    } else if (payload.type === 'fetch-file') {
      // 转发给 background 跨域下载图片（base64），再回传 MAIN world 引擎
      forwardFetchFile(payload);
    } else if (payload.type === 'local-upload') {
      // 本地文件上传：转发给 background 用 CDP 把磁盘文件注入上传框
      forwardLocalUpload(payload);
    } else if (payload.type === 'attachment-upload') {
      // 附件式图片上传：转发给 background 拦截文件选择框并注入文件
      forwardAttachmentUpload(payload);
    } else if (payload.type === 'phase') {
      persistState(payload.phase, payload.detail);
      toPopup(payload);
    } else if (payload.type === 'intel') {
      settleIntel(payload);
      // 也转给 popup，便于实时面板刷新
      toPopup(payload);
    } else if (payload.type === 'progress' || payload.type === 'typing' || payload.type === 'probed') {
      toPopup(payload);
    } else if (payload.type === 'schedule-reload-armed') {
      armScheduledReload(Number(payload.at) || Date.now());
    }
  });

  /* ---------- 定时「强制刷新」兜底（background chrome.alarms） ----------
   * 页面被浏览器后台节流/冻结时，引擎自己的定时器可能到点不触发、无法自行刷新；
   * 引擎到点后会通过这里通知 background 设 alarm，由 background 强制检查并 reload 本标签页。 */
  function armScheduledReload(at) {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage({ type: 'tf-schedule-arm', at: at }).catch(function () {});
    } catch (e) {}
  }
  function clearScheduledReload() {
    try {
      try { window.sessionStorage.removeItem(SCHED_KEY); } catch (e0) {}
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'tf-schedule-cancel' }).catch(function () {});
      }
    } catch (e) {}
  }
  function hasScheduledPending() {
    try { return !!window.sessionStorage.getItem(SCHED_KEY); } catch (e) { return false; }
  }

  /* ---------- 来自 popup / service worker 的消息 ---------- */
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
      if (!request) return false;

      switch (request.type) {
        case 'start':
          toMain({ type: 'start', profile: request.profile, options: request.options });
          sendResponse({ ok: true });
          break;
        case 'abort':
          toMain({ type: 'abort' });
          clearScheduledReload(); // 中止任务时撤销强制刷新兜底与刷新待办，避免稍后被误刷新续填
          sendResponse({ ok: true });
          break;
        case 'tf-sched-ping':
          // background 到点检查：本页是否仍挂着未消费的刷新待办（= 引擎没能自行刷新）
          sendResponse({ hasPending: hasScheduledPending() });
          return false;
        case 'probe':
          toMain({ type: 'probe' });
          sendResponse({ ok: true });
          break;
        case 'collect-intel': {
          var id = 'i_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
          intelWaiters[id] = {
            includeHtml: !!(request && request.html),
            cb: sendResponse,
            timer: setTimeout(function () {
              var w = intelWaiters[id];
              if (w) {
                delete intelWaiters[id];
                try {
                  w.cb({ ok: false, error: '获取页面信息超时，请确认当前标签页已打开表单并重新加载扩展' });
                } catch (e) {}
              }
            }, 12000)
          };
          toMain({ type: 'collect-intel', id: id, profile: (request && request.profile) || null });
          return true; // 异步 sendResponse
        }
        case 'status':
          sendResponse({ ok: true, phase: 'idle' });
          break;
        default:
          return false;
      }
      return true;
    });
  }

  /* ---------- 定时「到点先刷新页面」：刷新后自动接着填写 ---------- */
  var SCHED_KEY = 'tf_scheduled_start';
  var SCHED_ROUTE_RETRY_KEY = 'tf_sched_route_retry';
  var SCHED_TTL = 30 * 60 * 1000; // 待办有效期：避免陈旧任务在后续手动刷新时被误触发

  function takeScheduledStart() {
    try {
      var raw = window.sessionStorage.getItem(SCHED_KEY);
      if (!raw) return null;
      window.sessionStorage.removeItem(SCHED_KEY); // 取出即消费，保证只自动填一次
      var data = JSON.parse(raw);
      if (!data || !data.options) return null;
      if (Date.now() - (Number(data.ts) || 0) > SCHED_TTL) return null;
      return data;
    } catch (e) { return null; }
  }

  // 档案里的图片只存了 key，需要把 base64 从 local 附回，供上传环节使用
  function attachFileBlobs(profile) {
    var jobs = [];
    ((profile && profile.items) || []).forEach(function (it) {
      if (!it || !it.file || !it.file.key || it.file.dataUrl) return;
      if (!Storage || !Storage.getFileBlob) return;
      jobs.push(Storage.getFileBlob(it.file.key).then(function (rec) {
        if (!rec || !rec.dataUrl) return;
        it.file.dataUrl = rec.dataUrl;
        if (rec.name) it.file.name = rec.name;
        if (rec.type) it.file.type = rec.type;
        if (rec.size) it.file.size = rec.size;
      }).catch(function () {}));
    });
    return Promise.all(jobs);
  }

  function runScheduledStart(data) {
    // 刷新续填这一轮已经到点，标记后引擎不再重算定时等待（否则会被判成“时刻已过”顺延次日）
    data.options = data.options || {};
    data.options.scheduleSkipWait = true;
    function begin(profile) {
      logEntry('info', '定时到点已刷新页面，自动开始填写：' + ((profile && profile.name) || '当前档案'));
      toMain({ type: 'start', profile: profile, options: data.options });
    }
    if (data.profile && data.profile.items && data.profile.items.length) {
      attachFileBlobs(data.profile).then(function () { begin(data.profile); });
      return;
    }
    // 退化路径：只记了档案 id（原档案含大图超出存储限额），重新读一次档案
    if (!Storage || !Storage.getProfiles || !data.profileId) {
      logEntry('error', '定时刷新后自动开始失败：未取到档案，请在扩展面板手动点「开始填写」');
      return;
    }
    Storage.getProfiles().then(function (list) {
      var hit = (list || []).filter(function (x) { return x.id === data.profileId; })[0];
      if (!hit) {
        logEntry('error', '定时刷新后自动开始失败：找不到原档案，请在扩展面板手动点「开始填写」');
        return;
      }
      return attachFileBlobs(hit).then(function () { begin(hit); });
    }).catch(function () {
      logEntry('error', '定时刷新后自动开始失败：读取档案出错，请在扩展面板手动点「开始填写」');
    });
  }

  function checkScheduledStart() {
    // 只读待办（不消费）：要先确保回到填写路由，否则可能在「统计/结果」页上开始填写
    var raw = null;
    try { raw = window.sessionStorage.getItem(SCHED_KEY); } catch (e) { return; }
    if (!raw) return;
    var data = null;
    try { data = JSON.parse(raw); } catch (e) {
      try { window.sessionStorage.removeItem(SCHED_KEY); } catch (e0) {}
      return;
    }
    if (!data || !data.options || Date.now() - (Number(data.ts) || 0) > SCHED_TTL) {
      try { window.sessionStorage.removeItem(SCHED_KEY); } catch (e1) {}
      return;
    }

    function consumeAndRun() {
      takeScheduledStart(); // 此时才真正消费，保证只自动填一次
      try { window.sessionStorage.removeItem(SCHED_ROUTE_RETRY_KEY); } catch (e2) {}
      // 等表单（SPA）与两侧脚本都初始化完成后再下发开始指令
      setTimeout(function () { runScheduledStart(data); }, 1800);
    }

    // 刷新后页面可能恢复在「统计/结果」等其他路由（如 #/result）：这些页面上题目只读、
    // 没有「再填一份」也没有提交按钮，直接开填只会全部失败。先切回填写路由再消费待办。
    var onFill = function () { return String(window.location.hash || '').indexOf('#/fill') >= 0; };
    if (onFill()) return consumeAndRun();

    var retries = 0;
    try { retries = Number(window.sessionStorage.getItem(SCHED_ROUTE_RETRY_KEY)) || 0; } catch (e3) {}
    if (retries >= 2) return consumeAndRun(); // 路由切换反复失败：按原流程尽力而为（引擎内还有 tab 切换兜底），避免无限刷新
    try { window.sessionStorage.setItem(SCHED_ROUTE_RETRY_KEY, String(retries + 1)); } catch (e4) {}

    logEntry('info', '刷新后停在其他页面（' + (window.location.hash || '结果页') + '），正在切回填写页…');
    try { window.location.hash = '#/fill'; } catch (e5) {}
    setTimeout(function () {
      if (onFill()) return consumeAndRun();
      // SPA 没响应 hash 变化：整页刷新（待办仍在 sessionStorage，刷新后重走本流程，hash 已是 #/fill）
      try { window.location.reload(); } catch (e6) { consumeAndRun(); }
    }, 2000);
  }

  // 引擎就绪后自动探测一次，便于 popup 打开时立即显示当前页面题目
  if (document.readyState === 'complete') {
    toMain({ type: 'probe' });
    checkScheduledStart();
  } else {
    window.addEventListener('load', function () {
      setTimeout(function () { toMain({ type: 'probe' }); }, 800);
      checkScheduledStart();
    }, { once: true });
  }
})();
