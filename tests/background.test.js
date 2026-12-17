const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function createRunner(initialState, { autoResponse = false, downloads } = {}) {
  let state = structuredClone(initialState);
  let sendCount = 0;
  let scheduledAlarm;
  let resolveSend;
  let messageListener;
  let sendStarted;
  const started = new Promise((resolve) => { sendStarted = resolve; });
  const chrome = {
    downloads,
    alarms: {
      onAlarm: { addListener() {} },
      create(name, options) { scheduledAlarm = { name, ...options }; },
      clear() { scheduledAlarm = undefined; }
    },
    runtime: { onMessage: { addListener(listener) { messageListener = listener; } } },
    storage: {
      local: {
        async get() { return { mjFlowState: structuredClone(state) }; },
        async set(value) { state = structuredClone(value.mjFlowState); }
      }
    },
    tabs: {
      async get() { return { id: 1, windowId: 1, discarded: false }; },
      async sendMessage() {
        sendCount += 1;
        if (autoResponse) return { ok: true };
        sendStarted();
        return new Promise((resolve) => { resolveSend = resolve; });
      }
    }
  };
  const context = vm.createContext({ chrome, crypto, setTimeout, clearTimeout, console, TextEncoder, URLSearchParams, AbortController });
  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  vm.runInContext(source, context);
  return {
    context,
    started,
    resolveSend: (response) => resolveSend(response),
    getSendCount: () => sendCount,
    getScheduledAlarm: () => scheduledAlarm,
    getState: () => structuredClone(state),
    setState: (next) => { state = structuredClone(next); },
    sendControl: (message) => new Promise((resolve) => messageListener(message, { tab: { id: 1 } }, resolve))
  };
}

test("a stale send response cannot clear a newer run", async () => {
  const runner = createRunner({
    running: true,
    queueRunnerId: "old-run",
    queueTabId: 1,
    queue: [
      { id: "old-task", prompt: "old", status: "pending" },
      { id: "new-task", prompt: "new", status: "pending" }
    ],
    logs: []
  });
  const sending = vm.runInContext("processNextQueueTask(1, 'old-run')", runner.context);
  await runner.started;
  const next = runner.getState();
  next.queueRunnerId = "new-run";
  next.activeTaskId = "new-task";
  next.activeTaskStartedAt = Date.now();
  next.queue[1].status = "sending";
  runner.setState(next);
  runner.resolveSend({ ok: true });
  await sending;

  const actual = runner.getState();
  assert.equal(actual.queueRunnerId, "new-run");
  assert.equal(actual.activeTaskId, "new-task");
  assert.equal(actual.queue[1].status, "sending");
});

test("a removed task is not replaced by another task at the same index", async () => {
  const runner = createRunner({
    running: true,
    queueRunnerId: "run",
    queueTabId: 1,
    queue: [
      { id: "first", prompt: "first", status: "pending" },
      { id: "second", prompt: "second", status: "pending" }
    ],
    logs: []
  });
  const sending = vm.runInContext("processNextQueueTask(1, 'run')", runner.context);
  await runner.started;
  const next = runner.getState();
  next.queue.shift();
  next.activeTaskId = "";
  runner.setState(next);
  runner.resolveSend({ ok: true });
  await sending;

  assert.equal(runner.getState().queue[0].id, "second");
  assert.equal(runner.getState().queue[0].status, "pending");
});

test("pausing an in-flight send records its result without starting the next task", async () => {
  for (const response of [{ ok: true }, { ok: false, error: "发送按钮暂不可用" }]) {
    const runner = createRunner({
      running: true, queueRunnerId: "run", queueTabId: 1,
      queue: [
        { id: "first", prompt: "first", status: "pending" },
        { id: "second", prompt: "second", status: "pending" }
      ], logs: []
    });
    const sending = vm.runInContext("processNextQueueTask(1, 'run')", runner.context);
    await runner.started;
    const paused = runner.getState();
    paused.running = false;
    paused.nextSendAt = 0;
    runner.setState(paused);
    await runner.sendControl({ type: "stop-queue-runner" });
    assert.ok(runner.getScheduledAlarm()?.when > Date.now());
    runner.resolveSend(response);
    await sending;

    const actual = runner.getState();
    assert.equal(actual.queue[0].status, response.ok ? "sent" : "failed");
    assert.equal(actual.queue[1].status, "pending");
    assert.equal(actual.activeTaskId, "");
    assert.equal(actual.queueRunnerId, "");
    assert.equal(actual.running, false);
    assert.equal(runner.getSendCount(), 1);
    assert.equal(runner.getScheduledAlarm(), undefined);
  }
});

