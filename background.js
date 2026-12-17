const STORE_KEY = "mjFlowState";
const QUEUE_ALARM = "mj-flow-next-send";
const SEND_ACTION_TIMEOUT_MS = 60000;
const ACTIVE_TASK_TIMEOUT_MS = SEND_ACTION_TIMEOUT_MS + 30000;
const TRANSLATE_TIMEOUT_MS = 12000;
const queueRunners = new Map();
const processingRunners = new Set();

// A browser or another extension may replace the suggested name for data URLs.
// Suggest a name only for images started by this extension.
const imageNames = new Map();
chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
  const filename = item.byExtensionId === chrome.runtime.id && imageNames.get(item.url);
  if (filename) suggest({ filename, conflictAction: "uniquify" });
  else suggest();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== QUEUE_ALARM) return;
  resumeScheduledQueue();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "lingfan-viewer-check") {
    sendResponse({ helper: originalViewers.has(sender.tab?.id) });
    return false;
  }

  if (message.type === "lingfan-original") {
    downloadOriginal(message, sender).then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "download-url") {
    const image = message.waitForCompletion && message.url?.startsWith("data:image/");
    if (image) imageNames.set(message.url, message.filename);
    const respond = (result) => {
      if (image) imageNames.delete(message.url);
      sendResponse(result);
    };
    chrome.downloads.download(
      {
        url: message.url,
        filename: message.filename || undefined,
        saveAs: Boolean(message.saveAs)
      },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error || !Number.isInteger(downloadId)) {
          respond({ ok: false, error: error?.message || "下载未启动" });
        } else if (message.waitForCompletion) {
          watchDownload(downloadId, respond);
        } else {
          respond({ ok: true, downloadId });
        }
      }
    );
    return true;
  }

  if (message.type === "translate-prompts") {
    translatePrompts(message.lines)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || "翻译失败" }));
    return true;
  }

  if (message.type === "start-queue-runner") {
    startQueueRunner(sender, message.runnerId)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || "后台队列启动失败" }));
    return true;
  }

  if (message.type === "stop-queue-runner") {
    const tabId = sender?.tab?.id;
    if (tabId) queueRunners.delete(tabId);
    getStoredState().then(async (state) => {
      if (state.activeTaskId) {
        await scheduleNextAlarm(state.activeTaskStartedAt + ACTIVE_TASK_TIMEOUT_MS);
      } else if (!state.running) {
        await chrome.alarms.clear(QUEUE_ALARM);
      }
      sendResponse({ ok: true });
    }).catch((error) => sendResponse({ ok: false, error: error.message || "暂停队列失败" }));
    return true;
  }

  return false;
});

async function startQueueRunner(sender, runnerId) {
  const tab = sender?.tab;
  if (!tab?.id || !tab.windowId) throw new Error("没有找到 Midjourney 标签页");
  const id = typeof runnerId === "string" && runnerId ? runnerId : crypto.randomUUID();
  if (queueRunners.get(tab.id) === id) return;
  queueRunners.set(tab.id, id);
  keepQueueTabAwake(tab.id);
  const state = await getStoredState();
  state.queueTabId = tab.id;
  state.queueRunnerId = id;
  state.activeTaskId = "";
  state.activeTaskStartedAt = 0;
  state.nextSendAt = 0;
  await setStoredState(state);
  processNextQueueTask(tab.id, id).finally(() => {
    if (queueRunners.get(tab.id) === id) queueRunners.delete(tab.id);
  });
}

async function resumeScheduledQueue() {
  const state = await getStoredState();
  if ((!state.running && !state.activeTaskId) || !state.queueRunnerId || !state.queueTabId) return;
  queueRunners.set(state.queueTabId, state.queueRunnerId);
  keepQueueTabAwake(state.queueTabId);
  processNextQueueTask(state.queueTabId, state.queueRunnerId).finally(() => {
    if (queueRunners.get(state.queueTabId) === state.queueRunnerId) queueRunners.delete(state.queueTabId);
  });
}

async function processNextQueueTask(tabId, runnerId) {
  if (processingRunners.has(runnerId)) return;
  processingRunners.add(runnerId);
  try {
    await processNextQueueTaskLocked(tabId, runnerId);
  } finally {
    processingRunners.delete(runnerId);
  }
}

