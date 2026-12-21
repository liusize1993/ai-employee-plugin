// 豆包页面监听脚本。跑在 doubao.com 页面里，负责四件事：
// 认登录状态和当前模型、认生成中还是完成、把插件整页的问题填进输入框发出去、把回答实时报回去。
// 回答优先监听豆包接口的流式响应，抓不到才退回页面文本提取。
import type { ContentReport, EmployeeState, EmployeeStatus } from "../types";

// ===== 页面世界接口监听 =====
// 同一个 content.js 在 manifest 里声明两次：一次 MAIN world 只装 hook，
// 一次 isolated world 跑正常逻辑。MAIN world 没有 chrome.runtime，靠这个区分。
const API_MSG = "ai-employee-doubao-api";

function installPageHook(): void {
  const w = window as unknown as { __aiEmployeeHooked?: boolean };
  if (w.__aiEmployeeHooked) return;
  w.__aiEmployeeHooked = true;

  const post = (kind: string, payload: Record<string, unknown>) =>
    window.postMessage({ type: API_MSG, kind, ...payload }, window.location.origin);

  /** 是不是豆包聊天类请求：同域 POST。get_conv_info 这类会话信息接口不是回答流，排除。 */
  function isChatUrl(url: string): boolean {
    try {
      const u = new URL(url, window.location.href);
      if (!/(^|\.)doubao\.com$/.test(u.hostname)) return false;
      // 只认回答流。会话信息类请求也含 conversation 字样，认宽了会把已抓到的回答清掉。
      return /\/chat\/completion\b/.test(u.pathname);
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
    const directKeys = ["delta_text", "delta_content", "text", "content", "delta", "answer", "reply", "output_text", "chunk", "patch_value", "plain_text", "markdown", "message_content", "text_block", "content_block"];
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
      if (/^(ext|context_window_usage|system_prompt|usage|token|id|url|icon|avatar|thinking|reasoning|summary|brief|tts|.*title|icon_url|icon_url_dark|sec_sender|fetch_token)/i.test(key)) continue;
      if (v && typeof v === "object") collectTexts(v, depth + 1, out);
      else if (typeof v === "string" && (v.trim().startsWith("{") || v.trim().startsWith("["))) collectTexts(v, depth + 1, out);
    }
  }

  /** 只取回答正文块 text_block.text。真机确认回答字段就是它，宽提取会混思考和标题。 */
  function collectTextBlocks(node: unknown, depth: number, out: string[]): void {
    if (depth > 10 || node == null || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const n of node) collectTextBlocks(n, depth + 1, out); return; }
    const obj = node as Record<string, unknown>;
    if (obj.block_type === 10000 || obj.block_type === 10091) return;
    const role = String(obj.role ?? obj.sender_role ?? "");
    if (/^(user|human)$/i.test(role)) return;
    const tb = obj.text_block as Record<string, unknown> | undefined;
    if (tb && typeof tb.text === "string" && tb.text.trim()) out.push(tb.text);
    for (const [key, v] of Object.entries(obj)) {
      if (/^(ext|thinking|reasoning|tts|.*title)/i.test(key)) continue;
      if (v && typeof v === "object") collectTextBlocks(v, depth + 1, out);
      else if (typeof v === "string" && (v.trim().startsWith("{") || v.trim().startsWith("["))) {
        try { collectTextBlocks(JSON.parse(v), depth + 1, out); } catch { /* 不是 JSON */ }
      }
    }
  }

  function extractBlocks(node: unknown): string[] {
    const blocks: string[] = [];
    collectTextBlocks(node, 0, blocks);
    if (blocks.length) return blocks;
    const out: string[] = [];
    collectTexts(node, 0, out);
    const uniq = [...new Set(out)];
    return uniq.filter((t) => !uniq.some((o) => o !== t && o.includes(t)));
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
    const bt = `${obj.block_type != null ? ` bt=${String(obj.block_type)}` : ""}${obj.event_type != null ? ` et=${String(obj.event_type)}` : ""}${obj.type != null && typeof obj.type !== "object" ? ` ty=${String(obj.type)}` : ""}`;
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

  // 回答按块维护：豆包每个分片带的是某个文本块的累计全文，
  // 新段落是新块。旧逻辑把整段 piece 往后拼，段落更新时会重复或丢段。
  let blockTexts: string[] = [];
  let accumulated = "";
  function mergeBlock(t: string): void {
    if (!t) return;
    for (let i = 0; i < blockTexts.length; i++) {
      const cur = blockTexts[i];
      if (t === cur || cur.startsWith(t)) return; // 旧快照，忽略
      if (t.startsWith(cur)) { blockTexts[i] = t; return; } // 同一块长大了
    }
    blockTexts.push(t); // 新段落
  }
  let streamClaimed = false;
  function resetAccumulated(): void { blockTexts = []; accumulated = ""; streamClaimed = false; }
  window.addEventListener("message", (ev) => {
    const d = ev.data as { type?: string; kind?: string } | null;
    if (d && d.type === API_MSG && d.kind === "reset") resetAccumulated();
  });
  function handleChunk(raw: string): void {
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
      // 真机确认：每片 $.text 是增量片段（patch_op tts_content 同文），直接拼。
      // 按块合并会把片段误判成旧快照丢掉，回答就差一段。
      const delta = (parsed as Record<string, unknown> | null)?.text;
      if (typeof delta === "string" && delta) {
        post("debug", { debug: `DELTA len=${delta.length} "${delta.slice(0, 30).replace(/\n/g, " ")}"` });
        accumulated += delta;
        post("chunk", { text: accumulated });
        continue;
      }
      const blocks = extractBlocks(parsed);
      if (!blocks.length) continue;
      // 文本块是累计快照、$.text 是增量，两种都往同一条 accumulated 上合并，
      // 不能用块列表 join 覆盖，否则增量拼上的部分会被清掉丢段。
      for (const b of blocks) {
        if (!accumulated) accumulated = b;
        else if (accumulated === b || accumulated.includes(b)) { /* 已有 */ }
        else if (b.startsWith(accumulated)) accumulated = b;
        else {
          let merged = false;
          for (let n = Math.min(accumulated.length, b.length); n > 0; n--) {
            if (accumulated.endsWith(b.slice(0, n))) { accumulated += b.slice(n); merged = true; break; }
          }
          if (!merged) accumulated += "\n" + b;
        }
      }
      post("chunk", { text: accumulated });
    }
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const [input, init] = args;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const response = await origFetch(...args);
    if (method === "POST") { try { const u = new URL(url, window.location.href); post("debug", { debug: `POST ${u.pathname} ct=${response.headers.get("content-type") ?? ""}` }); } catch { /* ignore */ } }
    if (method === "POST" && isChatUrl(url)) {
      const ct = response.headers.get("content-type") ?? "";
      if (/event-stream|json|text/.test(ct) && response.body && !streamClaimed) {
        streamClaimed = true;
        blockTexts = []; accumulated = "";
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
            console.debug("[AI员工] 豆包接口流读取中断", e);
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
      if (this._method === "POST" && isChatUrl(this._url) && !streamClaimed) {
        streamClaimed = true;
        blockTexts = []; accumulated = "";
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

  // 工作模式回答可能走 WebSocket，一并监听：记录地址，消息按 JSON 分片同法提取。
  const OrigWS = window.WebSocket;
  class HookedWS extends OrigWS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const u = String(url);
      post("debug", { debug: `WS ${u.slice(0, 160)}` });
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

const EMPLOYEE_ID = "doubao" as const;

let currentRequestId: string | null = null;
/** 当前页面正在聊的会话 id。ask 带的会话 id 变了才新开工作任务，没变留在当前对话接着聊。 */
let currentSessionId = "";
let lastAnswerText = "";
let stableTimer: number | undefined;
let lastStatus: EmployeeStatus | null = null;
// 接口监听到的回答。apiText 非空就以它为准，DOM 提取只兜底。
let apiText = "";
let apiDone = false;
let apiSeen = false;
let apiDebug = "";
let apiStreamActive = false;
let lastApiAt = 0;
let lastTextChangeAt = 0;
let sentAt = 0;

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
    if (rect.height > 260) return false;
    if (rect.bottom < window.innerHeight * 0.5) return false;
    const text = (el as HTMLTextAreaElement).value ?? el.innerText ?? "";
    if (text.trim().length > 400) return false;
    return true;
  });
  if (candidates.length === 0) return null;
  const scored = candidates.map((el) => {
    const hint = `${el.getAttribute("placeholder") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("data-placeholder") ?? ""} ${el.closest("[aria-label='doc_editor']") ? "doc_editor" : ""}`;
    let score = 0;
    if (/发消息|创建任务|发送|提问|输入|消息/.test(hint)) score += 5;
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

/**
 * 当前是不是在某个项目里。项目内新开任务会建到项目下，必须先退出。
 * 标志：主区顶部有项目名面包屑按钮（aria-expanded，靠右不在侧栏），
 * 或 URL 带 project。侧栏项目列表一直都在，不能拿它判断。
 */
function inProjectContext(): boolean {
  if (/project/i.test(window.location.pathname + window.location.search)) return true;
  const known = new Set(["对话", "工作", "项目", "技能", "插件", "主对话", "工作台", "资料库", "新工作任务", "新对话", "自动", "快速", "云电脑", "免费", "最高"]);
  return allButtons().some((b) => {
    const r = b.getBoundingClientRect();
    const t = (b.textContent ?? "").trim();
    return (
      r.top < 140 && r.left > 280 && t.length > 0 && t.length <= 20 &&
      !known.has(t) && b.getAttribute("aria-expanded") === "true"
    );
  });
}

/** 空白新对话标志：有新任务问候语、输入框空、主区没有旧回答，且不在任何项目里。 */
function isBlankNewChat(): boolean {
  if (inProjectContext()) return false;
  const text = pageMainText();
  const greeting = /豆包工作，让 AI 帮你干活|有什么我能帮你的吗|发消息或创建任务/.test(text);
  const input = findInput();
  const empty = !input || inputText(input).length === 0;
  return greeting && empty && text.length < 2500;
}

/** 退出项目上下文：点主对话入口。点完等页面切到非项目空白页。 */
async function leaveProject(): Promise<boolean> {
  const link = Array.from(document.querySelectorAll<HTMLElement>("a, button")).find(
    (el) => visible(el) && ((el.getAttribute("href") ?? "").endsWith("/chat/main") || (el.textContent ?? "").trim() === "主对话"),
  );
  if (!link) return false;
  link.click();
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!inProjectContext()) return true;
  }
  return !inProjectContext();
}

/**
 * 新会话先开新工作任务并确认进入空白新对话，确认不了返回 false，
 * 调用方报错，绝不把消息发进主对话。同一会话后续消息不走这里。
 */
async function startNewWorkTask(): Promise<boolean> {
  if (inProjectContext()) {
    const left = await leaveProject();
    if (!left) return false;
    if (isBlankNewChat()) return true;
  }
  if (isBlankNewChat()) return true;
  for (const label of [/^新工作任务/, /^新对话/]) {
    const btn = allButtons().find((b) => label.test(buttonText(b).trim()));
    if (!btn) continue;
    btn.click();
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (isBlankNewChat()) return true;
    }
  }
  // 按钮在无障碍树里是 disabled 时，试豆包自己的快捷键：Ctrl+J 新工作任务，Ctrl+Shift+K 新对话。
  for (const init of [
    { key: "j", code: "KeyJ", ctrlKey: true },
    { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true },
  ]) {
    document.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (isBlankNewChat()) return true;
    }
  }
  return isBlankNewChat();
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
  if (allButtons().some((b) => /^停止|停止生成|停止回答|停止工作|stop/i.test(buttonText(b).trim()))) return true;
  const text = document.body.innerText;
  return /正在思考|思考中|正在生成|生成中|正在工作中|正在执行|执行中/.test(text.slice(-4000));
}