test("a paused send can recover from a missing response without sending remaining tasks", async () => {
  const runner = createRunner({
    running: false, queueRunnerId: "run", queueTabId: 1,
    activeTaskId: "first", activeTaskStartedAt: Date.now() - 100000,
    queue: [
      { id: "first", prompt: "first", status: "sending" },
      { id: "second", prompt: "second", status: "pending" }
    ], logs: []
  });
  await vm.runInContext("resumeScheduledQueue()", runner.context);
  await new Promise((resolve) => setImmediate(resolve));

  const actual = runner.getState();
  assert.equal(actual.queue[0].status, "failed");
  assert.equal(actual.queue[1].status, "pending");
  assert.equal(actual.activeTaskId, "");
  assert.equal(actual.running, false);
  assert.equal(runner.getSendCount(), 0);
});

test("a 100-item queue runs to completion without dropping tasks", async () => {
  const queue = Array.from({ length: 100 }, (_, index) => ({
    id: `task-${index}`,
    prompt: `prompt-${index}`,
    status: "pending"
  }));
  const runner = createRunner({
    running: true,
    queueRunnerId: "run",
    queueTabId: 1,
    queue,
    logs: [],
    settings: { sendIntervalMin: 10, sendIntervalMax: 10 }
  }, { autoResponse: true });

  for (let index = 0; index < queue.length; index += 1) {
    const state = runner.getState();
    state.nextSendAt = 0;
    runner.setState(state);
    await vm.runInContext("processNextQueueTask(1, 'run')", runner.context);
  }

  const actual = runner.getState();
  assert.equal(runner.getSendCount(), 100);
  assert.equal(actual.queue.length, 100);
  assert.equal(actual.queue.filter((task) => task.status === "sent").length, 100);
  assert.equal(actual.running, false);
});

test("missing interval settings fall back to 35 to 50 seconds", () => {
  const runner = createRunner({});
  for (let index = 0; index < 100; index += 1) {
    const seconds = vm.runInContext("randomSendIntervalSeconds()", runner.context);
    assert.ok(seconds >= 35 && seconds <= 50);
  }
});

test("translation service errors retain the original prompt", async () => {
  const runner = createRunner({});
  runner.context.fetch = async () => ({ ok: true, json: async () => ({
    responseStatus: 429, responseData: { translatedText: "Quota exceeded" }
  }) });
  const result = await vm.runInContext("translatePrompts(['原文'])", runner.context);
  assert.equal(result.failedCount, 1);
  assert.equal(result.lines[0], "原文");
});

test("long text without punctuation is split within the translation byte limit", () => {
  const runner = createRunner({});
  const chunks = vm.runInContext("splitForTranslation('中文😀'.repeat(150))", runner.context);
  assert.ok(chunks.every((chunk) => new TextEncoder().encode(chunk).length <= 460));
  assert.equal(chunks.join(""), "中文😀".repeat(150));
});

test("an in-flight send has a recovery alarm before the response arrives", async () => {
  const runner = createRunner({
    running: true, queueRunnerId: "run", queueTabId: 1,
    queue: [{ id: "task", prompt: "prompt", status: "pending" }], logs: []
  });
  const sending = vm.runInContext("processNextQueueTask(1, 'run')", runner.context);
  await runner.started;
  const alarm = runner.getScheduledAlarm();
  runner.resolveSend({ ok: true });
  await sending;
  assert.equal(alarm?.name, "mj-flow-next-send");
  assert.ok(alarm.when > Date.now());
});

