// AI 员工插件共享类型。界面、background、content script 三边都用这一份。

/** 员工标识。新增员工先在这里加，再在 employees.ts 登记。 */
export type EmployeeId = "doubao" | "dumate" | "gemini" | "arena-gpt" | "deepseek" | "qwen";

/** 员工状态。unlogged 是虚线加号，quota 是额度用完，error 是报错。 */
export type EmployeeStatus = "unknown" | "unlogged" | "idle" | "busy" | "done" | "error" | "quota";

/** 一名员工的静态登记信息。adapter 为 null 表示这一版还没接通，只能跳转登录。 */
export interface Employee {
  id: EmployeeId;
  name: string;
  /** 头像里显示的字。 */
  initial: string;
  /** 点击未登录头像跳转的网站。 */
  siteUrl: string;
  /** 网站域名，显示在名字下面。 */
  siteHost: string;
  /** 网站图标占位字，正式图标加载失败时用它。 */
  siteIconLetter: string;
  /** 网站图标底色。 */
  siteIconColor: string;
  /** 已接通的适配器名字，没接通为 null。 */
  adapter: "doubao" | "baidu" | null;
  /** 默认模型说明，页面读到真模型后会被覆盖。 */
  modelLabel: string;
}

/** 员工运行时状态，由 content script 上报，存 chrome.storage。 */
export interface EmployeeState {
  status: EmployeeStatus;
  /** 页面上读到的当前模型，没读到就不填，不许猜。 */
  model?: string;
  /** 页面上读到的额度原文，没读到就不填。 */
  quotaText?: string;
  /** 状态补充说明，比如报错原文。 */
  detail?: string;
  updatedAt: number;
}

/** 一条对话消息。群聊和单聊共用。 */
export interface ChatMessage {
  id: string;
  role: "user" | "ai" | "system";
  /** role 为 ai 时是谁说的。 */
  employeeId?: EmployeeId;
  text: string;
  at: number;
  /** 用户消息 @ 了谁。空数组或不填表示问所有人。 */
  mentions?: EmployeeId[];
  /** 转发时带上的原回答。 */
  forwardedFrom?: { employeeId: EmployeeId; text: string };
  /** AI 消息的生成状态。 */
  state?: "generating" | "done" | "error";
  /** 对应发送请求，content script 回报时靠它对号。 */
  requestId?: string;
}

/** 界面发给 background 的消息。 */
export type AppToBackground =
  | { type: "send"; employeeId: EmployeeId; text: string; requestId: string; sessionId: string }
  | { type: "open-site"; url: string }
  | { type: "probe"; employeeId: EmployeeId };

/** content script 上报给界面和 background 的消息。 */
export type ContentReport =
  | { type: "employee-state"; employeeId: EmployeeId; state: EmployeeState }
  | {
      type: "answer-update";
      employeeId: EmployeeId;
      requestId: string;
      text: string;
      state: "generating" | "done" | "error";
      detail?: string;
    };
