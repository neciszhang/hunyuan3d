# 腾讯云 TokenHub 3D

通过 TokenHub 调用 3.6 与 3.6 Flash 时，使用环境变量 TOKENHUB_API_KEY 或 macOS 钥匙串服务 hunyuan3d-tokenhub。不要在命令参数、日志或项目文件中放密钥。原 AI3D SDK 使用独立的 SecretId 和 SecretKey。两种通道不会互相回退。

原生 AI3D Pro 实测模型名列表为 3.0、3.1、3.6。CLI 可用 hunyuan3d validate pro 检查 3.6 的 Normal 请求。模型名被识别仅证明通过版本校验，实际出模、多图能力及价格仍需独立验证。不得套用 Flash 的积分授权。

```sh
hunyuan3d doctor
hunyuan3d hub probe
hunyuan3d hub validate request.json
```

probe 只查 ID 0。返回 JobNotFound 或 JobNotExist 表明查询路由和鉴权可达。validate 检查本地单图或多图 URL 结构，不验证远端文件。TokenHub 与腾讯云 AI3D SDK 为独立通道，用户只指定模型时，付费前确认通道。

```json
{"model":"hy-3d-3.6-flash","views":{"front":"front.png","back":"back.png"},"faceCount":50000,"pbr":true}
```

以上为本地多图草稿，用 `hunyuan3d hub validate-local multiview.local.json` 检查文件与哈希，输出 submittable=false。复刻时对照原任务的视角、图片哈希、生成面数和 PBR。取得授权后使用同组图片的 HTTPS 地址做正式 validate，缺图即停。移动端面数预算在验收源模型后另行处理。

单张正面图可用相对路径（Base64）或 HTTPS URL。多图必须使用服务端可读的 HTTPS 地址，JPG 或 PNG，单边 128–5000。不要传 view_image_base64。Flash 的 multi_view_images 包含 front 及其他视图，每项使用 view_type 和 view_image_url。标准版的正面用 image_url，其他角度用 multi_view_images。对远程图片单独核验内容哈希，禁止擅自公开上传或记录带签名的地址。Normal 模式下 bake_lighting=false，面数为建议值。

仅在明确授权付费且已核对模型、张数、重试、当期计费及剩余预算后运行提交。CLI 不代替账单限额控制。

```sh
hunyuan3d hub submit request.json --state job.json --confirm-spend
hunyuan3d hub status --state job.json
hunyuan3d hub download --state job.json --out source/model.glb
```

状态文件独占创建。超时或无确定结果时保留 unknown_submission，先核对云端记录，禁止更换文件重发。status 和 download 只查询原任务。完成后及时下载，核对 credits、文件哈希和 GLB 结构，保留原图和请求。下载地址不落盘。无有效任务时只能验证本地模拟流程。

[Flash 官方指南](https://cloud.tencent.com/document/product/1823/142355) · [3.6 官方指南](https://cloud.tencent.com/document/product/1823/141364) · [AI3D SDK 专业版](https://cloud.tencent.com/document/api/1804/123447)
