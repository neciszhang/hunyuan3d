import { createHash } from "node:crypto";
export const digest = (b) => createHash("sha256").update(b).digest("hex");
export function metadata(b) {
  const refs = {};
  function add(k, b64, url) {
    if (b64) refs[k] = { sha256: digest(Buffer.from(b64, "base64")) };
    else if (url) refs[k] = { urlSha256: digest(url) };
  }
  add("front", b.ImageBase64, b.ImageUrl);
  for (const v of b.MultiViewImages ?? [])
    add(v.ViewType, v.ViewImageBase64, v.ViewImageUrl);
  return {
    model: b.Model ?? null,
    requestedModel: b.Model ?? null,
    executedModel: null,
    faceCount: b.FaceCount,
    pbr: b.EnablePBR,
    generateType: b.GenerateType,
    refs,
  };
}
export function trace(s) {
  const {
    provider,
    kind,
    model,
    requestedModel,
    executedModel,
    faceCount,
    pbr,
    generateType,
    refs,
    requestSha256,
    status,
    glbSha256,
  } = s;
  return {
    provider: provider ?? (s.schema === "tokenhub-3d.v1" ? "tokenhub" : null),
    kind,
    requestedModel: requestedModel ?? model ?? null,
    executedModel: executedModel ?? null,
    faceCount,
    pbr,
    generateType,
    refs,
    requestSha256,
    status,
    glbSha256,
    credits: s.credits ?? s.result?.ResultCreditConsumed ?? null,
    billingDeduction: null,
  };
}
