import { errorResponse } from "./helpers.js";
import { handleAdminApi } from "./routes/admin.js";
import { handleClientApi } from "./routes/client.js";

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleWorkerFetch(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = normalizePathname(url.pathname);

  let response: Response;
  try {
    if (pathname.startsWith("/api/v1/")) {
      response =
        (await handleClientApi(request, env, pathname)) ??
        errorResponse(404, "NOT_FOUND", "请求的接口地址不存在");
    } else if (pathname.startsWith("/api/admin/")) {
      const normalizedUrl = new URL(url.toString());
      normalizedUrl.pathname = pathname;
      response =
        (await handleAdminApi(request, env, normalizedUrl)) ??
        errorResponse(404, "NOT_FOUND", "请求的后台管理接口不存在");
    } else if (pathname.startsWith("/api/")) {
      response = errorResponse(404, "NOT_FOUND", "请求的接口地址不存在");
    } else if (env.ASSETS) {
      response = await env.ASSETS.fetch(request);
    } else {
      response = errorResponse(404, "NOT_FOUND", "页面不存在");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: "unhandled worker error",
        method: request.method,
        path: pathname,
        error: message,
      }),
    );
    response = errorResponse(500, "INTERNAL_ERROR", "服务器处理请求时发生异常，请稍后重试");
  }

  return withSecurityHeaders(response);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env);
  },
} satisfies ExportedHandler<Env>;
