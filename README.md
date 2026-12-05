
# 林间灰度图像渐进压缩与复核工具

将离线相机灰度画格编码为可渐进读取的 CWV1 文件。原始有效掩码和重点区域在所有渐进层都可读取。完整编码可无损还原观测像素。有限额度按整个封装字节计算，像素误差与系数误差并不总是同向变化，建议使用质量命令核对关心的区域。

## 运行

需要 Node.js 22 或更新版本，以及锁文件中固定的编译依赖。

    npm ci
    npm run build
    npm start

构建后使用 node dist/src/cli.js 查看帮助或运行命令。测试与离线演示分别为 npm test 和 npm run acceptance。`npm run mixed` 运行混合布局对照演示：从同一幅奇数宽画格构造穿过两种布局边界的纹理，在多个额度下比较混合布局、关闭接缝证据的同布局排序与固定布局的字节和跨边界误差，并写出整幅/接缝局部 PGM、report.json、seam-report.json 和 segments.json 到 mixed-demo-out/。

## 图像与配置

图像 JSON 有 width、height、depth、pixels 和可选 regions。像素按行排列，有效值为 0 到位深上限，无观测为 null。每个重点区域是带 id、x、y、width、height、weight 的矩形。矩形从零开始，右侧和下侧不包含在范围内。多个区域可重叠，调度使用最高适用权重。子带支持范围的显示是保守估计。

- pack 写出归档，支持 levels、block、budget。预算至少须能保留画幅大小、区域和有效位图。没有预算时仍受 64 MiB 文件和数据段数量限制，请看返回的 lossless。
- decode 可用 packets 选择解码的前几个完整数据段。trim 把指定层另存完整可读取的文件。preview 裁剪由所选层还原的画格。
- inspect 和 spectrum 分别显示实际归档的段信息及原图子带统计。coverage 显示行列缺测区间和重点区域有效覆盖。
- quality 比较共同观测像素的误差。progress 检查递增的几个数据段边界。profiles 可用多套 levels 与 block 比较同一额度，每套配置另有 name。limits 提供 meanAbsoluteError、maxRegionError、gradientError。
- residual 给出超过阈值的局部误差区域。atlas 生成按小格计算的灰度误差图和对应的有效位图。没有共同像素的格只在掩码中标为缺测。
- import-pgm 支持 P2、P5 灰度图，可附黑白 PGM 掩码。export-pgm 保存灰度图和掩码为不同文件。灰度图里缺测用零占位，记得一起保留掩码。

## 混合布局：同一画格内不同区块使用不同方向与尺度

当同幅上半是平整夜空、下半是细密树皮时，单一 levels/block 配置只能折中。混合布局把画幅划分为一至十六个互不重叠且覆盖全帧的矩形区块（zones），每个区块拥有自己的可逆提升分解深度 `levels`、系数块边长 `block` 和方向 `direction`：

- `uniform`：均匀区，浅分解、大系数块（如夜空 `levels:2,block:32`），细节带排序降权；
- `horizontal`：横向纹理（条纹沿 x 延伸、能量集中在 y 高通带 LH），提升 LH 排序；
- `vertical`：纵向纹理，提升 HL；
- `diagonal`：倾斜纹理，提升 HH；
- `standard`：不做方向加权；`auto` 或省略 direction/levels/block 时，由该区块的观测梯度证据（x/y/两个对角方向的能量、均匀性、六级尺度能量分布）决定方向与建议尺度，缺测像素不参与投票。

混合布局文件（`pack --mix FILE`）示例：