async function processNextQueueTaskLocked(tabId, runnerId) {
  const state = await getStoredState();
  if ((!state.running && !state.activeTaskId) || state.queueRunnerId !== runnerId) return;
  if (state.activeTaskId) {
    const startedAt = Number(state.activeTaskStartedAt) || 0;
    const expiresAt = startedAt + ACTIVE_TASK_TIMEOUT_MS;
    if (startedAt && Date.now() < expiresAt) {
      scheduleNextAlarm(expiresAt);
      return;
    }
    const lockedTask = state.queue.find((item) => item.id === state.activeTaskId);
    if (lockedTask && lockedTask.status === "sending") {
      lockedTask.status = "failed";
      lockedTask.errorCategory = "timeout";
      lockedTask.error = "发送超时，已自动跳过。";
      addStoredLog(state, `发送超时，已跳过继续：${shorten(lockedTask.prompt)}`, "error");
    }
    state.activeTaskId = "";
    state.activeTaskStartedAt = 0;
    state.warning = "上一个任务发送超时，已跳过并继续执行后续任务。";
    await setStoredState(state);
  }
  if (!state.running) {
    await finishPausedQueue(state);
    return;
  }
  if (state.nextSendAt && Date.now() < state.nextSendAt - 500) {
    scheduleNextAlarm(state.nextSendAt);
    return;
  }

  const taskIndex = state.queue.findIndex((task) => task.status === "pending");
  if (taskIndex < 0) {
    state.running = false;
    state.queueRunnerId = "";
    state.activeTaskId = "";
    state.activeTaskStartedAt = 0;
    state.queueTabId = 0;
    state.nextSendAt = 0;
    state.status = "队列已完成。";
    state.warning = "";
    addStoredLog(state, "当前排队任务数量为 0。", "success");
    await setStoredState(state);
    chrome.alarms.clear(QUEUE_ALARM);
    return;
  }

  const task = state.queue[taskIndex];
  state.activeTaskId = task.id;
  state.activeTaskStartedAt = Date.now();
  state.nextSendAt = 0;
  task.status = "sending";
  task.runnerId = runnerId;
  task.error = "";
  state.warning = "";
  state.status = `准备发送：${shorten(task.prompt)}`;
  addStoredLog(state, task.prompt, "user");
  addStoredLog(state, `准备发送：${shorten(task.prompt)}`, "info");
  await setStoredState(state);

  // Leave a recovery wake-up even if the service worker stops during a send.
  await scheduleNextAlarm(state.activeTaskStartedAt + ACTIVE_TASK_TIMEOUT_MS);
  const response = await sendPromptToTab(tabId, task);

  const latest = await getStoredState();
  if (latest.queueRunnerId !== runnerId || latest.activeTaskId !== task.id) return;
  const latestTask = latest.queue.find((item) => item.id === task.id);
  if (!latestTask || latestTask.status !== "sending") return;
  latest.activeTaskId = "";
  latest.activeTaskStartedAt = 0;
  if (response?.ok) {
    latestTask.status = "sent";
    latestTask.sentAt = Date.now();
    latestTask.error = "";
    latestTask.errorCategory = "";
    latest.status = `已发送：${shorten(task.prompt)}`;
    latest.warning = "";
    addStoredLog(latest, `已发送：${shorten(task.prompt)}`, "success");
  } else {
    latestTask.errorCategory = response?.category || classifySendFailure(response?.error);
    latestTask.status = "failed";
    latestTask.error = response?.error || "发送失败";
    latest.warning = `发送失败：${failureCategoryLabel(latestTask.errorCategory)}，已跳过并继续执行后续任务。`;
    addStoredLog(latest, `发送失败，已跳过继续：${failureCategoryLabel(latestTask.errorCategory)}：${latestTask.error}`, "error");
  }

  if (!latest.running) {
    await finishPausedQueue(latest);
    return;
  }

  if (!latest.queue.some((item) => item.status === "pending")) {
    latest.running = false;
    latest.queueRunnerId = "";
    latest.queueTabId = 0;
    latest.nextSendAt = 0;
    latest.status = "队列已完成。";
    latest.warning = "";
    addStoredLog(latest, "当前排队任务数量为 0。", "success");
    await setStoredState(latest);
    chrome.alarms.clear(QUEUE_ALARM);
    return;
  }

  const waitSeconds = randomSendIntervalSeconds(latest.settings);
  latest.nextSendAt = Date.now() + waitSeconds * 1000;
  latest.status = `发送间隔：${waitSeconds} 秒`;
  latest.warning = "";
  await setStoredState(latest);
  scheduleNextAlarm(latest.nextSendAt);
}

async function finishPausedQueue(state) {
  state.queueRunnerId = "";
  state.activeTaskId = "";
  state.activeTaskStartedAt = 0;
  state.queueTabId = 0;
  state.nextSendAt = 0;
  state.status = "已暂停，点击开始继续剩余任务。";
  if (state.warning) state.warning = "当前任务发送失败，队列已暂停。可检查失败项后继续。";
  await setStoredState(state);
  await chrome.alarms.clear(QUEUE_ALARM);
}

