import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { resolve } from "node:path";
import { assert } from "./request.js";
function snapshot(doc) {
  const nodes = new Map();
  let triangles = 0;
  const scene = doc.getRoot().getDefaultScene();
  assert(scene, "a default scene is required");
  scene.traverse((n) => {
    assert(
      n.getName() && !nodes.has(n.getName()),
      "reachable nodes require unique nonempty names",
    );
    assert(
      !n.getSkin(),
      "skinned meshes are not supported by exact static comparison",
    );
    const primitives =
      n
        .getMesh()
        ?.listPrimitives()
        .map((p) => {
          assert(
            p.getMode() === 4 && p.listTargets().length === 0,
            "only static TRIANGLES primitives are supported",
          );
          const attrs = Object.fromEntries(
            p
              .listSemantics()
              .sort()
              .map((k) => [
                k,
                {
                  type: p.getAttribute(k).getType(),
                  componentType: p.getAttribute(k).getComponentType(),
                  normalized: p.getAttribute(k).getNormalized(),
                  values: Array.from(p.getAttribute(k).getArray()),
                },
              ]),
          );
          const indices = p.getIndices()
            ? Array.from(p.getIndices().getArray())
            : null;
          triangles +=
            (indices?.length ?? p.getAttribute("POSITION").getCount()) / 3;
          return { indices, attributes: attrs };
        }) ?? [];
    nodes.set(n.getName(), {
      parent: n.getParentNode()?.getName() ?? null,
      matrix: n.getMatrix(),
      primitives,
    });
  });
  assert(
    doc.getRoot().listAnimations().length === 0,
    "animated files require animation-aware review",
  );
  return { nodes, triangles };
}
export async function compareGeometry(before, after) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  let a, b;
  try {
    a = snapshot(await io.read(resolve(before)));
    b = snapshot(await io.read(resolve(after)));
  } catch (e) {
    throw Error(
      `Compare requires readable uncompressed static exports: ${e.message}`,
    );
  }
  const changes = [];
  for (const name of new Set([...a.nodes.keys(), ...b.nodes.keys()])) {
    const x = a.nodes.get(name),
      y = b.nodes.get(name);
    if (!x || !y) {
      changes.push({ node: name, kind: x ? "removed" : "added" });
      continue;
    }
    if (
      x.parent !== y.parent ||
      JSON.stringify(x.matrix) !== JSON.stringify(y.matrix)
    )
      changes.push({ node: name, kind: "transform-or-parent" });
    if (JSON.stringify(x.primitives) !== JSON.stringify(y.primitives))
      changes.push({ node: name, kind: "topology-or-attributes" });
  }
  return {
    equal: changes.length === 0,
    beforeTriangles: a.triangles,
    afterTriangles: b.triangles,
    changes,
    scope:
      "Exact static default-scene node hierarchy, transforms, topology and all vertex attributes. Materials/textures excluded. Reindexed or quantized equivalents can differ; visual fidelity is not certified.",
  };
}
