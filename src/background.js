/* ============================================================
 * 腾讯表单助手 - background.js (MV3 service worker)
 * 提供 Chrome DevTools 协议「可信输入」通道：
 * 某些页面组件只接受 isTrusted=true 的真实鼠标事件（合成事件一律被忽略），
 * 此时 content script 把坐标发过来，由这里 attach debugger 注入真实点击。
 * ============================================================ */
(function () {
  'use strict';

  var MAX_FILE_BYTES = 12 * 1024 * 1024; // 图片上限 12MB（扩展消息体积限制内）

  async function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function bytesToBase64(bytes) {
    var CHUNK = 0x8000;
    var binary = '';
    for (var i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  // 由 service worker 下载远程图片（已声明 host_permissions，不受页面 CORS 限制），
  // 以 base64 回传供主世界构建 File 写入上传框。返回 { ok, base64, mime, size }。
  async function fetchImageBytes(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) {
      throw new Error('仅支持 http(s):// 开头的图片地址');
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 30000);
    var resp;
    try {
      resp = await fetch(url, {
        signal: ctrl.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow'
      });
    } catch (e) {
      clearTimeout(timer);
      throw new Error('图片下载失败：' + ((e && e.message) || e));
    }
    clearTimeout(timer);
    if (!resp || !resp.ok) {
      throw new Error('图片下载失败 HTTP ' + (resp && resp.status ? resp.status : '?'));
    }
    var mime = ((resp.headers && resp.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    var buf = await resp.arrayBuffer();
    if (!buf || !buf.byteLength) throw new Error('图片内容为空');
    if (buf.byteLength > MAX_FILE_BYTES) {
      throw new Error('图片超过 ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + 'MB，请换更小的图片');
    }
    return {
      base64: bytesToBase64(new Uint8Array(buf)),
      size: buf.byteLength,
      mime: mime
    };
  }

  // debugger 同一时刻只允许一个会话：串行化 attach → 执行 → detach，避免并发冲突
  var debugQueue = Promise.resolve();
  function runWithDebugger(tabId, fn) {
    var run = debugQueue.then(function () {
      return chrome.debugger.attach({ tabId: tabId }, '1.3');
    }).then(function () {
      return Promise.resolve()
        .then(fn)
        .then(
          function (r) {
            return chrome.debugger.detach({ tabId: tabId }).then(
              function () { return r; },
              function () { return r; }
            );
          },
          function (e) {
            try { chrome.debugger.detach({ tabId: tabId }); } catch (e2) {}
            throw e;
          }
        );
    });
    debugQueue = run.catch(function () {});
    return run;
  }

  function cdp(tabId, method, params) {
    return chrome.debugger.sendCommand({ tabId: tabId }, method, params || {});
  }

  async function trustedClick(tabId, x, y) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('debugger API 不可用，请重新加载扩展');
    }
    return runWithDebugger(tabId, async function () {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x, y: y });
      await delay(90);
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', buttons: 1, clickCount: 1 });
      await delay(70);
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', buttons: 0, clickCount: 1 });
      return { ok: true };
    });
  }

  // 本地图片上传：用 CDP 直接读取磁盘文件注入 <input type="file">（等效系统文件对话框，无需本地 HTTP 服务）。
  // 引擎会给目标输入框打 data-tf-local-upload 标记；找不到标记时退回页面上可见/第一个文件输入框。
  async function uploadLocalFile(tabId, filePath) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('debugger API 不可用，请重新加载扩展');
    }
    if (!filePath || !/\S/.test(String(filePath))) throw new Error('本地文件路径为空');
    return runWithDebugger(tabId, async function () {
      await cdp(tabId, 'DOM.enable');
      await cdp(tabId, 'Runtime.enable');
      var findExpr = [
        '(function(){',
        '  var ins = Array.prototype.slice.call(document.querySelectorAll(\'input[type="file"]\'));',
        '  var t = null;',
        '  for (var i = 0; i < ins.length; i++) { if (ins[i].hasAttribute("data-tf-local-upload")) { t = ins[i]; break; } }',
        '  if (!t) {',
        '    for (var j = 0; j < ins.length; j++) { var r = ins[j].getBoundingClientRect(); if (r.width > 0 || r.height > 0) { t = ins[j]; break; } }',
        '    if (!t && ins.length) t = ins[0];',
        '  }',
        '  if (t) t.removeAttribute("data-tf-local-upload");',
        '  return t || null;',
        '})()'
      ].join('\n');
      var ev = await cdp(tabId, 'Runtime.evaluate', { expression: findExpr });
      if (!ev || !ev.result || !ev.result.objectId) {
        throw new Error('页面未找到文件上传控件（<input type="file">）');
      }
      var nodeRes = await cdp(tabId, 'DOM.requestNode', { objectId: ev.result.objectId });
      if (!nodeRes || nodeRes.nodeId == null) throw new Error('无法定位上传控件节点');
      await cdp(tabId, 'DOM.setFileInputFiles', { nodeId: nodeRes.nodeId, files: [String(filePath)] });
      // 触发 change（若 setFileInputFiles 已自动触发，重复触发无副作用）
      await cdp(tabId, 'Runtime.evaluate', {
        expression: '(function(){var ins=[].slice.call(document.querySelectorAll(\'input[type="file"]\'));var n=0;for(var i=0;i<ins.length;i++){if(ins[i].files&&ins[i].files.length){ins[i].dispatchEvent(new Event("change",{bubbles:true}));n++;}}return n;})()',
        returnByValue: true
      });
      return { ok: true };
    });
  }

  // ---------- 附件式图片上传（拦截系统文件选择框，喂给页面组件） ----------
  // 腾讯收集表/文档的「图片」题块内通常没有 <input type="file">：点击“添加图片”时由
  // 页面全局附件组件弹系统文件选择框。这里用 CDP 拦截这次选择并直接填入本地文件路径，
  // 页面组件会照常读文件完成上传。popup「选择图片」或远程 URL 先经 downloads 暂存成
  // 真实磁盘路径，注入成功后延迟清理，因此整个过程无需用户手填路径。
  var _chooserWaits = {};
  chrome.debugger.onEvent.addListener(function (source, method, params) {
    if (method !== 'Page.fileChooserOpened') return;
    var cb = source && source.tabId != null && _chooserWaits[source.tabId];
    if (cb) { delete _chooserWaits[source.tabId]; cb(params || {}); }
  });

  function raceTimeout(promise, ms) {
    return Promise.race([promise, delay(ms).then(function () { return null; })]);
  }

  function cleanLocalFilePath(raw) {
    var p = String(raw || '').trim();
    if (/^file:\/\//i.test(p)) {
      try { p = decodeURIComponent(p.replace(/^file:\/\//i, '')); }
      catch (e) { p = p.replace(/^file:\/\//i, ''); }
    }
    return p.replace(/\\\s/g, ' ').replace(/\\\\/g, '\\').trim();
  }

  async function uploadViaDialog(tabId, filePath, x, y) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('debugger API 不可用，请重新加载扩展');
    }
    if (!filePath || !/\S/.test(filePath)) throw new Error('本地文件路径为空');
    // 注入过程偶发「Could not find node with given id」：节点可能短暂失效/被重建，
    // 整轮（点击→拦截文件框→写入文件）最多重试 3 次。
    var lastErr = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await runWithDebugger(tabId, async function () {
          var chooserP = new Promise(function (resolve) { _chooserWaits[tabId] = resolve; });
          try {
            await cdp(tabId, 'DOM.enable');
            await cdp(tabId, 'Runtime.enable');
            await cdp(tabId, 'Page.enable');
            await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
            await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x, y: y });
            await delay(attempt ? 260 : 120);
            await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', buttons: 1, clickCount: 1 });
            await delay(90);
            await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', buttons: 0, clickCount: 1 });
            var evt = await raceTimeout(chooserP, 9000);
            if (!evt) {
              throw new Error('点击上传入口后未检测到文件选择框（fileChooserOpened 超时）');
            }
            var bn = evt.backendNodeId != null ? evt.backendNodeId : (evt.params && evt.params.backendNodeId);
            if (bn == null) throw new Error('文件选择框缺少输入节点（backendNodeId）');
            await cdp(tabId, 'DOM.setFileInputFiles', { backendNodeId: bn, files: [filePath] });
            await delay(250);
            try { await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }); } catch (e) {}
            return { ok: true };
          } finally {
            delete _chooserWaits[tabId];
            try { await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }); } catch (e) {}
          }
        });
      } catch (e) {
        lastErr = e;
        try { delete _chooserWaits[tabId]; } catch (e2) {}
        await delay(700);
      }
    }
    throw lastErr || new Error('附件注入失败');
  }

  // 把内存中的文件（base64 dataUrl）经 downloads 落盘成真实路径，供 uploadViaDialog 注入。
  // 支持任意 MIME（图片/PDF/Office/压缩包等），扩展名按 MIME 推断，方便页面附件组件识别类型。
  function materializeTempFile(dataUrl, ext) {
    return new Promise(function (resolve, reject) {
      if (typeof chrome === 'undefined' || !chrome.downloads) {
        reject(new Error('缺少 downloads 权限，无法为所选/远程文件创建临时文件'));
        return;
      }
      var dl = String(dataUrl || '');
      var dm = /^data:([^;,]+)/i.exec(dl);
      if (!dm) {
        reject(new Error('文件数据无效'));
        return;
      }
      var mime = dm[1].toLowerCase();
      var extPart = String(ext || '').replace(/^\./, '');
      if (!/^[a-z0-9]{1,8}$/i.test(extPart)) {
        var MIME_TMP_EXT = {
          'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
          'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
          'application/pdf': 'pdf', 'application/msword': 'doc',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
          'application/vnd.ms-excel': 'xls',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
          'application/vnd.ms-powerpoint': 'ppt',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
          'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
          'application/x-rar-compressed': 'rar', 'application/x-7z-compressed': '7z'
        };
        extPart = MIME_TMP_EXT[mime] || 'img';
      }
      var fname = 'tf_upload_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6) + '.' + extPart;
      var settled = false;
      chrome.downloads.download(
        { url: dataUrl, filename: 'TencentFormUploads/' + fname, saveAs: false, conflictAction: 'overwrite' },
        function (downloadId) {
          if (chrome.runtime.lastError) {
            settled = true;
            reject(new Error('创建临时文件失败：' + chrome.runtime.lastError.message));
            return;
          }
          var deadline = Date.now() + 25000;
          (function poll() {
            if (settled) return;
            if (Date.now() > deadline) { settled = true; reject(new Error('创建临时文件超时')); return; }
            chrome.downloads.search({ id: downloadId }, function (items) {
              if (!items || !items.length) { settled = true; reject(new Error('找不到临时文件下载记录')); return; }
              var it = items[0];
              if (it.state === 'complete') {
                settled = true;
                resolve({ path: it.filename, downloadId: downloadId });
              } else if (it.error) {
                settled = true;
                reject(new Error('创建临时文件失败：' + it.error));
              } else {
                setTimeout(poll, 130);
              }
            });
          })();
        }
      );
    });
  }

  function eraseTempFile(downloadId) {
    return new Promise(function (resolve) {
      if (downloadId == null) { resolve(); return; }
      try {
        chrome.downloads.removeFile(downloadId, function () {
          try { chrome.downloads.erase({ id: downloadId }, function () { resolve(); }); }
          catch (e) { resolve(); }
        });
      } catch (e) { resolve(); }
    });
  }

  // 附件式上传总入口：kind=path(磁盘路径) / data(base64) / http(远程 URL)
  async function attachmentUpload(tabId, m) {
    var kind = m && (m.kind || 'path');
    var filePath = null;
    var tempId = null;
    try {
      if (kind === 'path') {
        filePath = cleanLocalFilePath(m.path);
        if (!filePath) throw new Error('本地文件路径为空');
      } else {
        var dataUrl = '';
        if (kind === 'data') {
          dataUrl = String(m.dataUrl || '');
        } else if (kind === 'http') {
          var dl = await fetchImageBytes(m.url);
          if (!dl || !dl.base64) throw new Error('远程图片下载失败');
          dataUrl = 'data:' + ((dl && dl.mime) || 'image/jpeg') + ';base64,' + dl.base64;
        } else {
          throw new Error('未知的图片来源：' + kind);
        }
        var tmp = await materializeTempFile(dataUrl, m.ext || 'img');
        filePath = tmp.path;
        tempId = tmp.downloadId;
      }
      var r = await uploadViaDialog(tabId, filePath, Math.round(m.x) || 0, Math.round(m.y) || 0);
      if (tempId != null) {
        // 文件已注入，页面组件随后读盘并上传大文件较耗时；120s 后清理临时副本
        setTimeout(function () { eraseTempFile(tempId); }, 120000);
        tempId = null;
      }
      return r;
    } finally {
      if (tempId != null) {
        try { await eraseTempFile(tempId); } catch (e) {}
      }
    }
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg) return false;

    if (msg.type === 'cdp-click') {
      var tabId = sender && sender.tab && sender.tab.id;
      if (tabId == null) {
        sendResponse({ ok: false, error: '无法定位标签页' });
        return true;
      }
      trustedClick(tabId, Math.round(msg.x) || 0, Math.round(msg.y) || 0)
        .then(function (r) { sendResponse(r); })
        .catch(function (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); });
      return true; // async sendResponse
    }

    if (msg.type === 'fetch-file') {
      fetchImageBytes(msg.url)
        .then(function (r) { sendResponse(Object.assign({ ok: true }, r)); })
        .catch(function (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); });
      return true; // async sendResponse
    }

    if (msg.type === 'upload-local-file') {
      var fromTabId = sender && sender.tab && sender.tab.id;
      if (fromTabId == null) {
        sendResponse({ ok: false, error: '无法定位标签页' });
        return true;
      }
      uploadLocalFile(fromTabId, msg.path)
        .then(function (r) { sendResponse(Object.assign({ ok: true }, r)); })
        .catch(function (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); });
      return true; // async sendResponse
    }

    if (msg.type === 'attachment-upload') {
      var atTab = sender && sender.tab && sender.tab.id;
      if (atTab == null) {
        sendResponse({ ok: false, error: '无法定位标签页' });
        return true;
      }
      attachmentUpload(atTab, msg)
        .then(function (r) { sendResponse(Object.assign({ ok: true }, r)); })
        .catch(function (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); });
      return true; // async sendResponse
    }

    if (msg.type === 'tf-schedule-arm') {
      // 引擎到点准备刷新：登记“强制刷新兜底”。页面被后台节流/冻结而没能自行刷新时，
      // alarm 到点后由这里强制 reload（刷新后 sessionStorage 待办自动续填）
      var armTab = sender && sender.tab && sender.tab.id;
      if (armTab != null) {
        var armAt = Number(msg.at) || Date.now();
        chrome.storage.local.set({ tfSchedReload: { tabId: armTab, at: armAt } });
        try { chrome.alarms.create('tf-sched-reload', { when: armAt + 8000 }); } catch (e) {}
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'tf-schedule-cancel') {
      try { chrome.alarms.clear('tf-sched-reload'); } catch (e) {}
      chrome.storage.local.remove('tfSchedReload');
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // 定时强制刷新兜底：到点后检查目标标签页，若其刷新待办仍未消费（= 引擎没能自行刷新）则强制 reload
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (!alarm || alarm.name !== 'tf-sched-reload') return;
    chrome.storage.local.get('tfSchedReload', function (got) {
      var rec = got && got.tfSchedReload;
      chrome.storage.local.remove('tfSchedReload');
      if (!rec || rec.tabId == null) return;
      chrome.tabs.get(rec.tabId, function (tab) {
        if (chrome.runtime.lastError || !tab) return;
        chrome.tabs.sendMessage(rec.tabId, { type: 'tf-sched-ping' }, function (resp) {
          if (chrome.runtime.lastError) resp = null;
          if (resp && resp.hasPending === false) return; // 页面已自行刷新过（待办已消费），不打扰
          try { chrome.tabs.reload(rec.tabId, {}); } catch (e) {}
        });
      });
    });
  });

  // 开发期便捷：popup 点击「应用更新并重试」→ 扩展重载完成后自动刷新目标表单页
  function reloadPendingTab() {
    try {
      chrome.storage.local.get('tfReloadTab', function (got) {
        var tabId = got && got.tfReloadTab;
        if (tabId == null) return;
        chrome.storage.local.remove('tfReloadTab');
        setTimeout(function () {
          try {
            chrome.tabs.get(tabId, function (tab) {
              if (chrome.runtime.lastError || !tab) return;
              chrome.tabs.reload(tabId, { bypassCache: true });
            });
          } catch (e) {}
        }, 700);
      });
    } catch (e) {}
  }
  chrome.runtime.onInstalled.addListener(function () { reloadPendingTab(); });
  chrome.runtime.onStartup.addListener(function () { reloadPendingTab(); });

  /* ---------- 版本更新静默检查 ----------
   * service worker 启动时（含浏览器启动/扩展重载）拉一次更新源，12 小时节流；
   * 结果写 chrome.storage.local('qs_update')，popup 打开时直接展示缓存结果。
   * 更新源格式：JSON {"version":"1.0.1","notes":"...","url":"下载页"} 或纯文本版本号。
   * 商店安装的扩展由 Chrome 自动更新，此处主要服务本地加载（开发者/内部分发）场景。 */
  function cmpVersion(a, b) {
    var pa = String(a || '').split(/[.\-]/), pb = String(b || '').split(/[.\-]/);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var na = parseInt(pa[i], 10) || 0, nb = parseInt(pb[i], 10) || 0;
      if (na !== nb) return na - nb;
    }
    return 0;
  }
  async function silentUpdateCheck() {
    try {
      if (!chrome.storage || !chrome.runtime.getManifest) return;
      var cur = (chrome.runtime.getManifest() || {}).version || '0.0.0';
      var synced = await chrome.storage.sync.get('qs_options');
      var url = String(((synced && synced.qs_options) || {}).updateCheckUrl || '').trim();
      if (!url) return;
      var stored = await chrome.storage.local.get('qs_update');
      var info = (stored && stored.qs_update) || null;
      if (info && info.checkedAt && Date.now() - info.checkedAt < 12 * 3600 * 1000) return;
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, 10000);
      var resp = await fetch(url, { signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
      clearTimeout(timer);
      if (!resp.ok) return;
      var text = await resp.text();
      var payload = null;
      try {
        var j = JSON.parse(text);
        if (j && typeof j === 'object') {
          var v = j.version || j.latestVersion || j.latest;
          if (v) payload = { latest: String(v), notes: String(j.notes || j.changelog || ''), url: String(j.url || j.download || '') };
        }
      } catch (e) {}
      if (!payload) {
        var m = String(text).match(/\d+(?:\.\d+){1,3}/);
        if (m) payload = { latest: m[0], notes: '', url: '' };
      }
      if (!payload) return;
      payload.checkedAt = Date.now();
      payload.isNew = cmpVersion(payload.latest, cur) > 0;
      await chrome.storage.local.set({ qs_update: payload });
    } catch (e) { /* 静默失败：不打扰用户 */ }
  }
  silentUpdateCheck();
})();
