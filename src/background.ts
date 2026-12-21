// 插件后台。点图标打开整页，按员工分发 probe/ask 到对应站点标签页的监听脚本。
import type { AppToBackground, ContentReport } from "./types";

/** 已接通员工的站点登记。新增员工在这里加一行，content script 对应一份。 */
const ADAPTERS: Record<string, { name: string; url: string; patterns: string[] }> = {
  doubao: { name: "豆包", url: "https://www.doubao.com/chat/", patterns: ["https://www.doubao.com/*", "https://doubao.com/*"] },
  dumate: { name: "百度搭子", url: "https://dumate.baidu.com/app", patterns: ["https://dumate.baidu.com/*"] },
};
const APP_PAGE = "index.html";

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL(APP_PAGE);
  const tabs = await chrome.tabs.query({ url });
  if (tabs[0]?.id) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

/** 等标签页加载完，监听脚本才在。 */
function waitLoaded(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId, (tab) => {
      if (tab.status === "complete") {
        resolve();
        return;
      }
      const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
        if (id === tabId && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(resolve, 15000);
    });
  });
}

/** 该员工所有标签页，最近用过的排前面。插件重载后旧页脚本失效，不能只认第一个。 */
async function employeeTabs(employeeId: string): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({ url: ADAPTERS[employeeId].patterns });
  return tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
}

async function tryTab(tabId: number, message: unknown): Promise<{ ok: boolean; error?: string } | null> {
  await waitLoaded(tabId);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const reply = (await chrome.tabs.sendMessage(tabId, message)) as
        | { ok?: boolean; error?: string }
        | undefined;
      if (reply) return { ok: reply.ok !== false, error: reply.error };
      return { ok: true };
    } catch {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return null;
}

async function sendToEmployee(employeeId: string, message: unknown): Promise<{ ok: boolean; error?: string }> {
  const tabs = await employeeTabs(employeeId);
  for (const tab of tabs) {
    if (!tab.id) continue;
    const reply = await tryTab(tab.id, message);
    if (reply) return reply;
  }
  // 现有标签页脚本都失效了，刷新最近一个让新脚本注入，再试。
  const first = tabs.find((t) => t.id);
  if (first?.id) {
    await chrome.tabs.reload(first.id);
    await new Promise((r) => setTimeout(r, 1500));
    const reply = await tryTab(first.id, message);
    if (reply) return reply;
  }
  const tab = await chrome.tabs.create({ url: ADAPTERS[employeeId].url, active: false });
  if (!tab.id) return { ok: false, error: `${ADAPTERS[employeeId].name}标签页开不出来` };
  await new Promise((r) => setTimeout(r, 1500));
  const reply = await tryTab(tab.id, message);
  if (reply) return reply;
  return { ok: false, error: `${ADAPTERS[employeeId].name}页面没接上，打开它的标签页看一眼是不是卡在登录` };
}

/**
 * 会话 id 对应一个员工标签页：一个群聊会话在员工那边是一个对话，
 * 同一会话后续消息进同一个标签页接着聊，新会话才开新标签页新开对话。
 * 桥任务没带会话 id，每次都是新对话。
 */
const sessionTabs = new Map<string, number>(); // key: employeeId:sessionId
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [key, id] of sessionTabs) {
    if (id === tabId) sessionTabs.delete(key);
  }
});

async function askEmployee(
  employeeId: string,
  text: string,
  requestId: string,
  sessionId?: string,
): Promise<{ ok: boolean; error?: string }> {
  const message = { type: "ask", text, requestId, sessionId: sessionId ?? "" };
  if (sessionId) {
    const existingTabId = sessionTabs.get(`${employeeId}:${sessionId}`);
    if (existingTabId) {
      const reply = await tryTab(existingTabId, message);
      if (reply) return reply;
      sessionTabs.delete(`${employeeId}:${sessionId}`);
    }
  }
  // 复用已有员工标签页，新会话由页面里开新对话，不新开标签页抢焦点。
  const tabs = await employeeTabs(employeeId);
  for (const tab of tabs) {
    if (!tab.id) continue;
    let reply = await tryTab(tab.id, message);
    // 页面里点不出新对话时，把这个已有标签页导航到空白新对话页再发，不新开标签页。
    if (reply && !reply.ok && reply.error?.includes("没能打开")) {
      await chrome.tabs.update(tab.id, { url: ADAPTERS[employeeId].url, active: false });
      await new Promise((r) => setTimeout(r, 3000));
      reply = await tryTab(tab.id, message);
    }
    if (reply) {
      if (sessionId) sessionTabs.set(`${employeeId}:${sessionId}`, tab.id);
      return reply;
    }
  }
  const first = tabs.find((t) => t.id);
  if (first?.id) {
    await chrome.tabs.reload(first.id);
    await new Promise((r) => setTimeout(r, 1500));
    const reply = await tryTab(first.id, message);
    if (reply) {
      if (sessionId) sessionTabs.set(`${employeeId}:${sessionId}`, first.id);
      return reply;
    }
  }
  const tab = await chrome.tabs.create({ url: ADAPTERS[employeeId].url, active: false });
  if (!tab.id) return { ok: false, error: `${ADAPTERS[employeeId].name}标签页开不出来` };
  if (sessionId) sessionTabs.set(`${employeeId}:${sessionId}`, tab.id);
  await new Promise((r) => setTimeout(r, 2000));
  const reply = await tryTab(tab.id, message);
  return reply ?? { ok: false, error: `${ADAPTERS[employeeId].name}页面没接上，打开它的标签页看一眼是不是卡在登录` };
}