async function sendPromptToTab(tabId, task) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    return { ok: false, category: "tab_closed", error: "Midjourney 标签页已关闭。" };
  }
  if (tab.discarded) {
    return { ok: false, category: "discarded", error: "Midjourney 标签页被浏览器休眠，请打开该页面后重试。" };
  }
  return withTimeout(
    chrome.tabs.sendMessage(tabId, { type: "perform-send-prompt", taskId: task.id, prompt: task.prompt }),
    SEND_ACTION_TIMEOUT_MS,
    "发送动作超时，请确认 Midjourney 页面可输入。"
  ).catch((error) => {
    const message = error.message || String(error);
    return { ok: false, category: classifySendFailure(message), error: message };
  });
}

function scheduleNextAlarm(timestamp) {
  return chrome.alarms.create(QUEUE_ALARM, { when: Math.max(Date.now() + 1000, Number(timestamp) || Date.now() + 1000) });
}

function keepQueueTabAwake(tabId) {
  if (!tabId || !chrome.tabs?.update) return;
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {
    // Some browsers or policies do not allow changing this flag. Queue sending
    // can still continue; this only reduces background tab discard risk.
  });
}

async function getStoredState() {
  const data = await chrome.storage.local.get(STORE_KEY);
  const state = data[STORE_KEY] || {};
  return {
    ...state,
    settings: state.settings || {},
    queue: Array.isArray(state.queue) ? state.queue : [],
    logs: Array.isArray(state.logs) ? state.logs : [],
    queueRunnerId: typeof state.queueRunnerId === "string" ? state.queueRunnerId : "",
    activeTaskId: typeof state.activeTaskId === "string" ? state.activeTaskId : "",
    activeTaskStartedAt: Number(state.activeTaskStartedAt) || 0,
    queueTabId: Number(state.queueTabId) || 0,
    nextSendAt: Number(state.nextSendAt) || 0,
    running: Boolean(state.running),
    status: typeof state.status === "string" ? state.status : "准备就绪",
    warning: typeof state.warning === "string" ? state.warning : ""
  };
}

async function setStoredState(state) {
  await chrome.storage.local.set({ [STORE_KEY]: state });
}

function addStoredLog(state, message, type = "info") {
  state.logs.push({ message, type, time: Date.now() });
  if (state.logs.length > 60) state.logs = state.logs.slice(-60);
}

function classifySendFailure(message) {
  const text = String(message || "");
  if (/休眠|discard/i.test(text)) return "discarded";
  if (/关闭|closed|No tab/i.test(text)) return "tab_closed";
  if (/输入框|composer|可输入/.test(text)) return "composer";
  if (/按钮|button/i.test(text)) return "button";
  if (/超时|timeout/i.test(text)) return "timeout";
  return "unknown";
}

function failureCategoryLabel(category) {
  const labels = {
    composer: "输入框",
    button: "发送按钮",
    timeout: "超时",
    discarded: "页面休眠",
    tab_closed: "页面关闭",
    duplicate: "重复指令",
    unknown: "其他"
  };
  return labels[category] || labels.unknown;
}

