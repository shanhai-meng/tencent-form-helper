/* ============================================================
 * 腾讯表单助手 - popup.js
 * 控制台：档案/题库编辑、参数配置、运行控制与日志展示。
 * ============================================================ */
(function () {
  'use strict';

  var Storage = window.TFStorage;
  var $ = document.getElementById.bind(document);

  var state = {
    profiles: [],
    options: Storage.defaultOptions,
    currentProfileId: null,
    logs: [],
    enginePhase: 'idle',
    stepIndex: 0,
    stepTotal: 0,
    pageQuestions: [],
    pendingSync: false
  };

  var els = {
    profileSelect: $('profile-select'),
    profileName: $('profile-name'),
    itemsList: $('items-list'),
    itemsEmpty: $('items-empty'),
    logList: $('log-list'),
    statusDot: $('status-dot'),
    statusLabel: $('status-label'),
    progressFill: $('progress-fill'),
    firstDelayMin: $('first-delay-min'),
    firstDelayMax: $('first-delay-max'),
    stepDelayMin: $('step-delay-min'),
    stepDelayMax: $('step-delay-max'),
    typeSpeed: $('type-speed'),
    fillMode: $('fill-mode'),
    extremeMode: $('extreme-mode'),
    scheduleEnabled: $('schedule-enabled'),
    scheduleTime: $('schedule-time'),
    scheduleReload: $('schedule-reload'),
    scheduleMs: $('schedule-ms'),
    autoSubmit: $('auto-submit'),
    loopCount: $('loop-count'),
    btnStart: $('btn-start'),
    btnAbort: $('btn-abort'),
    btnNewProfile: $('btn-new-profile'),
    btnDupProfile: $('btn-dup-profile'),
    btnDelProfile: $('btn-del-profile'),
    btnAddItem: $('btn-add-item'),
    btnSync: $('btn-sync-from-page'),
    btnClearLog: $('btn-clear-log'),
    btnCopyLog: $('btn-copy-log'),
    btnRefreshIntel: $('btn-refresh-intel'),
    btnCopyReport: $('btn-copy-report'),
    btnSnapshot: $('btn-snapshot'),
    btnApplyUpdate: $('btn-apply-update'),
    updateCurrent: $('update-current'),
    updateStatus: $('update-status'),
    updateCheckUrl: $('update-check-url'),
    btnCheckUpdate: $('btn-check-update'),
    btnOpenUpdate: $('btn-open-update'),
    intelUrl: $('intel-url'),
    intelTencent: $('intel-tencent'),
    intelEngine: $('intel-engine'),
    intelCount: $('intel-count'),
    intelCheck: $('intel-check'),
    toast: $('toast')
  };

  state.lastIntel = null;

  /* ---------- 工具 ---------- */
  function uid(prefix) {
    return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function debounce(fn, ms) {
    var t;
    return function () {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }

  function formatTime(ts) {
    var d = new Date(ts || Date.now());
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }

  // 档案持久化：图表 base64 若整段放进档案会超过 chrome.storage.sync 单项限额，
  // 因此写盘前剥掉 file.dataUrl（只留 key/name/type/size 元数据）；
  // 文件本体由 setItemFile 单独经 Storage.saveFileBlob 落 chrome.storage.local，
  // 重新打开 popup 时由 hydrateFileBlobs 再附回 dataUrl（内存态即保留全量）。
  function saveProfiles() {
    var list;
    try { list = JSON.parse(JSON.stringify(state.profiles)); }
    catch (e) { list = []; }
    list.forEach(function (p) {
      (p.items || []).forEach(function (it) {
        if (it && it.file) {
          it.file = {
            key: it.file.key || '',
            name: it.file.name || '',
            type: it.file.type || '',
            size: it.file.size || 0
          };
        }
      });
    });
    Storage.saveProfiles(list).catch(function (e) { console.error(e); });
  }

  function saveOptions() {
    Storage.saveOptions(state.options).catch(function (e) { console.error(e); });
  }

  function currentProfile() {
    return state.profiles.filter(function (p) { return p.id === state.currentProfileId; })[0];
  }

  function ensureCurrent() {
    if (!state.profiles.length) {
      var p = Storage.emptyProfile('未命名档案');
      p.items = [Storage.defaultItem('')];
      state.profiles.push(p);
    }
    if (!state.currentProfileId || !currentProfile()) {
      state.currentProfileId = state.profiles[0].id;
    }
  }

  /* ---------- 渲染 ---------- */
  function renderProfileSelect() {
    var sel = els.profileSelect;
    sel.innerHTML = '';
    state.profiles.forEach(function (p) {
      var opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === state.currentProfileId) opt.selected = true;
      sel.appendChild(opt);
    });
    var p = currentProfile();
    els.profileName.value = p ? p.name : '';
  }

  var TYPE_OPTIONS = [
    { v: 'text', label: '单行文本', ph: '答案' },
    { v: 'radio', label: '单选', ph: '答案（如：其他：备注）' },
    { v: 'checkbox', label: '多选', ph: '答案1,答案2' },
    { v: 'upload', label: '图片/文件', ph: '或填 URL / 本地路径' }
  ];

  function itemDisplayType(it) {
    var t = it && it.type;
    if (t === 'radio' || t === 'checkbox' || t === 'upload') return t;
    return 'text';
  }

  // 行内字段（题干/题型/答案输入框）同步回档案对象，供输入防抖与题型切换时落盘
  function commitRows() {
    var p = currentProfile();
    if (!p) return;
    var rows = els.itemsList.querySelectorAll('.item-row');
    rows.forEach(function (row) {
      var id = row.dataset.id;
      var item = p.items.filter(function (it) { return it.id === id; })[0];
      if (!item) return;
      row.querySelectorAll('[data-field]').forEach(function (el) {
        item[el.dataset.field] = el.value;
      });
    });
  }

  function renderItems() {
    var p = currentProfile();
    var list = els.itemsList;
    list.innerHTML = '';
    if (!p || !p.items || !p.items.length) {
      els.itemsEmpty.classList.add('show');
      return;
    }
    els.itemsEmpty.classList.remove('show');
    p.items.forEach(function (it) {
      var row = document.createElement('div');
      row.className = 'item-row';
      row.dataset.id = it.id;

      var qIn = document.createElement('input');
      qIn.type = 'text';
      qIn.placeholder = '题干';
      qIn.value = it.question || '';
      qIn.dataset.field = 'question';

      var type = itemDisplayType(it);
      var meta = TYPE_OPTIONS.filter(function (o) { return o.v === type; })[0] || TYPE_OPTIONS[0];

      var tSel = document.createElement('select');
      tSel.dataset.field = 'type';
      tSel.className = 'col-t-select';
      TYPE_OPTIONS.forEach(function (o) {
        var opt = document.createElement('option');
        opt.value = o.v;
        opt.textContent = o.label;
        if (o.v === type) opt.selected = true;
        tSel.appendChild(opt);
      });

      var aIn = document.createElement('input');
      aIn.type = 'text';
      aIn.placeholder = meta.ph;
      aIn.value = it.answer || '';
      aIn.dataset.field = 'answer';

      var del = document.createElement('button');
      del.className = 'btn-del';
      del.textContent = '×';
      del.title = '删除该题';
      del.addEventListener('click', function () { removeItem(it.id); });

      row.appendChild(qIn);
      row.appendChild(tSel);
      row.appendChild(aIn);
      row.appendChild(del);

      // 图片/文件题：整行下方显示“选择图片/文件”条（选择→base64 存 item.file，运行自动上传）
      if (type === 'upload') row.appendChild(buildUploadBar(it));

      tSel.addEventListener('change', function () {
        commitRows();
        saveProfiles();
        renderItems();
      });

      list.appendChild(row);
    });
  }

  /* ---------- 图片/文件选择（取代手动填本地路径） ---------- */
  function fileSizeLabel(bytes) {
    bytes = Number(bytes) || 0;
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + 'MB';
    if (bytes >= 1024) return Math.round(bytes / 1024) + 'KB';
    return bytes + 'B';
  }

  function readFileAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result || ''); };
      fr.onerror = function () { reject(new Error('读取文件失败')); };
      fr.readAsDataURL(file);
    });
  }

  // 大图片等比压缩（上限 1920px），降低 base64 体积；小图/非图片原样返回
  function compressImageDataUrl(dataUrl, type) {
    if (!/^image\//.test(String(type || ''))) return Promise.resolve(dataUrl);
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth || 0, h = img.naturalHeight || 0;
        if (!w || !h) { resolve(dataUrl); return; }
        var MAX = 1920;
        if (w <= MAX && h <= MAX) { resolve(dataUrl); return; }
        var ratio = Math.min(1, MAX / w, MAX / h);
        var cw = Math.max(1, Math.round(w * ratio));
        var ch = Math.max(1, Math.round(h * ratio));
        try {
          var cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          var ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0, cw, ch);
          var mime = /png|webp/i.test(String(type)) ? type : 'image/jpeg';
          var out = cv.toDataURL(mime, type === 'image/webp' ? 0.9 : 0.85);
          resolve(out.length < dataUrl.length ? out : dataUrl);
        } catch (e) { resolve(dataUrl); }
      };
      img.onerror = function () { resolve(dataUrl); };
      img.src = dataUrl;
    });
  }

  function dataUrlBytes(dataUrl) {
    var comma = String(dataUrl || '').indexOf(',');
    if (comma < 0) return 0;
    var b64 = String(dataUrl).slice(comma + 1).replace(/\s+/g, '');
    return Math.max(0, Math.floor((b64.length * 3) / 4) - (/=+$/.test(b64) ? 1 : 0));
  }

  // 选择文件 → 读 base64 → 压缩(仅图片) → local 持久化 → 写入 item.file
  function setItemFile(item, file) {
    if (!file || !file.size) {
      toast('未能读取所选文件，请重试');
      return;
    }
    var name = file.name || '文件';
    readFileAsDataUrl(file).then(function (dataUrl) {
      var m = /^data:([^;,]+)/.exec(dataUrl || '');
      var type = String(m && m[1] ? m[1] : file.type || 'application/octet-stream').toLowerCase();
      if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type)) type = 'application/octet-stream';
      return compressImageDataUrl(dataUrl, type).then(function (c) {
        return { dataUrl: c, type: type };
      });
    }).then(function (rec) {
      if (dataUrlBytes(rec.dataUrl) > 15 * 1024 * 1024) {
        toast('文件过大（>15MB），请换更小的文件');
        return;
      }
      var oldKey = item.file && item.file.key;
      var key = oldKey || uid('file');
      var payload = { name: name, type: rec.type, size: file.size, dataUrl: rec.dataUrl };
      return Storage.saveFileBlob(key, payload).then(function () {
        if (oldKey && oldKey !== key) { try { Storage.removeFileBlob(oldKey); } catch (e) {} }
        item.type = 'upload';
        item.file = { key: key, name: name, type: rec.type, size: file.size, dataUrl: rec.dataUrl };
        saveProfiles();
        renderItems();
        toast('已选择「' + name + '」，运行时会自动上传');
      });
    }).catch(function (e) {
      toast('文件读取失败：' + ((e && e.message) || e));
    });
  }

  function removeItemFileBlob(item) {
    if (item && item.file && item.file.key) {
      try { Storage.removeFileBlob(item.file.key); } catch (e) {}
    }
  }

  function clearItemFile(item) {
    if (!item) return;
    var key = item.file && item.file.key;
    item.file = null;
    if (key) { try { Storage.removeFileBlob(key); } catch (e) {} }
    saveProfiles();
    renderItems();
  }

  function buildUploadBar(it) {
    var bar = document.createElement('div');
    bar.className = 'item-upload';

    var fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.accept = 'image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.zip,.rar,.7z';

    var pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'up-pick';
    pick.textContent = it.file ? '更换文件' : '选择图片/文件';
    pick.addEventListener('click', function () { fileIn.click(); });

    fileIn.addEventListener('change', function () {
      var f = fileIn.files && fileIn.files[0];
      if (f) setItemFile(it, f);
      fileIn.value = '';
    });

    bar.appendChild(pick);
    bar.appendChild(fileIn);

    if (it.file) {
      if (/^data:image\//i.test(it.file.dataUrl || '')) {
        var img = document.createElement('img');
        img.className = 'up-prev';
        img.src = it.file.dataUrl;
        img.alt = '';
        bar.appendChild(img);
      }
      var meta = document.createElement('span');
      meta.className = 'up-name';
      meta.textContent = it.file.name + ' · ' + fileSizeLabel(it.file.size);
      meta.title = it.file.name;
      bar.appendChild(meta);

      var clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'up-clear';
      clear.textContent = '✕';
      clear.title = '移除所选文件';
      clear.addEventListener('click', function () { clearItemFile(it); });
      bar.appendChild(clear);
    }
    return bar;
  }

  // 重新打开 popup 时：把 local 里存的 base64 附回 item.file，供预览与运行时发送
  function hydrateFileBlobs() {
    var jobs = [];
    state.profiles.forEach(function (p) {
      (p.items || []).forEach(function (it) {
        if (!it || !it.file || !it.file.key || it.file.dataUrl) return;
        jobs.push(Storage.getFileBlob(it.file.key).then(function (rec) {
          if (rec && rec.dataUrl) {
            it.file.dataUrl = rec.dataUrl;
            if (rec.name) it.file.name = rec.name;
            if (rec.type) it.file.type = rec.type;
            if (rec.size) it.file.size = rec.size;
          }
        }).catch(function () {}));
      });
    });
    return Promise.all(jobs);
  }

  function renderLogs() {
    var list = els.logList;
    list.innerHTML = '';
    state.logs.slice(-80).forEach(function (entry) {
      appendLogEntry(entry);
    });
    list.scrollTop = list.scrollHeight;
  }

  function appendLogEntry(entry) {
    var list = els.logList;
    var row = document.createElement('div');
    row.className = 'log-entry level-' + entry.level;

    var t = document.createElement('span');
    t.className = 'time';
    t.textContent = formatTime(entry.t);

    var lv = document.createElement('span');
    lv.className = 'level';
    lv.textContent = entry.level.toUpperCase();

    var msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = entry.msg;

    row.appendChild(t);
    row.appendChild(lv);
    row.appendChild(msg);
    list.appendChild(row);
    list.scrollTop = list.scrollHeight;
  }

  function renderOptions() {
    var o = state.options;
    els.firstDelayMin.value = o.firstDelay[0];
    els.firstDelayMax.value = o.firstDelay[1];
    els.stepDelayMin.value = o.stepDelay[0];
    els.stepDelayMax.value = o.stepDelay[1];

    Array.from(els.typeSpeed.children).forEach(function (btn) {
      btn.classList.toggle('active', parseInt(btn.dataset.ms, 10) === o.typeSpeedMs);
    });

    if (els.fillMode) {
      Array.from(els.fillMode.children).forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.mode === (o.fillMode || 'overwrite'));
      });
    }

    els.scheduleEnabled.checked = !!o.scheduleEnabled;
    els.scheduleTime.value = o.scheduleTime || '09:30';
    els.scheduleTime.disabled = !o.scheduleEnabled;
    els.scheduleMs.value = String(Math.max(0, Math.min(999, parseInt(o.scheduleTimeMs, 10) || 0)));
    els.scheduleMs.disabled = !o.scheduleEnabled;
    els.scheduleReload.checked = !!o.scheduleReload;
    els.scheduleReload.disabled = !o.scheduleEnabled; // 未开定时时该开关无意义
    els.autoSubmit.checked = o.autoSubmit !== false;
    els.loopCount.disabled = o.autoSubmit === false;
    els.loopCount.value = String(Math.max(1, Math.min(100, parseInt(o.loopCount, 10) || 1)));
    if (els.updateCheckUrl) els.updateCheckUrl.value = o.updateCheckUrl || '';
    els.extremeMode.checked = !!o.extremeMode;
  }

  function updateStatus(phase, detail) {
    detail = detail || {};
    state.enginePhase = phase;
    var label = {
      idle: '待命',
      running: '填写中',
      success: '成功',
      paused: '暂停',
      error: '出错',
      aborted: '已中止'
    }[phase] || phase;
    els.statusDot.dataset.phase = phase;
    els.statusLabel.textContent = label;

    if (phase === 'running' && detail.stepIndex > 0 && detail.stepTotal > 0) {
      state.stepIndex = detail.stepIndex;
      state.stepTotal = detail.stepTotal;
      var pct = Math.round((detail.stepIndex / detail.stepTotal) * 100);
      els.progressFill.style.width = pct + '%';
    } else if (phase === 'success' || phase === 'aborted' || phase === 'error') {
      els.progressFill.style.width = phase === 'success' ? '100%' : '0%';
    } else {
      state.stepIndex = 0;
      state.stepTotal = 0;
      els.progressFill.style.width = '0%';
    }

    if (phase === 'running') {
      els.btnStart.style.display = 'none';
      els.btnAbort.classList.add('show');
      els.btnAbort.disabled = false;
    } else {
      els.btnStart.style.display = 'block';
      els.btnAbort.classList.remove('show');
      els.btnAbort.disabled = true;
    }
  }

  /* ---------- 题库编辑 ---------- */
  function bindItems() {
    els.itemsList.addEventListener('input', debounce(function () {
      commitRows();
      saveProfiles();
    }, 200));
  }

  function addItem() {
    var p = currentProfile();
    if (!p) return;
    p.items.push(Storage.defaultItem(''));
    saveProfiles();
    renderItems();
    var inputs = els.itemsList.querySelectorAll('.item-row:last-child input');
    if (inputs[0]) inputs[0].focus();
  }

  function removeItem(id) {
    var p = currentProfile();
    if (!p) return;
    var target = p.items.filter(function (it) { return it.id === id; })[0];
    removeItemFileBlob(target);
    p.items = p.items.filter(function (it) { return it.id !== id; });
    if (!p.items.length) p.items.push(Storage.defaultItem(''));
    saveProfiles();
    renderItems();
  }

  function onProfileNameChange() {
    var p = currentProfile();
    if (!p) return;
    p.name = els.profileName.value || '未命名档案';
    saveProfiles();
    renderProfileSelect();
  }

  /* ---------- 档案管理 ---------- */
  function onSelectChange() {
    state.currentProfileId = els.profileSelect.value;
    renderProfileSelect();
    renderItems();
  }

  function newProfile() {
    var p = Storage.emptyProfile('新建档案');
    p.items = [Storage.defaultItem('')];
    state.profiles.push(p);
    state.currentProfileId = p.id;
    saveProfiles();
    renderProfileSelect();
    renderItems();
  }

  function duplicateProfile() {
    var p = currentProfile();
    if (!p) return;
    var srcItems = p.items;
    var copy = JSON.parse(JSON.stringify(p));
    copy.id = uid('profile');
    copy.name = p.name + ' 副本';
    var copyItems = srcItems.map(function (srcIt) {
      var dst = JSON.parse(JSON.stringify(srcIt));
      dst.id = uid('q');
      return dst;
    });
    copy.items = copyItems;
    // 复制所选文件 blob 到新 key，避免与源档案共享后被任一档案删除时连带失效
    var tasks = [];
    copyItems.forEach(function (dst, i) {
      var src = srcItems[i];
      if (!src || !src.file || !src.file.key) return;
      tasks.push(Storage.getFileBlob(src.file.key).then(function (rec) {
        if (!rec || !rec.dataUrl) return;
        var newKey = uid('file');
        return Storage.saveFileBlob(newKey, rec).then(function () {
          var oldMeta = dst.file || {};
          dst.file = {
            key: newKey,
            name: rec.name || oldMeta.name || '',
            type: rec.type || oldMeta.type || '',
            size: rec.size || oldMeta.size || 0,
            dataUrl: rec.dataUrl
          };
        });
      }).catch(function () {}));
    });
    Promise.all(tasks).then(function () {
      state.profiles.push(copy);
      state.currentProfileId = copy.id;
      saveProfiles();
      renderProfileSelect();
      renderItems();
    });
  }

  function deleteProfile() {
    var id = state.currentProfileId;
    if (!id) return;
    var idx = state.profiles.findIndex(function (p) { return p.id === id; });
    if (idx < 0) return;
    var removed = state.profiles[idx];
    (removed.items || []).forEach(removeItemFileBlob);
    state.profiles.splice(idx, 1);
    if (!state.profiles.length) {
      var p = Storage.emptyProfile('未命名档案');
      p.items = [Storage.defaultItem('')];
      state.profiles.push(p);
    }
    state.currentProfileId = state.profiles[0].id;
    saveProfiles();
    renderProfileSelect();
    renderItems();
  }

  /* ---------- 选项保存 ---------- */
  function readOptions() {
    var o = state.options;
    o.firstDelay = [
      Math.max(0, parseInt(els.firstDelayMin.value, 10) || 0),
      Math.max(0, parseInt(els.firstDelayMax.value, 10) || 0)
    ];
    if (o.firstDelay[1] < o.firstDelay[0]) o.firstDelay[1] = o.firstDelay[0];

    o.stepDelay = [
      Math.max(0, parseInt(els.stepDelayMin.value, 10) || 0),
      Math.max(0, parseInt(els.stepDelayMax.value, 10) || 0)
    ];
    if (o.stepDelay[1] < o.stepDelay[0]) o.stepDelay[1] = o.stepDelay[0];

    var activeBtn = els.typeSpeed.querySelector('.active');
    o.typeSpeedMs = activeBtn ? parseInt(activeBtn.dataset.ms, 10) : 120;
    o.typeLevel = activeBtn ? activeBtn.textContent : '中';

    var fmBtn = els.fillMode && els.fillMode.querySelector('.active');
    o.fillMode = fmBtn ? fmBtn.dataset.mode : 'overwrite';

    o.extremeMode = els.extremeMode.checked;
    o.scheduleEnabled = els.scheduleEnabled.checked;
    if (o.scheduleEnabled && !els.scheduleTime.value) els.scheduleTime.value = '09:30';
    o.scheduleTime = els.scheduleTime.value || '09:30';
    // 开关与时间输入联动：开启后可设置时间，关闭后禁用（修复开启定时后时间框仍不可输入）
    els.scheduleTime.disabled = !o.scheduleEnabled;
    o.scheduleTimeMs = Math.max(0, Math.min(999, parseInt(els.scheduleMs.value, 10) || 0));
    els.scheduleMs.disabled = !o.scheduleEnabled; // 定时关闭时毫秒偏移一并禁用
    // 毫秒偏移与「到点先刷新」互斥：刷新加载需数秒，毫秒级提交必须到点直接填
    if (o.scheduleTimeMs > 0 && o.scheduleReload) {
      o.scheduleReload = false;
      els.scheduleReload.checked = false;
    }
    o.scheduleReload = els.scheduleReload.checked;
    els.scheduleReload.disabled = !o.scheduleEnabled; // 定时关闭时“到点刷新”一并禁用
    o.autoSubmit = els.autoSubmit.checked;
    o.loopCount = Math.max(1, Math.min(100, parseInt(els.loopCount.value, 10) || 1));
    els.loopCount.disabled = !o.autoSubmit; // 未开启自动提交时无法自动续填下一份
    o.updateCheckUrl = (els.updateCheckUrl.value || '').trim();
    saveOptions();
  }

  /* ---------- 页面同步 ---------- */
  var _reinjecting = {}; // tabId -> true，防止同一标签页并发重复注入

  function isMissingReceiverError(err) {
    var m = (err && err.message) || '';
    return /Receiving end does not exist|Extension context invalidated|Could not establish connection/i.test(m);
  }

  function tabHintText(tab) {
    var url = String((tab && tab.url) || '').split('#')[0];
    if (!url) return '当前页面未注入助手，请先切换到已打开的腾讯文档收集表页（https://docs.qq.com/form/page/…），再点击本扩展图标后重试';
    if (/^(chrome|edge|about|devtools|view-source|chrome-extension):/.test(url)) {
      return '当前页是浏览器内部页面（' + shorten(url, 40) + '），无法注入，请切换到腾讯文档收集表页后重试';
    }
    if (!/docs\.qq\.com/.test(url)) {
      return '当前页面（' + shorten(url, 60) + '）不是腾讯文档收集表，仅支持 https://docs.qq.com/form/page/* 的填写页，请先打开表单页';
    }
    return '已自动补注入，但页面仍未就绪，请刷新当前表单页后重试';
  }

  function reinjectAndRetry(tab, msg, cb) {
    if (typeof chrome === 'undefined' || !chrome.scripting || !chrome.scripting.executeScript) {
      if (cb) cb({ ok: false, error: tabHintText(tab) });
      return;
    }
    if (_reinjecting[tab.id]) {
      if (cb) cb({ ok: false, error: '正在自动补注入页面，请稍候再点一次' });
      return;
    }
    _reinjecting[tab.id] = true;
    var fail = function (e) {
      delete _reinjecting[tab.id];
      if (cb) cb({ ok: false, error: tabHintText(tab) + '（自动补注入失败：' + ((e && e.message) || e) + '）' });
    };
    // 先注入 MAIN world 引擎（监听指令、实际干活的一方），再注入 ISOLATED world 桥接
    chrome.scripting.executeScript(
      { target: { tabId: tab.id }, world: 'MAIN', files: ['src/content/fill-engine.js'] },
      function (r1) {
        var e1 = chrome.runtime.lastError;
        if (e1) { fail(e1); return; }
        chrome.scripting.executeScript(
          { target: { tabId: tab.id }, files: ['src/storage.js', 'src/content/content.js'] },
          function (r2) {
            var e2 = chrome.runtime.lastError;
            if (e2) { fail(e2); return; }
            delete _reinjecting[tab.id];
            // 注入完成，重试原指令一次
            chrome.tabs.sendMessage(tab.id, msg, function (resp) {
              var e3 = chrome.runtime.lastError;
              if (e3) {
                if (cb) cb({ ok: false, error: tabHintText(tab) });
                return;
              }
              if (cb) cb(resp);
            });
          }
        );
      }
    );
  }

  function sendToActiveTab(msg, cb) {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.query) {
      appendLogEntry({ t: Date.now(), level: 'error', msg: '无法与页面通信，请确认在 Chrome/Edge 中打开' });
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (!tabs || !tabs[0]) {
        appendLogEntry({ t: Date.now(), level: 'error', msg: '未找到当前标签页' });
        return;
      }
      var tab = tabs[0];
      chrome.tabs.sendMessage(tab.id, msg, function (resp) {
        var err = chrome.runtime.lastError;
        if (!err) { if (cb) cb(resp); return; }
        if (!isMissingReceiverError(err)) {
          // 其它通信错误（非“接收端不存在”），按原文提示，不做补注入
          if (cb) cb({ ok: false, error: '与页面通信失败：' + ((err && err.message) || err) });
          return;
        }
        // 页面在扩展（重）加载前已打开，旧页面没有内容脚本。
        // 仅当确实在腾讯文档域内时才自动补注入并重试；否则给出精确提示。
        if (!/docs\.qq\.com/i.test(String(tab.url || ''))) {
          if (cb) cb({ ok: false, error: tabHintText(tab) });
          return;
        }
        reinjectAndRetry(tab, msg, function (r) {
          if (r && !r.ok && cb) {
            cb(r);
            toast(r.error || '无法与页面通信');
          } else if (cb) {
            cb(r);
          }
        });
      });
    });
  }

  function syncFromPage() {
    state.pendingSync = true;
    appendLogEntry({ t: Date.now(), level: 'info', msg: '正在探测当前页面题目…' });
    sendToActiveTab({ type: 'probe' }, function () {
      // probe 结果通过 runtime message 异步返回
    });
  }

  function applyProbedQuestions(questions) {
    state.pageQuestions = questions || [];
    var p = currentProfile();
    if (!p) return;
    if (!state.pendingSync) return;
    state.pendingSync = false;

    var added = 0;
    (questions || []).forEach(function (q) {
      var exists = p.items.some(function (it) { return normalize(it.question) === normalize(q.title); });
      if (!exists) {
        var it = Storage.defaultItem(q.title);
        it.type = kindToType(q.kind);
        it.answer = '';
        p.items.push(it);
        added++;
      }
    });
    saveProfiles();
    renderItems();
    appendLogEntry({ t: Date.now(), level: 'success', msg: '已同步 ' + added + ' 道新题目，请补充答案' });
  }

  function normalize(s) {
    return String(s || '').replace(/\s+/g, '').replace(/\*|＊|（必填）|（必填）/g, '').toLowerCase();
  }

  // 页面探测题型 → 档案题型：上传题映射为「图片/文件」，其余归文本
  function kindToType(kind) {
    var k = String(kind || '').toLowerCase();
    if (k === 'radio') return 'radio';
    if (k === 'checkbox') return 'checkbox';
    if (['upload', 'file', 'image', 'media', 'attachment', 'attach', 'picture', 'photo', 'pic'].indexOf(k) !== -1) {
      return 'upload';
    }
    return 'text';
  }

  /* ---------- 页面信息校验与诊断导出 ---------- */
  var _toastTimer = null;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(function () { els.toast.classList.remove('show'); }, 2600);
  }

  function collectIntelFromPage(opts) {
    return new Promise(function (resolve) {
      var profile = currentProfile();
      var msg = { type: 'collect-intel', profile: profile };
      if (opts && opts.html) msg.html = true;
      sendToActiveTab(msg, function (resp) {
        resolve(resp || { ok: false, error: '页面无响应' });
      });
    });
  }

  function setIntelItem(el, text, cls) {
    el.textContent = text;
    el.className = 'v' + (cls ? ' ' + cls : '');
  }

  function renderIntel(resp) {
    if (!resp) return;
    if (!resp.ok) {
      setIntelItem(els.intelUrl, '—', 'bad');
      setIntelItem(els.intelTencent, '—', '');
      setIntelItem(els.intelEngine, '未注入', 'bad');
      setIntelItem(els.intelCount, '—', '');
      els.intelCheck.innerHTML = '';
      var row = document.createElement('div');
      row.className = 'check-row bad';
      row.innerHTML = '<span class="check-mark">✗</span>' +
        '<span class="check-text">' + escapeHtml(resp.error || '无法获取页面信息') + '</span>';
      els.intelCheck.appendChild(row);
      return;
    }

    var intel = resp.intel;
    state.lastIntel = intel;
    var meta = intel.meta || {};
    var tencent = meta.isTencentForm;
    setIntelItem(els.intelUrl, shorten(meta.url || '未知', 40), meta.url ? 'ok' : 'bad');
    setIntelItem(els.intelTencent, tencent === undefined ? '未知' : tencent ? '是' : '否',
      tencent ? 'ok' : 'bad');
    setIntelItem(els.intelEngine, intel.engineReady ? '已注入' : '未注入', intel.engineReady ? 'ok' : 'bad');
    setIntelItem(els.intelCount, String(intel.questionCount == null ? '?' : intel.questionCount), '');

    els.intelCheck.innerHTML = '';
    var hasRows = false;

    function addRow(ok, head, sub) {
      var row = document.createElement('div');
      row.className = 'check-row ' + (ok ? 'ok' : 'bad');
      var mark = document.createElement('span');
      mark.className = 'check-mark';
      mark.textContent = ok ? '✓' : '✗';
      var text = document.createElement('span');
      text.className = 'check-text';
      text.innerHTML = head + (sub ? '<div class="check-sub">' + sub + '</div>' : '');
      row.appendChild(mark);
      row.appendChild(text);
      els.intelCheck.appendChild(row);
      hasRows = true;
    }

    // 档案 vs 页面匹配校验
    var diag = intel.diag;
    if (diag && diag.length) {
      var matched = 0;
      diag.forEach(function (d) {
        if (d.matched) {
          matched++;
          addRow(true, escapeHtml(d.question) + ' → 页面「' + escapeHtml(d.pageTitle || '') + '」',
            '置信度 ' + d.confidence + ' · 题型 ' + (d.pageKind || '?'));
        } else {
          addRow(false, escapeHtml(d.question), '未在页面探测到该题干，可能：题干文字有差异 / 该题需翻页或展开');
        }
      });
      addRow(matched === diag.length, '档案共 ' + diag.length + ' 题，匹配 ' + matched + ' / ' + diag.length,
        matched === diag.length ? '全部可命中，可开始填写' : '请修正未匹配题目的题干，或点「从当前页面同步题目」补题');
    } else if (intel.questions && intel.questions.length) {
      addRow(false, '当前档案为空或与页面无对照', '页面探测到 ' + intel.questions.length + ' 道题，可点「从当前页面同步题目」');
    }

    // 页面必填题但档案未覆盖（不做无法提交）
    if (intel.uncoveredRequired && intel.uncoveredRequired.length) {
      intel.uncoveredRequired.forEach(function (u) {
        addRow(false, '页面必填题 · 档案未覆盖：' + escapeHtml(u.title || '?'),
          '请补题并填写答案' + (u.options && u.options.length
            ? '（选项：' + escapeHtml(u.options.join(' / ')) + '）' : ''));
      });
    }

    // 未探测到题目时的页面结构线索
    if (!intel.questions || !intel.questions.length) {
      if (intel.dom && intel.dom.questionBlockHits === 0) {
        addRow(false, '未命中题目容器选择器，正在输出页面结构线索…',
          '页面表单 form=' + (intel.dom.form || 0) + '，input=' + (intel.dom.input || 0) +
          '，radio=' + (intel.dom.radio || 0) + '，checkbox=' + (intel.dom.checkbox || 0) +
          '，textarea=' + (intel.dom.textarea || 0) + '，button=' + (intel.dom.button || 0));
      }
      if (intel.candidates && intel.candidates.length) {
        intel.candidates.forEach(function (c) {
          if (!c) return;
          var head = '候选容器 &lt;' + escapeHtml((c.tag || '?') + (c.id ? ' #' + c.id : '') +
            (c.cls ? ' .' + c.cls : '')) + '&gt;';
          addRow(false, head, escapeHtml(c.text || ''));
        });
      }
    }

    if (!hasRows) {
      els.intelCheck.innerHTML = '<div class="check-row"><span class="check-text">页面信息已就绪</span></div>';
    }
  }

  function shorten(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function fmtLine(prefix, value) {
    return (prefix ? String(prefix) + ': ' : '') + String(value == null ? '' : value);
  }

  function buildReport(intelResp) {
    var L = [];
    L.push('======== 腾讯表单助手 · 诊断报告 ========');
    L.push('生成时间：' + new Date().toLocaleString());
    L.push('');

    L.push('--- [1] 运行状态 ---');
    var st = state;
    L.push(fmtLine('当前 phase', st.enginePhase));
    L.push(fmtLine('进度', st.stepTotal ? (st.stepIndex + '/' + st.stepTotal) : '—'));

    L.push('');
    L.push('--- [2] 拟人化参数 ---');
    var o = state.options;
    L.push(fmtLine('首次延迟(秒)', '[' + (o.firstDelay || [0, 0]).join(' ~ ') + ']'));
    L.push(fmtLine('逐题间隔(秒)', '[' + (o.stepDelay || [0, 0]).join(' ~ ') + ']'));
    L.push(fmtLine('打字速度(ms/字)', o.typeSpeedMs));
    L.push(fmtLine('极限模式', o.extremeMode ? '开启（1秒速填）' : '关闭'));
    L.push(fmtLine('已填内容', o.fillMode === 'continue' ? '保留（只补空）' : '覆盖重填'));
    L.push(fmtLine('定时', o.scheduleEnabled
      ? (o.scheduleTime + (o.scheduleReload ? '（到点先刷新页面再填）' : ''))
      : '关闭'));
    L.push(fmtLine('自动提交', o.autoSubmit === false ? '关闭（填完等人工提交）' : '开启'));
    L.push(fmtLine('循环份数', Math.max(1, parseInt(o.loopCount, 10) || 1)));

    L.push('');
    L.push('--- [3] 当前档案：' + (state.profileName || (currentProfile() ? currentProfile().name : '无')) + ' ---');
    var p = currentProfile();
    if (p && p.items) {
      p.items.forEach(function (it) {
        var ans = it.answer || '';
        if (!ans && it.file) ans = '[已选文件] ' + (it.file.name || '');
        L.push('  [' + (it.type || 'text') + '] ' + it.question + ' => ' + ans);
      });
    }

    // 页面信息
    if (intelResp && intelResp.ok && intelResp.intel) {
      var intel = intelResp.intel;
      var meta = intel.meta || {};
      L.push('');
      L.push('--- [4] 页面信息（引擎采集） ---');
      L.push(fmtLine('URL', meta.url));
      L.push(fmtLine('标题', meta.title));
      L.push(fmtLine('页面状态', meta.readyState));
      L.push(fmtLine('是否为腾讯收集表', meta.isTencentForm));
      L.push(fmtLine('引擎注入', intel.engineReady));
      L.push(fmtLine('UA', meta.userAgent));
      L.push(fmtLine('DOM 统计', JSON.stringify(intel.dom || {})));

      L.push('');
      L.push('--- [5] 页面探测到的题目 ---');
      if (intel.questions && intel.questions.length) {
        intel.questions.forEach(function (q) {
          L.push('  #' + q.index + ' [' + q.kind + (q.required ? '/必填' : '') + '] ' + q.title +
            (q.options && q.options.length ? '  选项: ' + q.options.map(function (x) { return x.text; }).join(' | ') : ''));
          if (q.hint) L.push('    DOM: <' + q.hint.tag + (q.hint.id ? ' #' + q.hint.id : '') + (q.hint.cls ? ' .' + q.hint.cls : '') + '>');
        });
      } else {
        L.push('  （未探测到题目）页面文字样本：');
        L.push(String(intel.textSample || '').slice(0, 1200));
        if (intel.candidates && intel.candidates.length) {
          L.push('  候选容器：');
          intel.candidates.forEach(function (c) {
            if (c) L.push('    <' + c.tag + (c.id ? ' #' + c.id : '') + (c.cls ? ' .' + c.cls : '') + '> ' + (c.text || ''));
          });
        }
      }

      L.push('');
      L.push('--- [6] 档案 vs 页面 匹配校验 ---');
      if (intel.diag && intel.diag.length) {
        intel.diag.forEach(function (d) {
          L.push('  ' + (d.matched ? '[命中 ' + d.confidence + '] ' : '[未命中] ') + d.question +
            (d.matched ? '  ->  ' + d.pageTitle + ' (' + d.pageKind + (d.pageRequired ? '/必填' : '') + ')' +
              (d.pageOptions && d.pageOptions.length ? ' 选项:' + d.pageOptions.join('|') : '') : ''));
        });
      } else {
        L.push('  （无对照）');
      }
      if (intel.uncoveredRequired && intel.uncoveredRequired.length) {
        L.push('  [页面必填·档案未覆盖]');
        intel.uncoveredRequired.forEach(function (u) {
          L.push('    - ' + u.title + ' (' + (u.kind || '?') + ')' +
            (u.options && u.options.length ? ' 选项:' + u.options.join('|') : '') +
            '  ← 不补此题将无法提交');
        });
      }
    }

    L.push('');
    L.push('--- [7] 日志 ---');
    state.logs.forEach(function (e) {
      L.push('  [' + formatTime(e.t) + '][' + String(e.level || 'info').toUpperCase() + '] ' + e.msg);
    });
    if (!state.logs.length) L.push('  （暂无）');
    L.push('');
    L.push('======== 报告结束，请将此文本完整粘贴给 AI ========');
    return L.join('\n');
  }

  function copyText(text) {
    function legacy() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      return ok;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacy(); });
    }
    return Promise.resolve(legacy());
  }

  function refreshIntel() {
    collectIntelFromPage({}).then(function (resp) {
      renderIntel(resp);
      if (resp && !resp.ok) toast(resp.error || '无法获取页面信息');
    });
  }

  function copyReport() {
    toast('正在采集页面信息…');
    Promise.all([Storage.getLogs()]).then(function (r) {
      if (r[0]) state.logs = r[0];
      return collectIntelFromPage({});
    }).then(function (resp) {
      renderIntel(resp);
      var text = buildReport(resp);
      return copyText(text).then(function (ok) {
        toast(ok ? '诊断报告已复制，粘贴给 AI 即可' : '复制失败，请手动框选日志');
        return text;
      });
    }).catch(function (e) {
      toast('诊断报告生成失败：' + e.message);
    });
  }

  function downloadSnapshot() {
    toast('正在抓取整页快照…');
    collectIntelFromPage({ html: true }).then(function (resp) {
      if (!resp || !resp.ok) {
        toast((resp && resp.error) || '整页快照失败');
        return;
      }
      var intel = resp.intel || {};
      var meta = intel.meta || {};
      var header =
        '<!DOCTYPE html>\n' +
        '<!-- ============================================================\n' +
        '  腾讯表单助手 · 整页快照 ' + new Date().toLocaleString() + '\n' +
        '  URL: ' + meta.url + '\n' +
        '  标题: ' + (meta.title || '') + '\n' +
        '  探测题目: ' + (intel.questions || []).length + '\n' +
        (resp.htmlTruncated ? '  [注意] HTML 过大已截断至 150 万字符\n' : '') +
        '  本快照供 AI 排查页面结构使用\n' +
        '============================================================ -->\n';
      var content = header + (resp.html || '<html><body>（页面 HTML 为空）</body></html>');
      var blob = new Blob([content], { type: 'text/html;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'tf-snapshot-' + new Date().toISOString().replace(/[:.]/g, '-') + '.html';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
      toast('整页快照已下载，请把文件发给我');
    });
  }

  // 开发期便捷：改完代码后一键「重载扩展 + 刷新当前表单页」，省去手动操作
  function applyUpdate() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.reload) {
      toast('当前环境不支持自动重载，请手动到扩展管理页重载');
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var t = tabs && tabs[0];
      if (!t || t.id == null || !/^https:\/\/docs\.qq\.com\/form\/page\//i.test(t.url || '')) {
        toast('请先停留在腾讯文档收集表页（docs.qq.com/form/page/…）');
        return;
      }
      var tabId = t.id;
      chrome.storage.local.set({ tfReloadTab: tabId }, function () {
        toast('正在重载扩展，稍后自动刷新当前表单页…');
        setTimeout(function () {
          try { chrome.runtime.reload(); } catch (e) { toast('重载失败，请手动到扩展管理页重载'); }
        }, 300);
      });
    });
  }

  /* ---------- 运行控制 ---------- */
  function startFill() {
    var p = currentProfile();
    if (!p) {
      appendLogEntry({ t: Date.now(), level: 'error', msg: '没有可使用的档案' });
      return;
    }
    var usable = p.items.filter(function (it) {
      return it.question && (it.answer || (it.file && it.file.dataUrl));
    });
    if (!usable.length) {
      appendLogEntry({ t: Date.now(), level: 'warn', msg: '当前档案没有完整题目/答案，请补全后再开始' });
      return;
    }
    // 开始前强制把界面上的最新值读入 state.options：
    // 避免“刚改完延迟/间隔就点开始，change 事件尚未触发”导致按旧值执行
    readOptions();

    readOptions();
    updateStatus('running');
    appendLogEntry({ t: Date.now(), level: 'info', msg: '发送开始指令，档案：' + p.name });

    sendToActiveTab({ type: 'start', profile: p, options: state.options }, function (resp) {
      if (resp && resp.ok) return;
    });
  }

  function abortFill() {
    sendToActiveTab({ type: 'abort' }, function () {
      updateStatus('aborted');
    });
  }

  /* ---------- 消息监听 ---------- */
  function onRuntimeMessage(request) {
    if (!request || request.type !== 'engine-progress') return;
    var payload = request.payload || {};

    if (payload.type === 'log') {
      appendLogEntry(payload.entry || { t: Date.now(), level: 'info', msg: '' });
    } else if (payload.type === 'phase') {
      updateStatus(payload.phase, payload.detail);
      if (payload.phase === 'paused' && payload.detail && payload.detail.reason) {
        appendLogEntry({ t: Date.now(), level: 'warn', msg: payload.detail.reason });
      }
    } else if (payload.type === 'progress') {
      updateStatus('running', { stepIndex: payload.stepIndex, stepTotal: payload.stepTotal });
    } else if (payload.type === 'probed') {
      applyProbedQuestions(payload.questions);
    } else if (payload.type === 'intel') {
      // 刷新实时面板（如引擎刚自动探测）
      if (payload.intel && state.lastIntel !== payload.intel) renderIntel({ ok: true, intel: payload.intel });
    }
  }

  /* ---------- 版本与更新检查 ---------- */
  function currentVersion() {
    try { return String(chrome.runtime.getManifest().version); } catch (e) { return '0.0.0'; }
  }
  // 逐段数字比较：1.10.0 > 1.9.0；相等返回 0
  function cmpVersion(a, b) {
    var pa = String(a || '').split(/[.\-]/), pb = String(b || '').split(/[.\-]/);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var na = parseInt(pa[i], 10) || 0, nb = parseInt(pb[i], 10) || 0;
      if (na !== nb) return na - nb;
    }
    return 0;
  }
  // 更新源支持两种格式：JSON {"version","notes","url"} 或纯文本里的版本号
  function parseUpdatePayload(text) {
    var t = String(text || '').trim();
    try {
      var j = JSON.parse(t);
      if (j && typeof j === 'object') {
        var v = j.version || j.latestVersion || j.latest || '';
        if (v) return { latest: String(v), notes: String(j.notes || j.changelog || ''), url: String(j.url || j.download || '') };
      }
    } catch (e) {}
    var m = t.match(/\d+(?:\.\d+){1,3}/);
    return m ? { latest: m[0], notes: '', url: '' } : null;
  }
  function renderUpdateInfo(info) {
    var cur = currentVersion();
    els.updateCurrent.textContent = 'v' + cur;
    if (!info) {
      els.updateStatus.classList.remove('has-update');
      els.updateStatus.textContent = '尚未检查过更新';
      els.btnOpenUpdate.disabled = true;
      return;
    }
    if (info.latest && cmpVersion(info.latest, cur) > 0) {
      els.updateStatus.classList.add('has-update');
      els.updateStatus.textContent = '发现新版本 v' + info.latest + (info.notes ? '：' + info.notes : '');
      els.btnOpenUpdate.disabled = !info.url;
      els.btnOpenUpdate.dataset.url = info.url || '';
    } else {
      els.updateStatus.classList.remove('has-update');
      var at = info.checkedAt ? new Date(info.checkedAt).toLocaleString() : '';
      els.updateStatus.textContent = '当前已是最新版本 v' + cur + (at ? '（上次检查 ' + at + '）' : '');
      els.btnOpenUpdate.disabled = true;
    }
  }
  function doCheckUpdate(silent) {
    var url = (els.updateCheckUrl.value || '').trim();
    if (!url) {
      if (!silent) {
        els.updateStatus.classList.remove('has-update');
        els.updateStatus.textContent = '未配置更新源：请先填写 update.json 地址（或纯版本号地址）';
        toast('未配置更新源');
      }
      return;
    }
    els.updateStatus.classList.remove('has-update');
    els.updateStatus.classList.add('checking');
    els.updateStatus.textContent = '正在检查更新…';
    fetch(url, { cache: 'no-store', credentials: 'omit' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        els.updateStatus.classList.remove('checking');
        var info = parseUpdatePayload(text);
        if (!info) throw new Error('无法从更新源解析出版本号');
        info.checkedAt = Date.now();
        return Storage.saveUpdateInfo(info).then(function () { renderUpdateInfo(info); });
      })
      .then(function () {
        if (els.updateStatus.classList.contains('has-update')) toast('发现新版本');
        else if (!silent) toast('已是最新版本');
      })
      .catch(function (e) {
        els.updateStatus.classList.remove('checking');
        els.updateStatus.classList.add('check-error');
        els.updateStatus.textContent = '检查失败：' + ((e && e.message) || e);
        if (!silent) toast('检查更新失败');
      });
  }

  /* ---------- 初始化 ---------- */
  function init() {
    Promise.all([
      Storage.getProfiles(),
      Storage.getOptions(),
      Storage.getLogs(),
      Storage.getState()
    ]).then(function (results) {
      state.profiles = results[0] || Storage.defaultProfiles();
      state.options = results[1] || Storage.defaultOptions;
      state.logs = results[2] || [];
      var st = results[3] || Storage.emptyState();
      ensureCurrent();
      renderProfileSelect();
      renderItems();
      // 把 local 里的图片 base64 附回 item.file（用于预览/发送），完成后重绘一次
      hydrateFileBlobs().then(function () { renderItems(); }).catch(function () {});
      renderOptions();
      renderLogs();
      updateStatus(st.phase || 'idle', st.summary);

      // 获取一次当前页面题目与诊断信息
      sendToActiveTab({ type: 'probe' });
      setTimeout(refreshIntel, 400);

      // 版本与更新：渲染当前版本；配置了更新源时每 12 小时静默自动检查一次
      if (els.updateCurrent) {
        els.updateCurrent.textContent = 'v' + currentVersion();
        Storage.getUpdateInfo().then(function (info) {
          renderUpdateInfo(info);
          var stale = !info || !info.checkedAt || (Date.now() - info.checkedAt > 12 * 3600 * 1000);
          if (stale && (state.options.updateCheckUrl || '').trim()) doCheckUpdate(true);
        }).catch(function () {});
      }
    }).catch(function (e) {
      console.error('初始化失败', e);
    });

    // 绑定事件
    els.profileSelect.addEventListener('change', onSelectChange);
    els.profileName.addEventListener('input', debounce(onProfileNameChange, 300));
    els.btnNewProfile.addEventListener('click', newProfile);
    els.btnDupProfile.addEventListener('click', duplicateProfile);
    els.btnDelProfile.addEventListener('click', deleteProfile);
    els.btnAddItem.addEventListener('click', addItem);
    els.btnSync.addEventListener('click', syncFromPage);
    els.btnRefreshIntel.addEventListener('click', refreshIntel);
    els.btnCopyReport.addEventListener('click', copyReport);
    els.btnSnapshot.addEventListener('click', downloadSnapshot);
    els.btnApplyUpdate.addEventListener('click', applyUpdate);
    if (els.btnCheckUpdate) {
      els.btnCheckUpdate.addEventListener('click', function () { doCheckUpdate(false); });
      els.btnOpenUpdate.addEventListener('click', function () {
        var url = (els.btnOpenUpdate.dataset && els.btnOpenUpdate.dataset.url) || '';
        if (url && typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
          chrome.tabs.create({ url: url });
        } else if (url) {
          window.open(url, '_blank');
        }
      });
      els.updateCheckUrl.addEventListener('change', readOptions);
    }
    bindItems();

    // 延迟/间隔/时间等数值输入：既监听 change，也监听 input，边改边保存，确保点开始时一定是最新值
    var bindOptionInputs = function (el) {
      el.addEventListener('change', readOptions);
      el.addEventListener('input', readOptions);
    };
    [els.firstDelayMin, els.firstDelayMax, els.stepDelayMin, els.stepDelayMax,
     els.extremeMode, els.scheduleEnabled, els.scheduleTime, els.scheduleReload,
     els.autoSubmit, els.loopCount].forEach(bindOptionInputs);

    els.typeSpeed.addEventListener('click', function (e) {
      if (e.target.tagName !== 'BUTTON') return;
      Array.from(els.typeSpeed.children).forEach(function (btn) { btn.classList.remove('active'); });
      e.target.classList.add('active');
      readOptions();
    });

    if (els.fillMode) {
      els.fillMode.addEventListener('click', function (e) {
        if (e.target.tagName !== 'BUTTON') return;
        Array.from(els.fillMode.children).forEach(function (btn) { btn.classList.remove('active'); });
        e.target.classList.add('active');
        readOptions();
      });
    }

    els.btnStart.addEventListener('click', startFill);
    els.btnAbort.addEventListener('click', abortFill);
    if (els.btnCopyLog) {
      els.btnCopyLog.addEventListener('click', function () {
        if (!state.logs || !state.logs.length) { toast('暂无日志可复制'); return; }
        var text = state.logs.map(function (l) {
          return '[' + formatTime(l.t) + '][' + String(l.level || 'info').toUpperCase() + '] ' + String(l.msg || '');
        }).join('\n');
        copyText(text).then(function (ok) {
          toast(ok ? '已复制 ' + state.logs.length + ' 条日志' : '复制失败，请手动选择日志复制');
        });
      });
    }
    els.btnClearLog.addEventListener('click', function () {
      Storage.clearLogs();
      state.logs = [];
      els.logList.innerHTML = '';
    });

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }
  }

  init();
})();
