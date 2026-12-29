function allowed(req, env) {
    const origin = req.headers.get("origin");
    const conf = (env.BLOBGRES_CORS_ORIGIN ?? "*").trim();
    if (!origin || !conf || conf === "off")
        return null;
    const list = conf.split(",").map((s) => s.trim().replace(/\/+$/, ""));
    return list.includes("*") ? "*" : list.includes(origin) ? origin : null;
}
/** The answer to a preflight request, or null when `req` is not one. */
export function preflight(req, env) {
    if (req.method !== "OPTIONS")
        return null;
    const res = new Response(null, { status: 204 });
    if (allowed(req, env)) {
        res.headers.set("access-control-allow-methods", "GET, POST");
        res.headers.set("access-control-allow-headers", "authorization, content-type, accept");
        res.headers.set("access-control-max-age", "86400");
    }
    return withCors(req, env, res);
}
/** `res` with the headers that let the calling page read it (errors and streams too). */
export function withCors(req, env, res) {
    const origin = allowed(req, env);
    if (!origin)
        return res;
    res.headers.set("access-control-allow-origin", origin);
    res.headers.set("access-control-expose-headers", "server-timing");
    if (origin !== "*")
        res.headers.append("vary", "Origin");
    return res;
}
