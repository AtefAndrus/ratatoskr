import { DELIVERY_STATUSES } from "../db/repositories/deliveries";
import type { TimePage } from "../db/repositories/recentPage";
import type { ReceiverStatus } from "../services/receiverSupervisor";
import { getRecentLogs, LOG_LEVELS } from "../utils/logger";
import { metrics } from "../utils/metrics";
import { verifyAdminRequest } from "./adminAuth";
import { type AdminReadRequest, type AdminReadResponse, MAX_LIST_LIMIT } from "./adminReads";

const DEFAULT_LIMIT = 50;
const MAX_LOG_LINES = 5_000;

export interface AdminEndpointDependencies {
  adminApiSecret: string | undefined;
  read: (request: AdminReadRequest) => Promise<AdminReadResponse>;
  receiverStatuses: () => ReceiverStatus[];
}

type Handler = (url: URL) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function jsonError(status: number, message: string): Response {
  return json({ error: message }, status);
}

function readLimit(url: URL): number | Response {
  const raw = url.searchParams.get("limit");
  if (raw === null) return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIST_LIMIT)
    return jsonError(400, "Invalid limit");
  return value;
}

function readId(url: URL, prefix: string): number | null {
  return parseId(url.pathname.slice(prefix.length));
}

function parseId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function readBefore(url: URL): number | undefined | Response {
  const raw = url.searchParams.get("before");
  if (raw === null) return undefined;
  return parseId(raw) ?? jsonError(400, "Invalid before");
}

function readTimePage(url: URL): TimePage | undefined | Response {
  const raw = url.searchParams.get("until");
  if (raw === null) {
    return url.searchParams.has("before") ? jsonError(400, "before requires until") : undefined;
  }
  // クエリの `+` は空白に復号されるので、`+09:00` を手で書くと時差が空白になる。時刻の後ろの空白と時差だけを戻す。
  const ms = Date.parse(raw.replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) (\d{2}:\d{2})$/, "$1+$2"));
  if (Number.isNaN(ms)) return jsonError(400, "Invalid until");
  const before = readBefore(url);
  if (before instanceof Response) return before;
  return { until: new Date(ms).toISOString(), before };
}

/** 時刻の順に並べる一覧に共通の、件数と続きの位置を読む。 */
function readListRange(url: URL): { limit: number; page: TimePage | undefined } | Response {
  const limit = readLimit(url);
  if (limit instanceof Response) return limit;
  const page = readTimePage(url);
  if (page instanceof Response) return page;
  return { limit, page };
}

function readChoice<T extends string>(
  url: URL,
  name: string,
  choices: readonly T[],
): T | undefined | Response {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  return choices.find((choice) => choice === raw) ?? jsonError(400, `Invalid ${name}`);
}

/**
 * HMAC 認証付きの読み取り専用 API。運用データを外から確認し、X 側の仕様変更を調査するための窓口。
 * 認証方式は disqord の /admin/* と同じ (X-Admin-Timestamp / X-Admin-Signature)。
 */