/** 未登录标志：右上角登录按钮在就是未登录。未登录也有输入框，不能靠输入框判断。 */
function isUnlogged(): boolean {
  return allButtons().some((b) => /^登录$/.test((b.textContent ?? "").trim()));
}

/** 额度用完或报错文案，原文带回去，不自己编。 */
function findProblem(): { status: EmployeeStatus; detail: string } | null {
  const text = document.body.innerText;
  const quota = text.match(/[^\n]*(额度已用完|额度不足|次数已用完|积分不足|免费额度已用完)[^\n]*/);
  if (quota) return { status: "quota", detail: quota[0].trim() };
  const error = text.match(/[^\n]*(发送失败|网络异常|出了点问题|服务繁忙|请稍后重试)[^\n]*/);
  if (error && currentRequestId) return { status: "error", detail: error[0].trim() };
  return null;
}

/** 当前模型：页面文案里找已知模型名，找不到就不报，不许猜。 */
function findModel(): string | undefined {
  const text = document.body.innerText;
  const known = [
    "DeepSeek V4.1 Flash",
    "DeepSeek V4 Flash",
    "Seed 2.1 Mini",
    "MiMo-V2.5-Flash",
    "MiMo-V2.5-Pro",
    "Kimi K3.1 Pro",
  ];
  const model = known.find((name) => text.includes(name));
  if (!model) return undefined;
  return /工作模式|办公模式/.test(text.slice(0, 3000)) ? `${model} · 工作模式` : model;
}