test("translation timeout covers reading the response body", async () => {
  const runner = createRunner({});
  runner.context.fetch = async (_url, { signal }) => ({
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  await assert.rejects(vm.runInContext("fetchJsonWithTimeout('https://example.test', 10)", runner.context), /aborted/);
});

test("image downloads wait for completion, including interrupted and already finished files", async () => {
  const runner = createRunner({});
  const listeners = new Set();
  let state = "in_progress";
  runner.context.chrome.downloads = {
    download(_, callback) { callback(12); },
    search(_, callback) { callback([{ state }]); },
    onChanged: {
      addListener(fn) { listeners.add(fn); },
      removeListener(fn) { listeners.delete(fn); }
    }
  };
  const message = { type: "download-url", waitForCompletion: true };
  for (const result of ["interrupted", "complete"]) {
    const request = runner.sendControl(message);
    for (const fn of listeners) {
      fn({ id: 14, state: { current: "complete" } });
      assert.equal(listeners.size, 1);
      fn({ id: 12, state: { current: result } });
    }
    assert.equal((await request).ok, result === "complete");
    assert.equal(listeners.size, 0);
  }
  state = "complete";
  assert.equal((await runner.sendControl(message)).ok, true);
  assert.equal(listeners.size, 0);
  state = "in_progress";
  assert.equal((await runner.sendControl({ type: "download-url", url: "data:application/json,[]" })).ok, true);
});

test("filename suggestion is scoped to pending Lingfan image downloads", async () => {
  let determine;
  const downloads = {
    onDeterminingFilename: { addListener(fn) { determine = fn; } },
    onChanged: { addListener() {}, removeListener() {} },
    search(_, cb) { cb([{ state: "complete" }]); },
    download({ url, filename }, cb) {
      determine({ url, byExtensionId: "another" }, value => assert.equal(value, undefined));
      determine({ url, byExtensionId: "ours" }, value => {
        assert.equal(value.filename, filename);
        assert.equal(value.conflictAction, "uniquify");
      });
      cb(11);
    }
  };
  const runner = createRunner({}, { downloads });
  runner.context.chrome.runtime.id = "ours";
  const url = "data:image/png;base64,abc";
  const result = await runner.sendControl({ type: "download-url", url, waitForCompletion: true, filename: "midjourney-visible/mj-example-2.png" });
  assert.ok(result.ok);
  determine({ url, byExtensionId: "ours" }, value => assert.equal(value, undefined));
});

const job = "12345678-1234-1234-1234-123456789abc";
function nativeRunner() {
  const runner = createRunner({});
  const c = runner.context;
  c.URL = URL;
  const file = { id: 79, url: "blob:https://www.midjourney.com/abc", state: "complete",
    filename: "/Downloads/title_" + job + "_0 (1).png", mime: "image/png", fileSize: 1234 };
  const sender = { url: "https://www.midjourney.com/jobs/" + job + "?index=0", tab: { id: 1, windowId: 2 } };
  const clicks = [], closed = [];
  let helper;
  c.chrome.tabs = {
    async create(opts) { helper = { ...opts, id: 7 }; return helper; },
    async get() { return helper; },
    async remove(id) { closed.push(id); },
    async sendMessage(id, msg) { clicks.push([id, msg.index]); return { ready: true }; }
  };
  c.chrome.downloads = {
    onChanged: { addListener() {}, removeListener() {} },
    search(query, cb) {
      if (cb) return cb([file]);
      if (query.filenameRegex) {
        assert.ok(query.startedAfter);
        assert.match(file.filename, new RegExp(query.filenameRegex));
        assert.doesNotMatch(file.filename.replace(/_[0-9]+/, "_1000"), new RegExp(query.filenameRegex));
      }
      return Promise.resolve([file]);
    }
  };
  return { c, file, clicks, closed, sender, run: (index = 0) => c.downloadOriginal({ job, index }, sender) };
}

test("native download coalesces simultaneous clicks and verifies the duplicate filename", async () => {
  const r = nativeRunner();
  const result = await Promise.all([r.run(), r.run()]);
  assert.ok(result.every(item => item.ok));
  assert.deepEqual(r.clicks, [[1, 0]]);
  assert.deepEqual(r.closed, []);
});

test("other image uses an inactive viewer and cleans it up on failure", async () => {
  const r = nativeRunner();
  r.file.filename = job + "_2.png";
  r.file.mime = "image/jpeg";
  await assert.rejects(r.run(2), /文件类型/);
  assert.deepEqual(r.clicks, [[7, 2]]);
  assert.deepEqual(r.closed, [7]);
});

test("native request rejects invalid origins, indices and interrupted downloads", async () => {
  const r = nativeRunner();
  await assert.rejects(r.run(-1), /图序/);
  r.file.state = "interrupted";
  assert.equal((await r.run()).ok, false);
  r.sender.url = "https://www.midjourney.com.example.org/";
  await assert.rejects(r.run(), /来源/);
  assert.equal(r.clicks.length, 1);
});

test("clean up the viewer after the site strips its hash, but retain user tabs", async () => {
  for (const scenario of ["stripped", "active", "navigated", "pending"]) {
    const r = nativeRunner();
    r.file.filename = job + "_1.png";
    const get = r.c.chrome.tabs.get;
    r.c.chrome.tabs.get = async () => {
      const tab = await get();
      tab.url = tab.url.split("#")[0];
      if (scenario === "active") tab.active = true;
      if (scenario === "navigated") tab.url += "&other=1";
      if (scenario === "pending") tab.pendingUrl = "https://example.org/";
      return tab;
    };
    assert.equal((await r.run(1)).ok, true);
    assert.deepEqual(r.closed, scenario === "stripped" ? [7] : []);
  }
});