chrome.runtime.onMessage.addListener((message: AppToBackground | ContentReport, _sender, sendResponse) => {
  if (message.type === "open-site") {
    chrome.tabs.create({ url: message.url, active: false }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === "probe" && ADAPTERS[message.employeeId]) {
    sendToEmployee(message.employeeId, { type: "probe" }).then((reply) => {
      if (!reply.ok) {
        chrome.runtime.sendMessage({
          type: "employee-state",
          employeeId: message.employeeId,
          state: { status: "unknown", detail: reply.error, updatedAt: Date.now() },
        }).catch(() => undefined);
      }
      sendResponse(reply);
    });
    return true;
  }
  if (message.type === "send" && ADAPTERS[message.employeeId]) {
    askEmployee(message.employeeId, message.text, message.requestId, message.sessionId).then(sendResponse);
    return true;
  }
  // 桥任务的回答回写本地桥服务，Muse 那边轮询拿。
  if (message.type === "answer-update" && bridgeJobs.has(message.requestId)) {
    void bridgeResult(message.requestId, {
      status: message.state,
      text: message.text,
      detail: message.detail,
    });
    if (message.state !== "generating") bridgeJobs.delete(message.requestId);
  }
  if (message.type === "employee-state") {
    void bridgeFetch("/employee-state", {
      method: "POST",
      body: JSON.stringify({ employee: message.employeeId, state: message.state }),
    }).catch(() => undefined);
  }
  // content script 的上报直接广播给插件整页，这里只做完成通知。
  if (message.type === "answer-update" && message.state === "done") {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icon.png",
      title: `${ADAPTERS[message.employeeId]?.name ?? "员工"}回答完了`,
      message: message.text.slice(0, 80),
    });
  }
  return false;
});

// 本地桥轮询。Muse 在 PC 上 curl 桥服务派活，这里每 2 秒取一次待办，
// 走和整页一样的 askEmployee，回答由上面的 answer-update 回写。
// 桥没开时 fetch 失败静默跳过，不影响整页使用。
// 桥地址候选：本机 Chrome 用 127.0.0.1，Docker 浏览器容器里用 host.docker.internal
// 或同网络容器名 ai-employee-bridge。逐个试，通的记住。
const BRIDGE_URLS = [
  "http://127.0.0.1:18766",
  "http://host.docker.internal:18766",
  "http://ai-employee-bridge:18766",
];
let bridgeUrl = BRIDGE_URLS[0];
/** 正在跑的桥任务 jobId 集合，answer-update 靠它认领。 */
const bridgeJobs = new Set<string>();

async function bridgeToken(): Promise<string> {
  const managed = (await chrome.storage.managed.get("bridgeToken").catch(() => ({}))) as Record<string, unknown>;
  if (typeof managed.bridgeToken === "string" && managed.bridgeToken.trim()) return managed.bridgeToken.trim();
  const stored = await chrome.storage.local.get("bridgeToken");
  return typeof stored.bridgeToken === "string" ? stored.bridgeToken.trim() : "";
}

async function bridgeFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = {
    "content-type": "application/json",
    "x-bridge-token": await bridgeToken(),
    ...(init.headers ?? {}),
  };
  let lastError: unknown;
  for (const base of [bridgeUrl, ...BRIDGE_URLS.filter((u) => u !== bridgeUrl)]) {
    try {
      const res = await fetch(`${base}${path}`, { ...init, headers });
      bridgeUrl = base;
      return res;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function bridgeResult(
  jobId: string,
  body: { status: string; text?: string; detail?: string },
): Promise<void> {
  await bridgeFetch(`/jobs/${jobId}/result`, {
    method: "POST",
    body: JSON.stringify(body),
  }).catch(() => undefined);
}

let polling = false;
async function pollBridge(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const res = await bridgeFetch("/pending");
    if (!res.ok) return;
    const data = (await res.json()) as {
      jobs?: Array<{ jobId: string; employee: string; text: string }>;
    };
    for (const job of data.jobs ?? []) {
      const employeeId = job.employee === "baidu" ? "dumate" : job.employee;
      if (!ADAPTERS[employeeId]) {
        await bridgeResult(job.jobId, { status: "error", detail: `${job.employee} 还没接通` });
        continue;
      }
      bridgeJobs.add(job.jobId);
      const reply = await askEmployee(employeeId, job.text, job.jobId);
      if (!reply.ok) {
        bridgeJobs.delete(job.jobId);
        await bridgeResult(job.jobId, { status: "error", detail: reply.error });
      } else {
        await bridgeResult(job.jobId, { status: "generating" });
      }
    }
  } catch {
    // 桥没开或没装，静默。下一轮再试。
  } finally {
    polling = false;
  }
}

setInterval(() => void pollBridge(), 2000);
void pollBridge();