```json
{
  "base": {"levels": 4, "block": 16},
  "zones": [
    {"id": "sky", "x": 0, "y": 0, "width": 97, "height": 20, "direction": "uniform", "levels": 2, "block": 32},
    {"id": "bark-left", "x": 0, "y": 20, "width": 48, "height": 41, "direction": "horizontal", "levels": 4, "block": 10},
    {"id": "bark-right", "x": 48, "y": 20, "width": 49, "height": 41, "direction": "diagonal", "levels": 4, "block": 10}
  ],
  "protect": [
    {"region": "branch-v", "minLevels": 5, "maxBlock": 10},
    {"rect": {"x": 63, "y": 17, "width": 7, "height": 7}, "minLevels": 3}
  ]
}
```

`protect` 引用图像 JSON 中已有的重点区域 `id` 或直接给矩形；与保护范围相交的区块会被抬升到 `minLevels`/压到 `maxBlock`，即操作者规定的不可牺牲细节范围。`pack --budget BYTES` 仍按整个封装字节计算总额度，预算至少要容纳画幅大小、有效位图、区域和混合布局头。没有 `mix` 字段的旧归档与旧固定配置行为和字节完全不变，仍可作为对照。

打包与解码实际支持混合布局：每个区块在自己的局部系数网格上做完整可逆变换，块编号全局连续，封装仍使用原有 CWV1 段帧和位平面编码；完整额度下解码与原始观测逐像素一致（含缺测掩码）。混合布局描述（含每个区块的证据摘要与最终设置）写入归档头的 `mix` 字段，后续 `inspect`、`catalog`、`load` 都能读到。

接缝与跨边界纹理：

- 相邻区块的共享边自动成为 seam（竖直/水平，含沿边区间和两侧区块选择）。重点区域与接缝相交的窄段成为 protected segment，权重取区域 weight；接缝分析只统计两侧都是有效观测的跨边界像素对，靠近接缝的缺测计为 unobserved 并排除在误差之外。
- 调度器对触及同一段接缝的**两侧**系数块同时施加联合证据加成（窄段只加成其支撑覆盖该窄段的块），并按区块方向调整带优先级，避免各块只凭局部误差拿分、边界枝条在限额下被饿死。`encodeMixed` 的 `{seamAware:false,directionRanking:false}` 选项可做同布局消融对照。
- `seam --image FILE --archive FILE [--packets N]` 输出每个接缝的布局相遇说明、各段跨边界梯度 MAE/RMSE/方向反转/缺测对数、两侧相邻块的已交付平面与仍缺平面、已耗字节和首个数据段绝对偏移，用于说明有限额度下复原接缝由哪两个区块的选择相遇造成。
- `segments --archive FILE [--zone ID]` 列出每个数据段的序号、绝对 offset/length/end、块号、位平面、所属区块和方向/层级，验证文件末尾偏移闭合；`inspect --rect X,Y,W,H` 在混合归档上返回分区块/分带覆盖与局部块定位。
- `mix-plan --image FILE [--mix FILE]`：不给 mix 文件时按行梯度能量给出天空/树皮二分建议；给 mix 文件时打印证据解析后的最终布局，可先看证据再定稿配置。

`npm run mixed` 用同一幅 97×61 奇数宽合成画格（平整夜空 + 左横向树皮 + 右倾斜纹理 + 两条穿过布局边界的关键枝条 + 接缝旁缺测）在 3000/6000/10500/16000 字节额度下对比混合接缝感知、混合仅局部排序、固定 levels4/block16 与固定 levels5/block8 的字节和跨边界误差，并写出全幅与接缝局部 PGM。

## 保存与批量复核

save、load、catalog、audit 通过一个本地目录管理图集，按 SHA-256 复用相同二进制数据。相同编号及说明可安全重试。不得在其他写入操作进行中运行 recover。该命令在原进程已退出且图集核对通过时清理遗留写入锁。

distribute 从图像数组读取 id、raster 及可选 weight，在共同额度下为不同画格选取已测量的数据段边界。返回的 offset 和 bytes 给出文件位置与长度。将这份输出和图像数据一起保存，之后用 extract 取出对应单幅。预算试算只评估公开返回的若干真实前缀，误差无法从无观测区域推断。
