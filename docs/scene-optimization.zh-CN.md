# 保留交互结构的场景压缩

使用 glTF Transform 4.5.1。`scene` 档保留物体和材质命名、父子层级、动画片段及贴图原始字节；不执行全局 flatten、join、palette、instance 或减面，不重新编码已优化贴图。

```sh
hunyuan3d asset optimize --input scene.glb --out scene-meshopt.glb --profile scene --compression meshopt
hunyuan3d asset optimize --input scene.glb --out scene-draco.glb --profile scene --compression draco
```

流程为 unpartition、限定 Accessor/Texture 的 dedup、resample、限定资源类型的 prune、sparse，最后执行指定编码。位置与 UV 量化为16位，法线12位。默认仍为原有 copy 档；已有 web 档不变。输入和输出不得同路径。

本流程不承诺固定压缩率，也不保证逐顶点字节一致（编码存在量化）。必须检查命名映射、动画、透明边缘和目标应用播放。动画关键帧重采样需对比视觉。压缩后的文件大小不是 GPU 显存占用。

2026-10-29 松饼下午茶对照：相同512 JPG/PNG TinyPNG贴图及源文件，旧 Meshopt 3,724,900 字节，新 Meshopt 3,724,516 字节；旧 Draco 4,313,576 字节，新 Draco 4,308,204 字节。保留原网页交付版本，候选单独留存。
