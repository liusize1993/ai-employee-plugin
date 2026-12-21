// AI 员工插件整页。左面头像，右面大对话框。
// 不选是群聊，选一个是单聊，群聊里可以 @ 一个或多个，回答可以转发给一人或多人并附加消息。
// 未登录的 AI 是虚线圆圈加号，下面是网站图标，点击跳转到那个网站。
// 界面组件全用我们自己的 Apple Design 组件库。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Button, Card, Checkbox, Dialog, EmptyState, Input, Tag } from "@liusize1993/apple-design";
import { EMPLOYEES, employeeById } from "./employees";
import type { ChatMessage, ContentReport, Employee, EmployeeId, EmployeeState, EmployeeStatus } from "./types";

const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const IN_EXTENSION = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);

const STATUS_TEXT: Record<EmployeeStatus, string> = {
  unknown: "待确认",
  unlogged: "未登录 · 点我去登录",
  idle: "空闲",
  busy: "生成中",
  done: "已完成",
  error: "报错",
  quota: "额度用完",
};

function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 存不下就不存，不挡聊天。
  }
}

/** 示例数据只在 ?demo=1 时出现，正式版不模拟任何员工回答。 */
function demoStates(): Record<string, EmployeeState> {
  const now = Date.now();
  return {
    doubao: { status: "busy", model: "DeepSeek V4.1 Flash · 工作模式", quotaText: "额度 62%", updatedAt: now },
    dumate: { status: "idle", quotaText: "积分 17927", updatedAt: now },
    gemini: { status: "idle", model: "Gemini Helium", quotaText: "额度正常", updatedAt: now },
  };
}

function demoMessages(): ChatMessage[] {
  const now = Date.now();
  return [
    { id: "d1", role: "user", text: "用一句话介绍你自己。", at: now - 300000 },
    { id: "d2", role: "ai", employeeId: "doubao", text: "正在跑数据，回答直接长在这个对话框里。", at: now - 240000, state: "generating" },
    { id: "d3", role: "ai", employeeId: "gemini", text: "我是示例回答。", at: now - 180000, state: "done" },
  ];
}

/** 一个群聊会话。旧版只有一份 group-messages，迁移成第一个群。 */
interface GroupChat {
  id: string;
  title: string;
  createdAt: number;
  messages: ChatMessage[];
  /** 每名员工在这个群对应的员工侧对话 id。第一次发才生成，清除记录后清空，下次发新开对话。 */
  sessions?: Partial<Record<EmployeeId, string>>;
}

function loadGroupChats(): GroupChat[] {
  if (DEMO) {
    return [
      { id: "demo-group-1", title: "群聊", createdAt: Date.now() - 3600000, messages: demoMessages() },
      { id: "demo-group-2", title: "群聊 2", createdAt: Date.now() - 1800000, messages: [] },
    ];
  }
  const chats = load<GroupChat[]>("group-chats", []);
  if (Array.isArray(chats) && chats.length > 0) return chats;
  const legacy = load<ChatMessage[]>("group-messages", []);
  const migrated: GroupChat[] = [
    { id: uid(), title: "群聊", createdAt: Date.now(), messages: Array.isArray(legacy) ? legacy : [] },
  ];
  save("group-chats", migrated);
  return migrated;
}

