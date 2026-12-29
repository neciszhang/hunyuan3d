// Offline accounting. Only the two CLI state schemas are evidence of consumption.
import {
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, extname } from "node:path";
import { parseArgs } from "node:util";
import { digest } from "./provenance.js";
import { assert } from "./request.js";

export function sessionStamp(id = process.env.CODEX_THREAD_ID) {
  return id ? { sessionHash: digest("hunyuan3d:session:" + id) } : {};
}
const schemas = new Map([
  ["tencent-cloud-ai3d-job.v2", "ai3d"],
  ["tokenhub-3d.v1", "tokenhub"],
]);
const skip = new Set(["node_modules", ".git", ".venv", "__pycache__"]);
function* entries(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isSymbolicLink() || skip.has(item.name)) continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* entries(path);
    else if (item.isFile() && extname(path).toLowerCase() === ".json")
      yield path;
  }
}
function time(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value)
  )
    return NaN;
  return Date.parse(value);
}
const tally = () => ({
  completed: 0,
  reportedJobs: 0,
  credits: 0,
  missingCredits: 0,
  failed: 0,
  pending: 0,
  rejected: 0,
  uncertain: 0,
  conflicts: 0,
});
const valid = (x) => Number.isSafeInteger(x) && x >= 0;
function status(s) {
  switch (s) {
    case "DONE":
    case "completed":
      return "completed";
    case "FAIL":
    case "FAILED":
    case "failed":
      return "failed";
    case "rejected":
    case "REJECTED":
      return "rejected";
    case "SUBMITTED":
    case "RUN":
    case "WAIT":
    case "running":
    case "submitted":
    case "pending":
    case "processing":
      return "pending";
    default:
      return "uncertain";
  }
}
function receipt(j, provider, key) {
  const native = provider === "ai3d";
  const rawId = native ? j.jobId : j.id;
  const id = typeof rawId === "string" && rawId.trim() ? rawId : null;
  const request =
    native &&
    j.kind === "convert" &&
    typeof j.requestId === "string" &&
    j.requestId;
  const identity = id ? "job:" + id : request ? "request:" + request : null;
  const credit = native ? j.result?.ResultCreditConsumed : j.credits;
  const model = native ? (j.requestedModel ?? j.model) : j.model;
  return {
    key: provider + ":" + (identity ?? "unconfirmed:" + key),
    provider,
    identified: !!identity,
    state: status(j.status),
    credit,
    model:
      typeof model === "string" && /^(hy-3d-)?\d+\.\d+(-flash)?$/.test(model)
        ? model
        : null,
    created: time(j.createdAt),
    session: j.sessionHash,
  };
}
function count(group, state, credit) {
  group[state]++;
  if (valid(credit)) {
    group.reportedJobs++;
    group.credits += credit;
    assert(valid(group.credits), "Credit total out of range");
  } else if (state === "completed") group.missingCredits++;
}

export function credits(
  paths,
  { since, until, session, details = false } = {},
) {
  assert(paths.length, "Provide job state files or a project directory");
  const lo = since === undefined ? -Infinity : time(since),
    hi = until === undefined ? Infinity : time(until);
  assert(lo < hi, "Use ordered ISO timestamps with a time zone");
  assert(
    session === undefined || session === "current",
    "Use --session current",
  );
  const filter = session && sessionStamp().sessionHash;
  assert(
    !session || filter,
    "No CODEX_THREAD_ID. Use a directory or date range.",
  );
  const result = {
    scope: {
      since: since ?? null,
      until: until ?? null,
      session: session ?? null,
    },
    total: tally(),
    byProvider: { ai3d: tally(), tokenhub: tally() },
    byRequestedModel: [],
    duplicates: 0,
    unscoped: 0,
    excluded: 0,
    invalidJson: 0,
    oversized: 0,
    billingDeduction: null,
  };
  const groups = new Map(),
    models = new Map(),
    files = new Set();
  if (details) result.jobs = [];
  for (const path of paths) {
    const root = realpathSync(path),
      single = statSync(root).isFile();
    for (const f of single ? [root] : entries(root)) {
      if (files.has(f)) continue;
      files.add(f);
      if (statSync(f).size > 16 * 1024 * 1024) {
        assert(!single, "State exceeds 16 MiB");
        result.oversized++;
        continue;
      }
      let data;
      try {
        data = JSON.parse(readFileSync(f, "utf8"));
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        assert(!single, "Invalid state JSON");
        result.invalidJson++;
        continue;
      }
      const provider = schemas.get(data?.schema);
      if (!provider) {
        assert(!single, "Expected native AI3D or TokenHub job state");
        continue;
      }
      const row = receipt(data, provider, f);
      if (!groups.has(row.key)) groups.set(row.key, []);
      groups.get(row.key).push(row);
    }
  }
  for (const [key, items] of groups) {
    const { provider, identified } = items[0];
    const unique = (field) =>
      Array.from(
        new Set(
          items
            .map((x) => x[field])
            .filter((x) => x != null && !Number.isNaN(x)),
        ),
      );
    const times = unique("created"),
      sessions = unique("session");
    if ((session && !sessions.length) || ((since || until) && !times.length)) {
      result.unscoped++;
      continue;
    }
    if (
      (session && !sessions.includes(filter)) ||
      ((since || until) && !times.some((x) => x >= lo && x < hi))
    ) {
      result.excluded++;
      continue;
    }
    const amounts = unique("credit"),
      modelsSeen = unique("model"),
      states = unique("state");
    const terminal = states.filter((x) =>
      ["completed", "failed", "rejected"].includes(x),
    );
    const conflict =
      amounts.length > 1 ||
      amounts.some((x) => !valid(x)) ||
      terminal.length > 1 ||
      modelsSeen.length > 1 ||
      sessions.length > 1 ||
      times.length > 1;
    const state = conflict
      ? "conflicts"
      : !identified && terminal[0] !== "rejected"
        ? "uncertain"
        : (terminal[0] ??
          (states.includes("pending") ? "pending" : "uncertain"));
    const amount =
      !conflict && identified && ["completed", "failed"].includes(state)
        ? (amounts[0] ?? null)
        : null;
    const model = modelsSeen.length === 1 ? modelsSeen[0] : null;
    const name = provider + ":" + model;
    if (!models.has(name))
      models.set(name, { provider, requestedModel: model, ...tally() });
    for (const group of [
      result.total,
      result.byProvider[provider],
      models.get(name),
    ])
      count(group, state, amount);
    result.duplicates += items.length - 1;
    if (details)
      result.jobs.push({
        key: identified ? digest(key).slice(0, 16) : null,
        provider,
        requestedModel: model,
        status: state,
        credits: amount,
        createdAt: times.length === 1 ? new Date(times[0]).toISOString() : null,
        copies: items.length,
      });
  }
  result.byRequestedModel = Array.from(models.values()).sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
  if (details)
    result.jobs.sort(
      (a, b) =>
        String(a.createdAt).localeCompare(String(b.createdAt)) ||
        String(a.key).localeCompare(String(b.key)),
    );
  return result;
}
export function creditCommand(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      since: { type: "string" },
      until: { type: "string" },
      session: { type: "string" },
      details: { type: "boolean" },
      out: { type: "string" },
    },
  });
  const report = credits(positionals, values);
  if (values.out)
    writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  return report;
}