export function createAdminRouter(
  deps: AdminEndpointDependencies,
): (req: Request) => Promise<Response> {
  const read = async (request: AdminReadRequest): Promise<Response> => {
    const result = await deps.read(request);
    const response = new Response(result.body, { status: result.status, headers: result.headers });
    if (result.status < 200 || result.status >= 300) return response;
    if (request.op !== "metrics" && request.op !== "receivers") return response;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return jsonError(500, "Invalid admin database reader response");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return jsonError(500, "Invalid admin database reader response");
    if (request.op === "metrics")
      return json({ ...metrics.snapshot(), receivers: deps.receiverStatuses(), ...body });
    return json({ ...body, status: deps.receiverStatuses() });
  };
  const handlers: Array<{ match: (pathname: string) => boolean; handle: Handler }> = [
    {
      match: (pathname) => pathname === "/admin/metrics",
      handle: () => read({ op: "metrics" }),
    },
    {
      match: (pathname) => pathname === "/admin/backlog",
      handle: () => read({ op: "backlog" }),
    },
    {
      match: (pathname) => pathname === "/admin/logs",
      handle: (url) => {
        const level = readChoice(url, "level", LOG_LEVELS);
        if (level instanceof Response) return level;
        const linesRaw = url.searchParams.get("lines");
        let lines = 200;
        if (linesRaw !== null) {
          lines = Number(linesRaw);
          if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LOG_LINES)
            return jsonError(400, "Invalid lines");
        }
        const sinceRaw = url.searchParams.get("since");
        let since: Date | undefined;
        if (sinceRaw !== null) {
          const ms = Date.parse(sinceRaw);
          if (Number.isNaN(ms)) return jsonError(400, "Invalid since");
          since = new Date(ms);
        }
        const recent = getRecentLogs({
          level,
          lines,
          since,
        });
        return new Response(recent.length > 0 ? `${recent.join("\n")}\n` : "", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      },
    },
    {
      match: (pathname) => pathname === "/admin/receivers",
      handle: () => read({ op: "receivers" }),
    },
    {
      match: (pathname) => pathname === "/admin/targets",
      handle: () => read({ op: "targets" }),
    },
    {
      match: (pathname) => pathname === "/admin/notifications",
      handle: (url) => {
        const range = readListRange(url);
        if (range instanceof Response) return range;
        const kind = url.searchParams.get("kind") ?? undefined;
        return read({ op: "notifications", ...range, kind });
      },
    },
    {
      match: (pathname) => pathname === "/admin/deliveries",
      handle: (url) => {
        const range = readListRange(url);
        if (range instanceof Response) return range;
        const status = readChoice(url, "status", DELIVERY_STATUSES);
        if (status instanceof Response) return status;
        return read({ op: "deliveries", ...range, status });
      },
    },
    {
      match: (pathname) => pathname === "/admin/observations",
      handle: (url) => {
        const range = readListRange(url);
        if (range instanceof Response) return range;
        return read({
          op: "observations",
          ...range,
          targetHandle: url.searchParams.get("target") ?? undefined,
          errorsOnly: url.searchParams.get("errors") === "1",
        });
      },
    },
    {
      match: (pathname) => pathname.startsWith("/admin/observations/"),
      handle: (url) => {
        const id = readId(url, "/admin/observations/");
        if (id === null) return jsonError(400, "Invalid observation id");
        return read({ op: "observation", id });
      },
    },
    {
      match: (pathname) => pathname.startsWith("/admin/posts/"),
      handle: (url) => {
        const postId = url.pathname.slice("/admin/posts/".length);
        if (!/^\d+$/.test(postId)) return jsonError(400, "Invalid post id");
        const limit = readLimit(url);
        if (limit instanceof Response) return limit;
        return read({ op: "posts", postId, limit });
      },
    },
    {
      match: (pathname) => pathname === "/admin/exchanges",
      handle: (url) => {
        const range = readListRange(url);
        if (range instanceof Response) return range;
        return read({
          op: "exchanges",
          ...range,
          source: url.searchParams.get("source") ?? undefined,
        });
      },
    },
    {
      match: (pathname) => pathname === "/admin/runs",
      handle: (url) => {
        const limit = readLimit(url);
        if (limit instanceof Response) return limit;
        const before = readBefore(url);
        if (before instanceof Response) return before;
        return read({ op: "runs", limit, before });
      },
    },
  ];

  return async function handleAdminRequest(req: Request): Promise<Response> {
    if (req.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { Allow: "GET", "Content-Type": "application/json" },
      });
    }
    const auth = await verifyAdminRequest(req, deps.adminApiSecret);
    if (!auth.ok) return jsonError(auth.status, auth.reason);
    const url = new URL(req.url);
    const handler = handlers.find((candidate) => candidate.match(url.pathname));
    if (handler === undefined) return jsonError(404, "Not Found");
    return await handler.handle(url);
  };
}
