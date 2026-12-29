import sharp from "sharp";
import { decode } from "./studio-optimize.js";
import { assert } from "./request.js";

export async function difference(a, b) {
  const raw = (x) =>
    sharp(x)
      .resize(512, 512, { fit: "contain", background: "#fff" })
      .flatten({ background: "#fff" })
      .toColourspace("srgb")
      .raw()
      .toBuffer();
  const [x, y] = await Promise.all([raw(a), raw(b)]);
  const tiles = new Float64Array(256);
  let total = 0,
    dark = 0,
    bright = 0;
  for (let i = 0; i < x.length; i += 3) {
    const d =
      (Math.abs(x[i] - y[i]) +
        Math.abs(x[i + 1] - y[i + 1]) +
        Math.abs(x[i + 2] - y[i + 2])) /
      3;
    total += d;
    const k = i / 3;
    tiles[Math.floor(k / 16384) * 16 + (k % 512 >> 5)] += d / 1024;
    if (Math.max(y[i], y[i + 1], y[i + 2]) < 15) dark++;
    if (Math.min(y[i], y[i + 1], y[i + 2]) > 250) bright++;
  }
  return {
    error: total / 262144,
    worstTile: Math.max(...tiles),
    darkPixels: dark,
    whitePixels: bright,
  };
}

export async function inspectMotion(file) {
  const { root } = await decode(file),
    flags = [],
    clips = [];
  for (const node of root.listNodes()) {
    const s = node.getScale().map(Math.abs);
    if (
      node.getName().match(/^asset_\d+$/) &&
      Math.max(...s) - Math.min(...s) > 1e-4
    )
      flags.push([node.getName(), "nonuniform-placement"]);
    for (const p of node.getMesh()?.listPrimitives() ?? []) {
      const m = p.getMaterial();
      if (m.getAlphaMode() !== "OPAQUE" || m.getDoubleSided())
        flags.push([
          node.getName(),
          m.getAlphaMode(),
          m.getDoubleSided() ? "double-sided" : "single-sided",
        ]);
      if (!p.getAttribute("TEXCOORD_0"))
        flags.push([node.getName(), "missing-uv"]);
    }
  }
  for (const clip of root.listAnimations()) {
    let loopGap = 0,
      maxStep = 0,
      duration = 0,
      spikes = 0;
    const resets = [];
    for (const ch of clip.listChannels()) {
      const s = ch.getSampler(),
        time = s.getInput().getArray(),
        data = s.getOutput();
      const out = data.getNormalized()
        ? Array.from({ length: data.getCount() }, (_, i) =>
            data.getElement(i, []),
          ).flat()
        : data.getArray();
      assert(
        time.length &&
          out.every(Number.isFinite) &&
          time.every((v, i) => Number.isFinite(v) && (!i || v > time[i - 1])),
        "Invalid animation " + clip.getName(),
      );
      duration = Math.max(duration, time.at(-1));
      const cubic = s.getInterpolation() === "CUBICSPLINE",
        stride = out.length / time.length,
        n = cubic ? stride / 3 : stride;
      const start = (i) => i * stride + (cubic ? n : 0);
      function dist(i, j) {
        let minus = 0,
          plus = 0;
        for (let t = 0; t < n; t++) {
          const a = out[start(i) + t],
            b = out[start(j) + t];
          minus += (a - b) ** 2;
          plus += (a + b) ** 2;
        }
        return Math.sqrt(
          ch.getTargetPath() === "rotation" ? Math.min(minus, plus) : minus,
        );
      }
      loopGap = Math.max(loopGap, dist(0, time.length - 1));
      const speeds = [];
      for (let j = 1; j < time.length; j++) {
        const d = dist(j - 1, j);
        maxStep = Math.max(maxStep, d);
        speeds.push(d / (time[j] - time[j - 1]));
      }
      const sorted = speeds.filter((x) => x > 1e-5).sort((a, b) => a - b);
      if (
        sorted.length > 5 &&
        sorted.at(-1) > 20 * sorted[Math.floor(sorted.length / 2)] &&
        sorted.at(-1) > 1
      ) {
        const scale = clip
          .listChannels()
          .find(
            (c) =>
              c.getTargetNode() === ch.getTargetNode() &&
              c.getTargetPath() === "scale",
          )
          ?.getSampler();
        const indices = speeds.flatMap((x, i) =>
          x > 20 * sorted[Math.floor(sorted.length / 2)] ? [i] : [],
        );
        const tiny =
          scale &&
          scale.getInterpolation() === "LINEAR" &&
          indices.every((i) =>
            [i, i + 1].every(
              (j) =>
                scale.getInput().getScalar(j) === time[j] &&
                scale
                  .getOutput()
                  .getElement(j, [])
                  .every((x) => Math.abs(x) < 0.005),
            ),
          );
        if (tiny)
          resets.push({
            node: ch.getTargetNode().getName(),
            at: indices.map((i) => time[i]),
          });
        else spikes++;
      }
    }
    if (clip.getName().endsWith("__idle") && loopGap > 0.003)
      flags.push([clip.getName(), "check-loop", loopGap]);
    if (spikes) flags.push([clip.getName(), "check-speed", spikes]);
    clips.push({
      name: clip.getName(),
      duration,
      loopGap,
      maxStep,
      spikes,
      resets,
    });
  }
  return { clips, flags };
}