/** 额度原文：找带额度或积分和数字的一行。 */
function findQuota(): string | undefined {
  const lines = document.body.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /(额度|积分|剩余)/.test(l) && /\d/.test(l) && l.length < 60);
  return line;
}

/**
 * 最新一条回答。豆包消息区结构会变，这里按文本块兜底：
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
  // 问题太短（比如就一个字）时 lastIndexOf 会切到日期数字上，改用基线差。
  if (sentText && sentText.trim().length >= 4) {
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
    "发消息...", "发消息或创建任务... / 使用技能 @ 添加资料", "对话", "工作", "项目", "技能",
    "复制", "重新生成", "停止生成", "发送", "登录", "下载应用", "下载电脑版", "新对话", "新工作任务",
    "自动", "快速", "云电脑", "AI 生成可能有误 请核实", "已完成思考", "正在思考", "思考中",
    "主对话", "工作台", "AI 创作", "定时任务", "插件 · 技能", "资料库", "最近", "豆包工作，让 AI 帮你干活",
    "股票", "插件", "正在工作中", "DeepSeek V4.1 Flash", "最高", "免费", "图片生成", "视频生成", "帮我写作", "音乐生成", "录音转写", "PPT 生成", "AI 表格",
    "图片生成", "视频生成", "帮我写作", "音乐生成", "录音转写", "PPT 生成", "AI 表格", "发消息或按住空格说话...",
  ]);
  let text = raw.trim();
  const cut = text.indexOf("发消息或按住空格说话");
  if (cut > 0) text = text.slice(0, cut).trim();
  if (sentText && sentText.trim().length >= 4 && text.includes(sentText)) text = text.split(sentText).join("").trim();
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !uiLines.has(l) && !/^消耗\s*[\d.]+$/.test(l) && !/^共用时/.test(l));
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


/**
 * 合并接口文本。工作模式可能分多轮请求，第二轮只带后半段，
 * 只保最长会丢掉另一半。累计全文就替换，续段就按重叠拼接。
 */
