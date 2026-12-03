export const MAX_ORIGINAL_BYTES = 10 * 1024 * 1024;
export const MAX_SCAN_BYTES = 3 * 1024 * 1024;

const api = Deno.env.get("SUPABASE_URL") ?? "";
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const publicKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const allowedOrigin = Deno.env.get("RBH_PAPER_IMPORT_ORIGIN") ?? "https://mikelifesfood.github.io";

const cors = {
  "Access-Control-Allow-Origin": allowedOrigin,
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Access-Control-Allow-Headers": "authorization,apikey,content-type,x-client-info,x-import-id",
  "Cache-Control": "no-store",
  "Vary": "Origin",
};

export class ImportError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}

export function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: cors });
}

export function importEndpoint(handler: (request: Request) => Promise<Response>) {
  return async (request: Request) => {
    const origin = request.headers.get("Origin");
    if (origin && origin !== allowedOrigin) return reply({ code: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return reply({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (Deno.env.get("RBH_PAPER_IMPORT_ENABLED") !== "true" || !api || !serviceKey || !publicKey) {
      return reply({ code: "IMPORT_UNAVAILABLE" }, 503);
    }
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof ImportError) return reply({ code: error.code }, error.status);
      console.warn("RBH paper import request failed");
      return reply({ code: "IMPORT_UNAVAILABLE" }, 503);
    }
  };
}

function backend(path: string, init: RequestInit, token?: string) {
  const headers = new Headers(init.headers);
  headers.set("apikey", token ? publicKey : serviceKey);
  headers.set("Authorization", "Bearer " + (token ?? serviceKey));
  return fetch(api + path, { ...init, headers, signal: AbortSignal.timeout(10000) });
}

export async function rpc(name: string, args: unknown, token?: string) {
  const response = await backend("/rest/v1/rpc/" + name, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  }, token);
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.message === "string" ? error.message : "DATABASE_UNAVAILABLE");
  }
  const body = await response.text();
  return body ? JSON.parse(body) : null;
}

export async function authorize(request: Request) {
  const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) throw new ImportError(401, "AUTH_REQUIRED");
  const result = await backend("/auth/v1/user", {}, token);
  if (!result.ok) throw new ImportError(result.status >= 500 ? 503 : 401, "AUTH_REQUIRED");
  const { id } = await result.json();
  if (!isUuid(id)) throw new ImportError(401, "AUTH_REQUIRED");
  const [role, active, org] = await Promise.all([
    rpc("rbh_current_app_role", {}, token),
    rpc("rbh_current_user_active", {}, token),
    rpc("rbh_current_organization_id", {}, token),
  ]);
  if (!active || !["admin", "safety_manager"].includes(role) || !isUuid(org)) {
    throw new ImportError(403, "IMPORT_FORBIDDEN");
  }
  return { id, org };
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export async function readBody(request: Request, max: number) {
  if (!request.body) throw new ImportError(400, "IMAGE_REQUIRED");
  if (Number(request.headers.get("Content-Length")) > max) throw new ImportError(413, "IMAGE_TOO_LARGE");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new ImportError(413, "IMAGE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new ImportError(400, "IMAGE_REQUIRED");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export function imageMime(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => byte === bytes[index])) return "image/png";
  throw new ImportError(415, "IMAGE_FORMAT_UNSUPPORTED");
}

export async function uploadOriginal(path: string, mime: string, bytes: Uint8Array<ArrayBuffer>) {
  const response = await backend("/storage/v1/object/report-attachments/" + path, {
    method: "POST",
    headers: { "Content-Type": mime, "x-upsert": "false" },
    body: bytes,
  });
  if (response.ok || response.status === 409) return;
  const error = await response.json().catch(() => null);
  if (error?.error === "Duplicate" || error?.code === "ResourceAlreadyExists") return;
  throw new ImportError(503, "ATTACHMENT_UPLOAD_FAILED");
}

export async function deleteExpiredOriginals(paths: string[]) {
  const response = await backend("/storage/v1/object/report-attachments", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: paths }),
  });
  if (!response.ok) throw new ImportError(503, "ATTACHMENT_CLEANUP_FAILED");
}

export async function digestImage(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (value) => value.toString(16).padStart(2, "0")).join("");
}
