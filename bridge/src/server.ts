// AI 员工本地桥服务。只监听 127.0.0.1，给 Muse 一个能 curl 的接口：
// Muse POST /ask 派活，插件 background 轮询 GET /pending 取活，
// 回答经 POST /jobs/:id/result 回写，Muse 轮询 GET /jobs/:id 拿结果。
// 全部接口要带 X-Bridge-Token 头。token 优先级：环境变量 BRIDGE_TOKEN >
// bridge/token.txt；都没有就随机生成一份写到 token.txt。
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const HOST = process.env.BRIDGE_HOST ?? "127.0.0.1";
const PORT = Number(process.env.BRIDGE_PORT ?? 18766);

function loadToken(): { token: string; source: string } {
  if (process.env.BRIDGE_TOKEN) return { token: process.env.BRIDGE_TOKEN, source: "环境变量 BRIDGE_TOKEN" };
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "token.txt"), join(here, "token.txt")]) {
    if (existsSync(candidate)) {
      const token = readFileSync(candidate, "utf8").trim();
      if (token) return { token, source: candidate };
    }
  }
  const generated = randomBytes(32).toString("hex");
  const target = join(here, "..", "token.txt");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, generated + "\n", { mode: 0o600 });
  return { token: generated, source: `随机生成并保存到 ${target}` };
}

const { token: TOKEN, source: TOKEN_SOURCE } = loadToken();

type JobStatus = "queued" | "sent" | "generating" | "done" | "error";

interface Job {
  id: string;
  employee: string;
  text: string;
  status: JobStatus;
  /** 回答文本，生成中是已生成的部分。 */
  answer: string;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

const jobs = new Map<string, Job>();
/** 插件上报的员工状态，GET /status 直接返回。 */
const employeeStates = new Map<string, unknown>();
const startedAt = Date.now();

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("请求体不是 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function authorized(req: IncomingMessage): boolean {
  const given = req.headers["x-bridge-token"];
  if (typeof given !== "string" || given.length !== TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}

function publicJob(job: Job): Record<string, unknown> {
  return {
    jobId: job.id,
    employee: job.employee,
    status: job.status,
    text: job.answer,
    detail: job.detail,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const path = url.pathname;

  if (!authorized(req)) {
    return sendJson(res, 401, { ok: false, error: "缺 X-Bridge-Token 或 token 不对" });
  }

  try {
    // Muse 派活。
    if (req.method === "POST" && path === "/ask") {
      const body = await readBody(req);
      const employee = String(body.employee ?? "doubao");
      const text = String(body.text ?? "").trim();
      if (!text) return sendJson(res, 400, { ok: false, error: "text 不能为空" });
      if (!["doubao", "dumate", "baidu"].includes(employee)) {
        return sendJson(res, 400, { ok: false, error: `${employee} 还没接通，目前有 doubao 和 baidu` });
      }
      const job: Job = {
        id: randomUUID(),
        employee,
        text,
        status: "queued",
        answer: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      jobs.set(job.id, job);
      return sendJson(res, 201, { ok: true, jobId: job.id, status: job.status });
    }

    // 插件取活。取走即标记 sent，避免重复派发；插件随后回写 generating/done/error。
    if (req.method === "GET" && path === "/pending") {
      const pending = [...jobs.values()].filter((j) => j.status === "queued");
      for (const job of pending) {
        job.status = "sent";
        job.updatedAt = Date.now();
      }
      return sendJson(res, 200, {
        ok: true,
        jobs: pending.map((j) => ({ jobId: j.id, employee: j.employee, text: j.text })),
      });
    }

    // Muse 查结果。
    const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
    if (req.method === "GET" && jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: "没有这个 job" });
      return sendJson(res, 200, { ok: true, ...publicJob(job) });
    }

    // 插件回写状态和回答。
    const resultMatch = path.match(/^\/jobs\/([^/]+)\/result$/);
    if (req.method === "POST" && resultMatch) {
      const job = jobs.get(resultMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: "没有这个 job" });
      const body = await readBody(req);
      const status = String(body.status ?? "");
      if (["sent", "generating", "done", "error"].includes(status)) {
        job.status = status as JobStatus;
      }
      if (typeof body.text === "string") job.answer = body.text;
      if (typeof body.detail === "string") job.detail = body.detail;
      job.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, ...publicJob(job) });
    }

    // 插件上报员工状态。
    if (req.method === "POST" && path === "/employee-state") {
      const body = await readBody(req);
      const employee = String(body.employee ?? "");
      if (!employee) return sendJson(res, 400, { ok: false, error: "employee 不能为空" });
      employeeStates.set(employee, body.state ?? null);
      return sendJson(res, 200, { ok: true });
    }

    // Muse 查员工状态和队列。
    if (req.method === "GET" && path === "/status") {
      const counts: Record<string, number> = {};
      for (const job of jobs.values()) counts[job.status] = (counts[job.status] ?? 0) + 1;
      return sendJson(res, 200, {
        ok: true,
        employees: Object.fromEntries(employeeStates),
        jobs: counts,
        uptimeMs: Date.now() - startedAt,
      });
    }

    return sendJson(res, 404, { ok: false, error: `没有这个接口：${req.method} ${path}` });
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`AI 员工桥服务 http://${HOST}:${PORT}，token 来源：${TOKEN_SOURCE}`);
});