function mergeApiText(cur: string, next: string): string {
  if (!cur) return next;
  if (!next || cur === next || cur.startsWith(next) || cur.endsWith(next)) return cur;
  if (next.startsWith(cur)) return next;
  const maxOverlap = Math.min(cur.length, next.length);
  for (let n = maxOverlap; n > 0; n--) {
    if (cur.endsWith(next.slice(0, n))) return cur + next.slice(n);
  }
  return cur + "\n" + next;
}

/** 剥问题回显：只剥开头一段，绝不全局替换，短问题会误伤回答正文。 */
function stripEcho(text: string): string {
  const t = text.trim();
  if (sentText && t.startsWith(sentText)) return t.slice(sentText.length).trim();
  return t;
}

/** 回答变化时上报。完成判定见下方多重条件，宁可晚报不能早报。 */
function watchAnswer(): void {
  if (!currentRequestId) return;
  const text = stripEcho(apiText) || latestAnswer();
  if (text && text !== lastAnswerText) {
    lastAnswerText = text;
    lastTextChangeAt = Date.now();
    report({
      type: "answer-update",
      employeeId: EMPLOYEE_ID,
      requestId: currentRequestId,
      text,
      state: "generating",
    });
  }
  window.clearTimeout(stableTimer);
  stableTimer = window.setTimeout(checkDone, 1000);
}

/**
 * 完成判定，全部满足才报 done：
 * 页面不在生成中、接口流已结束（或长时间没新分片）、回答文本稳定满 6 秒。
 * 工作模式一条回答要跑十几秒，中间分片停顿和工具执行都不能误判完成。
 */