function randomSendIntervalSeconds(settings = {}) {
  const min = Math.max(1, Number(settings.sendIntervalMin) || 35);
  const max = Math.max(1, Number(settings.sendIntervalMax) || 50);
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function shorten(value) {
  const text = String(value || "");
  return text.length > 72 ? `${text.slice(0, 72)}...` : text;
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function translatePrompts(lines) {
  const items = Array.isArray(lines) ? lines : [];
  const output = [];
  let failedCount = 0;
  for (const line of items) {
    const text = String(line || "");
    if (!text.trim()) {
      output.push(text);
      continue;
    }
    try {
      output.push(await translateLine(text));
    } catch (_) {
      failedCount += 1;
      output.push(text);
    }
  }
  return { lines: output, failedCount };
}

async function translateLine(text) {
  const chunks = splitForTranslation(text);
  if (chunks.length > 1) {
    const translated = [];
    for (const chunk of chunks) {
      translated.push(await translateLine(chunk));
    }
    return translated.join(" ");
  }
  const params = new URLSearchParams({
    q: text,
    langpair: "zh-CN|en"
  });
  const data = await fetchJsonWithTimeout(`https://api.mymemory.translated.net/get?${params.toString()}`, TRANSLATE_TIMEOUT_MS);
  if (data.responseStatus != null && Number(data.responseStatus) !== 200) {
    throw new Error("翻译接口暂时不可用，请稍后重试。");
  }
  const translated = data?.responseData?.translatedText;
  if (!translated) throw new Error("翻译接口没有返回结果");
  return String(translated).trim();
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`翻译接口不可用：${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function splitForTranslation(text) {
  const maxBytes = 460;
  const encoder = new TextEncoder();
  const chunks = [];
  let current = "";
  let bytes = 0;
  for (const character of String(text)) {
    const size = encoder.encode(character).length;
    if (bytes + size > maxBytes) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

// A download ID only means Edge accepted the request. Observe its final state.
function watchDownload(id, respond) {
  let finished = false;
  const timer = setTimeout(() => finish(false, "下载状态超时"), 120000);
  function finish(ok, error) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    chrome.downloads.onChanged.removeListener(changed);
    respond({ ok, downloadId: id, error });
  }
  function inspect(state, error) {
    if (state === "complete") finish(true);
    if (state === "interrupted") finish(false, error || "下载中断");
  }
  function changed(delta) {
    if (delta.id === id) inspect(delta.state?.current, delta.error?.current);
  }
  chrome.downloads.onChanged.addListener(changed);
  // Small files may have completed before the listener was attached.
  chrome.downloads.search({ id }, (items) => {
    const error = chrome.runtime.lastError;
    if (error || !items?.length) finish(false, error?.message || "下载记录不存在");
    else inspect(items[0].state, items[0].error);
  });
}

const originalTasks = new Map();
const originalViewers = new Set();
const delayOriginal = ms => new Promise(resolve => setTimeout(resolve, ms));

async function downloadOriginal({ job, index }, sender) {
  if (!sender.tab || !sender.url?.startsWith("https://www.midjourney.com/") ||
      typeof job !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(job) ||
      !Number.isSafeInteger(index) || index < 0 || index > 999) {
    throw new Error("作品来源或图序无效");
  }
  const key = job + "-" + index;
  if (originalTasks.has(key)) return originalTasks.get(key);
  const task = runOriginal(job, index, sender);
  originalTasks.set(key, task);
  try { return await task; }
  finally { originalTasks.delete(key); }
}

async function runOriginal(job, index, sender) {
  const source = new URL(sender.url);
  const path = "/jobs/" + job;
  const here = source.pathname === path && (source.searchParams.get("index") ?? "0") === String(index);
  const url = source.origin + path + "?index=" + index + "#lingfan-original";
  let helper;
  try {
    if (!here) helper = await chrome.tabs.create({ url, active: false, windowId: sender.tab.windowId });
    if (helper) originalViewers.add(helper.id);
    const id = helper ? helper.id : sender.tab.id;
    const request = { type: "lingfan-click-original", job, index };
    const deadline = Date.now() + 20000;
    let startedAfter;
    for (;;) {
      startedAfter = new Date().toISOString();
      let reply;
      try { reply = await chrome.tabs.sendMessage(id, request); }
      catch (error) {
        // Only retry when there was no receiver. A closed reply port may mean a click already happened.
        if (!helper || !/Receiving end does not exist/.test(error.message)) throw error;
        reply = { ready: false };
      }
      if (reply?.ready) break;
      if (reply?.ready !== false || Date.now() >= deadline) throw new Error("未找到对应作品的原生下载按钮");
      await delayOriginal(350);
    }
    // Match only a fresh, native PNG for this exact job and index, including Edge's duplicate suffix.
    const filenameRegex = job + "_" + index + "( [(][0-9]+[)])?[.]png$";
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      const rows = await chrome.downloads.search({ startedAfter, filenameRegex });
      const row = rows.find(r => !r.byExtensionId && /^(blob:)?https:\/\/(www|cdn)[.]midjourney[.]com\//.test(r.url));
      if (row) {
        const result = await new Promise(resolve => watchDownload(row.id, resolve));
        if (!result.ok) return result;
        const [file] = await chrome.downloads.search({ id: row.id });
        if (!file || file.exists === false || file.fileSize <= 0 || file.mime !== "image/png" ||
            !new RegExp(filenameRegex).test(file.filename)) throw new Error("原图文件类型或名称异常");
        return result;
      }
      await delayOriginal(400);
    }
    throw new Error("未确认原生 PNG 下载，请检查浏览器下载记录");
  } finally {
    if (helper) {
      originalViewers.delete(helper.id);
      const tab = await chrome.tabs.get(helper.id).catch(() => null);
      // The site removes the fragment on hydration. Never close a navigated or foreground tab.
      if (tab && !tab.active && !tab.pendingUrl && (tab.url === url || tab.url === url.split("#")[0])) await chrome.tabs.remove(helper.id).catch(() => {});
    }
  }
}
