/* ============================================================
 * 腾讯表单助手 - storage.js
 * 统一封装 chrome.storage（档案/参数/状态/日志）并提供默认值。
 * 同时被 popup 页面与 content script(隔离世界) 加载，
 * 挂载为 window.TFStorage，二者共享同一份存储通道。
 * 不依赖任何第三方库；在非扩展环境（demo/测试）优雅降级为内存态。
 * ============================================================ */
(function (root) {
  'use strict';

  var hasChrome = typeof chrome !== 'undefined' && !!chrome.storage;
  var inMemory = {}; // 非扩展环境降级

  var SYNC = { profiles: 'qs_profiles', options: 'qs_options' };
  var LOCAL = { state: 'qs_state', logs: 'qs_logs', update: 'qs_update' };
  var LOG_CAP = 300;

  function uid(prefix) {
    prefix = prefix || 'id';
    return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function defaultItem(question) {
    return { id: uid('q'), question: question || '', type: 'text', answer: '' };
  }

  function emptyProfile(name) {
    return { id: uid('profile'), name: name || '未命名档案', items: [] };
  }

  function buildDemoProfile(id, name) {
    return {
      id: id,
      name: name,
      items: [
        { id: uid('q'), question: '示例题目（单选）', type: 'radio', answer: '选项 A' },
        { id: uid('q'), question: '示例题目（填空）', type: 'text', answer: '' }
      ]
    };
  }

  function defaultProfiles() {
    return [
      buildDemoProfile('profile-demo-1', '档案 1'),
      buildDemoProfile('profile-demo-2', '档案 2'),
      buildDemoProfile('profile-demo-3', '档案 3')
    ];
  }

  var defaultOptions = {
    firstDelay: [5, 20],   // 首次延迟（秒）[min,max]，引擎范围内随机
    stepDelay: [3, 8],     // 逐题间隔（秒）[min,max]，引擎范围内随机
    typeSpeedMs: 120,      // 打字基础间隔 ms/字
    typeLevel: '中',       // 慢/中/快
    extremeMode: false,    // 极限模式：跳过拟人等待、逐字输入提速，整体尽量 1 秒内完成
    fillMode: 'overwrite', // 已填内容处理：overwrite=覆盖重填，continue=保留已填只补空
    scheduleEnabled: false,
    scheduleTime: '09:30',
    scheduleReload: false, // 定时到点后先刷新当前页面，页面重新加载完成再自动开始填写（仅对定时开始生效）
    autoSubmit: true, // 是否填写完成后自动提交（false 时引擎填完即暂停，由人工提交）
    loopCount: 1,     // 循环份数：1=只填 1 份；N>1＝每份提交成功后自动点「再填一份」再填下一份，共提交 N 份
    scheduleTimeMs: 0, // 定时毫秒偏移（0-999）：叠加在 HH:MM:SS 之上，实现 0.1 秒级定时精度
    updateCheckUrl: 'https://raw.githubusercontent.com/shanhai-meng/tencent-form-helper/main/update.json' // 默认更新源（GitHub raw），可在面板覆盖
  };

  /* ---------- 底层读写 ---------- */
  function getSync(key) {
    if (!hasChrome) return Promise.resolve(inMemory[key]);
    return new Promise(function (res) { chrome.storage.sync.get(key, function (obj) { res(obj && obj[key]); }); });
  }
  function setSync(key, value) {
    if (!hasChrome) { inMemory[key] = value; return Promise.resolve(); }
    return new Promise(function (res) {
      var o = {}; o[key] = value;
      chrome.storage.sync.set(o, function () { res(); });
    });
  }
  function getLocal(key) {
    if (!hasChrome) return Promise.resolve(inMemory[key]);
    return new Promise(function (res) { chrome.storage.local.get(key, function (obj) { res(obj && obj[key]); }); });
  }
  function setLocal(key, value) {
    if (!hasChrome) { inMemory[key] = value; return Promise.resolve(); }
    return new Promise(function (res) {
      var o = {}; o[key] = value;
      chrome.storage.local.set(o, function () { res(); });
    });
  }
  function removeLocal(key) {
    if (!hasChrome) { delete inMemory[key]; return Promise.resolve(); }
    return new Promise(function (res) {
      try { chrome.storage.local.remove(key, function () { res(); }); }
      catch (e) { res(); }
    });
  }

  /* ---------- 图片/附件数据（档案本体走 sync，空间小）
   * 选中图片的 base64 若整段塞进档案会超过 chrome.storage.sync 单项 8KB 限额，
   * 因此单独用 local（配合 unlimitedStorage 权限）按 key 持久化；
   * 档案 item.file 仅记录 { key, name, type, size }，运行时再附回 dataUrl。
   * 被 popup 页使用；content(隔离世界)同样加载本文件，接口保持兼容。 ---------- */
  var FILE_BLOB_PREFIX = 'tf_up_';
  function fileKeyOf(key) { return FILE_BLOB_PREFIX + String(key || ''); }
  function saveFileBlob(key, rec) {
    var k = fileKeyOf(key);
    if (!key || k === FILE_BLOB_PREFIX) return Promise.resolve();
    return setLocal(k, rec || null);
  }
  function getFileBlob(key) {
    return getLocal(fileKeyOf(key));
  }
  function removeFileBlob(key) {
    return removeLocal(fileKeyOf(key));
  }

  /* ---------- 档案（可扩展题库） ---------- */
  function getProfiles() {
    return getSync(SYNC.profiles).then(function (v) {
      if (v === undefined || v === null) return defaultProfiles();
      return Array.isArray(v) ? v : defaultProfiles();
    });
  }
  function saveProfiles(list) {
    if (!Array.isArray(list)) list = [];
    return setSync(SYNC.profiles, list);
  }
  function createProfile(name) {
    return getProfiles().then(function (list) {
      var p = emptyProfile(name);
      p.items = [defaultItem('')];
      list.push(p);
      return saveProfiles(list).then(function () { return p; });
    });
  }
  function duplicateProfile(id) {
    return getProfiles().then(function (list) {
      var src = list.filter(function (x) { return x.id === id; })[0];
      if (!src) return null;
      var copy = JSON.parse(JSON.stringify(src));
      copy.id = uid('profile');
      copy.name = src.name + ' 副本';
      copy.items.forEach(function (it) { it.id = uid('q'); });
      list.push(copy);
      return saveProfiles(list).then(function () { return copy; });
    });
  }
  function removeProfile(id) {
    return getProfiles().then(function (list) {
      var next = list.filter(function (x) { return x.id !== id; });
      if (!next.length) next = [emptyProfile('未命名档案')];
      return saveProfiles(next);
    });
  }
  function saveProfile(profile) {
    return getProfiles().then(function (list) {
      var idx = -1;
      list.forEach(function (p, i) { if (p.id === profile.id) idx = i; });
      if (idx >= 0) list[idx] = profile; else list.push(profile);
      return saveProfiles(list);
    });
  }
  function randomProfile() {
    return getProfiles().then(function (list) {
      var usable = list.filter(function (p) {
        return p.items && p.items.some(function (it) { return it.question && it.question.trim() && it.answer; });
      });
      var pool = usable.length ? usable : list;
      if (!pool.length) return null;
      return pool[Math.floor(Math.random() * pool.length)];
    });
  }

  /* ---------- 拟人化参数与定时 ---------- */
  function getOptions() {
    return getSync(SYNC.options).then(function (v) {
      var merged = Object.assign({}, defaultOptions, v || {});
      // 旧版本曾把空更新源写入存储：空值回落到内置默认更新源（GitHub raw），保证自动检查始终可用
      if (!merged.updateCheckUrl) merged.updateCheckUrl = defaultOptions.updateCheckUrl;
      return merged;
    });
  }
  function saveOptions(o) { return setSync(SYNC.options, o || {}); }

  /* ---------- 运行状态（local） ---------- */
  function emptyState() {
    return { phase: 'idle', stepIndex: 0, stepTotal: 0, profileName: '', startAt: 0, updatedAt: 0, summary: null };
  }
  function getState() { return getLocal(LOCAL.state).then(function (v) { return Object.assign(emptyState(), v || {}); }); }
  function setState(patch) {
    return getState().then(function (cur) {
      var next = Object.assign({}, cur, patch, { updatedAt: Date.now() });
      return setLocal(LOCAL.state, next);
    });
  }

  /* ---------- 日志 ---------- */
  function getLogs() { return getLocal(LOCAL.logs).then(function (v) { return Array.isArray(v) ? v : []; }); }
  function appendLog(level, msg) {
    return getLogs().then(function (list) {
      list.push({ t: Date.now(), level: level || 'info', msg: String(msg || '') });
      if (list.length > LOG_CAP) list.splice(0, list.length - LOG_CAP);
      return setLocal(LOCAL.logs, list);
    });
  }
  function clearLogs() { return setLocal(LOCAL.logs, []); }

  /* ---------- 版本更新检查（local） ----------
   * updateInfo: { latest, notes, url, checkedAt } —— 最近一次检查到的远端版本信息
   * 已装商店扩展由 Chrome 自动更新；这里服务于本地加载（开发者/内部分发）的场景 */
  function getUpdateInfo() { return getLocal(LOCAL.update).then(function (v) { return v || null; }); }
  function saveUpdateInfo(info) { return setLocal(LOCAL.update, info || null); }

  var api = {
    uid: uid,
    defaultItem: defaultItem,
    emptyProfile: emptyProfile,
    defaultProfiles: defaultProfiles,
    defaultOptions: defaultOptions,

    getProfiles: getProfiles,
    saveProfiles: saveProfiles,
    saveProfile: saveProfile,
    createProfile: createProfile,
    duplicateProfile: duplicateProfile,
    removeProfile: removeProfile,
    randomProfile: randomProfile,

    getOptions: getOptions,
    saveOptions: saveOptions,

    getState: getState,
    setState: setState,
    emptyState: emptyState,

    getLogs: getLogs,
    appendLog: appendLog,
    clearLogs: clearLogs,

    getUpdateInfo: getUpdateInfo,
    saveUpdateInfo: saveUpdateInfo,

    saveFileBlob: saveFileBlob,
    getFileBlob: getFileBlob,
    removeFileBlob: removeFileBlob,

    defaults: { profiles: defaultProfiles(), options: defaultOptions }
  };

  root.TFStorage = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