function checkDone(): void {
  if (!currentRequestId) return;
  const now = Date.now();
  const generating = isGenerating();
  const streamBusy = apiStreamActive || (apiSeen && !apiDone && now - lastApiAt < 20000);
  const stableFor = now - Math.max(lastTextChangeAt, sentAt);
  const hasText = Boolean(stripEcho(apiText) || latestAnswer() || lastAnswerText);
  const timedOut = now - sentAt > 300000;
  if (!timedOut && (generating || streamBusy || stableFor < 6000 || !hasText)) {
    // 还没完：生成中状态继续报，1 秒后再查。
    if (lastAnswerText) {
      report({
        type: "answer-update",
        employeeId: EMPLOYEE_ID,
        requestId: currentRequestId,
        text: lastAnswerText,
        state: "generating",
      });
    }
    window.clearTimeout(stableTimer);
    stableTimer = window.setTimeout(checkDone, 1000);
    return;
  }
  const problem = findProblem();
  const apiFinal = stripEcho(apiText);
  const domFinal = latestAnswer();
  // 接口和页面对不上时以页面为准，页面是用户真看到的；一致时用接口文本。
  const norm = (t: string) => t.replace(/\s+/g, "");
  let finalText = apiFinal || domFinal || lastAnswerText;
  let source = apiFinal ? "来源：豆包接口" : "来源：页面文本兜底";
  if (apiFinal && domFinal && !norm(domFinal).includes(norm(apiFinal)) && !norm(apiFinal).includes(norm(domFinal))) {
    if (domFinal.length >= 10) {
      finalText = domFinal;
      source = "来源：页面文本（与接口不一致以页面为准）";
    }
  } else if (apiFinal && domFinal && norm(domFinal).length > norm(apiFinal).length + 20 && domFinal.length >= 10) {
    finalText = domFinal;
    source = "来源：页面文本（比接口完整）";
  }
  report({
    type: "answer-update",
    employeeId: EMPLOYEE_ID,
    requestId: currentRequestId,
    text: problem && !finalText ? problem.detail : finalText,
    state: problem && !finalText ? "error" : "done",
    detail: problem?.detail ?? `${source} ||API len=${apiFinal.length} domLen=${domFinal.length} apiHead=${JSON.stringify(apiFinal.slice(0, 100))} apiTail=${JSON.stringify(apiFinal.slice(-60))} DBGHEAD=${apiDebug.slice(0, 1800)} DBGTAIL=${apiDebug.slice(-1200)}`,
  });
  currentRequestId = null;
  lastAnswerText = "";
  baselineText = "";
  pushState(true);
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

/** 新任务用工作模式。能确认当前在对话模式才点工作，确认不了就不乱点，免得重置对话。 */
async function ensureWorkMode(): Promise<void> {
  const buttons = allButtons();
  const chat = buttons.find((b) => (b.textContent ?? "").trim() === "对话");
  const work = buttons.find((b) => (b.textContent ?? "").trim() === "工作");
  if (!chat || !work) return;
  const selected = (b: HTMLButtonElement) =>
    b.getAttribute("aria-pressed") === "true" ||
    b.getAttribute("aria-selected") === "true" ||
    /active|selected|current/i.test(b.className);
  if (selected(chat) && !selected(work)) {
    work.click();
    await new Promise((r) => setTimeout(r, 600));
  }
}

async function ask(
  text: string,
  requestId: string,
  sessionId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (isUnlogged()) {
    pushState(true);
    return { ok: false, error: "豆包还没登录，点左面虚线加号去登录" };
  }
  if (!sessionId || sessionId !== currentSessionId) {
    const opened = await startNewWorkTask();
    if (!opened) {
      return { ok: false, error: "没能打开豆包新对话（可能卡在项目里），为免发进主对话或项目，这条没发" };
    }
    currentSessionId = sessionId;
  }
  await ensureWorkMode();
  const input = findInput();
  if (!input) return { ok: false, error: "豆包页面找不到输入框，打开豆包标签页看一眼" };
  baselineText = pageMainText();
  sentText = text;
  lastAnswerText = "";
  apiText = "";
  apiDone = false;
  apiSeen = false;
  apiDebug = "";
  apiStreamActive = false;
  lastApiAt = 0;
  lastTextChangeAt = Date.now();
  sentAt = Date.now();
  currentRequestId = requestId;
  window.postMessage({ type: API_MSG, kind: "reset" }, window.location.origin);
  fillInput(input, text);
  await new Promise((r) => setTimeout(r, 500));
  if (!inputText(input).includes(text.slice(0, 20))) {
    return { ok: false, error: "问题没填进豆包输入框，没发出去" };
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
    return { ok: false, error: "豆包那边没收到问题，没发出去" };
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
    if (apiDebug.length < 8000) apiDebug = (apiDebug + " ;; " + data.debug).slice(0, 8000);
  } else if (data.kind === "start") {
    apiSeen = true;
    apiStreamActive = true;
    apiDone = false;
    lastApiAt = Date.now();
  } else if (data.kind === "chunk" && typeof data.text === "string" && data.text) {
    apiSeen = true;
    apiStreamActive = true;
    lastApiAt = Date.now();
    apiText = mergeApiText(apiText, data.text);
    watchAnswer();
  } else if (data.kind === "end") {
    if (typeof data.text === "string" && data.text) apiText = mergeApiText(apiText, data.text);
    apiStreamActive = false;
    apiDone = true;
    lastApiAt = Date.now();
    watchAnswer();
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
