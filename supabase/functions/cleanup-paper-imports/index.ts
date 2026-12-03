import { deleteExpiredOriginals, rpc } from "../_shared/paper-import.ts";

Deno.serve(async (request) => {
  const secret = Deno.env.get("RBH_PAPER_CLEANUP_SECRET");
  const provided = request.headers.get("Authorization");
  if (!secret || secret.length < 32 || request.method !== "POST" ||
      provided !== "Bearer " + secret) {
    return new Response(null, { status: 404 });
  }
  try {
    const paths = await rpc("rbh_expired_paper_attachments", {});
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string" ||
      !/^paper-import\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.(?:jpg|png)$/.test(path))) {
      throw new Error("INVALID_CLEANUP_LIST");
    }
    if (paths.length) await deleteExpiredOriginals(paths);
    await rpc("rbh_clear_expired_paper_attachments", { p_paths: paths });
    return Response.json({ count: paths.length }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    console.warn("RBH paper import cleanup could not complete");
    return new Response(null, { status: 503 });
  }
});