export default function App() {
  const [states, setStates] = useState<Record<string, EmployeeState>>(() =>
    DEMO ? demoStates() : load("employee-states", {}),
  );
  const [selected, setSelected] = useState<EmployeeId | null>(null);
  const [groupChats, setGroupChats] = useState<GroupChat[]>(loadGroupChats);
  const [currentGroupId, setCurrentGroupId] = useState<string>(() =>
    DEMO ? "demo-group-1" : load("current-group-id", ""),
  );
  const [singleMessages, setSingleMessages] = useState<Record<string, ChatMessage[]>>(() =>
    load("single-messages", {}),
  );
  /** 单聊每名员工对应的员工侧对话 id，清除单聊记录后删掉，下次发新开对话。 */
  const [singleSessions, setSingleSessions] = useState<Partial<Record<EmployeeId, string>>>(() =>
    load("single-sessions", {}),
  );
  const [accuracy, setAccuracy] = useState<Record<string, { right: number; wrong: number }>>(() =>
    load("accuracy", {}),
  );
  const [judged, setJudged] = useState<Record<string, "right" | "wrong">>(() => load("judged", {}));
  const [draft, setDraft] = useState("");
  const [mentions, setMentions] = useState<EmployeeId[]>([]);
  const [atOpen, setAtOpen] = useState(false);
  const [forwardOf, setForwardOf] = useState<ChatMessage | null>(null);
  const [forwardTo, setForwardTo] = useState<EmployeeId[]>([]);
  const [forwardNote, setForwardNote] = useState("");
  // 本地桥 token。安装时随机生成，Docker 版由 policy 注入，本机版在这里填同一个。
  const [bridgeToken, setBridgeToken] = useState("");
  useEffect(() => {
    if (!IN_EXTENSION) return;
    // 安装链接可带 ?bridgeToken=xxx 打开，自动保存，免手动填。
    const fromUrl = new URLSearchParams(location.search).get("bridgeToken")?.trim();
    if (fromUrl) {
      setBridgeToken(fromUrl);
      chrome.storage.local.set({ bridgeToken: fromUrl }).catch(() => undefined);
      history.replaceState(null, "", location.pathname);
      return;
    }
    chrome.storage.local.get("bridgeToken").then((stored) => {
      if (typeof stored.bridgeToken === "string") setBridgeToken(stored.bridgeToken);
    }).catch(() => undefined);
  }, []);
  const streamRef = useRef<HTMLDivElement>(null);

  const currentGroup = groupChats.find((g) => g.id === currentGroupId) ?? groupChats[0];
  const messages = selected ? (singleMessages[selected] ?? []) : (currentGroup?.messages ?? []);

  const setMessages = useCallback(
    (updater: (prev: ChatMessage[]) => ChatMessage[], forceGroup = false) => {
      if (selected && !forceGroup) {
        setSingleMessages((prev) => {
          const next = { ...prev, [selected]: updater(prev[selected] ?? []) };
          save("single-messages", next);
          return next;
        });
      } else {
        setGroupChats((prev) => {
          const targetId = prev.some((g) => g.id === currentGroupId) ? currentGroupId : prev[0]?.id;
          const next = prev.map((g) => (g.id === targetId ? { ...g, messages: updater(g.messages) } : g));
          save("group-chats", next);
          return next;
        });
      }
    },
    [selected, currentGroupId],
  );

  /** 员工当前状态。没接通适配器的就是未登录虚线加号。 */
  const stateOf = useCallback(
    (employee: Employee): EmployeeState => {
      if (!employee.adapter && !DEMO) return { status: "unlogged", updatedAt: 0 };
      return states[employee.id] ?? { status: employee.adapter ? "unknown" : "unlogged", updatedAt: 0 };
    },
    [states],
  );

  const available = useMemo(
    () =>
      EMPLOYEES.filter((e) => {
        const s = stateOf(e).status;
        return (e.adapter || DEMO) && s !== "unlogged" && s !== "quota" && s !== "error";
      }),
    [stateOf],
  );

  // 听 content script 上报的状态和回答。
  useEffect(() => {
    if (!IN_EXTENSION) return;
    const listener = (message: ContentReport) => {
      if (message.type === "employee-state") {
        setStates((prev) => {
          const next = { ...prev, [message.employeeId]: message.state };
          save("employee-states", next);
          return next;
        });
      }
      if (message.type === "answer-update") {
        const patch = (list: ChatMessage[]) =>
          list.map((m) =>
            m.requestId === message.requestId
              ? { ...m, text: message.text || m.text, state: message.state }
              : m,
          );
        setGroupChats((prev) => {
          const next = prev.map((g) => ({ ...g, messages: patch(g.messages) }));
          save("group-chats", next);
          return next;
        });
        setSingleMessages((prev) => {
          const next: Record<string, ChatMessage[]> = {};
          for (const [k, v] of Object.entries(prev)) next[k] = patch(v);
          save("single-messages", next);
          return next;
        });
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    // 打开页面先探一下已接通员工的登录和状态。
    for (const employee of EMPLOYEES) {
      if (employee.adapter) {
        chrome.runtime.sendMessage({ type: "probe", employeeId: employee.id }).catch(() => undefined);
      }
    }
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  // 发消息和回答长出来都自动滚到底。
  useEffect(() => {
    const el = streamRef.current;
    if (!el) return;
    requestAnimationFrame(() => el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }));
  }, [messages, selected]);

  function openSite(employee: Employee) {
    if (IN_EXTENSION) {
      chrome.runtime.sendMessage({ type: "open-site", url: employee.siteUrl }).catch(() => undefined);
    } else {
      window.open(employee.siteUrl, "_blank");
    }
  }

  /**
   * 员工侧对话 id：一个群聊会话对应每名员工一个新对话，同一群后续接着聊。
   * 没有就生成并存下，background 靠它认标签页，content 靠它判断要不要新开对话。
   */
  function sessionFor(employeeId: EmployeeId, forceGroup: boolean): string {
    if (selected && !forceGroup) {
      const existing = singleSessions[employeeId];
      if (existing) return existing;
      const created = uid();
      const next = { ...singleSessions, [employeeId]: created };
      setSingleSessions(next);
      save("single-sessions", next);
      return created;
    }
    const existing = currentGroup?.sessions?.[employeeId];
    if (existing) return existing;
    const created = uid();
    setGroupChats((prev) => {
      const targetId = prev.some((g) => g.id === currentGroupId) ? currentGroupId : prev[0]?.id;
      const next = prev.map((g) =>
        g.id === targetId ? { ...g, sessions: { ...g.sessions, [employeeId]: created } } : g,
      );
      save("group-chats", next);
      return next;
    });
    return created;
  }

  /** 把一句话发给指定员工。每名员工一条占位回答，回报来了原地补全。 */
  function dispatch(
    text: string,
    recipients: EmployeeId[],
    forwardedFrom?: ChatMessage["forwardedFrom"],
    forceGroup = false,
  ) {
    const userMessage: ChatMessage = {
      id: uid(),
      role: "user",
      text,
      at: Date.now(),
      mentions: selected ? undefined : recipients,
      forwardedFrom,
    };
    const placeholders: ChatMessage[] = recipients.map((employeeId) => ({
      id: uid(),
      role: "ai",
      employeeId,
      text: "正在生成",
      at: Date.now(),
      state: "generating",
      requestId: uid(),
    }));
    setMessages((prev) => [...prev, userMessage, ...placeholders], forceGroup);

    const sendText = forwardedFrom
      ? `${text}\n\n${employeeById(forwardedFrom.employeeId)?.name ?? ""}的回答：\n${forwardedFrom.text}`
      : text;

    for (const placeholder of placeholders) {
      if (!IN_EXTENSION) {
        setMessages(
          (prev) =>
            prev.map((m) =>
              m.id === placeholder.id
                ? { ...m, text: "还没装成插件，在插件页面里才能真发给员工。", state: "error" }
                : m,
            ),
          forceGroup,
        );
        continue;
      }
      chrome.runtime
        .sendMessage({
          type: "send",
          employeeId: placeholder.employeeId,
          text: sendText,
          requestId: placeholder.requestId,
          sessionId: sessionFor(placeholder.employeeId!, forceGroup),
        })
        .then((reply: { ok?: boolean; error?: string } | undefined) => {
          if (reply && reply.ok === false) {
            setMessages(
              (prev) =>
                prev.map((m) =>
                  m.id === placeholder.id
                    ? { ...m, text: reply.error ?? "发送失败", state: "error" }
                    : m,
                ),
              forceGroup,
            );
          }
        })
        .catch(() => {
          setMessages(
            (prev) =>
              prev.map((m) =>
                m.id === placeholder.id ? { ...m, text: "插件后台没回应，刷新页面再试。", state: "error" } : m,
              ),
            forceGroup,
          );
        });
    }
  }

  function send() {
    const text = draft.trim();
    if (!text) return;
    const recipients = selected
      ? [selected]
      : mentions.length > 0
        ? mentions
        : available.map((e) => e.id);
    if (recipients.length === 0) {
      setMessages((prev) => [
        ...prev,
        {
          id: uid(),
          role: "system",
          text: "群里现在没人能接活。点左面虚线加号去登录，或者等豆包状态确认好。",
          at: Date.now(),
        },
      ]);
      return;
    }
    setDraft("");
    setMentions([]);
    setAtOpen(false);
    dispatch(text, recipients);
  }

  function confirmForward() {
    if (!forwardOf || forwardTo.length === 0) return;
    const note = forwardNote.trim() || "看看这个回答对不对。";
    setForwardOf(null);
    setForwardNote("");
    const recipients = forwardTo;
    setForwardTo([]);
    // 转发回到当前群聊，收件人在群里回复。
    setSelected(null);
    dispatch(
      note,
      recipients,
      {
        employeeId: forwardOf.employeeId!,
        text: forwardOf.text,
      },
      true,
    );
  }

  const [confirmAction, setConfirmAction] = useState<
    { kind: "clear" } | { kind: "delete-group"; id: string; title: string } | null
  >(null);

  function switchGroup(id: string) {
    setCurrentGroupId(id);
    save("current-group-id", id);
    setSelected(null);
    setMentions([]);
    setAtOpen(false);
  }

  function newGroup() {
    const nums = groupChats.map((g) => {
      const m = g.title.match(/^群聊\s*(\d+)$/);
      return m ? Number(m[1]) : 1;
    });
    const chat: GroupChat = {
      id: uid(),
      title: `群聊 ${Math.max(1, ...nums) + 1}`,
      createdAt: Date.now(),
      messages: [],
    };
    const next = [...groupChats, chat];
    setGroupChats(next);
    save("group-chats", next);
    switchGroup(chat.id);
  }

  function clearCurrent() {
    setMessages(() => []);
    // 记录清了，员工侧对话也作废，下次发新开一个对话。
    if (selected) {
      const next = { ...singleSessions };
      delete next[selected];
      setSingleSessions(next);
      save("single-sessions", next);
    } else {
      setGroupChats((prev) => {
        const next = prev.map((g) => (g.id === currentGroup?.id ? { ...g, sessions: {} } : g));
        save("group-chats", next);
        return next;
      });
    }
  }

  function deleteGroup(id: string) {
    const rest = groupChats.filter((g) => g.id !== id);
    const next =
      rest.length > 0
        ? rest
        : [{ id: uid(), title: "群聊", createdAt: Date.now(), messages: [] as ChatMessage[] }];
    setGroupChats(next);
    save("group-chats", next);
    if (currentGroup?.id === id) switchGroup(next[0].id);
  }

  function judge(message: ChatMessage, verdict: "right" | "wrong") {
    if (!message.employeeId || judged[message.id]) return;
    const nextJudged = { ...judged, [message.id]: verdict };
    setJudged(nextJudged);
    save("judged", nextJudged);
    setAccuracy((prev) => {
      const cur = prev[message.employeeId!] ?? { right: 0, wrong: 0 };
      const next = {
        ...prev,
        [message.employeeId!]: {
          right: cur.right + (verdict === "right" ? 1 : 0),
          wrong: cur.wrong + (verdict === "wrong" ? 1 : 0),
        },
      };
      save("accuracy", next);
      return next;
    });
  }

  const selectedEmployee = selected ? employeeById(selected) : undefined;
  const busyCount = EMPLOYEES.filter((e) => stateOf(e).status === "busy").length;

  return (
    <div className="layout">
      <aside className="left">
        <h1>AI 员工</h1>
        <p className="summary">
          {available.length} 人能接活{busyCount > 0 ? ` · ${busyCount} 人生成中` : ""}
          <br />
          不选是群聊，选一个是单聊
        </p>
        {EMPLOYEES.map((employee) => {
          const state = stateOf(employee);
          const acc = accuracy[employee.id];
          const accText =
            acc && acc.right + acc.wrong > 0
              ? `正确率 ${Math.round((acc.right / (acc.right + acc.wrong)) * 100)}% · ${acc.right} 对 ${acc.wrong} 错`
              : null;
          if (state.status === "unlogged") {
            return (
              <button
                key={employee.id}
                type="button"
                className="unlogged-row"
                onClick={() => openSite(employee)}
                title={`去 ${employee.siteHost} 登录`}
              >
                <span className="unlogged-stack">
                  <span className="dashed-plus">+</span>
                  <span className="site-icon" style={{ background: employee.siteIconColor }}>
                    {employee.siteIconLetter}
                    <img
                      src={`https://${employee.siteHost}/favicon.ico`}
                      alt=""
                      onError={(e) => {
                        (e.target as HTMLImageElement).style.display = "none";
                      }}
                    />
                  </span>
                </span>
                <span className="meta">
                  <span className="name">{employee.name}</span>
                  <span className="state state-unlogged" style={{ display: "block" }}>
                    {STATUS_TEXT.unlogged}
                  </span>
                  <span className="site-line">
                    {employee.siteHost} <span className="jump">↗</span>
                  </span>
                </span>
              </button>
            );
          }
          return (
            <button
              key={employee.id}
              type="button"
              className={`ai-row${selected === employee.id ? " selected" : ""}`}
              onClick={() => setSelected(selected === employee.id ? null : employee.id)}
            >
              <span className="avatar-wrap">
                <Avatar name={employee.initial} alt={employee.name} size="lg" selected={selected === employee.id} />
                <span className={`status-dot dot-${state.status}`} />
              </span>
              <span className="meta">
                <span className="name">{employee.name}</span>
                <span className="model" style={{ display: "block" }}>
                  {state.model ?? employee.modelLabel}
                </span>
                <span className={`state state-${state.status}`} style={{ display: "block" }}>
                  {STATUS_TEXT[state.status]}
                  {state.quotaText ? ` · ${state.quotaText}` : ""}
                </span>
                {accText ? (
                  <span className="accuracy" style={{ display: "block" }}>
                    {accText}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
        <div className="bridge-setting">
          <p className="summary">本地桥 token，填安装时生成的那个</p>
          <Input
            value={bridgeToken}
            size="sm"
              placeholder="粘贴桥 token"
            onChange={(value) => {
              setBridgeToken(value);
              if (IN_EXTENSION) {
                chrome.storage.local.set({ bridgeToken: value.trim() }).catch(() => undefined);
              }
            }}
          />
        </div>
      </aside>

      <main className="right">
        <header className="rhead">
          <div>
            <div className="title">
              {selectedEmployee ? selectedEmployee.name : (currentGroup?.title ?? "群聊")}
              {DEMO ? <Tag tone="warning" size="sm">示例数据</Tag> : null}
            </div>
            <div className="sub">
              {selectedEmployee
                ? `单聊 · ${stateOf(selectedEmployee).model ?? selectedEmployee.modelLabel}`
                : `${available.length} 名员工在群里`}
            </div>
          </div>
          <div className="rhead-actions">
            <Button size="sm" variant="secondary" onPress={newGroup}>
              新群聊
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={messages.length === 0}
              onPress={() => setConfirmAction({ kind: "clear" })}
            >
              清除记录
            </Button>
          </div>
        </header>

        {!selected ? (
          <div className="group-list">
            {groupChats.map((chat) => (
              <span key={chat.id} className={`group-chip${chat.id === currentGroup?.id ? " on" : ""}`}>
                <button type="button" className="group-name" onClick={() => switchGroup(chat.id)}>
                  {chat.title}
                </button>
                <button
                  type="button"
                  className="group-del"
                  aria-label={`删除${chat.title}`}
                  title={`删除${chat.title}`}
                  onClick={() => setConfirmAction({ kind: "delete-group", id: chat.id, title: chat.title })}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className="stream" ref={streamRef}>
          {messages.length === 0 ? (
            <EmptyState
              title={selectedEmployee ? `和${selectedEmployee.name}单聊` : "群聊"}
              description={
                selectedEmployee
                  ? "发一句话，只回你一个人。"
                  : "发一句话，群里能接活的员工都回。打 @ 可以只问其中几个。"
              }
            />
          ) : null}
          {messages.map((message) => {
            if (message.role === "system") {
              return (
                <div key={message.id} className="sys">
                  {message.text}
                </div>
              );
            }
            if (message.role === "user") {
              return (
                <div key={message.id} className="qrow">
                  <div className="q">
                    {message.mentions && message.mentions.length > 0 && message.mentions.length < available.length
                      ? message.mentions.map((id) => (
                          <span key={id}>
                            <span className="at">@{employeeById(id)?.name}</span>{" "}
                          </span>
                        ))
                      : null}
                    {message.text}
                    {message.forwardedFrom ? (
                      <div className="qcard">
                        <b>转发的回答 · {employeeById(message.forwardedFrom.employeeId)?.name}</b>
                        {message.forwardedFrom.text}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            }
            const employee = employeeById(message.employeeId ?? "");
            return (
              <div key={message.id} className="msg">
                <Avatar name={employee?.initial ?? "?"} alt={employee?.name} size="md" />
                <div className="bubble">
                  <div className="who">
                    <span>{employee?.name}</span>
                    <Tag
                      size="sm"
                      tone={message.state === "error" ? "danger" : message.state === "generating" ? "warning" : "down"}
                    >
                      {message.state === "generating" ? "生成中" : message.state === "error" ? "报错" : "已完成"}
                    </Tag>
                  </div>
                  <div className="text">{message.text}</div>
                  {message.state === "done" ? (
                    <div className="actions">
                      <Button size="sm" variant="secondary" onPress={() => navigator.clipboard?.writeText(message.text)}>
                        复制
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onPress={() => {
                          setForwardOf(message);
                          setForwardTo([]);
                          setForwardNote("");
                        }}
                      >
                        转发
                      </Button>
                      <Button size="sm" variant="plain" disabled={Boolean(judged[message.id])} onPress={() => judge(message, "right")}>
                        {judged[message.id] === "right" ? "已判对" : "判对"}
                      </Button>
                      <Button size="sm" variant="plain" disabled={Boolean(judged[message.id])} onPress={() => judge(message, "wrong")}>
                        {judged[message.id] === "wrong" ? "已判错" : "判错"}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <div className="composer">
          {atOpen && !selected ? (
            <div className="at-picker">
              <div className="pick-title">勾几个 @ 几个，没勾到的不回复</div>
              {EMPLOYEES.filter((employee) => {
                // @ 名单只显示能接活的，没登录的不显示。
                const state = stateOf(employee);
                return (Boolean(employee.adapter) || DEMO) && state.status !== "unlogged";
              }).map((employee) => {
                const state = stateOf(employee);
                const canPick = state.status !== "quota";
                return (
                  <div key={employee.id} className={`pick-row${mentions.includes(employee.id) ? " on" : ""}`}>
                    <Avatar name={employee.initial} alt={employee.name} size="sm" disabled={!canPick} />
                    <span className="pick-name">{employee.name}</span>
                    <span className="pick-state">{STATUS_TEXT[state.status]}</span>
                    <Checkbox
                      value={mentions.includes(employee.id)}
                      disabled={!canPick}
                      ariaLabel={`@${employee.name}`}
                      onChange={(checked) =>
                        setMentions((prev) =>
                          checked ? [...prev, employee.id] : prev.filter((id) => id !== employee.id),
                        )
                      }
                    />
                  </div>
                );
              })}
            </div>
          ) : null}
          {mentions.length > 0 && !selected ? (
            <div className="mention-chips">
              {mentions.map((id) => (
                <Tag
                  key={id}
                  size="sm"
                  selected
                  onRemove={() => setMentions((prev) => prev.filter((m) => m !== id))}
                  removeLabel={`取消 @${employeeById(id)?.name}`}
                >
                  @{employeeById(id)?.name}
                </Tag>
              ))}
            </div>
          ) : null}
          <div className="input-row">
            <div className="grow">
              <Input
                value={draft}
                size="lg"
                placeholder={
                  selectedEmployee
                    ? `只问${selectedEmployee.name}`
                    : mentions.length > 0
                      ? `问 @ 的 ${mentions.length} 人`
                      : "问群里所有人"
                }
                onChange={(value) => {
                  setDraft(value);
                  if (!selected && value.endsWith("@")) setAtOpen(true);
                }}
                onSubmit={send}
              />
            </div>
            <Button size="lg" variant="primary" disabled={!draft.trim()} onPress={send}>
              发送
            </Button>
          </div>
        </div>
      </main>

      <Dialog
        open={Boolean(confirmAction)}
        title={confirmAction?.kind === "delete-group" ? `删除${confirmAction.title}` : "清除记录"}
        confirmLabel={confirmAction?.kind === "delete-group" ? "删除" : "清除"}
        cancelLabel="取消"
        onClose={() => setConfirmAction(null)}
        onConfirm={() => {
          if (confirmAction?.kind === "delete-group") deleteGroup(confirmAction.id);
          else clearCurrent();
          setConfirmAction(null);
        }}
      >
        {confirmAction?.kind === "delete-group"
          ? "这个群和里面的聊天记录一起删，删了找不回来。"
          : selectedEmployee
            ? `清掉和${selectedEmployee.name}的单聊记录，群聊不受影响。`
            : `清掉${currentGroup?.title ?? "群聊"}的聊天记录，群还在。`}
      </Dialog>

      <Dialog
        open={Boolean(forwardOf)}
        title="转发给"
        confirmLabel={forwardTo.length > 0 ? `转发给 ${forwardTo.length} 人` : "先勾收件人"}
        cancelLabel="取消"
        onClose={() => setForwardOf(null)}
        onConfirm={confirmForward}
      >
        {forwardOf ? (
          <>
            <Card size="sm" className="forward-quote">
              <b>{employeeById(forwardOf.employeeId ?? "")?.name}的回答</b>
              <div style={{ marginTop: 4 }}>{forwardOf.text}</div>
            </Card>
            <div className="forward-list">
              {EMPLOYEES.map((employee) => {
                const state = stateOf(employee);
                const isAuthor = employee.id === forwardOf.employeeId;
                const canPick =
                  (Boolean(employee.adapter) || DEMO) && !isAuthor && state.status !== "unlogged" && state.status !== "quota";
                return (
                  <div key={employee.id} className={`pick-row${forwardTo.includes(employee.id) ? " on" : ""}`}>
                    <Avatar name={employee.initial} alt={employee.name} size="sm" disabled={!canPick} />
                    <span className="pick-name">{employee.name}</span>
                    <span className="pick-state">{isAuthor ? "回答本人" : STATUS_TEXT[state.status]}</span>
                    <Checkbox
                      value={forwardTo.includes(employee.id)}
                      disabled={!canPick}
                      ariaLabel={`转发给${employee.name}`}
                      onChange={(checked) =>
                        setForwardTo((prev) =>
                          checked ? [...prev, employee.id] : prev.filter((id) => id !== employee.id),
                        )
                      }
                    />
                  </div>
                );
              })}
            </div>
            <Input
              label="附加消息"
              value={forwardNote}
              placeholder="看看这个回答对不对"
              onChange={setForwardNote}
            />
          </>
        ) : null}
      </Dialog>
    </div>
  );
}
