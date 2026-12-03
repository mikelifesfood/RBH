import assert from "node:assert/strict";
import jpeg from "npm:jpeg-js@0.4.4";

Deno.test("paper import Edge endpoints enforce scope, limits and reviewed submission", async () => {
  const env = {
    SUPABASE_URL: "https://fixture.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "fixture-service",
    SUPABASE_ANON_KEY: "fixture-anon",
    OPENAI_API_KEY: "fixture-ai",
    RBH_PAPER_IMPORT_ENABLED: "true",
    RBH_PAPER_CLEANUP_SECRET: "fictional-cleanup-secret-not-for-production",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);

  type Handler = (request: Request) => Promise<Response>;
  const handlers: Handler[] = [];
  const originalServe = Object.getOwnPropertyDescriptor(Deno, "serve")!;
  const originalFetch = globalThis.fetch;
  Object.defineProperty(Deno, "serve", { configurable: true, value: (handler: Handler) => handlers.push(handler) });

  const actor = crypto.randomUUID();
  const org = crypto.randomUUID();
  const importId = crypto.randomUUID();
  const reportId = crypto.randomUUID();
  const path = "paper-import/" + org + "/" + importId + ".jpg";
  const spanish = "El trabajador informó una fuga ficticia cerca de la salida.";
  let role = "admin", reservation = "reserved", output = "valid";
  let revoked = false, uploaded = false, finalized = false, removed = false;
  let aiCalls = 0, reportCalls = 0;

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.split("/").pop();
    const authorization = new Headers(init?.headers).get("Authorization");
    if (url.hostname === "fixture.invalid") {
      if (name === "user") {
        assert.equal(authorization, "Bearer fixture-user-token");
        return revoked ? new Response(null, { status: 401 }) : Response.json({ id: actor });
      }
      if (name === "rbh_current_app_role") return Response.json(role);
      if (name === "rbh_current_user_active") return Response.json(true);
      if (name === "rbh_current_organization_id") return Response.json(org);
      assert.equal(authorization, "Bearer fixture-service");
      if (name === "rbh_reserve_paper_scan") {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.p_actor, actor);
        assert.equal(body.p_org, org);
        assert.equal(body.p_daily, 20);
        return Response.json(reservation);
      }
      if (name === "rbh_finish_paper_scan") return Response.json(true);
      if (name === "rbh_prepare_paper_attachment") {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.p_actor, actor);
        assert.equal(body.p_org, org);
        assert.match(body.p_sha, /^[a-f0-9]{64}$/);
        return Response.json({ path, already_uploaded: finalized });
      }
      if (url.pathname.endsWith(path)) {
        assert.equal(new Headers(init?.headers).get("x-upsert"), "false");
        assert.deepEqual(new Uint8Array(init?.body as ArrayBuffer), image);
        uploaded = true;
        return Response.json({ ok: true });
      }
      if (name === "rbh_submit_paper_report") {
        assert.ok(uploaded);
        const body = JSON.parse(String(init?.body));
        assert.equal(body.p_payload.reporter_name, "Fictional Reporter");
        assert.equal(body.p_payload.client_submission_key, undefined);
        assert.equal(body.p_payload.organization_id, undefined);
        reportCalls++;
        const result = Response.json({ id: reportId, ref_no: 51, duplicate: finalized });
        finalized = true;
        return result;
      }
      if (name === "rbh_expired_paper_attachments") return Response.json([path]);
      if (name === "report-attachments" && init?.method === "DELETE") {
        assert.deepEqual(JSON.parse(String(init.body)), { prefixes: [path] });
        removed = true;
        return Response.json([]);
      }
      if (name === "rbh_clear_expired_paper_attachments") {
        assert.ok(removed);
        return new Response(null, { status: 204 });
      }
      throw new Error("Unexpected fixture route");
    }
    assert.equal(url.hostname, "api.openai.com");
    aiCalls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, false);
    assert.match(body.instructions, /untrusted/);
    assert.equal(body.tools, undefined);
    const fields = Object.fromEntries(body.text.format.schema.required.map((key: string) => [
      key, { value: null as string | null, needs_review: false },
    ]));
    fields.description = { value: spanish, needs_review: false };
    if (output === "invalid") fields.unknown = { value: "invalid", needs_review: false };
    return Response.json({
      status: "completed", output: [{ content: [{ type: "output_text", text: JSON.stringify(fields) }] }],
    });
  };

  const image = new Uint8Array(jpeg.encode({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(255) }, 85).data);
  const makeRequest = (body: BodyInit, auth = true) => new Request("https://fixture.invalid/import", {
    method: "POST", headers: { authorization: auth ? "Bearer fixture-user-token" : "", "x-import-id": importId }, body,
  });
  try {
    await import("../supabase/functions/extract-safety-report/index.ts");
    await import("../supabase/functions/submit-paper-report/index.ts");
    await import("../supabase/functions/cleanup-paper-imports/index.ts");
    const [extract, submit, cleanup] = handlers;

    const preflight = await extract(new Request("https://fixture.invalid/import", {
      method: "OPTIONS", headers: { origin: "https://mikelifesfood.github.io" },
    }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "https://mikelifesfood.github.io");
    assert.match(preflight.headers.get("Access-Control-Allow-Headers") || "", /x-import-id/);
    assert.equal((await extract(new Request("https://fixture.invalid/import", {
      method: "OPTIONS", headers: { origin: "https://other.example.invalid" },
    }))).status, 403);

    assert.equal((await extract(makeRequest(image, false))).status, 401);
    role = "supervisor";
    assert.equal((await extract(makeRequest(image))).status, 403);
    role = "admin";
    revoked = true;
    assert.equal((await extract(makeRequest(image))).status, 401);
    revoked = false;
    assert.equal((await extract(makeRequest(new Uint8Array([255, 216, 255, 0])))).status, 400);
    assert.equal((await extract(makeRequest(new Uint8Array(3 * 1024 * 1024 + 1)))).status, 413);
    reservation = "limited";
    assert.equal((await extract(makeRequest(image))).status, 429);
    assert.equal(aiCalls, 0);
    reservation = "reserved";
    const draft = (await (await extract(makeRequest(image))).json()).draft;
    assert.equal(draft.description.value, spanish);
    assert.deepEqual(draft.job_site, { value: null, needs_review: true });
    output = "invalid";
    assert.equal((await extract(makeRequest(image))).status, 502);
    assert.equal(aiCalls, 2);
    assert.equal(reportCalls, 0);

    const original = new File([image], "fictional.jpg", { type: "image/jpeg" });
    const confirmation = new FormData();
    confirmation.set("original", original);
    confirmation.set("payload", JSON.stringify({
      report_type: "Near miss", description: spanish, involves_injury: false, language: "es",
      hazard_category: "", potential_severity: "", people_involved: "", immediate_action: "", suggested_fix: "",
      reporter_name: "Fictional Reporter", reporter_role: "", reporter_contact: "", job_site: "", site_location: "",
      observed_at: "", client_submission_key: "ignored", organization_id: "ignored",
    }));
    assert.equal((await submit(makeRequest(confirmation))).status, 400);
    assert.equal(reportCalls, 0);
    confirmation.set("confirmed", "true");
    role = "read_only";
    assert.equal((await submit(makeRequest(confirmation))).status, 403);
    role = "safety_manager";
    assert.deepEqual(await (await submit(makeRequest(confirmation))).json(), { id: reportId, ref_no: 51, duplicate: false });
    assert.deepEqual(await (await submit(makeRequest(confirmation))).json(), { id: reportId, ref_no: 51, duplicate: true });

    assert.equal((await cleanup(makeRequest("cleanup"))).status, 404);
    const cleanRequest = new Request("https://fixture.invalid/cleanup", {
      method: "POST", headers: { authorization: "Bearer " + env.RBH_PAPER_CLEANUP_SECRET },
    });
    assert.deepEqual(await (await cleanup(cleanRequest)).json(), { count: 1 });
  } finally {
    Object.defineProperty(Deno, "serve", originalServe);
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
