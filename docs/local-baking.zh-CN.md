# 本地烘焙与几何对照

使用已安装的 Blender（本流程实测 Blender 5.2；需支持 Cycles、`Linear Rec.709` 与 Principled 的 `Transmission Weight` 输入）。这些命令不登录、不访问生成接口、不消耗生成额度。

## 先做代表性物体的小样

`bake.json` 中的路径相对于该 JSON，`objects` 是当前 Blender 场景中的准确网格名称：

```json
{
  "input": "scene.blend",
  "objects": ["asset_003__mesh_01"],
  "recipe": "diffuse-emission",
  "resolution": 1024,
  "samples": 128,
  "margin": 16,
  "device": "CPU"
}
```

```sh
hunyuan3d asset bake bake.json --out bake-sofa
hunyuan3d asset bake bake.json --out bake-sofa --resume
```

默认配方分别烘焙漫反射的直接光、间接光与颜色，以及发光；在线性浮点空间相加，再以 Standard/sRGB 输出 PNG。它适合静态不透明的漫反射资产，不含镜面反射与透射，不能承诺完全还原所有 Cycles 材质。金属、透射、透明度连接、自定义节点组、带修改器或变形的网格会拒绝处理，需专门方案。该命令不自动制作白模；白模应由另一个保留相同布局、设置中性材质的源文件分别烘焙。

`recipe` 还支持 `combined` 综合通道与 `albedo` 仅颜色，便于同一相机和几何上的对照。曾在一个场景中观察到 Combined 产生明显暗缝，而分通道消除了暗缝；这是经对照验证的条件性替代方案，不代表所有场景或 Blender 版本都有同一问题。

`device` 可指定 CPU、METAL、CUDA、OPTIX、HIP、ONEAPI；显卡不可用时明确失败，不静默改设备。建议先完成小样，再扩大 objects。交付贴图最大 1024，每个物体单独一张图，不重新展开 UV，不减面，不更改原 `.blend`。所有源材质在整批烘焙中保持参与光照，避免逐个替换成发光材质后污染后续间接光。

输出 `bake-request.json`、`bake-report.json` 及按索引命名的 PNG；报告把准确对象名映射到贴图、UV 和 SHA-256。只有源文件、参数、烘焙脚本、Blender 版本和外部图像/库一致，且已完成贴图哈希匹配时才复用缓存。中断后用 `--resume`；更改输入或参数请使用新输出目录。异常终止遗留 `.bake.lock` 时，确认没有进程在使用该目录后才手动移除锁。每张图保存后释放浮点缓存；磁盘检查是最低容量检查，不是 Blender 总内存或交换空间保证。

该工具只生成贴图，不自动接入网页、生成 GLB 或判定视觉通过。贴图输出已经过显示变换，接入 Unlit 时不要再次打光或应用同一色调映射。保留原始贴图，再另做压缩；检查 UV 边缘、灯罩、接触阴影、纯白/彩色和侧面。透明照片等需要另行保留原 alpha，不能用本工具的不透明结果替换。

## 确认烘焙没有改变形状

在压缩前的两个静态 GLB 导出之间运行：

```sh
hunyuan3d asset compare --before source.glb --after baked.glb
```

该命令比对默认场景中所有命名节点的层级、局部变换、索引和全部顶点属性（含 UV/法线），按实际放置实例统计三角形；忽略材质、贴图变化。相等退出 0，不相等退出 1，输入错误退出 2。它要求节点名称唯一、静态三角网格与未压缩输入；重排索引或量化的视觉等价模型也可能判为不同，不能用它替代压缩后的浏览器验收。
