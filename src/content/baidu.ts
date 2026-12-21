// 百度搭子页面监听脚本。跑在 dumate.baidu.com 页面里，负责四件事：
// 认登录状态和当前模型、认生成中还是完成、把插件整页的问题填进输入框发出去、把回答实时报回去。
// 回答优先监听百度搭子接口的流式响应，抓不到才退回页面文本提取。
import type { ContentReport, EmployeeState, EmployeeStatus } from "../types";

// ===== 页面世界接口监听 =====
// 同一个 content.js 在 manifest 里声明两次：一次 MAIN world 只装 hook，
// 一次 isolated world 跑正常逻辑。MAIN world 没有 chrome.runtime，靠这个区分。
const API_MSG = "ai-employee-dumate-api";

function installPageHook(): void {
  const w = window as unknown as { __aiEmployeeHooked?: boolean };
  if (w.__aiEmployeeHooked) return;
  w.__aiEmployeeHooked = true;

  const post = (kind: string, payload: Record<string, unknown>) =>
    window.postMessage({ type: API_MSG, kind, ...payload }, window.location.origin);

  /** 是不是百度搭子聊天类请求：同域 POST，路径带 chat/completion/message/task/conversation/agent 之一。 */
  function isChatUrl(url: string): boolean {
    try {
      const u = new URL(url, window.location.href);
      return /prompt_async|clawguard.*(event|message|stream)|\/event\b/i.test(u.pathname);
    } catch {
      return false;
    }
  }

/** 深层收集所有文本候选：跳过 block_type 10000 回显块和 user 角色子树。 */
  function collectTexts(node: unknown, depth: number, out: string[]): void {
    if (depth > 8 || node == null) return;
    if (typeof node === "string") {
      const t = node.trim();
      if (t.startsWith("{") || t.startsWith("[")) {
        try { collectTexts(JSON.parse(t), depth + 1, out); } catch { /* 不是 JSON */ }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const n of node) collectTexts(n, depth + 1, out);
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj.block_type === 10000 || obj.block_type === 10091) return;
    const role = String(obj.role ?? obj.sender_role ?? obj.user_type ?? "");
    if (/^(user|human)$/i.test(role)) return;
    const directKeys = ["delta_text", "delta_content", "text", "content", "delta", "answer", "reply", "output_text", "chunk", "patch_value", "brief", "display_text", "plain_text", "markdown", "message_content", "text_block", "content_block"];
    for (const key of directKeys) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) {
        const t = v.trim();
        if (t.startsWith("{") || t.startsWith("[")) {
          try { collectTexts(JSON.parse(t), depth + 1, out); continue; } catch { /* 当普通文本 */ }
        }
        out.push(v);
      } else if (v && typeof v === "object") {
        collectTexts(v, depth + 1, out);
      }
    }
    for (const [key, v] of Object.entries(obj)) {
      if (directKeys.includes(key)) continue;
      if (/^(ext|context_window_usage|system_prompt|usage|token|id|url|icon|avatar)/i.test(key)) continue;
      if (v && typeof v === "object") collectTexts(v, depth + 1, out);
      else if (typeof v === "string" && (v.trim().startsWith("{") || v.trim().startsWith("["))) collectTexts(v, depth + 1, out);
    }
  }

  function extractText(node: unknown): string {
    const out: string[] = [];
    collectTexts(node, 0, out);
    // 去重：被更长候选包含的短候选丢掉，顺序保留
    const uniq = [...new Set(out)];
    const kept = uniq.filter((t) => !uniq.some((o) => o !== t && o.includes(t)));
    return kept.join("");
  }

  /** 分片结构摘要：文本字段路径、block_type、长度、开头，供真机调试。 */
  function summarize(node: unknown, path: string, depth: number, lines: string[]): void {
    if (depth > 8 || node == null || lines.length > 40) return;
    if (typeof node === "string") {
      const t = node.trim();
      if (t.startsWith("{") || t.startsWith("[")) {
        try { summarize(JSON.parse(t), `${path}(json)`, depth + 1, lines); } catch { /* ignore */ }
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((n, i) => summarize(n, `${path}[${i}]`, depth + 1, lines));
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const bt = obj.block_type != null ? ` bt=${String(obj.block_type)}` : "";
    const role = obj.role != null ? ` role=${String(obj.role)}` : "";
    for (const [key, v] of Object.entries(obj)) {
      if (/^(ext|extra|id|.*_id|.*_time|.*_count|ip|url|icon)$/i.test(key)) continue;
      if (typeof v === "string" && v.trim() && true) {
        lines.push(`${path}.${key}${bt}${role} len=${v.length} "${v.slice(0, 40).replace(/\n/g, " ")}"`);
        summarize(v, `${path}.${key}`, depth + 1, lines);
      } else if (v && typeof v === "object") {
        summarize(v, `${path}.${key}`, depth + 1, lines);
      } else if (typeof v === "string") {
        summarize(v, `${path}.${key}`, depth + 1, lines);
      }
    }
  }

  let accumulated = "";
  window.addEventListener("message", (ev) => {
    const d = ev.data as { type?: string; kind?: string } | null;
    if (d && d.type === API_MSG && d.kind === "reset") accumulated = "";
  });
  function handleChunk(raw: string): void {
    // 百度搭子事件流：只认 message.part.updated 的 text part，reasoning/status 不要
    if (raw.includes("message.part.") || raw.includes("session.")) {
      for (const line of raw.split("\n")) {
        const t = line.trim().replace(/^data:\s*/, "");
        if (!t.startsWith("{")) continue;
        try {
          const ev = JSON.parse(t) as { type?: string; properties?: { part?: { type?: string; text?: string } } };
          const part = ev.properties?.part;
          if (ev.type === "message.part.updated" && part?.type === "text" && part.text) {
            accumulated = part.text;
            post("chunk", { text: accumulated });
          }
        } catch { /* ignore */ }
      }
      return;
    }
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const data = t.startsWith("data:") ? t.slice(5).trim() : t;
      if (!data || data === "[DONE]") continue;
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch { continue; }
      const lines: string[] = [];
      summarize(parsed, "$", 0, lines);
      if (lines.length) post("debug", { debug: lines.join(" | ").slice(0, 1800) });
      const piece = extractText(parsed);
      post("debug", { debug: `PIECE len=${piece.length} "${piece.slice(0, 80).replace(/\n/g, " ")}"` });
      if (!piece) {
        console.debug("[AI员工] 百度搭子接口分片没提取到文本，结构:", JSON.stringify(parsed).slice(0, 500));
        continue;
      }
      // 分片可能是增量也可能是累计全文：累计就替换，增量就拼接
      if (piece.startsWith(accumulated) && accumulated) accumulated = piece;
      else if (!accumulated.endsWith(piece)) accumulated += piece;
      post("chunk", { text: accumulated });
    }
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const [input, init] = args;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const response = await origFetch(...args);
    try { const u = new URL(url, window.location.href); if (!/\.(js|css|png|jpg|svg|ico|woff2?)$/.test(u.pathname)) post("debug", { debug: `${method} ${u.hostname}${u.pathname} ct=${response.headers.get("content-type") ?? ""}` }); } catch { /* ignore */ }
    if ((method === "POST" || method === "GET") && isChatUrl(url)) {
      const ct = response.headers.get("content-type") ?? "";
      if (/event-stream|json|text/.test(ct) && response.body) {
        accumulated = "";
        post("start", { url });
        const reader = response.clone().body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        void (async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const parts = buffer.split("\n\n");
              buffer = parts.pop() ?? "";
              for (const part of parts) handleChunk(part);
            }
            if (buffer.trim()) handleChunk(buffer);
          } catch (e) {
            console.debug("[AI员工] 百度搭子接口流读取中断", e);
          }
          post("end", { text: accumulated });
        })();
      }
    }
    return response;
  };

  const OrigXHR = window.XMLHttpRequest;
  class HookedXHR extends OrigXHR {
    private _url = "";
    private _method = "GET";
    private _seen = 0;
    open(method: string, url: string | URL, ...rest: unknown[]): void {
      this._method = method.toUpperCase();
      this._url = String(url);
      // @ts-expect-error 透传原始参数
      super.open(method, url, ...rest);
    }
    send(body?: Document | XMLHttpRequestBodyInit | null): void {
      if (this._method === "POST" && isChatUrl(this._url)) {
        accumulated = "";
        this._seen = 0;
        post("start", { url: this._url });
        this.addEventListener("progress", () => {
          const text = this.responseText ?? "";
          if (text.length > this._seen) {
            handleChunk(text.slice(this._seen));
            this._seen = text.length;
          }
        });
        this.addEventListener("loadend", () => {
          const text = this.responseText ?? "";
          if (text.length > this._seen) handleChunk(text.slice(this._seen));
          post("end", { text: accumulated });
        });
      }
      super.send(body);
    }
  }
  window.XMLHttpRequest = HookedXHR;

  const OrigES = window.EventSource;
  if (OrigES) {
    class HookedES extends OrigES {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        post("debug", { debug: `ES ${String(url).slice(0, 160)}` });
        this.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") { post("debug", { debug: `ESMSG len=${ev.data.length} ${ev.data.slice(0, 300)}` }); handleChunk(ev.data); }
        });
      }
    }
    window.EventSource = HookedES;
  }
  const OrigWS = window.WebSocket;
  class HookedWS extends OrigWS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      post("debug", { debug: `WS ${String(url).slice(0, 160)}` });
      this.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        const t = ev.data.trim();
        if (!t.startsWith("{") && !t.startsWith("[")) return;
        post("debug", { debug: `WSMSG len=${t.length} ${t.slice(0, 300)}` });
        handleChunk(t);
      });
    }
  }
  window.WebSocket = HookedWS;
}

