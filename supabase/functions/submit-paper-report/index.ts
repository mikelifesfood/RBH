import {
  authorize, digestImage, imageMime, ImportError, importEndpoint, isUuid, MAX_ORIGINAL_BYTES,
  readBody, reply, rpc, uploadOriginal,
} from "../_shared/paper-import.ts";

const allowedTypes = ["Injury / illness", "Near miss", "Unsafe condition", "Unsafe behavior", "Vehicle or equipment", "Other"];
const allowedText = [
  "hazard_category", "potential_severity", "people_involved", "immediate_action", "suggested_fix",
  "reporter_name", "reporter_role", "reporter_contact", "job_site", "site_location", "observed_at",
];

function confirmedPayload(raw: unknown) {
  if (typeof raw !== "object" || !raw || Array.isArray(raw)) throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
  const fields = raw as Record<string, unknown>;
  if (typeof fields.description !== "string" || !fields.description.trim() || fields.description.length > 10000 ||
      typeof fields.report_type !== "string" || !allowedTypes.includes(fields.report_type) ||
      typeof fields.involves_injury !== "boolean" || fields.involves_injury !== (fields.report_type === "Injury / illness") ||
      !["en", "es"].includes(String(fields.language))) {
    throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
  }
  const result: Record<string, unknown> = {
    report_type: fields.report_type, description: fields.description, involves_injury: fields.involves_injury,
    language: fields.language,
  };
  for (const name of allowedText) {
    const value = fields[name];
    if (typeof value !== "string" || value.length > 4000) throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
    result[name] = value;
  }
  return result;
}

function verifyOriginal(bytes: Uint8Array, mime: string) {
  const invalid = () => { throw new ImportError(400, "IMAGE_UNREADABLE"); };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0;
  if (mime === "image/png") {
    if (bytes.length < 45 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452 ||
        view.getUint32(bytes.length - 8) !== 0x49454e44) return invalid();
    width = view.getUint32(16);
    height = view.getUint32(20);
  } else {
    if (bytes.length < 12 || view.getUint16(bytes.length - 2) !== 0xffd9) return invalid();
    let pos = 2;
    while (pos + 8 < bytes.length && bytes[pos] === 0xff) {
      const marker = bytes[pos + 1];
      if (marker === 0xff) { pos++; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      const length = view.getUint16(pos + 2);
      if (length < 2 || pos + 2 + length > bytes.length) return invalid();
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
        height = view.getUint16(pos + 5);
        width = view.getUint16(pos + 7);
        break;
      }
      pos += 2 + length;
    }
  }
  if (!width || !height || width > 10000 || height > 10000 || width * height > 24000000) return invalid();
}

Deno.serve(importEndpoint(async (request) => {
  const actor = await authorize(request);
  const importId = request.headers.get("x-import-id");
  if (!isUuid(importId)) throw new ImportError(400, "INVALID_IMPORT_ID");
  let data: FormData;
  try {
    const bytes = await readBody(request, MAX_ORIGINAL_BYTES + 65536);
    data = await new Response(bytes, { headers: { "Content-Type": request.headers.get("Content-Type") || "" } }).formData();
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
  }
  const original = data.get("original");
  const raw = data.get("payload");
  const site = data.get("site_id");
  if (data.get("confirmed") !== "true" || typeof raw !== "string" || raw.length > 64000 ||
      !(original instanceof File) || !original.size || original.size > MAX_ORIGINAL_BYTES ||
      (site !== null && !isUuid(site))) {
    throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
  }
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { throw new ImportError(400, "INVALID_REPORT_PAYLOAD"); }
  const confirmed = confirmedPayload(payload);
  const bytes = new Uint8Array(await original.arrayBuffer());
  const mime = imageMime(bytes);
  verifyOriginal(bytes, mime);
  const scope = {
    p_import: importId, p_actor: actor.id, p_org: actor.org, p_sha: await digestImage(bytes), p_mime: mime,
  };
  try {
    const prepared = await rpc("rbh_prepare_paper_attachment", scope);
    const path = "paper-import/" + actor.org + "/" + importId + (mime === "image/png" ? ".png" : ".jpg");
    if (prepared?.path !== path) throw new ImportError(503, "IMPORT_UNAVAILABLE");
    if (!prepared.already_uploaded) await uploadOriginal(path, mime, bytes);
    const receipt = await rpc("rbh_submit_paper_report", {
      ...scope, p_bytes: bytes.byteLength, p_site: site, p_payload: confirmed,
    });
    if (!isUuid(receipt?.id) || !Number.isSafeInteger(receipt?.ref_no)) {
      throw new ImportError(503, "IMPORT_UNAVAILABLE");
    }
    return reply(receipt);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    const code = error instanceof Error ? error.message : "";
    if (code === "IMPORT_FORBIDDEN") throw new ImportError(403, code);
    if (code === "IMPORT_NOT_FOUND" || code === "IMPORT_EXPIRED") throw new ImportError(410, code);
    if (code === "IMPORT_IMAGE_MISMATCH" || code === "IMPORT_PAYLOAD_MISMATCH") throw new ImportError(409, code);
    if (/^(INVALID_|REPORT_FIELD|REPORT_REQUIRED)/.test(code)) throw new ImportError(400, "INVALID_REPORT_PAYLOAD");
    throw new ImportError(503, "IMPORT_UNAVAILABLE");
  }
}));
