// 员工名单。顺序就是左面列表顺序：接通的在上面，没接通的虚线加号在下面，不分组。
import type { Employee } from "./types";

export const EMPLOYEES: Employee[] = [
  {
    id: "doubao",
    name: "豆包",
    initial: "豆",
    siteUrl: "https://www.doubao.com/",
    siteHost: "doubao.com",
    siteIconLetter: "豆",
    siteIconColor: "#111111",
    adapter: "doubao",
    modelLabel: "工作模式",
  },
  {
    id: "dumate",
    name: "百度搭子",
    initial: "百",
    siteUrl: "https://dumate.baidu.com/app",
    siteHost: "dumate.baidu.com",
    siteIconLetter: "百",
    siteIconColor: "#315efb",
    adapter: "baidu",
    modelLabel: "模型未公开",
  },
  {
    id: "gemini",
    name: "Gemini",
    initial: "G",
    siteUrl: "https://aistudio.google.com/",
    siteHost: "aistudio.google.com",
    siteIconLetter: "G",
    siteIconColor: "#1a73e8",
    adapter: null,
    modelLabel: "Gemini Helium",
  },
  {
    id: "arena-gpt",
    name: "GPT",
    initial: "G",
    siteUrl: "https://arena.ai/",
    siteHost: "arena.ai",
    siteIconLetter: "A",
    siteIconColor: "#111111",
    adapter: null,
    modelLabel: "Arena GPT",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    initial: "D",
    siteUrl: "https://chat.deepseek.com/",
    siteHost: "chat.deepseek.com",
    siteIconLetter: "D",
    siteIconColor: "#4d6bfe",
    adapter: null,
    modelLabel: "深度思考",
  },
  {
    id: "qwen",
    name: "Qwen",
    initial: "Q",
    siteUrl: "https://chat.qwen.ai/",
    siteHost: "chat.qwen.ai",
    siteIconLetter: "Q",
    siteIconColor: "#6c3ce9",
    adapter: null,
    modelLabel: "Qwen 国际版",
  },
];

export function employeeById(id: string): Employee | undefined {
  return EMPLOYEES.find((e) => e.id === id);
}