function main(): void {

const EMPLOYEE_ID = "dumate" as const;

let currentRequestId: string | null = null;
/** 当前页面正在聊的会话 id。ask 带的会话 id 变了才点新任务，没变留在当前对话接着聊。 */
let currentSessionId = "";
let lastAnswerText = "";
let stableTimer: number | undefined;
let lastStatus: EmployeeStatus | null = null;
// 接口监听到的回答。apiText 非空就以它为准，DOM 提取只兜底。
let apiText = "";
let apiDone = false;
let apiSeen = false;
let apiDebug = "";

function report(message: ContentReport): void {
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

function visible(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const rect = (el as HTMLElement).getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function allButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll("button")).filter(visible) as HTMLButtonElement[];
}

function buttonText(el: Element): string {
  return `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`.trim();
}

/** 输入框：只认页面底部的小编辑区。doc_editor 包着整个对话文档，绝不能当输入框。 */
function findInput(): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>("textarea, [contenteditable], [role='textbox']"),
  ).filter((el) => {
    if (!visible(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.height > 420) return false;
    if (rect.bottom < window.innerHeight * 0.35) return false;
    const text = (el as HTMLTextAreaElement).value ?? el.innerText ?? "";
    if (text.trim().length > 400) return false;
    return true;
  });
  if (candidates.length === 0) return null;
  const scored = candidates.map((el) => {
    const hint = `${el.getAttribute("placeholder") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("data-placeholder") ?? ""} ${el.closest("[aria-label='doc_editor']") ? "doc_editor" : ""}`;
    let score = 0;
    if (/输入消息|发消息|创建任务|发送|提问|输入|消息|告诉搭子/.test(hint)) score += 5;
    if (el.tagName === "TEXTAREA") score += 1;
    const rect = el.getBoundingClientRect();
    score += rect.bottom / window.innerHeight;
    return { el, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0].el;
}

function inputText(input: HTMLElement): string {
  return ((input as HTMLTextAreaElement).value ?? input.innerText ?? "").trim();
}

/** 新会话先点新任务，不往旧对话里塞。同一会话后续消息不走这里。 */
async function startNewWorkTask(): Promise<void> {
  const btn = allButtons().find((b) => /^\+?\s*新任务$/.test((b.textContent ?? "").trim()) && !b.disabled)
    ?? allButtons().find((b) => /新对话/.test(buttonText(b)) && !b.disabled);
  if (!btn) return;
  btn.click();
  await new Promise((r) => setTimeout(r, 1500));
}

/** 发送按钮：aria 或文案带发送的按钮，其次输入框附近最后一个图标按钮。 */
function findSendButton(input: HTMLElement): HTMLButtonElement | null {
  const buttons = allButtons();
  const named = buttons.find((b) => /发送|send/i.test(buttonText(b)));
  if (named) return named;
  const inputRect = input.getBoundingClientRect();
  const near = buttons
    .filter((b) => {
      const r = b.getBoundingClientRect();
      return Math.abs(r.bottom - inputRect.bottom) < 90 && r.left >= inputRect.left - 40;
    })
    .sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
  return near[0] ?? null;
}

/** 生成中标志：停止按钮在，或者页面有正在思考类文案。 */
function isGenerating(): boolean {
  if (allButtons().some((b) => /停止生成|停止回答|停止任务|^停止$|stop/i.test(buttonText(b)))) return true;
  const text = document.body.innerText;
  return /正在思考|思考中|正在生成|生成中|执行中|正在执行|规划中/.test(text.slice(-3000));
}

/** 未登录标志：右上角登录按钮在就是未登录。未登录也有输入框，不能靠输入框判断。 */
function isUnlogged(): boolean {
  return allButtons().some((b) => /^登录$/.test((b.textContent ?? "").trim()));
}

/** 额度用完或报错文案，原文带回去，不自己编。 */
function findProblem(): { status: EmployeeStatus; detail: string } | null {
  const text = document.body.innerText;
  const quota = text.match(/[^\n]*(额度已用完|额度不足|次数已用完|积分不足|免费额度已用完|可用积分不足|积分已用完|积分耗尽)[^\n]*/);
  if (quota) return { status: "quota", detail: quota[0].trim() };
  const error = text.match(/[^\n]*(发送失败|网络异常|出了点问题|服务繁忙|请稍后重试)[^\n]*/);
  if (error && currentRequestId) return { status: "error", detail: error[0].trim() };
  return null;
}

/** 当前模型：页面文案里找已知模型名，找不到就不报，不许猜。 */
function findModel(): string | undefined {
  const text = document.body.innerText;
  const known = ["ERNIE 5.0", "ERNIE 4.5", "文心一言", "DeepSeek V3", "DeepSeek R1"];
  const model = known.find((name) => text.includes(name));
  if (!model) return undefined;
  return model;
}

/** 额度原文：找带额度或积分和数字的一行。 */
function findQuota(): string | undefined {
  const lines = document.body.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /可用积分/.test(l) && /\d/.test(l) && l.length < 60) ?? lines.find((l) => /(额度|积分|剩余)/.test(l) && /\d/.test(l) && l.length < 60);
  return line;
}

/**
 * 最新一条回答。百度搭子消息区结构会变，这里按文本块兜底：
 * 取页面里靠下、长度够长、不是输入区和导航的文本块，拼最后一段。
 * 发出问题后记录基线，只报基线之后新增的文本。
 */
let baselineText = "";
let sentText = "";

function pageMainText(): string {
  const main = document.querySelector("main") ?? document.body;
  return (main as HTMLElement).innerText ?? "";
}

function latestAnswer(): string {
  // 回答在问题回显之后。找不到回显就用基线差，都没有报空，绝不拿旧对话充回答。
  const full = pageMainText();
  if (sentText) {
    const idx = full.lastIndexOf(sentText);
    if (idx >= 0) return cleanAnswer(full.slice(idx + sentText.length));
  }
  if (!baselineText) return "";
  const anchor = baselineText.slice(-300);
  const idx = anchor ? full.lastIndexOf(anchor) : -1;
  if (idx >= 0) return cleanAnswer(full.slice(idx + anchor.length));
  return "";
}

/** 把新增文本里的问题回显和界面文案剔掉，剩下的才是回答。 */
function cleanAnswer(raw: string): string {
  const uiLines = new Set([
    "输入消息…", "输入消息...", "发送", "登录", "新任务", "新对话", "搜索", "技能", "自动化",
    "定时任务", "设置工作区", "试一试", "复制", "重新生成", "停止", "免费版", "可用积分",
    "正在思考", "思考中", "执行中", "已完成", "AI 生成可能有误 请核实", "进程", "文件", "调用", "内容由 AI 生成",
  ]);
  let text = raw.trim();
  const cutAt = text.indexOf("需要搭子帮你做什么");
  if (cutAt > 0) text = text.slice(0, cutAt).trim();
  const cut = text.indexOf("输入消息");
  if (cut > 0) text = text.slice(0, cut).trim();
  if (sentText && text.includes(sentText)) text = text.split(sentText).join("").trim();
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !uiLines.has(l) && !/^消耗\s*[\d.]+$/.test(l) && !/^\d{1,2}:\d{2}$/.test(l));
  return lines.join("\n").trim();
}

