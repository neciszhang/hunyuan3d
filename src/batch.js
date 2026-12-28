import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { metadata, digest, trace } from "./provenance.js";
import { prepareRequest, assert } from "./request.js";
import { submit, query } from "./cloud-sdk.js";
const read = (p) => JSON.parse(readFileSync(p));
export function latest(file) {
  const q = read(file);
  const candidates = q.versions
    .filter((v) => v.approved === true)
    .sort((a, b) => b.revision - a.revision);
  assert(
    candidates.length &&
      candidates.every((v) => Number.isSafeInteger(v.revision)) &&
      candidates[0].revision !== candidates[1]?.revision,
    "Need unambiguous approved revision",
  );
  const { revision, views } = candidates[0];
  const refs = {};
  for (const k of q.requiredViews ?? ["front", "back"]) {
    const v = views[k];
    assert(v?.file, "Missing " + k);
    const sha256 = digest(readFileSync(resolve(dirname(file), v.file)));
    assert(sha256 === v.sha256, "Changed " + k);
    refs[k] = { file: v.file, sha256 };
  }
  return { revision, refs };
}
export function plan(file) {
  const q = read(file),
    seen = new Set(),
    requests = new Set();
  assert(
    q.provider === "ai3d-pro" && Array.isArray(q.jobs) && q.jobs.length,
    "Batch requires explicit ai3d-pro jobs",
  );
  assert(
    Number.isSafeInteger(q.creditLimit) && q.creditLimit > 0,
    "Missing credit limit",
  );
  const jobs = q.jobs.map((j) => {
    assert(
      typeof j.id === "string" &&
        /^[a-zA-Z0-9_-]+$/.test(j.id) &&
        !seen.has(j.id) &&
        Number.isSafeInteger(j.credits) &&
        j.credits > 0,
      "Invalid ID or credit estimate",
    );
    seen.add(j.id);
    const { body } = prepareRequest("pro", resolve(dirname(file), j.request));
    const m = metadata(body),
      hash = digest(JSON.stringify(body));
    assert(!requests.has(hash), "Duplicate request");
    requests.add(hash);
    const required = j.requiredViews ?? ["front", "back"];
    assert(
      m.model &&
        Array.isArray(required) &&
        required.includes("front") &&
        new Set(required).size >= 2 &&
        required.every((k) => Object.hasOwn(m.refs, k)),
      "Missing required multiview or model",
    );
    const digests = Object.values(m.refs).map((r) => r.sha256);
    assert(
      digests.every(Boolean) && new Set(digests).size === digests.length,
      "Batch requires distinct local image bytes",
    );
    if (j.references) {
      const approved = latest(resolve(dirname(file), j.references)).refs;
      assert(
        Object.keys(approved).length === digests.length &&
          Object.entries(approved).every(
            ([k, v]) => m.refs[k]?.sha256 === v.sha256,
          ),
        "References differ from approved revision",
      );
    }
    return { id: j.id, credits: j.credits, ...m, requestSha256: hash };
  });
  const estimate = jobs.reduce((a, j) => a + j.credits, 0);
  assert(estimate <= q.creditLimit, "Estimated credits exceed limit");
  const payload = {
    provider: q.provider,
    creditLimit: q.creditLimit,
    estimate,
    jobs,
  };
  return { ...payload, planSha256: digest(JSON.stringify(payload)) };
}
export async function runBatch(file, out, approved, client = null) {
  const batch = plan(file),
    q = read(file);
  assert(
    approved === batch.planSha256,
    "Review current batch plan before confirming",
  );
  mkdirSync(out, { recursive: true });
  const lock = join(out, "plan.sha256");
  if (!existsSync(lock)) writeFileSync(lock, approved, { flag: "wx" });
  assert(readFileSync(lock, "utf8") === approved, "Different batch in output");
  let used = 0;
  for (const [i, j] of batch.jobs.entries()) {
    const path = join(out, j.id + ".json"),
      guard = path + ".reserved";
    if (!existsSync(path)) {
      assert(
        used + batch.jobs.slice(i).reduce((n, x) => n + x.credits, 0) <=
          batch.creditLimit,
        "Remaining estimates exceed budget",
      );
      writeFileSync(guard, j.requestSha256, { flag: "wx" });
      await submit(
        "pro",
        resolve(dirname(file), q.jobs[i].request),
        path,
        client,
        j.requestSha256,
      );
    }
    let s = read(path);
    assert(
      s.requestSha256 === j.requestSha256 &&
        s.jobId &&
        ["SUBMITTED", "RUN", "DONE"].includes(s.status),
      "Uncertain or failed job. Reconcile before continuing",
    );
    if (s.status !== "DONE") {
      await query(path, client);
      s = read(path);
    }
    const t = trace(s);
    if (["RUN", "SUBMITTED"].includes(s.status)) return { pending: j.id, used };
    assert(
      s.status === "DONE" && Number.isSafeInteger(t.credits) && t.credits >= 0,
      "Failed or unconfirmed consumption. Stop",
    );
    used += t.credits;
    assert(
      used <= batch.creditLimit,
      "Reported credits exceeded estimate limit",
    );
  }
  return { completed: batch.jobs.length, used };
}
// Selection is explicit. Never let a metric promote a candidate.
export function select(file) {
  const { assets } = read(file),
    seen = new Set();
  assert(Array.isArray(assets) && assets.length, "Expected assets");
  return assets.map(({ id, pick, candidates, reason }) => {
    assert(
      typeof id === "string" &&
        id &&
        !seen.has(id) &&
        typeof reason === "string" &&
        reason.trim(),
      "Unique ID and selection reason required",
    );
    seen.add(id);
    const matches = candidates.filter((x) => x.version === pick);
    assert(
      matches.length === 1 && matches[0].approved === true,
      "Select exactly one approved candidate",
    );
    const c = matches[0];
    assert(
      digest(readFileSync(resolve(dirname(file), c.file))) === c.sha256,
      "Changed candidate " + id,
    );
    return {
      id,
      version: pick,
      file: c.file,
      sha256: c.sha256,
      reason,
      materialClass: c.materialClass ?? null,
    };
  });
}
