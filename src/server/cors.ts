/**
 * Calls from browsers. Requests carry their token in a header the page's script sets, never in a
 * cookie, so allowing any origin (the default) gives a page nothing it doesn't hold a token for.
 * BLOBGRES_CORS_ORIGIN narrows that to a comma-separated list of origins, or turns it off ("off").
 */
export interface CorsEnv {
  BLOBGRES_CORS_ORIGIN?: string;
}

function allowed(req: Request, env: CorsEnv): string | null {
  const origin = req.headers.get("origin");
  const conf = (env.BLOBGRES_CORS_ORIGIN ?? "*").trim();
  if (!origin || !conf || conf === "off") return null;
  const list = conf.split(",").map((s) => s.trim().replace(/\/+$/, ""));
  return list.includes("*") ? "*" : list.includes(origin) ? origin : null;
}

/** The answer to a preflight request, or null when `req` is not one. */
export function preflight(req: Request, env: CorsEnv): Response | null {
  if (req.method !== "OPTIONS") return null;
  const res = new Response(null, { status: 204 });
  if (allowed(req, env)) {
    res.headers.set("access-control-allow-methods", "GET, POST");
    res.headers.set("access-control-allow-headers", "authorization, content-type, accept");
    res.headers.set("access-control-max-age", "86400");
  }
  return withCors(req, env, res);
}

/** `res` with the headers that let the calling page read it (errors and streams too). */
export function withCors(req: Request, env: CorsEnv, res: Response): Response {
  const origin = allowed(req, env);
  if (!origin) return res;
  res.headers.set("access-control-allow-origin", origin);
  res.headers.set("access-control-expose-headers", "server-timing");
  if (origin !== "*") res.headers.append("vary", "Origin");
  return res;
}