function pushState(force = false): void {
  const problem = findProblem();
  const status: EmployeeStatus = isUnlogged()
    ? "unlogged"
    : problem
      ? problem.status
      : isGenerating()
        ? "busy"
        : "idle";
  if (!force && status === lastStatus && !currentRequestId) return;
  lastStatus = status;
  const state: EmployeeState = {
    status,
    model: findModel(),
    quotaText: findQuota(),
    detail: problem?.detail,
    updatedAt: Date.now(),
  };
  report({ type: "employee-state", employeeId: EMPLOYEE_ID, state });
}

/** 回答变化时上报。生成停了且文本稳定两秒，算完成。 */
function watchAnswer(): void {
  if (!currentRequestId) return;
  const cleanApi = apiText && sentText ? apiText.split(sentText).join("").trim() : apiText;
  const text = cleanApi || latestAnswer();
  if (text && text !== lastAnswerText) {
    lastAnswerText = text;
    report({
      type: "answer-update",
      employeeId: EMPLOYEE_ID,
      requestId: currentRequestId,
      text,
      state: "generating",
    });
  }
  window.clearTimeout(stableTimer);
  stableTimer = window.setTimeout(() => {
    if (!currentRequestId) return;
    if (!apiDone && isGenerating()) {
      watchAnswer();
      return;
    }
    const problem = findProblem();
    const cleanApi2 = apiText && sentText ? apiText.split(sentText).join("").trim() : apiText;
    const finalText = cleanApi2 || latestAnswer() || lastAnswerText;
    report({
      type: "answer-update",
      employeeId: EMPLOYEE_ID,
      requestId: currentRequestId,
      text: problem && !finalText ? problem.detail : finalText,
      state: problem && !finalText ? "error" : "done",
      detail: problem?.detail ?? (cleanApi2 ? "来源：百度搭子接口" : "来源：页面文本兜底"),
    });
    currentRequestId = null;
    lastAnswerText = "";
    baselineText = "";
    pushState(true);
  }, 2000);
}

