/**
 * Calls from browsers. Requests carry their token in a header the page's script sets, never in a
 * cookie, so allowing any origin (the default) gives a page nothing it doesn't hold a token for.
 * BLOBGRES_CORS_ORIGIN narrows that to a comma-separated list of origins, or turns it off ("off").
 */
export interface CorsEnv {
    BLOBGRES_CORS_ORIGIN?: string;
}
/** The answer to a preflight request, or null when `req` is not one. */
export declare function preflight(req: Request, env: CorsEnv): Response | null;
/** `res` with the headers that let the calling page read it (errors and streams too). */
export declare function withCors(req: Request, env: CorsEnv, res: Response): Response;