/** 把文本填进输入框。React 页面要走原生 setter 再派发 input 事件，不然框架不认。 */
function fillInput(input: HTMLElement, text: string): void {
  input.focus();
  if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
    const proto = input.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  } else {
    document.execCommand("selectAll", false);
    document.execCommand("insertText", false, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
  }
}

async function ask(
  text: string,
  requestId: string,
  sessionId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (isUnlogged()) {
    pushState(true);
    return { ok: false, error: "百度搭子还没登录，点左面虚线加号去登录" };
  }
  if (!sessionId || sessionId !== currentSessionId) {
    await startNewWorkTask();
    currentSessionId = sessionId;
  }
  const input = findInput();
  if (!input) {
    const dbg = Array.from(document.querySelectorAll("textarea, [contenteditable], [role='textbox'], input")).slice(0, 8).map((el) => {
      const r = (el as HTMLElement).getBoundingClientRect();
      return `${el.tagName}[ce=${el.getAttribute("contenteditable")} role=${el.getAttribute("role")} ${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.top)}]`;
    }).join(" ");
    return { ok: false, error: `百度搭子页面找不到输入框。候选: ${dbg || "无"} 窗口${window.innerWidth}x${window.innerHeight}` };
  }
  baselineText = pageMainText();
  sentText = text;
  lastAnswerText = "";
  apiText = "";
  apiDone = false;
  apiSeen = false;
  apiDebug = "";
  currentRequestId = requestId;
  window.postMessage({ type: API_MSG, kind: "reset" }, window.location.origin);
  fillInput(input, text);
  await new Promise((r) => setTimeout(r, 500));
  if (!inputText(input).includes(text.slice(0, 20))) {
    return { ok: false, error: "问题没填进百度搭子输入框，没发出去" };
  }
  const sendButton = findSendButton(input);
  if (sendButton && !sendButton.disabled) {
    sendButton.click();
  } else {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }),
    );
  }
  // 验真发出去：输入框清空，或生成中，或问题出现在对话区。都没有就是没发成，报错误不装回答。
  let sent = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const nowInput = findInput();
    const cleared = !nowInput || !inputText(nowInput).includes(text.slice(0, 20));
    if (cleared || isGenerating()) { sent = true; break; }
  }
  if (!sent) {
    currentRequestId = null;
    return { ok: false, error: "百度搭子那边没收到问题，没发出去" };
  }
  pushState(true);
  watchAnswer();
  return { ok: true };
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const data = event.data as { type?: string; kind?: string; text?: string; debug?: string } | null;
  if (!data || data.type !== API_MSG || !currentRequestId) return;
  if (data.kind === "debug" && typeof data.debug === "string") {
    if (!apiDebug.includes(data.debug)) apiDebug = (apiDebug + " ;; " + data.debug).slice(-6000);
  } else if (data.kind === "start") {
    apiSeen = true;
    apiText = "";
    apiDone = false;
  } else if (data.kind === "chunk" && typeof data.text === "string" && data.text) {
    apiSeen = true;
    apiText = data.text;
    watchAnswer();
  } else if (data.kind === "end") {
    if (typeof data.text === "string" && data.text) apiText = data.text;
    apiDone = true;
    if (apiText) watchAnswer();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "probe") {
    pushState(true);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "ask") {
    ask(String(message.text ?? ""), String(message.requestId ?? ""), String(message.sessionId ?? "")).then(sendResponse);
    return true;
  }
  return false;
});

// 页面变化就刷新状态，节流一秒一次。
let throttle = 0;
new MutationObserver(() => {
  const now = Date.now();
  if (now - throttle < 1000) return;
  throttle = now;
  pushState();
  if (currentRequestId) watchAnswer();
}).observe(document.body, { childList: true, subtree: true, characterData: true });

pushState(true);

}

// MAIN world 没有 chrome.runtime，只装接口 hook；isolated world 跑正常逻辑。
if (typeof chrome === "undefined" || !chrome.runtime?.id) {
  installPageHook();
} else {
  main();
}
