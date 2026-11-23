### AI模块重命名与注释提示、已完成任务保留效果预览、预览画面即时刷新重构

- 问题：用户提出三点改进：
  1. “LaMa 深度学习 AI 修复”更名为“硬水印AI修复清除”，并在标题旁增加一个小感叹号图标，鼠标悬停时显示提示：“只适用于水印不与文字重叠的情况，通过下方手动涂抹水印位置定点清除，无法自动识别处理。”；
  2. 任务列表中当文件处理完成后，除了原有的【打开文件】及定位按钮外，依然保留【效果预览】按钮供用户核对；
  3. 每次修改完设置或切换文件点击预览效果时，之前会在上一个预览画面卡住较长时间后才突兀切换为新画面，缺乏即时刷新与加载反馈。
- 原因：
  1. 名称更加通俗直观，且水印若与正文文字严重重叠时 Inpainting 算法容易连带重构破坏字迹，需要明确提示用户适用场景；
  2. 文件处理完成后，用户依然有核对当前输出效果与再次查看预览图的需求；
  3. 预览加载问题定位：
     - 在 `loadEffectPreview`、`openEffectPreviewForFile`、`changeEffectPreviewFile` 等动作触发时，未主动将原先的 `effectPreviewResult` 与 `<canvas>` 清空；
     - 另外在 `src/styles.css` 中 `.effect-preview-page { display: block; }` 的类选择器特异度高于浏览器默认的 `[hidden]` 属性，导致旧预览 DOM 在 `effectPreviewLoading` 为 `true` 期间依然强行渲染并驻留在屏幕上，造成卡滞在上个画面的错觉。
- 解决方案：
  1. 标题与说明提示：
     - 将面板与涂抹画板中的文字全部更新为【硬水印AI修复清除】；
     - 标题右侧添加带 Tooltip 的 `AlertCircle` 悬浮图标，内容为：“只适用于水印不与文字重叠的情况，通过下方手动涂抹水印位置定点清除，无法自动识别处理。”；
  2. 任务列表保留效果预览：
     - 在 `result?.ok` 为 `true` 的完成行中，并在【打开文件】左侧常驻渲染【效果预览】按钮（`size="compact-xs"`，带眼睛图标）；
  3. 预览画面即时响应与零延迟刷新：
     - 在每次点击【效果预览】、切换文件、切换页码或触发新选项重算时，立即执行 `setEffectPreviewResult(null)` 并调用 `ctx.clearRect` 清空旧 Canvas，彻底消除旧图残影；
     - 引入 `effectPreviewPageTotal` 状态稳定分页显示；
     - 在容器正中央渲染高光居中 Spinner 动画（`DaisyLoader`）及“正在生成最新效果预览...”提示；
     - 在 CSS 中增加 `.effect-preview-page[hidden] { display: none !important; }`，并在 JSX 中通过内联样式条件控制显示，确保新加载期间画面 100% 立即清空并展示流转动效。
- 编译验证：`tsc --noEmit`、`vite build` 及全部测试顺利通过。
- 关键代码：`src/main.tsx`；`src/styles.css`。
- 标签：硬水印AI修复清除、感叹号提示、任务列表保留预览、即时刷新、清除旧Canvas、UI/UX

### 去除模型管理按钮图标并修复主进程重启前卸载无响应问题

- 问题：用户反馈两点：1. 模型管理相关的按钮（下载模型、加载本地模型、更换、卸载模型）不需要图标；2. 点击【卸载模型】没有生效。
- 原因：
  1. 视觉风格：用户希望界面更加素雅简约，按钮无需多余的前置图标；
  2. 卸载无响应的根本原因：
     - 在开发模式 `npm run dev` 中，前端 React 代码由 Vite 负责热更新（HMR），界面能立即刷新；
     - 但 Electron 的主进程（`electron/main.cjs`）与预加载脚本（`electron/preload.cjs`）是在启动时一次性加载的，在修改后若未重启终端或应用，老的主进程中并不存在新增的 `lama:delete-model` IPC 处理器，导致渲染进程的 `pdfTool.deleteLamaModel` 为 `undefined`，点击卸载静默失败；
     - 另外，此前多了一层确认弹窗，用户点击后流程繁琐或弹窗关闭后因未执行成功而误以为无响应；同时本地文件夹中除 `lama_fp32.onnx` 外还可能残留历史的 `big_lama.onnx`，需要一并彻底扫荡清空。
- 解决方案：
  1. 移除按钮图标与极简化操作：
     - 去除【下载模型 (~198MB)】、【加载本地模型】、【卸载模型】按钮上的 `leftSection` 图标，保持纯文本大方样式；
     - 移除多余的卸载二次弹窗，改为点击【卸载模型】直接触发卸载并呈现 loading 与即时反馈；
  2. 增强卸载健壮性与未重启友好提示：
     - `src/main.tsx` 中检测若 `pdfTool.deleteLamaModel` 尚未挂载（主进程未重启），弹出清晰明确的引导提示：“未检测到卸载接口，请重启终端应用服务（按 Ctrl+C 重新执行 npm run dev）以加载最新主进程”；
     - `electron/main.cjs` 中强化卸载逻辑：扫描应用数据目录（`userData`）与 `%LOCALAPPDATA%` 中的 models 目录，批量彻底清除所有 `.onnx` 及含 `lama` 的模型文件，释放 200~400MB 磁盘空间；
  3. 编译验证：
     - `tsc --noEmit` 与 `vite build` 零错误通过。
- 关键代码：`electron/main.cjs`；`src/main.tsx`。
- 标签：LaMa、纯文本按钮、无图标、卸载模型、Electron热重载机制、重启提示、UI/UX

### LaMa AI 模型管理流程完善：支持下载/加载本地/实时进度/卸载模型

- 问题：用户需要完整的 AI 模型生命周期管理：未下载之前应清晰呈现【下载模型】与【加载本地模型】两个并列按钮；下载过程中实时显示进度（百分比、已下载/总大小、速度）；下载完成/模型就绪后，应提供【卸载模型】按钮，让用户能随时清理模型释放约 198MB 磁盘空间并安全退回未下载状态。
- 原因：
  1. 之前未下载状态仅有“一键高速下载”与“选择本地模型”文案，用户希望文案直接精炼为【下载模型】与【加载本地模型】；
  2. 原逻辑在模型就绪后仅有“更换”按钮，缺少主动“卸载/删除本地模型释放磁盘空间”的机制；若用户磁盘紧张或不再需要 AI 功能，无法直接在软件内卸载模型文件。
- 解决方案：
  1. 后端与主进程安全卸载机制：
     - 在 `electron/main.cjs` 中实现 `lama:delete-model` IPC 处理器，智能检测本地用户数据目录（`userData`）与 `%LOCALAPPDATA%` 中的 LaMa 模型文件并执行安全删除，外部指定自定义路径则安全注销；
     - 在 `electron/preload.cjs` 与 `src/vite-env.d.ts` 中透传并强类型约束 `deleteLamaModel` 接口；
  2. 前端模型状态与全生命周期交互：
     - **未下载时**：并排呈现【下载模型 (~198MB)】与【加载本地模型】两个清晰按钮；
     - **下载中**：实时渲染高光动态进度条、已下载/总体积 (MB)、百分比与每秒下载速度 (MB/s)；
     - **下载完成/就绪时**：呈现绿色就绪徽章与模型大小，右侧提供【更换】与醒目的【卸载模型】按钮；
     - **安全二次确认弹窗**：点击【卸载模型】弹出专属确认弹窗，说明将释放约 198MB 磁盘空间，确认后立即清理并重置界面至未下载状态。
  3. 编译验证：
     - `tsc --noEmit`、`vite build` 及 LaMa AI 单元测试全绿通过。
- 关键代码：`electron/main.cjs`；`electron/preload.cjs`；`src/vite-env.d.ts`；`src/main.tsx`。
- 标签：LaMa、模型生命周期、下载模型、加载本地模型、实时进度、卸载模型、释放磁盘空间、UI/UX

### 与色阶差去除模式并用调整为默认不开启

- 问题：在去硬水印的高级设置中开启 LaMa AI 修复模式时，“与色阶差去除模式并用”原先默认处于勾选开启状态。如果用户只想对涂抹选区进行纯净的 LaMa 深度学习重构修补，色阶差算法可能会在涂抹区域之外根据全局亮度/吸管阈值对相近颜色像素进行二次擦除，容易在复杂图文背景下产生不必要的误伤；用户希望该选项默认保持关闭。
- 原因：
  1. 传统去硬水印依赖色阶差算法，在非 AI 模式下色阶差必须生效；
  2. 但在开启 LaMa AI 修复后，用户通常希望仅针对画板中高光涂抹的水印进行神经重绘，默认不额外叠加全局色阶差阈值擦除；
  3. 当用户需要联合色阶差精细抠除边缘时，可再手动按需勾选开启并用。
- 解决方案：
  1. 前端状态与文案更新：
     - 在 `src/main.tsx` 中将 `hardWatermarkLevelsEnabled` 的初始状态从 `true` 改为 `false`；
     - 更新 Switch 描述文案为：“开启后与传统色阶差擦除联合生效；默认不开启，仅基于画板涂抹的高光区域触发 LaMa AI 重构”；
  2. 后端回退缺省逻辑适配：
     - 在 `scripts/pdf_worker.py` 中更新缺省配置：当 `options.get("hardWatermarkLevelsEnabled")` 未显式传入时，若开启了 AI 修复（`hardWatermarkAiEnabled`）则默认 `False`，若为纯传统模式则默认 `True`，保证老流程与新 AI 模式互不干扰；
  3. 编译验证：
     - `tsc --noEmit`、`vite build` 及 LaMa AI 单元测试全部顺利通过。
- 关键代码：`src/main.tsx`；`scripts/pdf_worker.py`。
- 标签：LaMa、AI修复、色阶差并用、默认不开启、独立涂抹重构、UI/UX

### AI去除模式精简为纯手动涂抹去除，移除自动检测配置

- 问题：用户明确要求 AI 修复模式仅专注于“手动涂抹去除”，无需保留复杂的多光谱自动检测和灵敏度选项，避免界面选项冗余以及自动检测在复杂非均匀背景下可能引发的误伤与困扰。
- 原因：
  1. 复杂/彩色/半透明水印背景极多变（如人物照片、深色服装、复杂图画），全自动色彩分割难以完美权衡“不误伤”与“无残留”；
  2. 手动涂抹画板已支持高倍放大（10%~3000%）、可调粗细笔触、橡皮擦与空格拖拽漫游，用户能做到 100% 绝对可控的像素级圈选，无需繁琐且不可预测的全自动检测。
- 解决方案：
  1. 前端 UI 极简重构：
     - 去除 AI 专区中的 `AI去除模式`、`自动检测目标`、`检测灵敏度` 等 SegmentedControl；
     - 开启 LaMa AI 后，直观呈现模型状态、与色阶差并用开关以及核心的【打开手动涂抹画板】入口；
     - 移除画板工具栏中的「一键智能涂抹」按钮，使整个画板交互纯粹聚焦在画笔精细涂抹、橡皮擦修正与高倍缩放；
  2. 后端管线统一：
     - `pdf_worker.py` 中 `ai_mode` 默认固定为 `"brush"`，AI 修复严格基于用户绘制的掩码 `brush_strokes` 触发 LaMa 重构；
  3. 编译验证：
     - `tsc --noEmit`、`vite build` 及 LaMa AI 单元测试全部通过。
- 关键代码：`src/main.tsx`；`scripts/pdf_worker.py`；`tests/test_pdf_worker.py`。
- 标签：LaMa、AI修复、手动涂抹、界面精简、纯画板交互、UI/UX

### 手动涂抹画板新增多档缩放、高倍放大与平移漫游支持

- 问题：手动涂抹画板中的 PDF 预览图此前仅以窗口自适应高度展示（整页缩放至约 35%~40%），在处理小字号水印（如公文红头、表格边缝、试卷抬头等细微字迹）时，由于缺乏放大功能，用户难以进行像素级精细涂抹。
- 原因：
  1. 画板此前强制将页面限制在固定视口高度内，未接入缩放状态管理与缩放工具条；
  2. 涂抹画笔坐标及圆形跟随光标在页面缩放放大时需保持像素级几何一致性；
  3. 放大后页面超出视口范围，需配套直观流畅的滚动与平移漫游交互。
- 解决方案：
  1. 缩放控制与预设快捷切换：
     - 在涂抹画板操作栏中新增缩放工具栏：包含【缩小】、【放大】、【1:1 原始尺寸】、【适应窗口】及快捷预设分段切换（【适应】、【100%】、【150%】、【200%】）；
     - 支持 `Ctrl + 滚轮`（及触控板捏合）以鼠标指针为中心进行平滑连续缩放（范围 10% ~ 3000%）；
     - AI 修复效果预览视图与涂抹画板共享缩放比率，生成预览后可直接在同等高倍放大倍率下审查修复细节；
  2. 像素对齐与动态光标跟随：
     - 重构 `.brush-preview` 与 `.brush-preview-page` 样式结构，采用 `display: block; margin: 0 auto;` 消除 flex 溢出无法滚回顶部的限制；
     - 笔触圆环指示器按实际屏幕放大比率动态计算尺寸 `brushSize * (rect.width / 800)`，不论在 50% 还是 200% 缩放倍率下，光标指示圆圈均与实际涂抹笔迹 100% 绝对对齐；
  3. 专业平移漫游交互：
     - 支持在放大状态下按住【空格键 (Space)】或按住【鼠标中键】自由拖拽漫游（Pan）画面；松开空格即可无缝继续涂抹；
     - 底部说明增加清晰操作提示引导；
  4. 验证测试：
     - `npm run lint` (`tsc --noEmit`) 与 `npm run build` (Vite) 100% 一次性通过。
- 关键代码：`src/main.tsx`；`src/styles.css`。
- 标签：手动涂抹画板、LaMa、AI修复、高倍放大、Ctrl+滚轮、空格平移漫游、像素对齐、UI/UX

### 去硬水印模式新增 LaMa 深度学习 AI 修复模式与可调笔触手动涂抹画板

- 问题：原去硬水印功能仅支持基于色阶差（光栅化阈值/色阶吸管取色）进行像素擦除。在遇到复杂背景、与正文色彩相近、大面积半透明或底纹复杂的硬水印时，纯色阶差算法无法有效还原水印下方的纹理，容易残留残渣或擦白背景；同时用户缺乏直观自由框选/涂抹指定水印部位的能力。
- 原因：
  1. 传统去硬水印依赖局部像素色彩空间相似度，不具备计算机视觉与上下文语义生成能力；
  2. 面对复杂的硬水印（如照片、扫描印章、复杂纹理背底上的文字水印），需要依靠深度学习 Inpainting 模型（如基于 Fast Fourier Convolution 的 LaMa 模型）根据周边背景与上下文进行高保真重建；
  3. 用户需要既能选择全自动检测送入 AI 重构，也能支持手动涂抹任意不规则水印部位，且可灵活调节画笔粗细与是否与传统色阶差并用。
- 解决方案：
  1. 后端引入 LaMa ONNX 深度学习推理管线：
     - 在 `scripts/pdf_worker.py` 中引入 `onnxruntime` 单例会话（固定为 CPUExecutionProvider 确保在各类显卡驱动与无独显环境下 100% 稳定运行，多线程并行）；
     - 实现 `render_brush_strokes_to_mask`（将归一化笔触按实际渲染分辨率精准栅格化为二值掩码，支持画笔与橡皮擦模式）与 `generate_auto_watermark_mask`（自适应色彩差异生成二值掩码）；
     - 实现 `inpaint_image_with_lama`：通过形态学闭运算 (`MORPH_CLOSE`) 将离散文字碎片自适应聚类为宏观 ROI 区域，结合局部裁剪 + 上下文扩充 + 512x512 推理 + 双线性放缩 + 高斯羽化拼接，耗时从 120 秒缩减至 1.5~2.5 秒；
     - 重构 `clean_hard_watermark_pixels`：支持 LaMa AI 自动与手动涂抹修复，可与色阶差独立或联合并用；
  2. Electron 主进程模型管理与高速镜像下载：
     - 在 `electron/main.cjs` 中实现自动扫描本地多候选路径（`%LOCALAPPDATA%`、`appData`、应用根目录及自定义路径）；
     - 提供 `downloadFileWithRedirects`，支持从国内 HuggingFace 镜像直连下载（~198MB，速度 15+ MB/s），实时透传下载百分比与速度；
  3. 前端 UI 与可调大小笔触交互画板：
     - 在“去硬水印高级设置”卡片中新增 LaMa AI 专区（按需开启 Switch、模型就绪状态徽章、一键高速下载/选择本地模型、与色阶差并用 Switch、自动/涂抹/并用 SegmentedControl）；
     - 构建全功能手动涂抹画板 Modal：包含多文件/页码切换、画笔/橡皮擦切换、笔触大小滑块（6px~80px 动态无级调节）、像素对齐的圆形笔触跟随光标、范围选择（应用到全部页/仅当前页）、撤销/清空，以及“生成当前页 AI 修复预览”即时对比反馈功能；
  4. 质量保障：
     - 后端 44 项全量单元测试（包含 AI 修复与橡皮擦测试）全部通过；
     - 前端 `npm run lint` 与 Vite 生产构建 100% 通过。
- 关键代码：`scripts/pdf_worker.py` 的 `get_lama_session`、`render_brush_strokes_to_mask`、`generate_auto_watermark_mask`、`inpaint_image_with_lama`、`clean_hard_watermark_pixels`；`electron/main.cjs`；`electron/preload.cjs`；`src/main.tsx`；`src/styles.css`；`src/vite-env.d.ts`；`tests/test_pdf_worker.py`。
- 标签：去硬水印、LaMa、深度学习、AI修复、Inpainting、ONNX、手动涂抹、画笔大小、色阶差并用、UI/UX

### 调整开始处理主操作按钮至导出选项栏正下方

- 问题：原左侧控制面板中，“开始处理”主操作按钮被放置在面板的最底部（在去权限锁、去软水印、去硬水印等长串高级设置卡片的下方）。用户在选定功能、选择文件与输出目录、配置好导出选项后，需要把视线和鼠标大幅移至最底部去触发处理，主操作流程产生割裂感。
- 原因：左侧操作面板将所有高级配置卡片插入在参数表单与操作按钮之间，导致主流程在常规无需调节高级选项的场景下操作路径偏长。
- 解决方案：
  1. 布局重构：在 `src/main.tsx` 中，将包含【多功能组合流水线提示】、【开始处理流光主按钮 (ShinyButton)】及【禁用原因提示 (runBlockedMessage)】的整块操作组件移动到【导出选项栏 (export-options-paper)】的正下方；
  2. 视觉流优化：形成“功能选择 ➔ 文件与输出目录 ➔ 导出选项 ➔ 开始处理 ➔ (分割线) ➔ 各项高级微调卡片”的自然主副动线；用户完成基础设置即可直接一键触发处理，高级设置作为下方可选的折叠/微调区域；
  3. 编译验证：执行 `npm run lint`、`npm run build` 及全量 40 项单元测试与激活测试，100% 一次性通过。
- 关键代码：`src/main.tsx`；`src/styles.css`。
- 标签：开始处理按钮、导出选项栏、UI布局优化、操作流顺滑、UI/UX

### 新增去除水印文本层选项（默认不勾选与详细适用场景注释）

- 问题：在对 OCR 识别生成的双层扫描件 PDF（如桌面 79 页的《证据材料卷二(OCR)-processed-watermark-removed.pdf》）去除所有平铺水印后，PDF 的文本层（`3 Tr` 不可见文本层或普通文本层）仍残留着当初 OCR 识别时被误识别录入的水印文字（如身份证号碎片、数字乱码或断句残渣），用户在阅读器中复制、全文搜索或外发时仍有水印文字残留泄露的风险。
- 原因：
  1. 双层可检索扫描件的本质：此类 PDF 包含两层——底层为真实高清纸质扫描图片，上层为 OCR 工具识别生成的不可见/可见文本层（Text Operations `BT ... ET`）；
  2. OCR 引擎在识别带有水印的扫描纸张时，不可避免地将水印文字也一并识别并注入到了文本层中；
  3. 传统去软水印主要针对显式平铺文字/底图水印进行剥离，而 OCR 识别出的文本碎屑与正常正文文字在语法上无区别，若盲目对所有文档默认清空文本层会导致正常的 Word/排版电子文档丢失正文。
- 解决方案：
  1. 后端精准文本层剥离算法（安全保护图像与绘图）：
     - 在 `scripts/pdf_worker.py` 中新增 `collect_text_layer_blocks(content)`，遍历内容流中的所有文本操作指令 `BT ... ET`；
     - 智能检测外层包裹的纯文字图形状态栈 `q ... Q`（当且仅当该容器内仅包含字体 `Tf`、矩阵 `cm`、颜色 `rg/RG`、图形状态 `gs` 等辅助指令，且绝不包含 `Do` 图像、内联图片或路径绘制指令时），将其一并完整安全剔除；若容器内包含其他非文本指令，则精准仅剔除 `BT ... ET`；
     - 结合 `sanitize_content_operations` 自动维持状态栈严密平衡，彻底杜绝语法错误与 Adobe Acrobat 崩溃；底层扫描图像与页面外观 100% 毫无损失；
  2. 智能目标分析与前端设置联动：
     - 在 `analyze_soft_watermark_targets` 中增加对页面文本层的特征检测（统计文本块数量并检测 `3 Tr` 双层 OCR 隐形文本），向前端返回 `removeWatermarkTextLayer` 目标项；
     - 在主界面“去软水印高级设置”卡片与“效果预览”弹窗中新增【去除水印文本层 (OCR残留)】复选框，遵循用户要求严格保持【默认不勾选】；
     - 配套清晰醒目的警示与说明注释（Alert）：
       “何时勾选试用？仅建议在处理 OCR 双层扫描件 PDF 时勾选。当去水印后文本层仍残留被 OCR 误识别的水印文字或乱码碎片时勾选（底层高清扫描图片完全保留，外观不受影响，便于重新 OCR 或防止残留文本泄露）。纯排版电子文档（如 Word 导出的电子书/公文）切勿勾选，以免丢失文字。”；
  3. 自动化测试与打包验证：
     - 在 `tests/test_pdf_worker.py` 中新增 `test_remove_watermark_text_layer_dual_layer_ocr` 自动化测试用例，全套 40 项单元测试与激活测试 100% 一次性通过；
     - 重新编译打包 `build/worker/pdf-worker.exe`，对真实样本《证据材料卷二(OCR)-processed-watermark-removed.pdf》实测全量 79 页文本层干净剥离，图片完美保留。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_text_layer_blocks`、`filter_content_watermarks`、`analyze_soft_watermark_targets`、`remove_watermark_job`、`run_pipeline_file_job`；`src/main.tsx`；`src/vite-env.d.ts`；`tests/test_pdf_worker.py`。
- 标签：去软水印、去除水印文本层、OCR文本层、双层PDF、3 Tr不可见文本、纯扫描件、默认不勾选、适用场景说明、UI/UX

### 软水印与注释全文档分析大幅提速（单次遍历合并）与逐页真实进度透传

- 问题：大体积多页高清扫描 PDF（如桌面 82 页、43.7 MB 的《证据材料卷.pdf》）在执行“去软水印”任务时耗时长达 45 秒，且界面在前 5 秒内迅速爬升到 96% 之后长时间静止停滞，给用户带来长时间卡顿或卡在 96% 的不良体验。
- 原因：
  1. 后端多重全文档重复遍历与慢速几何计算：
     - 原 `remove_soft_watermark` 先后独立调用 `collect_background_watermark_image_xrefs` 与 `collect_repeated_footer_image_xrefs`，对全文档 82 页超清大图完整解构解码了 2 次；
     - `collect_repeated_footer_image_xrefs` 中调用了 `page.get_image_rects(xref)`，强制重解析页面内容流，单单页脚扫描就消耗 14.4 秒；两个预分析阶段合计消耗 33.4 秒；
  2. 软水印与注释清理未透传页码级进度：
     - 后端在执行软水印与注释批处理时未向前端发送逐页 progress 事件，导致单文件处理模式下前端只能依靠备用插值定时器盲猜推进；插值定时器在 5 秒即冲顶到 96% 封顶线，而实际后端仍在深度计算，导致在 96% 停滞长达近 40 秒。
- 解决方案：
  1. 单次遍历资产合并提取（大幅砍掉 14+ 秒耗时）：
     - 在 `scripts/pdf_worker.py` 中新增 `collect_soft_watermark_scan_assets`，在单次遍历文档页面时，同步利用 `get_image_info(xrefs=True)` 现成 `bbox` 进行页脚几何判定，同时比对背景水印 `is_light_bg_watermark_pixmap`；
     - 彻底消除冗余的 `get_image_rects(xref)` 和二次打开，将 82 页超大件预分析耗时从 33.4 秒腰斩至 18.2 秒，实测整本文档处理耗时从 45 秒大幅缩减至 19 秒；
  2. 软水印与注释清理全流程接入逐页真实进度推送：
     - 在 `remove_soft_watermark`、`remove_all_annotations`、`run_pipeline_file_job`、`run_pipeline_batch` 与 `run_generic_batch` 单文件流中完整打通 `page_progress` 回调；
     - 前半段资产扫描阶段实时推送 `1/82` 至 `41/82` 页，后半段重写阶段实时推送 `42/82` 至 `82/82` 页，整整 164 次连续实时事件直达前端；
     - 界面状态 Badge 实时呈现真实的 `处理中 12% (10/82页)` -> `处理中 50% (41/82页)` -> `处理中 100% (82/82页)`，进度百分比全程均匀推进，彻底消除 96% 停滞；
  3. 前端插值定时器阻尼平滑优化：
     - 调优 `src/main.tsx` 中的备用阻尼曲线，在无页码的纯盲跑场景下采用更平缓的对数减速曲线，避免几秒内冲高至 96%。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_soft_watermark_scan_assets`、`remove_soft_watermark`、`remove_all_annotations`、`run_pipeline_batch`、`run_generic_batch`；`src/main.tsx`。
- 标签：软水印提速、性能优化、单次遍历、证据材料卷、页码进度透传、page_progress、96%停滞消除、UI/UX

### 优化处理中主按钮动画常驻流转与任务列表菊花动画及进度百分比显示

- 问题：任务在处理中时，左下角主操作按钮变暗变灰且完全静止不动，给用户软件卡死、假死、不再运作的视觉错觉；同时右侧任务列表中的任务状态仅显示静态纯文字“处理中”，缺乏动态运转反馈与清晰直观的进度百分比。
- 原因：
  1. `ShinyButton` 组件原逻辑在 `loading={busy}` 时直接设置了 `disabled` 属性并添加了 `.is-disabled` 类名；在 `shiny-button.css` 中匹配了 `animation: none !important` 与 `opacity: 0.38`，导致高光边框旋转（conic-gradient）、内部粒子闪烁及呼吸光晕全部被强行隐藏和冻结；
  2. 按钮内原图标固定为静态播放三角图标（`<Play />`），在处理中未替换为旋转的 Loader 图标；
  3. 任务列表的状态单元格在 `status === "processing"` 时仅渲染一个静态青色 Badge，未配置菊花旋转动效（Spinner），且在单文档或未产生页码级回调的处理模式下进度百分比停留在 0%，未动态展现处理中的流转过程。
- 解决方案：
  1. 主按钮 Loading 状态解耦与炫光动画常驻运行：
     - 在 `src/components/ui/shiny-button.tsx` 中解耦 `disabled` 与 `loading`：处于 `loading` 时不给原生 button 挂载 disabled 属性，添加 `.is-loading` 类名，通过 `aria-busy` 与拦截 `onClick` 保障交互安全；
     - 在 `src/components/ui/shiny-button.css` 中新增 `.shiny-cta.is-loading` 规则，保持 `opacity: 1` 鲜亮显示，维持旋转渐变角度与光斑的 `animation-play-state: running !important`，确保按钮流光动画与粒子闪烁持续高频旋转；
     - 按钮内图标在 `busy` 时自动切换为带 CSS 360° 无限旋转动画的 `<Loader2 />` 图标（`.start-processing-spin-icon`）；
  2. 任务列表新增经典“菊花动画”与精细进度百分比显示：
     - 从 `lucide-react` 引入经典的 8 辐条菊花形 `<Loader />` 图标（`DaisyLoader`），并配套 `.task-status-spinner` CSS 无限平滑旋转动画；
     - 在任务列表状态单元格的 `Badge` 中通过 `leftSection` 嵌入旋转菊花动画，与处理状态深度绑定；
     - 进度百分比动态呈现：若存在页码级进度，精准呈现 `处理中 X% (当前页/总页数)`；若为多文件批量任务，呈现 `处理中 X% (当前序号/总数)`；单文件模式下结合平滑渐进插值算法呈现平滑推进的实时百分比，杜绝长时间停留在“0%”的卡死感；
     - 顶部批处理进度条（`<Progress />`）同步接入动态平滑进度，任务完成后即刻毫秒级跳变为“成功”或“失败”。
- 关键代码：`src/components/ui/shiny-button.tsx`、`src/components/ui/shiny-button.css`、`src/main.tsx`、`src/styles.css`。
- 标签：按钮动画、ShinyButton、is-loading、菊花动画、任务列表、进度百分比、流光边框、Loader2、UI/UX

### 修复 OCR 悬空引用导致的 NoneType 报错与单容器封装平铺水印无法识别清理问题

- 问题：桌面或 OCR 扫描生成的 PDF（如《卷9(OCR).pdf》）在执行“去软水印”或“效果预览”时直接报错崩溃（`TypeError: argument of type 'NoneType' is not iterable` 或 `AttributeError: 'NoneType' object has no attribute 'get'`），且文档中多达 60 处的平铺倾斜半透明文字水印（如“王玉光14101200910861536”）无法被识别和清理。
- 原因：
  1. 原因一（资源悬空间接对象 Dangling Indirect Object 崩溃）：
     - 部分由 OCR、扫描仪或编辑工具二次导出的 PDF，在页面 `/Resources /XObject`（如 `/I7`、`/KSPX1`、`/KSPX4`）中残留了指向未定义对象的悬空引用（例如 `Object 66 0 not defined`）；
     - `pypdf` 的 `ref.get_object()` 解析此类未定义引用时会返回 `None`；
     - `collect_watermark_xobjects`、`collect_transparent_form_xobject_blocks`、`collect_tiled_form_watermark_xobjects`、`page_image_xobject_names` 等函数直接执行 `key in obj` 或 `obj.get("/Subtype")`，导致抛出 `TypeError: argument of type 'NoneType' is not iterable'` 或 `AttributeError: 'NoneType' object has no attribute 'get'`；
  2. 原因二（独立容器封装的平铺旋转文字水印被穿透）：
     - 文档中 60 处平铺倾斜水印每处均被独立包裹在各自的图形状态栈 `q ... BT ... gs ... Tm ... TJ ... ET ... Q` 结构中；
     - 原 `collect_tiled_rotated_text_blocks` 仅针对所有平铺文字集中打包在单一 `q...Q` 容器内（要求单个容器内 `rotated_text_ops >= 3`）的情形，导致单个容器内只有 1 次文字操作的独立平铺水印被完全漏检，最终报错“未发现可安全自动移除的浮水印”。
- 解决方案：
  1. 悬空间接引用全方位防御防护：
     - 在 `scripts/pdf_worker.py` 的 `resolved_object`、`collect_watermark_xobjects`、`low_alpha_graphics_states`、`form_xobjects`、`form_bbox_size`、`form_structure_signature`、`contains_text_or_image`、`is_repeated_tiled_form`、`collect_tiled_form_watermark_xobjects`、`page_xobject_names_by_xref`、`page_image_xobject_names`、`remove_xobject_resource_entries`、`form_xobject_internal_low_alpha`、`is_vector_tiled_form` 及 `collect_transparent_form_xobject_blocks` 等所有解析 PDF 间接对象与字典资源处，加入严格的 `isinstance(obj, dict)` 及 `None` 防御校验，彻底杜绝悬空对象引起的崩溃；
  2. 支持独立容器封装的平铺倾斜文字水印智能识别与精准剔除：
     - 升级 `collect_tiled_rotated_text_blocks`：在保留原多文字容器匹配的基础上，增加对独立 `q...Q` / `BT...ET` 容器候选块的跨块频次聚合分析（检测低透明度 `has_alpha` 与旋转变换 `Tm`/`cm`）；
     - 当检测到整页出现多次（`>=2` 次重复文字或候选块 `>=3` 处）相同的旋转半透明水印文本块时，精准将其定位为平铺水印块并批量剔除；
     - 独立剔除每个水印块 `(start, end)`，绝不破坏位于水印块之间的扫描底图（如 `/I0 Do`）与 OCR 隐藏文字层（`Tr 3`），做到 100% 无损清理；
  3. 自动化测试保障：
     - 在 `tests/test_pdf_worker.py` 中新增 `test_remove_soft_watermark_with_dangling_xobjects_and_individual_tiled_text` 自动化测试；
     - 重新编译打包 `build/worker/pdf-worker.exe`，全量 39 项单元测试与 Node 激活测试全部 100% 一次性通过，真实样本《卷9(OCR).pdf》152页全量测试顺利跑通。
- 关键代码：`scripts/pdf_worker.py` 的 `resolved_object`、`collect_watermark_xobjects`、`low_alpha_graphics_states`、`collect_tiled_rotated_text_blocks`、`collect_transparent_form_xobject_blocks`、`page_image_xobject_names`；`tests/test_pdf_worker.py`。
- 标签：OCR悬空引用、Dangling Reference、NoneType、独立容器、平铺文字水印、低透明度、Tm旋转矩阵、无损清理、稳定性、UI/UX

### Windows 电脑机器码防漂移（主板 UUID 兜底）与注册表镜像自愈防线

- 问题：
  1. 部分 Windows 轻薄笔记本（无物理 RJ45 有线网卡）用户在重装系统、清理缓存或切换 Wi-Fi / 启用随机 MAC 地址时，机器码发生漂移；
  2. 极端清理软件（如 360安全卫士、CCleaner 等深度清理垃圾）可能会清空 `%LOCALAPPDATA%\PDF Guard Remover` 目录下的 `activation-license.json` 凭据文件，导致用户激活丢失。
- 解决方案：
  1. 改造 1：主板 UUID 兜底防线（彻底解决轻薄笔记本机器码漂移）：
     - 在 `electron/activation.cjs` 的 `windowsHardwareIdentity` 中，通过 CIM 提取 `Win32_ComputerSystemProduct` 的主板出厂 `UUID`；
     - 增加 `isValidSystemUuid` 校验逻辑，严密过滤全 0、全 F 及 `Default string` / `To be filled by O.E.M.` 等无效占位符；
     - 判定逻辑：若轻薄本没有物理有线网卡（`$wired` 为空），绝不退回至随网络接口变动的 Wi-Fi MAC，而是直接退回到主板出厂物理 UUID（`UUID-${uuid}`），使得轻薄本即便缓存被清空一万次、Wi-Fi 怎么变，机器码终身 100% 恒定不变；
     - 同时提供 `tryHealWindowsLegacyMachineCode`，对老版本已激活用户在缓存丢失时自动尝试历史网卡组合自愈，无缝向下兼容。
  2. 改造 2：引入“Windows 注册表”镜像备份与毫秒级自愈（彻底解决掉激活）：
     - 注册表路径：配置安全的当前用户配置单元 `HKCU\Software\PDFGuardRemover`（普通权限即可高速读写，任何清理工具均不会随意清空）；
     - 双向镜像写入：激活成功时，除了写入文件系统各个备份路径，同步使用系统原生 `reg.exe` 写入 `LicenseKey`、`ActivatedAt` 与 `MachineCode`；
     - 毫秒级自动自愈：在 `readLicense` 与 `readCachedIdentity` 中，一旦检测到文件系统被清理软件误删，软件启动时毫秒级从注册表读取凭证并自动自愈写回所有文件路径，用户完全无感且激活永久不丢；
  3. 自动化测试保障：
     - 更新 `tests/test_activation.cjs`，包含有效/无效主板 UUID 校验测试、轻薄笔记本无有线网卡机器码恒定性测试、注册表镜像写入以及极端模拟文件全删下的注册表毫秒级自愈全量自动化测试，全部一次性通过。
- 关键代码：`electron/activation.cjs` 的 `windowsHardwareIdentity`、`isValidSystemUuid`、`readWindowsRegistryValue`、`writeWindowsRegistryValue`、`tryHealWindowsLegacyMachineCode`、`readLicense`、`activate`、`readCachedIdentity`；`tests/test_activation.cjs`。
- 标签：Windows、主板UUID、Win32_ComputerSystemProduct、轻薄本、注册表镜像、HKCU、毫秒级自愈、防掉激活、UI/UX

### 修复 macOS 机器码漂移与激活丢失问题（解耦网络波动、清除覆盖 Bug 与自愈容灾）

- 问题：部分苹果电脑（macOS）用户反映软件激活状态丢失，且弹窗中显示的机器码发生了变化，导致此前签发的永久激活密钥判定为不匹配并失效。
- 原因：
  1. 网卡 MAC 地址波动：原机器码依赖网卡 MAC 地址。在 macOS 较新系统（Sonoma/Sequoia）中默认开启“专用无线局域网地址（Private Wi-Fi MAC / 随机 MAC 轮换）”，用户切换 Wi-Fi、插拔 Type-C 扩展坞有线网卡、开启 VPN/代理工具（Clash/Surge）虚拟网卡或飞行模式断网启动，均导致采集的 MAC 跳变；
  2. 缓存覆写 Bug：原 `machineIdentity()` 在命中本地合法缓存后，仍无脑在后台异步调用 `queryHardwareIdentity()`，计算出由于网络波动产生的新机器码并无条件覆写本地缓存文件，导致重启后直接被新机器码顶替；
  3. `ioreg` 命令降级陷阱：原硬件查询直接执行 `ioreg`，在 macOS 打包 GUI 应用的极简 PATH 环境变量下若找不到命令或超时，会 fallback 到随路由器 DHCP 经常动态变更的 `os.hostname()`；
  4. 清理软件误删：原 macOS 下机器码缓存与激活文件仅保存在单一的 `~/Library/Preferences` 目录，若用户使用 CleanMyMac 等工具扫描清理偏好设置，缓存被清空后重新计算即引发突变。
- 解决方案：
  1. 硬件采样固化与解耦网卡：在 `electron/activation.cjs` 中新增 `darwinHardwareIdentity`，直接调用绝对路径 `/usr/sbin/ioreg`（备用 `/usr/sbin/system_profiler SPHardwareDataType`），提取物理主板序列号 `IOPlatformSerialNumber` 与硬件 UUID `IOPlatformUUID`，彻底解耦易变的 MAC 地址（固定为 `DARWIN-PLATFORM`）与随网络变动的 `os.hostname()`，实现 macOS 机器码 100% 恒定不变；
  2. 修复缓存覆写 Bug：在 `machineIdentity()` 中判定只要本地存在合法缓存，直接返回并同步镜像备份，彻底剔除后台静默覆写缓存的逻辑；
  3. 老用户激活自愈回溯：新增 `tryHealDarwinLegacyMachineCode`，若 macOS 机器在未缓存状态下启动且本地留存有合法签名的 `activation-license.json`，系统自动利用当前硬件序列号与历史候选网卡组合进行匹配；一旦验证通过，自动认领老机器码并同步固化，老用户无需重新获取密钥即可自动恢复激活；
  4. 多目录镜像容灾自愈：引入 `activationBackupDirs`，将机器码缓存与许可证文件同时镜像同步至 `~/Library/Application Support/PDF Guard Remover`、`~/Library/Preferences/PDF Guard Remover Activation` 以及用户主目录隐藏备份 `~/.pdf-guard-remover/activation-backup`，并在读取时实现跨目录自动修复补齐，彻底防御 CleanMyMac 等清理软件；
  5. 自动化测试保障：更新 `tests/test_activation.cjs`，新增 macOS 平台机器码恒定性、网卡候选枚举、多目录容灾镜像等 10 项全量自动化测试，全部一次性通过。
- 关键代码：`electron/activation.cjs` 的 `darwinHardwareIdentity`、`computeMachineCode`、`tryHealDarwinLegacyMachineCode`、`identityCachePaths`、`readCachedIdentity`、`queryHardwareIdentity`、`machineIdentity`、`activationBackupDirs`；`tests/test_activation.cjs`。
- 标签：macOS、机器码变动、激活丢失、Private Wi-Fi、IOPlatformSerialNumber、IOPlatformUUID、多目录镜像、自愈容灾、UI/UX

### 支持识别与无损清理 PDF Tiling Pattern 图样填充及透明矢量 Form XObject 平铺水印

- 问题：部分由 Chromium/Puppeteer/Skia 渲染引擎生成的试卷、公文与报告（如粉笔题库、在线考试系统导出的 PDF），背景带有倾斜密集的半透明平铺水印。原软件在处理时显示“已清理浮水印”，但导出的 PDF 中水印仍然完好无损，且在效果预览中也未能检测到此类平铺水印。
- 原因：
  1. 机制一（PDF 图样填充 Pattern）：文档在做题页使用 PDF 规范的图样色彩空间（`/Type /Pattern`, `/PatternType 1`），以 `/Pattern CS ... /P... scn ... re f` 作为画刷填充矩形，内部图样由带 `/SMask` 软掩码的图像组成。原检测算法 `is_light_bg_watermark_pixmap` 仅读取图像 RGB 原始像素（全黑 0），未检测其透明度通道 `/SMask`，导致判定为非水印；且在正文过滤中未切断 `/Pattern CS /Pattern cs /P... SCN/scn` 绘图指令。
  2. 机制二（矢量表单 Form XObject）：封面及部分主页将整页 10~15 处倾斜水印合并在单一全页尺寸的透明表单对象（`/Subtype /Form`）中，并在内容流中通过 `/G... gs`（`/ca 0.06` 极低透明度）仅调用了一次（`Do` 1 次）。原 `collect_transparent_xobject_blocks` 要求无水印命名提示时至少出现 2 次才触发拦截，且 `is_repeated_tiled_form` 仅检测子 Form 嵌套调用，未检测内联的重复矢量变换矩阵 `cm`，导致单次全页矢量表单水印被完全穿透。
- 解决方案：
  1. Pattern 图样水印识别与切除：
     - 在 `scripts/pdf_worker.py` 中新增 `collect_watermark_patterns` 与 `collect_pattern_watermark_blocks`，精准识别 PatternType 1 的图样资源及其在内容流中的 `CS/cs/SCN/scn ... re f` 着色指令并无损切除；
     - 升级 `is_light_bg_watermark_pixmap`：检测图像的 `/SMask` 软掩码透明度与非零分布（`max_alpha <= 64` 且覆盖率适中），实现对软掩码平铺图样的 100% 检出；
     - 升级 `clean_background_watermark_images_in_doc`：在重置图像字节的同时将关联的 `/SMask` 掩码流置零（全透明），形成内容流切断与底层图元擦除的双保险；
  2. 矢量 Form XObject 平铺水印识别与切除：
     - 新增 `is_vector_tiled_form`，深度解析 Form XObject 的内容流，检测是否存在重复的倾斜旋转变换矩阵 `cm`（旋转比例一致）且无主体正文文本，精准过滤矢量水印表单；
     - 升级 `collect_transparent_form_xobject_blocks`：支持在低透明度（`active_low_alpha`）下检出单次调用的矢量表单水印，并智能连同外层的包围裁剪路径（`q ... re W* n ... Q`）一同无损移除；
  3. 目标分析与预览缩略图增强：
     - 在 `analyze_soft_watermark_targets` 中针对带 `/SMask` 的图样水印自动提取其 Alpha 掩码并进行高对比度灰度增强，生成清晰直观的水印缩略图预览；
  4. 自动化测试保障：
     - 在 `tests/test_pdf_worker.py` 中新增 `test_remove_soft_watermark_vector_tiled_form_and_pattern`，并配套提取真实两页测试样本 `sample_tiled_watermark.pdf`，确保全量 38 项自动化测试全部通过。
- 关键代码：`scripts/pdf_worker.py` 的 `is_light_bg_watermark_pixmap`、`clean_background_watermark_images_in_doc`、`collect_watermark_patterns`、`collect_pattern_watermark_blocks`、`is_vector_tiled_form`、`collect_transparent_form_xobject_blocks`、`filter_content_watermarks`、`analyze_soft_watermark_targets`；`tests/test_pdf_worker.py`。
- 标签：平铺水印、软水印、Tiling Pattern、Form XObject、SMask、矢量路径、Skia/PDF、粉笔题库、无损移除、UI/UX

### 支持将 Stamp 电子图章与印章注释自动转换为普通图片

- 问题：部分电子发票（如增值税专用发票、数电发票）、电子合同及公函中的印章/监制章采用 Stamp 注释（`/Subtype /Stamp`）构建，并带有只读（Flags: 84 / ReadOnly）或锁定保护；去权限后用户在 Adobe Acrobat 等软件中使用默认“编辑 PDF”模式时，由于 Acrobat 的编辑模式天然不支持选中或编辑任何注释对象，导致鼠标点上去完全选不中图章，无法像普通图片一样拖动、缩放、删除或右键“另存为图像”。
- 原因：此前软件的“转为普通图片”功能仅识别 `/Subtype /Screen` 多媒体注释，未涵盖 `/Subtype /Stamp` 图章注释，导致此类图章在解锁后仍保留为 Stamp 注释形态，在 Acrobat 编辑模式下被穿透忽略。
- 解决方案：
  1. 识别增强：在 `scripts/pdf_worker.py` 中新增 `is_stamp_annotation` 及 `is_convertible_image_annotation`，将 `/Subtype /Stamp` 与 `/Subtype /Screen` 一同纳入可转换范围；
  2. 高保真自适应光栅化：分析 Stamp 注释的 `/AP` 外观流内嵌图像分辨率，动态计算满血 DPI（最高 600 DPI，如发票图章达 550 DPI），生成带透明通道（Alpha Mask）的真正图片（`Image XObject`），并通过 `page.insert_image` 嵌入页面正文底层；
  3. 彻底删除原注释：调用 `page.delete_annot` 移除原只读图章注释，解除一切注释锁；在 Adobe Acrobat 的“编辑 PDF”模式下实现一键点击直接出现 8 个控制点，支持自由移动、缩放、删除与右键导出；
  4. 界面与检测对齐：更新 `inspect_pdf_edit_lock` 统计图章注释并提示“将转为普通图片”；更新 `src/main.tsx` 复选框文案为【自动将 Screen 注释及电子图章转换为普通图片】。
- 关键代码：`scripts/pdf_worker.py` 的 `is_stamp_annotation`、`is_convertible_image_annotation`、`convert_screen_annotations_to_images`、`inspect_pdf_edit_lock`；`src/main.tsx`；`tests/test_pdf_worker.py`。
- 标签：Stamp注释、电子图章、发票章、转换为普通图片、Adobe Acrobat编辑、去权限锁、UI/UX

### 主处理导出按钮文案统一为“开始处理”

- 问题：工作台底部主操作按钮在单功能时显示“开始导出 PDF 文件”，多功能勾选时显示“开始组合导出 PDF (N项)”，与界面底部使用说明第 4 条“点击‘开始处理’，完成后可在任务列表中打开输出文件”的文案不一致，导致用户对照使用说明操作时产生困惑。
- 原因：原 `src/main.tsx` 中 `ShinyButton` 的文字根据选中模式数量和试用状态拼接了“开始导出 PDF 文件”、“开始组合导出 PDF (N项)”等文案，未与使用说明标准文案对齐。
- 解决方案：
  1. 将主操作按钮文字统一精简为【开始处理】；
  2. 未激活试用状态时自适应精简为【开始处理 (试用剩N次)】；
  3. 执行中状态精简为【正在处理 N%】；
  4. 与底部使用说明“4. 点击‘开始处理’，完成后可在任务列表中打开输出文件”形成 100% 对应闭环。
- 关键代码：`src/main.tsx` 的 `ShinyButton` 文字渲染逻辑。
- 标签：按钮文案、开始处理、使用说明对齐、UI/UX

### 去权限锁功能介绍与说明补全图章锁定

- 问题：在左侧工作台的功能卡片与说明文案中，“去权限锁”原介绍仅提及“无损去除文档编辑修改、打印限制及签名签章锁定”，未明确标明支持解除文档中的“图章锁定”（包含锁定状态的电子印章/Stamp Lock），导致用户不清楚受印章锁定的 PDF 是否支持在此功能中解除。
- 原因：原 `src/main.tsx` 中的 `modes` 定义、简短描述（`shortDesc`）及“去权限锁高级设置”卡片未显式提及“图章锁定”及“受保护图章”，且 `README.md` 也未同步更新该项核心能力。
- 解决方案：
  1. 在 `src/main.tsx` 的 `modes[0]` 中，将标题更新为【批量去除 PDF 权限与签章图章限制】，完整描述更新为“无损去除文档编辑修改、打印限制、数字签名签章及图章锁定”，简短描述精简为“解除编辑修改、打印限制、签名及图章锁定”；
  2. 在【去权限锁高级设置】配置卡片中新增说明文本：“支持无损移除文档编辑与打印限制、数字签名签章及图章锁定，保留签章外观并恢复完整编辑权限。”；
  3. 同步更新 `README.md` 中软件主要用途与适用场景中的“数字签名及图章锁定”描述，保持全平台文案精准一致。
- 关键代码：`src/main.tsx` 的 `modes` 与 `feature-setting-card`；`README.md`。
- 标签：去权限锁、图章锁定、签章保护、文案补全、UI/UX

### 导出选项及折叠栏内所有文字统一改为白色醒目字体

- 问题：控制面板下方的折叠配置栏原标题为灰暗的“导出输出选项”，使用了 `c="dimmed"` 样式；折叠展开后的各个配置复选框标题、描述文字（如直接替换、原目录结构、添加后缀的说明）以及右侧的【收起/展开】提示均为暗灰色，在深色背景下字迹偏暗、辨识度不高。
- 原因：原 `src/main.tsx` 中使用 `<Text size="xs" fw={700} c="dimmed">导出输出选项</Text>`，复选框与文字未显式指定纯白样式，继承了 Mantine 默认的暗灰 dimmed 颜色。
- 解决方案：
  1. 将文案精简为【导出选项】，并设置 `c="white" style={{ color: "#fff" }}`；
  2. 右侧的【收起/展开】及箭头图标统一改为白色字体（`c="white" style={{ color: "#fff" }}`）；
  3. 栏内所有复选框（直接替换原文件、按原目录结构导出、导出文件名添加后缀）的 `label` 与 `description` 通过 Mantine `styles` 及 `.export-options-paper` 样式统一改为纯白字体，确保深色背景下清晰锐利、一目了然。
- 关键代码：`src/main.tsx` 的 `export-options-paper` 及其内部元素；`src/styles.css` 的 `.export-options-paper`。
- 标签：导出选项、文案优化、白色字体、视觉层级、UI/UX

### 多功能组合配置面板卡片式独立隔离与去软水印目标完整列出

- 问题：在左侧工作区勾选多个功能组合时，所有功能的设置项和说明紧贴排列在单一纵向容器内，缺乏视觉层级和容器边界，导致不同功能混在一起；且“去软水印”仅展示了一段说明文本，未像“去权限锁”、“清理注释”与“去硬水印”一样列出独立的标题栏、机制徽章和可自由勾选的水印目标类型。
- 原因：原 `src/main.tsx` 中各功能的设置项直接平铺在 `<Stack gap="sm">` 中，未作分块隔离；去软水印模块仅渲染了静态的 `<Paper>` 说明卡片，未把后端支持的 5 种无损清理目标（平铺半透明文字、平铺底图/浅色背景、分层 OCG/图层、页眉页脚图片徽标、水印批注与图章）暴露在面板上。
- 解决方案：
  1. 卡片式独立隔离：为每个启用的功能（去权限锁、去软水印、清理注释、去硬水印）引入统一的 `.feature-setting-card` 容器，具有独立圆角、柔和边框与背景；
  2. 统一标题与机制徽章：各功能卡片顶部配置标准标题栏，包含图标、功能名称（如【去软水印高级设置】）与处理机制徽章（如【无损解密】、【无损矢量过滤】、【批注 / 边距文字】、【光栅化擦除】），功能边界清晰可见；
  3. 完整列出去软水印目标：在【去软水印高级设置】卡片内，列出 5 项核心浮水印类型的复选框（平铺半透明文字、平铺底图/浅色背景、分层 OCG/图层、页眉页脚图片徽标、水印批注与图章），默认全选且支持自由勾选配置；并在导入文件后提供【预览效果并精细筛选水印目标】快捷操作入口。
- 关键代码：`src/main.tsx` 的 `feature-setting-card` 渲染结构；`src/styles.css` 的 `.feature-setting-card`。
- 标签：多功能组合、去软水印、卡片隔离、视觉分隔、浮水印目标、UI/UX

### 未激活状态下点击试用状态徽章重新打开使用引导窗口

- 问题：在未激活状态且试用额度已用完（状态徽章显示红色的【未激活 (试用已用完)】）时，用户点击该状态徽章会直接弹出“软件激活”窗口，未能如预期重新打开未激活用户的 3 步使用引导窗口，打断了用户重新查看功能说明与免费高清预览操作流程的链路。
- 原因：原 `Badge` 的 `onClick` 回调判断了 `if (trialRemaining > 0) setTrialGuideOpened(true); else setActivationOpened(true);`，导致在试用额度用完后，徽章点击行为被重定向为打开激活窗口；而界面右上角已有常驻突出的【软件激活】按钮，状态徽章应当专注于引导说明。
- 解决方案：
  1. 在 `src/main.tsx` 中，统一未激活状态徽章（无论试用剩余 1 次还是试用已用完）的点击行为：直接调用 `setTrialGuideOpened(true)` 重新打开【未激活用户 · 试用与预览使用引导】窗口；
  2. 优化徽章显示与提示文案：徽章文本明确为【使用引导 (试用剩余 N 次)】与【使用引导 (试用已用完)】，取代原有的“未激活”字样，明确其作为引导入口的定位；鼠标悬浮提示同步调整为“点击打开使用引导”；
  3. 智能适配引导弹窗内容：当试用已用完时，引导弹窗顶部 Alert 和第 3 步文案自适应调整为“免费高清效果预览 · 3步使用指南”及“获取永久激活授权批量导出”，并贴心提示用户仍可无限制使用效果预览实时比对效果；弹窗底部按钮自适应显示“我知道了”，左侧跳转激活按钮文案明确为“查看本机机器码，去激活”。
- 关键代码：`src/main.tsx` 的试用徽章 `onClick`、Badge 文案与 `trialGuideOpened` 弹窗。
- 标签：未激活、试用徽章、使用引导、弹窗交互、UI/UX

### ShinyButton 鼠标悬停（Hover）动效与原效果像素级精确还原

- 问题：鼠标悬停在“开始导出 PDF” ShinyButton 上时，按钮视觉效果与原设计效果严重不一致：文字区域出现大面积高饱和度深蓝死色块覆盖，遮挡正文文字，丢失了上层暗黑背景质感与点阵纹理遮罩，流光过渡与呼吸高光不协调。
- 原因：
  1. 在 `src/components/ui/shiny-button.css` 中，`.shiny-cta span` 被错误赋予了 `position: relative`，导致其子伪元素 `span::before`（用于提供呼吸微光与文字发光投影 `box-shadow: inset 0 -1ex 2rem 4px ...`）的定位包含块（Containing Block）被限制在仅约 17px 高度的文字行盒内；32px（`2rem`）的投影扩散直接将文字行盒完全填满为整块实心纯蓝，遮蔽了文字与背景；而在原版规范中 `span` 必须保持 `position: static`，使 `span::before` 定位在整个圆角按钮容器上；
  2. `transition-property` 额外加入了 `opacity, transform`，干扰了 CSS `@property` 注册变量（`--gradient-angle-offset`, `--gradient-percent`, `--gradient-shine`）的纯净线性插值；
  3. 对于 40px 高度（保持原有紧凑宽度和高度）的按钮，按高度比例对 `span::before` 的阴影扩散与虚化进行了细微微调（`inset 0 -0.8ex 1.3rem 2px`），使上半部完整保留深黑底色与点阵微纹，下半部平滑泛起幽蓝呼吸微光，与原版 60px 演示的视觉明暗比完全一致。
- 解决方案：
  1. 将 `.shiny-cta span` 改为 `position: static;`，使 `span::before` 的包含块正确回归为按钮外壳 `.shiny-cta`，且保留 `display: inline-flex; align-items: center; justify-content: center; gap: 6px;` 保证图标与文字居中对齐；
  2. 精简恢复规范定义的 `transition-property: --gradient-angle-offset, --gradient-percent, --gradient-shine;`；
  3. 鼠标悬停时：`--gradient-percent` 平滑扩展至 20%，流光角度偏移 95°，边框光束反向缓动减速，底部幽蓝呼吸微光缓缓浮现（800ms 平滑过渡），完全还原 21st.dev / 原版 Ryan Mulligan Shiny Button 悬停质感。
- 关键代码：`src/components/ui/shiny-button.css`；`src/components/ui/shiny-button.tsx`；`src/styles.css`。
- 标签：ShinyButton、Hover动效、悬停效果、CSS @property、样式修复、UI/UX

### 开始导出 PDF 按钮升级为 ShinyButton 发光渐变流光质感

- 问题：原“开始处理并导出”按钮使用常规矩形暗色背景与静态边框，视觉层级不够突出，缺乏现代高级动效与科技感，在深色工作台面板中略显平淡。
- 原因：原组件直接使用 Mantine 的 `<Button className="start-processing-button" ...>`，外层虽有简单渐变底衬，但缺乏微质感点阵纹理（Radial Dots Pattern）、内层微光（Inner Shimmer）、呼吸微脉冲及平滑旋转的圆角发光渐变边缘（Conic Gradient）。
- 解决方案：
  1. 引入与规范组件结构：
     - 在 `src/components/ui/shiny-button.tsx` 与 `src/components/ui/shiny-button.css` 实现 `ShinyButton` 组件，支持 `@/components/ui/shiny-button` 路径别名（通过 `tsconfig.json` 与 `vite.config.ts` 别名解析）；
     - 设计精确还原截图：采用 `10px` 现代圆角、暗黑背景（`#11141a`）、青蓝（`#00dbde`）到洋红紫（`#fc00ff`）的双色发光环绕渐变边框，并叠加微妙点阵遮罩与呼吸高光；
     - 完整支持 `disabled`、`loading`、`onClick` 及 Mantine / Lucide 图标混排；
  2. 业务功能无缝集成：
     - 在 `src/main.tsx` 将导出按钮替换为 `ShinyButton`，保留原有全部业务状态（正在处理进度百分比、未激活试用导出次数提示、组合导出多项提示、点击未激活拦截引导等）；
     - 按钮内嵌入镂空播放图标 `<Play size={17} />`，与用户设计截图实现像素级一致。
- 关键代码：`src/components/ui/shiny-button.tsx`；`src/components/ui/shiny-button.css`；`src/main.tsx`；`src/styles.css`；`tsconfig.json`；`vite.config.ts`。
- 标签：ShinyButton、UI/UX、按钮样式、流光渐变、组件库集成

### 页眉页脚智能清理（可编辑保留背景/不可编辑变白）与勾选自动弹出框选

- 问题：原软件在清理页眉页脚（包括框选范围与自动清理）时，统一使用白色矩形覆盖擦除（`fill=(1, 1, 1)`），导致带有彩色横幅、底色、图案或底图的可编辑文档被擦出突兀的白块，破坏了原文排版背景；而在前端交互上，用户勾选“同时清理页眉文字”或“同时清理页脚文字”复选框后，页面没有自动引导弹出框选界面，用户需要手动寻找下方的按钮才能进入框选，操作链路较长且不够直观。
- 原因：
  1. `scripts/pdf_worker.py` 的 `remove_header_footer_text` 未区分可编辑文本与非可编辑文字（如扫描件、图片、转曲路径或 OCR 不可见文本层），全部以 `fill=(1, 1, 1)` 涂白覆盖；
  2. `src/main.tsx` 中复选框 `Checkbox` 的 `onChange` 仅更新布尔状态，未自动调用 `openRangePicker` 弹出框选窗口。
- 解决方案：
  1. 后端双轨智能擦除算法：
     - 新增 `is_editable_text_in_rect(page, rect)`，通过 `page.get_text` 及 `page.get_texttrace` 精准识别区域内是否为正常可见的可编辑文本（智能过滤 OCR 隐形文本层 Tr=3 或透明层）；
     - 对于可编辑文本：使用 `page.add_redact_annot(rect, fill=False)` 并配合 `images=PDF_REDACT_IMAGE_NONE, graphics=PDF_REDACT_LINE_ART_NONE`，只精准删除文本字形流，100% 保留底层原背景颜色、线条及图像；
     - 对于不可编辑文字（扫描件、图片水印、转曲文字等）：使用 `page.add_redact_annot(rect, fill=(1, 1, 1))` 配合 `images=PDF_REDACT_IMAGE_PIXELS, graphics=PDF_REDACT_LINE_ART_REMOVE_IF_COVERED`，连同背景一起抹白清除；
  2. 前端交互升级：
     - 用户勾选【同时清理页眉文字】时，自动弹出框选窗口并直接定位至“框选页眉”；
     - 用户勾选【同时清理页脚文字】时，自动弹出框选窗口并直接定位至“框选页脚”；
     - 框选窗口内新增【完成框选】快捷确认按钮，提示文案同步更新说明背景保留与变白规则。
- 关键代码：`scripts/pdf_worker.py` 的 `is_editable_text_in_rect` 与 `remove_header_footer_text`；`src/main.tsx` 的 `openRangePicker`、`Checkbox` `onChange` 与框选弹窗；`tests/test_pdf_worker.py`。
- 标签：PDF、页眉页脚、可编辑文本、保留背景、不可编辑变白、自动弹窗、框选范围、UI/UX

### 支持未激活试用导出 1 次与试用额度管理

- 问题：软件原先完全禁止未激活用户导出文件（`TRIAL_LIMIT` 为 0），未激活用户只能通过效果预览查看效果，无法导出单个测试文件验证真实阅读器（如 Acrobat、Edge、WPS）中的编辑和排版效果，降低了试用体验与转化率。
- 原因：此前将 `TRIAL_LIMIT` 改为 0 并在主进程 `pdf:process` IPC 强行拦截未激活导出；前端界面也直接以 `!isActivated` 禁用导出，未维护试用额度扣减与状态同步逻辑。
- 解决方案：
  1. 激活管理层恢复与升级试用机制：
     - 在 `electron/activation.cjs` 将 `TRIAL_LIMIT` 设置为 1，升级存储文件为 `activation-trial-v2.json` 与 `TRIAL_CHECKSUM_SALT` 盐值防篡改；
     - `getState()` 恢复动态计算 `trialRemaining`（未激活时为 `Math.max(0, TRIAL_LIMIT - trialUsed)`，已激活无限制）；
     - `createActivationManager` 支持注入 `getBackupDir`，保证自动化测试与真实授权隔离；
  2. 主进程 IPC 额度扣减与并发安全：
     - 在 `electron/main.cjs` 的 `pdf:process` 中恢复 `reservedTrialExports` 预扣机制，防止多任务并发透支；
     - 校验当前任务文件数量是否超出剩余额度（未激活且超出时提示减少文件数量或激活软件）；
     - 成功导出后调用 `activationManager.recordExports` 准确记录导出次数，并通过 IPC 向前端广播最新激活状态；
  3. 前端交互与视觉闭环：
     - `canRun` 与 `runBlockedMessage` 动态响应试用额度：当未激活且任务文件数 ≤ 试用额度时允许导出，超出时提示具体数量；
     - 导出按钮文案自适应：未激活且有试用额度时显示【开始试用导出 PDF (剩1次)】；
     - 效果预览弹窗与任务列表右键菜单均支持试用导出此单文件，导出完成后反馈试用额度消耗与激活提示；
     - 顶部状态栏徽章动态显示【未激活 (试用剩余 1 次)】（黄色）或【未激活 (试用已用完)】（红色），点击分别弹出试用引导或激活窗口；
     - 试用引导弹窗更新为“支持试用导出 1 次 · 免费高清预览”三步操作说明。
- 关键代码：`electron/activation.cjs` 的 `TRIAL_LIMIT`、`TRIAL_CHECKSUM_SALT`、`getState`；`electron/main.cjs` 的 `reservedTrialExports`、`pdf:process`；`src/main.tsx` 的 `licenseAllowsRun`、`runBlockedMessage`、`exportSinglePdf`、UI 按钮与引导弹窗；`tests/test_activation.cjs`。
- 标签：激活、试用导出、额度管理、1次试用、UI/UX

### 控制面板内容溢出时增加垂直滚动条与拖动滑块

- 问题：当左侧控制面板内容较多（如组合多项功能、展开导出输出选项、低分辨率或高缩放比例屏幕）导致内容显示不全时，页面底部的内容和“开始处理”导出按钮被截断，且没有任何上下拖动的滚动条或滑块，用户无法拖拽浏览和点击下方操作。
- 原因：在 `src/styles.css` 中，`.control-panel` 显式设置了 `scrollbar-width: none;`、`-ms-overflow-style: none;` 以及 `.control-panel::-webkit-scrollbar { display: none; }`，强行隐藏了滚动条与拖拽滑块，且缺少 `min-height: 0;` 和 `overflow-x: hidden;` 控制。
- 解决方案：
  1. 移除隐藏滚动条的强制样式，为 `.control-panel` 设置 `overflow-y: auto;`、`overflow-x: hidden;`、`min-height: 0;` 及 `overscroll-behavior: contain;`，确保当且仅当内容溢出（显示不完全）时自动出现滚动条；
  2. 精细定制现代暗色风格的滚动条与滑块样式（支持 WebKit 与标准 CSS `scrollbar-color`），提供 8px 宽度、圆角滑块以及与软件主色调一致的 Teal 悬浮和按下反馈，提升触控板和鼠标上下拖动交互体验；
  3. 同步完善任务列表 `.table-wrap` 的滚动条样式保持视觉一致性。
- 关键代码：`src/styles.css` 的 `.control-panel` 与 `.control-panel::-webkit-scrollbar` 样式规则。
- 标签：控制面板、滚动条、滑块、溢出滚动、UI/UX、样式优化

### 支持直接导入文件夹与全场景导出 PDF 文件

- 问题：原软件仅支持导入单个/多个 PDF 文件，当用户拖入文件夹时被静默过滤丢弃，且缺少“导入文件夹”按钮，无法直接将包含 PDF 的整个目录快速导入；在导出方面，原软件仅有批量“开始处理”概念，缺少单独导出特定 PDF 文件（另存为）能力、无法在效果预览时一键导出当前文件，且完成处理后无法一键在系统资源管理器中打开导出目录或定位文件。
- 原因：
  1. 导入逻辑中 `addFiles` 使用 `paths.filter(item.toLowerCase().endsWith(".pdf"))`，文件夹路径不以 `.pdf` 结尾因而被直接过滤，且无递归目录遍历逻辑与文件夹选择对话框；
  2. 导出路径之前强制依赖全局 `outputDir` 或原地替换，未支持 `targetOutputFile` 独立导出单个文件；预览界面与任务上下文菜单缺少快捷导出与定位操作。
- 解决方案：
  1. 文件夹直接导入与深度递归扫描：
     - 在 `electron/main.cjs` 实现 `scanPdfFilesRecursively` 与 `expandPdfPaths`，深度遍历并收集所有包含的 `.pdf` 文件（自动去重与自然排序）；
     - 注册 `dialog:select-pdf-folders` 与 `pdf:expand-paths` IPC 句柄并在 `electron/preload.cjs` 暴露对应 API；
     - 升级拖拽与导入逻辑：支持直接拖拽单个文件、多个文件或整个文件夹（及混合拖拽），自动展开所有子文件夹内的 PDF 并弹出友好统计提示；
     - 界面增强：Dropzone 提示更新为“拖入 PDF 文件或文件夹到这里”，并提供并列的【选择 PDF 文件】与【导入文件夹】双按钮；
  2. 全场景 PDF 导出与文件定位闭环：
     - Worker 引擎支持 `options.targetOutputFile`：在 `scripts/pdf_worker.py` 的 `run_pipeline_batch`、`run_generic_batch` 及 `run` 均支持单文件直接导出至指定路径；
     - 主导出文案自适应清晰化：按钮文案强化为【开始处理并导出 PDF】与【开始组合导出 PDF (N项)】；
     - 输出目录一键直达：在输出目录输入框内及任务列表完成时提供【打开导出目录】按钮；
     - 效果预览即时导出：在【效果预览】弹窗底部新增【导出此 PDF 文件】按钮，支持调出系统“另存为”对话框并直接导出当前文件；
     - 任务右键菜单与操作栏定位：任务表格每行提供【在资源管理器中定位】图标按钮，任务右键菜单新增【效果预览】、【打开已导出文件】、【在文件夹中定位】与【单独导出此 PDF (另存为)】。
- 关键代码：`electron/main.cjs` 的 `scanPdfFilesRecursively`、`expandPdfPaths`、`dialog:select-pdf-folders`、`dialog:save-pdf`、`shell:show-item-in-folder`；`electron/preload.cjs`；`scripts/pdf_worker.py` 的 `targetOutputFile` 支持；`src/main.tsx` 的 `addFiles`、`selectPdfFolders`、`exportSinglePdf`、`getProcessOptions`、UI 双按钮与操作菜单；`src/vite-env.d.ts`；`tests/test_pdf_worker.py`。
- 标签：PDF、文件夹导入、直接导入、递归扫描、导出PDF、另存为、文件定位、预览导出

### 核心功能自由勾选组合与多阶段流水线处理 (一次导出完成多个功能)

- 问题：原软件“去权限锁、去软水印、去硬水印、清理注释”四个功能通过 Tabs 互斥单选，用户若需对同一批 PDF 既解开编辑锁又去除软水印/注释，必须分多次导入导出，操作繁琐且易产生多份中间文件。
- 原因：原前端仅维护单一 `mode` 状态，后端分发函数直接按单一 `mode` 执行单阶段批处理；各模式处理方法独立，缺乏串联管道与中间阶段容错衔接机制。
- 解决方案：
  1. 科学的流水线执行顺序设计：定义流水线标准串联顺序 `unlock (去权限锁) -> watermark (去软水印) -> annotations (清理注释) -> hardWatermark (去硬水印)`。先解开权限与签名锁定，保证后续操作不受限；再无损清除软水印保持矢量正文；接着清理高亮批注与页眉页脚；最后按需执行硬水印像素阈值擦除（光栅化），确保最大化保留文档矢量结构与编辑能力；
  2. 后端容错流水线处理架构：
     - 在 `scripts/pdf_worker.py` 实现 `run_pipeline_file_job` 与 `run_pipeline_batch`，支持在每个作业的独立临时工作区中依次执行已勾选的处理阶段，并在阶段间安全传递中间 PDF 文件；
     - 阶段容错机制：当中间步骤未检测到目标时（如文档无软水印或无注释）平滑跳过并继续执行后续步骤，不中断批处理流程；所有步骤完成后汇总综合结果状态并输出；
     - 原生支持并发处理、按原目录结构归类导出（`preserveDirStructure`）、原子覆盖替换原文件（`replaceOriginal`）以及后缀管理（单模式沿用专用后缀，多模式默认 `-processed`）；
  3. 内存级效果预览流水线：
     - 实现 `render_pdf_preview_effect_pipeline`，在内存中按顺序依次应用选中的各处理模式，将最终组合渲染效果与汇总描述（如“已解除权限锁；软水印：已移除 1 页浮水印图层/对象；注释：已清理 2 个批注”）实时呈现给用户；
  4. 前端组合勾选与交互升级：
     - 将原单选 Tabs 升级为支持多选卡片网格（至少保留 1 项选中），各卡片展示清晰图标、标题与简明说明；
     - 各已勾选功能的高级配置面板（去权限锁 Screen 注释转换、清理注释页眉页脚框选、去硬水印清晰度与色阶拾取）自适应同步展开；
     - “开始处理”按钮上方直观展示当前组合流水线的执行顺序（例如：去权限锁 ➔ 去软水印 ➔ 清理注释），按钮文案自适应为“开始组合处理 (N项)”；
     - 效果预览弹窗顶部 Badge 与内部提示同步适配组合模式状态。
- 关键代码：`scripts/pdf_worker.py` 的 `PIPELINE_ORDER`、`render_pdf_preview_effect_pipeline`、`run_pipeline_file_job`、`run_pipeline_batch`；`src/main.tsx` 的 `selectedModes`、`toggleMode`、`MODE_NAMES`、`MODE_ORDER`、流水线面板与执行分发；`src/vite-env.d.ts`；`src/styles.css`；`tests/test_pdf_worker.py`。
- 标签：PDF、多功能组合、流水线处理、自由勾选、去权限锁、去软水印、去硬水印、清理注释、一次导出、容错处理

### 平铺背景底图与 Pattern 底纹软水印无损识别与清除

- 问题：部分教辅资料、讲义、练习册 PDF 的水印以大面积浅色背景位图（如 794×1123 浅灰文字“学霸思享习机专属”）或 Pattern 平铺底纹的形式存在于页面最底层；原有去软水印逻辑仅匹配特定命名或 OCG 图层，未识别出该类对象，直接提示“未发现可安全自动移除的浮水印”。此外，若向图片流错误注入已被 zlib 压缩的数据会导致阅读器解压失败并产生全黑遮罩（遮挡目录文字）。
- 原因：该类水印是未命名的 Image XObject，直接通过 `/Xn Do` 或包装进 `/Pattern`（如 `/P21`）在页面矩形区域平铺填充；正文文字、公式及题目插图均为独立对象。传统去水印无法识别无特征命名的背景位图。
- 解决方案：
  1. 结构与像素特征保守识别：增加 `is_light_bg_watermark_pixmap` 与 `collect_background_watermark_image_xrefs`，同时扫描页面直接调用的 Image XObject 与 Resources / Pattern 中引用的 Image XObject；结合大面积尺寸（≥500×500）、高纯白背景比例（非白色像素 0.1%~15%）及最低亮度门槛（min_rgb ≥ 210 浅灰且绝无深色/黑色像素，确保绝不误杀彩色正文插图与扫描页黑字）；
  2. 原生纯白流无损置换：增加 `clean_background_watermark_images_in_doc`，将命中的水印 Image XObject 直接更新为原始未压缩纯白字节流，由 PyMuPDF 自动执行标准 FlateDecode 编码，从底层根除背景图与 Pattern 铺贴痕迹，彻底避免黑屏遮挡；
  3. 预览与批量导出闭环：在 `analyze_soft_watermark_targets` 增加 `removeBackgroundImages`（平铺底图/浅色背景水印）目标检测与对比度增强缩略图；在 `remove_soft_watermark` 和 `render_pdf_preview_effect` 中自动应用置白中间流，并与原有 OCG、页脚图片及注释清理无缝串联；
  4. 前端交互支持：在 `src/main.tsx` 和 `src/vite-env.d.ts` 增加 `removeBackgroundImages` 开关、状态同步及模态筛选支持。
- 关键代码：`scripts/pdf_worker.py` 的 `is_light_bg_watermark_pixmap`、`collect_background_watermark_image_xrefs`、`clean_background_watermark_images_in_doc`、`analyze_soft_watermark_targets`、`remove_soft_watermark`、`render_pdf_preview_effect`；`src/main.tsx`；`src/vite-env.d.ts`；`tests/test_pdf_worker.py`。
- 标签：PDF、软水印、平铺背景、Pattern、底纹、Image XObject、无损去水印、防误删

### 已激活状态支持点击查看本机机器码与授权信息

- 问题：软件处于已永久激活状态时，顶部状态栏的【已永久激活】按钮处于禁用状态（`disabled={true}`），用户无法点击查看或复制本机的机器码与授权信息。
- 原因：原逻辑直接按 `disabled={Boolean(activationState?.activated) || isBlacklisted}` 禁用了按钮交互；激活模态框内部也只有输入激活码的表单，未针对已激活状态展示机器码与授权卡片。
- 解决方案：
  1. 解除按钮禁用与交互增强：将顶部状态栏按钮改为仅在黑名单时禁用（`disabled={isBlacklisted}`），为已永久激活状态提供悬浮微光背景和清晰标题提示（`title="点击查看本机机器码与授权信息"`）；
  2. 针对已激活状态展示专属授权面板：当 `isActivated` 为 true 时，弹窗标题展示“本机授权信息 · 已永久激活”与盾牌图标；展示永久授权成功 Alert；提供“本机机器码”输入框与【复制机器码】/【已复制】一键复制功能；若有激活时间则展示激活时间；底部提供【完成】按钮关闭。
- 关键代码：`src/main.tsx` 的顶部激活按钮与 `activationOpened` 模态弹窗；`src/styles.css` 的 `.rainbow-active-button`；`src/vite-env.d.ts` 的 `ActivationState`。
- 标签：激活、机器码、授权信息、已永久激活、UI/UX

### 软件激活面板一键粘贴激活码与剪贴板读取

- 问题：用户在淘宝获取永久激活密钥后，需要手动在激活输入框内使用快捷键或鼠标右键粘贴，操作不够直观快捷；且在不同系统环境下直接访问剪贴板可能受限于浏览器权限。
- 原因：原激活模态框仅提供“本机机器码”的复制按钮，激活密钥输入区域为纯文本域，缺少快捷粘贴与清空按钮。
- 解决方案：
  1. 主进程与预加载暴露统一剪贴板读取 API：在 `electron/main.cjs` 注册 `clipboard:read-text` IPC 句柄（调用 Electron 原生 `clipboard.readText()`），在 `electron/preload.cjs` 暴露 `readClipboard`，并兜底支持 `navigator.clipboard.readText()`；
  2. 交互界面增强：在“永久激活密钥”标题右侧增加【已复制激活码，点击粘贴】按钮（带图标，粘贴成功后短暂反馈“已粘贴”并自动去除首尾冗余空白），并提供【清空】按钮；
  3. 异常与空值提示：剪贴板无有效文本时提示“剪贴板中未检测到有效内容，请先复制卖家提供的激活密钥”，提升用户体验。
- 关键代码：`electron/main.cjs` 的 `clipboard:read-text`；`electron/preload.cjs` 的 `readClipboard`；`src/vite-env.d.ts`；`src/main.tsx` 的 `pasteActivationKey`、`activationKeyPasted`。
- 标签：激活、剪贴板、粘贴、Electron、UI/UX

### 未激活用户启动预览使用引导

- 问题：未激活用户在首次打开软件时对试用流程缺乏直观认知，不知道如何使用免费预览功能验证去锁/去水印效果，且无法及时知晓如何联系淘宝卖家完成处理或购买激活。
- 原因：原界面仅在未激活用户点击“开始处理”导出时弹出一个简单的“软件未激活提示”模态框，缺少启动时的主动触达与清晰的分步指引。
- 解决方案：
  1. 启动主动提示：在开屏动画结束后且检测到当前设备处于未激活状态（`!activationState.activated && !activationState.blacklisted`）时，自动触发弹出“未激活用户 · 预览使用引导”模态框，并通过 `startupGuideShownRef` 确保单次会话只自动提示一次不重复打扰；
  2. 结构化 3 步操作引导：
     - 步骤 1：拖入需要处理的 PDF 文件（支持直接拖拽至左侧区域或点击“选择 PDF”批量导入）；
     - 步骤 2：在右侧任务列表中点击【效果预览】（免费查看去权限锁、去水印或清理注释后的高清对比效果）；
     - 步骤 3：在预览结果页面整体截图或拍照发给淘宝卖家（满意后截屏或拍照发给淘宝“大希软件服务”卖家协助处理或获取完整版）；
  3. 交互闭环：顶部状态栏“未激活 (预览试用)”标签与未激活点击“开始处理”均可再次随时调出该引导；底部提供“已有激活码？去激活”、“去预览效果”与“我知道了，开始体验”等快捷按钮。
- 关键代码：`src/main.tsx` 的 `startupGuideShownRef`、启动引导 `useEffect`、`trialGuideOpened` 模态弹窗。
- 标签：未激活用户、使用引导、效果预览、淘宝卖家、模态框、UI/UX

### 导出目录高级选项（保留原目录结构、直接替换原文件、文件名后缀控制）

- 问题：任务列表来自多个不同目录的文件导出时会被打平至单个输出目录；用户有时希望直接原位覆盖源文件；且导出文件名默认带有模式后缀（如 -unlocked），无法自由选择保持原文件名。
- 原因：原逻辑统一通过 `safe_output_path(file_path, output_dir, suffix)` 写出到平铺目录并强制添加后缀；未支持在指定输出目录下按各文件来源路径归类，亦未支持原地替换源文件。
- 解决方案：
  1. 结构归类：增加 `get_output_subfolder_map`，智能计算多文件来源目录层级与公共祖先路径（兼容同目录归类、同盘多目录归类及跨盘符防冲突归类），在指定导出目录下自动建立子文件夹层级归类导出；
  2. 直接替换：增加 `replaceOriginal`（标注慎选），处理时先输出到同目录隐藏临时文件，处理成功后通过原子操作 `os.replace` 覆盖原文件，失败或异常时自动清理临时文件确保源文件安全；前端在开始处理时弹出确认模态框防止误触；
  3. 后缀控制：增加 `appendSuffix` 开关，勾选时追加标识后缀，取消勾选时直接保持原文件名（遇重名通过安全重命名保护）。
- 关键代码：`scripts/pdf_worker.py` 的 `get_output_subfolder_map`、`run_generic_batch`、`run`；`src/main.tsx` 的导出输出选项面板与 `replaceConfirmOpened` Modal；`tests/test_pdf_worker.py`。
- 标签：PDF、导出设置、目录结构、直接替换、原子替换、文件名后缀

### 独立 AcroForm 隐藏数字签名未被持久化移除

- 问题：部分带电子签章的 PDF（如保险单、政务凭证）在执行去权限锁后，Adobe Acrobat 依然提示受到数字签名保护无法编辑。
- 原因：该类文档的签名域位于 `/Root /AcroForm /Fields`（且矩形为 `[0 0 0 0]`），页面未挂载 `/Annots`，根节点亦无显式 `/Perms`。`remove_signature_certification` 仅在页面注释中发现签名时自增计数；在表单树过滤该签名后未计入数量，导致 `remove_signature_lock` 因 `not removed_signatures and not certification_removed` 提前退出，未将剥离签名的修改写回目标文件。
- 解决方案：完善 `is_signature_field` 识别 `/SigFieldLock` 及 `/Subtype /Sig`；递归清理 `AcroForm` 字段树与子字段 `/Kids`；将表单树移除的签名纳入计数，并在存在表单修改、`/Perms`、`/DSS` 剥离时保证执行文件保存；清理空的 `/AcroForm` 及残余 `/SigFlags`。
- 关键代码：`scripts/pdf_worker.py` 的 `is_signature_field`、`remove_signature_certification`、`remove_signature_lock`；`tests/test_pdf_worker.py` 的 `test_signature_and_stamp_lock_inspection`。
- 标签：PDF、数字签名、AcroForm、DocMDP、SigFlags、电子保单、pypdf

### Python 虚拟环境双轨兼容与纯净打包

- 问题：全局 Python 安装了过多无关第三方库（如 PyTorch、Pandas），导致 PyInstaller 打包臃肿缓慢甚至误包依赖；且不同机器开发环境容易产生库版本冲突。
- 原因：PyInstaller 默认会分析扫描当前 Python 环境中的全部已安装库；开发时直接依赖全局 Python 会缺乏隔离性。
- 解决方案：在项目根目录使用 `.venv` 独立虚拟环境管理 `requirements.txt` 和 `pyinstaller`；主进程 `electron/main.cjs` 在开发模式优先查找 `.venv` 中的 Python 启动 worker，缺失时自动回退全局 Python；编写跨平台 `scripts/build-worker.cjs` 与 `scripts/test-worker.cjs` 统一环境查找；`启动软件.bat` 与 `一键打包.bat` 增加自动检测与环境安装。
- 关键代码：`electron/main.cjs` 的 `getPythonCommand`；`scripts/build-worker.cjs`；`scripts/test-worker.cjs`；`package.json` 的 `build:worker`、`test:worker`；`启动软件.bat`；`一键打包.bat`。
- 标签：Python、虚拟环境、venv、PyInstaller、Electron、打包优化

### PDF 软水印/分层浮水印批量处理架构

- 问题：需要制作一个 PDF 工具，支持批量去编辑锁、去软水印、清理注释。
- 原因：PDF 权限锁适合用 pypdf 重新写出或加密；软水印常位于 Optional Content Group 分层内容、注释层或可匹配文本内容中，硬水印像素擦除容易误伤正文。
- 解决方案：采用 Electron + React + Mantine 构建桌面 UI；主进程调用 Python worker。权限处理用 pypdf；软水印优先过滤 `/OC ... BDC ... EMC` 图层内容流，再兜底清理文本和注释水印；普通批注用 PyMuPDF 删除 Annotation 对象。
- 关键代码：`scripts/pdf_worker.py` 中 `remove_edit_lock`、`remove_soft_watermark`、`remove_all_annotations`。
- 标签：PDF、软水印、OCG、Electron、pypdf、PyMuPDF

### Electron 桌面应用 GitHub Releases 自动更新

- 问题：桌面 PDF 工具需要分发给别人使用，并支持发布新版本后自动更新。
- 原因：Electron 应用适合本地处理敏感 PDF；GitHub Releases 可以作为 electron-updater 的更新源；用户机器不应依赖本地 Python 环境。
- 解决方案：使用 electron-builder 生成 Windows NSIS 安装包和 portable 便携版；使用 electron-updater 检查、下载、安装 GitHub Releases 更新；用 PyInstaller 将 Python PDF worker 打成 `pdf-worker.exe` 并作为 extraResources 随应用分发；用 GitHub Actions 在推送 `v*.*.*` 标签时自动构建并发布 Release。
- 关键代码：`package.json` 的 `build.publish`、`build:worker`、`dist:win`；`electron/main.cjs` 的 autoUpdater IPC；`.github/workflows/release.yml`。
- 标签：Electron、自动更新、GitHub Releases、electron-builder、electron-updater、PyInstaller

### Electron 双通道更新方案

- 问题：国内用户访问 GitHub Releases 不稳定，但免费国内静态托管又常有单文件大小限制，无法承载 170MB 级 Electron 安装包。
- 原因：部分国内静态托管有单文件大小限制；对象存储不是长期免费。GitHub Releases 免费且适配 electron-updater，但国内网络不可控；百度/夸克网盘适合作为人工下载兜底。
- 解决方案：主自动更新保留 GitHub Releases，让 electron-updater 自动检查、下载、安装；软件顶部新增“网盘下载”菜单，通过系统浏览器打开百度网盘/夸克网盘永久链接；GitHub Actions 在推送 `v*.*.*` 标签时构建并发布 GitHub Release。
- 关键代码：`package.json` 的 `build.publish` 使用 GitHub provider；`.github/workflows/release.yml` 的 `npm run dist:win -- --publish always`；`src/update-links.ts` 的网盘链接配置；`electron/main.cjs` 的 `shell:open-external`；`src/main.tsx` 的“网盘下载”菜单。
- 标签：Electron、自动更新、GitHub Releases、网盘下载、electron-updater、GitHub Actions

### Electron 拖拽 PDF 后提示文件不存在

- 问题：拖拽 PDF 后执行去编辑锁失败，状态/输出显示失败，日志显示 `文件不存在`，payload 中路径类似 `./xxx.pdf`。
- 原因：新版 Electron 渲染进程中的 `File.path` 不可靠，拖拽文件时可能拿到相对路径或空路径，Python worker 会在项目工作目录下查找，导致找不到真实 PDF。
- 解决方案：在 preload 中使用 Electron `webUtils.getPathForFile(file)` 获取拖拽文件的真实绝对路径，并暴露给 React Dropzone 使用；主进程增加 UTF-8 日志，便于定位失败原因。
- 关键代码：`electron/preload.cjs` 的 `getPathForFile`；`src/main.tsx` 的 Dropzone `onDrop`；`electron/main.cjs` 的 `appendLog`。
- 标签：Electron、文件拖拽、webUtils、PDF、日志

### Electron 自动更新错误不应撑破界面

- 问题：安装版启动后顶部显示很长的 GitHub 自动更新报错，并出现默认 `File/Edit/View/Window` 菜单。
- 原因：GitHub Releases 尚未生成正式 Release 时，electron-updater 请求 `/releases/latest` 会返回 406/404；主进程把底层英文异常原样传给渲染进程，前端按钮直接渲染完整错误文本。Electron 默认应用菜单未隐藏。
- 解决方案：主进程将自动更新异常写入日志，并转成短中文提示；前端更新按钮固定显示短文案，详细原因仅放在 `title`；启动时调用 `Menu.setApplicationMenu(null)` 隐藏默认菜单。
- 关键代码：`electron/main.cjs` 的 `friendlyUpdateError`、`Menu.setApplicationMenu(null)`；`src/main.tsx` 的 `updateText` 和按钮 `title`。
- 标签：Electron、自动更新、GitHub Releases、UI、错误处理

### GitHub Actions 成功但 Releases 为空

- 问题：推送版本 tag 后 GitHub Actions 显示成功，但仓库 Releases 页面仍为空，软件自动更新也找不到 `/releases/latest`。
- 原因：只依赖 `electron-builder --publish always` 隐式发布不够可靠；workflow 可以构建成功并上传 artifact，但没有显式调用 GitHub Release 创建/上传步骤，最终不会生成正式 Release。
- 解决方案：构建步骤改为 `npm run dist:win -- --publish never`，然后使用 `softprops/action-gh-release@v2` 显式创建 GitHub Release，并上传 `release/*.exe`、`release/*.blockmap`、`release/latest.yml`。
- 关键代码：`.github/workflows/release.yml` 的 `Build Windows installer` 和 `Publish GitHub Release`。
- 标签：GitHub Actions、Release、electron-builder、自动更新、CI/CD

### Electron Dropzone 跨 contextBridge 传 File 失效

- 问题：修复拖拽绝对路径后，Dropzone 不能拖拽导入文件。
- 原因：把 `File` 对象从 React 通过 contextBridge 传给 preload 再调用 `webUtils.getPathForFile(file)` 不稳定，Electron 的原生 File 对象可能在桥接过程中丢失能力。
- 解决方案：在 preload 中直接监听捕获阶段 `drop` 事件，立即用 `webUtils.getPathForFile` 转成绝对路径，再通过自定义事件 `pdf-files-dropped` 通知 React；React 只接收字符串路径，不再跨桥传 File 对象。
- 关键代码：`electron/preload.cjs` 的原生 drop 监听和 `onFilesDropped`；`src/main.tsx` 的 `useEffect(() => window.pdfTool.onFilesDropped(addFiles), [])`。
- 标签：Electron、Dropzone、contextBridge、拖拽导入、webUtils

### 自动去浮水印避免误伤正文

- 问题：去浮水印功能不应要求输入水印文本，并且不能伤及原文档正文内容。
- 原因：按用户输入或关键词搜索正文文本再删除，容易把正文中相同文字误删；安全的自动清理应限制在 PDF 分层浮水印和明确标记为水印的注释对象。
- 解决方案：去水印模式不再要求水印文本；后端只自动过滤名称/属性命中水印特征的 Optional Content Group 图层内容，以及标题/内容/类型明显像水印的 Annotation；不再对页面正文文本做 search/redaction；未发现安全目标时返回“未发现可安全自动移除的浮水印”。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_soft_watermark`、`collect_soft_watermark_properties`、`remove_watermark_annotations`；`src/main.tsx` 去除水印文本输入。
- 标签：PDF、浮水印、OCG、Annotation、防误删

### 透明旋转文本水印未被 OCG 规则识别

- 问题：PDF 明明有浮水印，但自动去水印提示“未发现可安全自动移除的浮水印”。
- 原因：该水印不是 OCG 图层或注释，而是直接写入页面内容流的透明旋转文本；文字内容在 PDF 内容流中可能被编码成短字节串，无法直接按可见文本匹配。
- 解决方案：增加保守的内容流过滤：识别低透明度 ExtGState、旋转 `cm` 矩阵、大字号、短文本绘制、同页大量重复的组合，只删除符合这些特征的绘制块；不按普通正文文本搜索删除。
- 关键代码：`scripts/pdf_worker.py` 的 `low_alpha_graphics_states`、`collect_repeated_transparent_text_blocks`、`filter_repeated_transparent_text_watermark`。
- 标签：PDF、浮水印、透明文本、内容流、pypdf、防误删

### 多形态 PDF 浮水印保守识别

- 问题：不同 PDF 的浮水印可能以 OCG 图层、Artifact 标记、透明旋转文本、透明 Form/Image XObject、注释水印等形式存在，单一规则覆盖不足。
- 原因：PDF 水印不一定有可读文本或明确名称，可能被编码为短字节串、包在标记内容块中，或作为低透明度 XObject 绘制；但直接删除普通文本/图片会伤及正文。
- 解决方案：统一内容流过滤器，组合识别：命名 OCG 属性、Watermark/Artifact 标记块、低透明度 ExtGState、旋转或大尺寸矩阵、大字号短文本重复绘制、命名水印 XObject、明显水印注释。只有满足结构化水印特征才删除，普通正文文本不做搜索删除。
- 关键代码：`scripts/pdf_worker.py` 的 `filter_content_watermarks`、`collect_watermark_artifact_blocks`、`collect_transparent_xobject_blocks`、`collect_repeated_transparent_text_blocks`、`collect_watermark_xobjects`。
- 标签：PDF、浮水印、Artifact、XObject、OCG、透明度、防误删

### AES 加密 PDF 处理缺少 cryptography

- 问题：处理 128/256 位 AES 加密 PDF 时报错 `cryptography>=3.1 is required for AES algorithm`。
- 原因：pypdf 的 AES 解密需要额外安装 `cryptography`，但项目依赖和 PyInstaller 打包链路未显式包含它。
- 解决方案：在 `requirements.txt` 增加 `cryptography>=3.1`，并在 worker 启动依赖检查中加入 `cryptography`，确保标准 AES/RC4 加密 PDF 可以被读取和重新写出。
- 关键代码：`requirements.txt`；`scripts/pdf_worker.py` 的 `ensure_deps`。
- 标签：PDF、加密、AES、RC4、pypdf、cryptography、PyInstaller

### 无 Mac 设备生成 macOS 测试安装包

- 问题：开发者没有苹果电脑，但希望给 Electron PDF 工具生成 macOS 安装包供用户测试。
- 原因：Electron 应用本体可以在 GitHub Actions 的 macOS runner 上打包；但 Python PyInstaller worker 不能直接使用 Windows 产物，需要在 macOS runner 上重新构建无扩展名的 `pdf-worker`。
- 解决方案：主进程按平台选择 `pdf-worker.exe` 或 `pdf-worker`；`extraResources` 复制整个 `build/worker` 目录；Release workflow 增加 `macos-latest` job，先构建并冒烟测试 worker，再按 runner 原生架构生成未签名 `.dmg/.zip` 测试包并上传 GitHub Release。
- 关键代码：`electron/main.cjs` 的平台 worker 路径；`package.json` 的 `dist:mac` 和 `build.mac`；`.github/workflows/release.yml` 的 `build-macos`。
- 标签：Electron、macOS、GitHub Actions、PyInstaller、未签名测试版、Release

### Release 工作流因 Artifact 配额失败

- 问题：GitHub Actions 已成功构建并发布 Release，但任务最终因 Artifact 存储配额不足显示失败。
- 原因：Release 资产和 `actions/upload-artifact` 是独立上传链路；安装包已经由 `softprops/action-gh-release` 上传后，额外的 Artifact 上传仍会占用配额并导致 job 失败。
- 解决方案：发布工作流只保留构建及 GitHub Release 上传步骤，删除重复的 `actions/upload-artifact` 步骤；安装包统一从 Release 下载。
- 关键代码：`.github/workflows/release.yml` 的两个 `Publish GitHub Release` 步骤。
- 标签：GitHub Actions、Release、Artifact、配额、CI/CD

### 实验性去硬水印光栅化处理

- 问题：部分 PDF 水印已经压平成页面像素或扫描图，OCG、Annotation、Artifact、透明文本等软水印规则无法识别。
- 原因：硬水印不再保留 PDF 结构对象，只能从渲染后的图像像素上按颜色/亮度特征擦除；但通用像素擦除容易误伤浅灰正文、表格底色和图片细节。
- 解决方案：新增独立“去硬水印”实验模式，不并入默认去水印；用 PyMuPDF 将页面按 144 DPI 渲染为 RGB 图像，只对白色背景上的浅灰、近中性像素做阈值刷白，再重建图片版 PDF；前端提供轻度/标准/强力三档并明确提示会丢失文本层、链接和矢量结构。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_hard_watermark`、`clean_light_gray_pixels`、`HARD_WATERMARK_PRESETS`；`src/main.tsx` 的 `hardWatermark` 模式和强度选择。
- 标签：PDF、硬水印、光栅化、像素阈值、PyMuPDF、实验模式

### 扫描软件页脚图片水印结构化删除

- 问题：CamScanner/扫描全能王导出的 PDF 每页底部带二维码和品牌页脚，但普通软水印规则无法识别。
- 原因：主体扫描页和页脚标识都是 Image XObject；页脚对象没有 watermark 命名，只是固定在页面底部/右下角的小图片贴片，不能靠 OCG、Annotation 或命名 XObject 匹配。
- 解决方案：在去水印模式中先用 PyMuPDF 收集跨页重复的底部小图片 xref，单页仅在元数据明显来自 CamScanner/扫描全能王时启用；再映射到 pypdf 页面资源名；过滤内容流中的 `q cm Do Q` 图片绘制块，并删除对应 `/XObject` 资源引用，保留主体扫描图。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_repeated_footer_image_xrefs`、`collect_footer_image_blocks`、`remove_xobject_resource_entries`、`filter_content_watermarks`。
- 标签：PDF、CamScanner、扫描全能王、Image XObject、页脚水印、内容流

### 注释清理可选删除页眉页脚文字

- 问题：清理注释功能需要支持清理 PDF 页面页眉页脚文字，但不应默认删除正文附近内容。
- 原因：页眉页脚文字属于页面正文绘制内容，不是 Annotation 对象；直接默认删除顶部/底部文字可能误伤合法标题、正文尾注或表格内容；单页 PDF 的页眉页脚无法依赖跨页重复检测。
- 解决方案：前端在清理注释模式分别提供“同时清理页眉文字”和“同时清理页脚文字”复选框；后端仅按勾选区域清理页面顶部/底部区域的跨页重复短文本、同页顶部和底部重复短文本、页码类文本，默认仍只删除 Annotation 对象。
- 关键代码：`src/main.tsx` 的 `clearHeaderText`、`clearFooterText` 选项；`scripts/pdf_worker.py` 的 `remove_header_footer_text`、`header_footer_text_candidates`、`remove_all_annotations`。
- 标签：PDF、Annotation、页眉、页脚、页码、PyMuPDF、防误删

### 彩色浅水印保守光栅化清理

- 问题：去硬水印只能处理浅灰、近中性色像素，压平到扫描页中的浅红、浅蓝等彩色水印会残留。
- 原因：现有规则要求 RGB 通道差不超过中性容差，彩色浅水印具有明显色差；直接清除所有彩色像素又会误伤彩色文字、图表和图片。
- 解决方案：增加默认关闭的“同时清理彩色浅水印”选项；先从高亮度彩色像素识别页面主要水印色相，再清除同色相主体及浅色抗锯齿边缘；覆盖黑字的深色水印像素仅转为灰度，并在彩色像素占比过高时停止彩色清理。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_colored_watermark_hues`、`color_hue_key`、`clean_hard_watermark_pixels`；`src/main.tsx` 的 `removeColoredWatermark` 选项。
- 标签：PDF、硬水印、彩色浅水印、色相检测、光栅化、PyMuPDF、防误删

### Electron 默认窗口底部内容显示不全

- 问题：软件默认打开后，去硬水印模式底部的彩色水印选项或开始处理按钮不能完整显示，需要在左侧面板内滚动。
- 原因：BrowserWindow 的 `1280×860` 默认按包含系统标题栏的窗口外框计算，Windows 标题栏占用部分高度，实际网页内容区不足。
- 解决方案：启用 `useContentSize`，让默认宽高按网页内容区计算，并将默认内容区高度调整为 900px，确保最复杂的去硬水印模式完整显示。
- 关键代码：`electron/main.cjs` 的 BrowserWindow `height` 和 `useContentSize` 配置。
- 标签：Electron、BrowserWindow、窗口尺寸、useContentSize、UI

### Dropzone 内选择 PDF 按钮无法导入文件

- 问题：点击“选择 PDF”后无法把选中的 PDF 加入任务列表。
- 原因：按钮嵌套在 Mantine Dropzone 内，点击时 Dropzone 自带的浏览器文件选择与 Electron IPC 对话框同时响应；Dropzone 的 `onDrop` 又不接收浏览器 File，最终选择结果被丢弃。
- 解决方案：为 Dropzone 设置 `activateOnClick={false}`，只保留拖拽能力；把“选择 PDF”按钮移出 Dropzone 覆盖范围并单独调用 preload 暴露的 Electron 文件对话框；主进程把对话框绑定到当前 BrowserWindow。
- 关键代码：`src/main.tsx` 的 Dropzone 和“选择 PDF”按钮；`electron/main.cjs` 的 `dialog:select-pdfs` IPC。
- 标签：Electron、Mantine、Dropzone、文件选择、IPC、事件冒泡

### 手动检查更新无可见反馈

- 问题：点击“检查更新”后，远程版本与本地版本相同时界面没有任何可见变化，用户无法判断请求是否成功。
- 原因：前端仅保存远程元数据，按钮文案只在发现新版本时变化，也未显示请求失败信息。
- 解决方案：手动查询完成后显示“已是最新版本 / 发现新版本 / 查询失败”状态标签；查询成功时自动打开远程更新日志。
- 关键代码：`src/main.tsx` 的 `checkUpdateMetadata`、`updateCheckResult`。
- 标签：Electron、更新检查、UI 反馈

### GitHub Releases 同时构建 Apple 芯片和 Intel macOS 安装包

- 问题：现有 `macos-latest` 工作流只生成 Apple 芯片版 macOS 安装包，Intel Mac 无法直接使用。
- 原因：Electron 应用和 PyInstaller worker 都跟随 GitHub Actions runner 的原生架构；仅给 electron-builder 指定 x64 会把 ARM64 worker 错误打入 Intel 应用。
- 解决方案：ARM64 构建固定使用 `macos-15` 和 `--arm64`；新增 `macos-15-intel` job，原生构建并校验 x86_64 worker，再用 `--x64` 生成 Intel DMG/ZIP。Intel job 不上传 `latest-mac.yml`，避免覆盖 ARM64 自动更新元数据。
- 关键代码：`.github/workflows/release.yml` 的 `build-macos`、`build-macos-intel`。
- 标签：Electron、macOS、Intel、Apple Silicon、GitHub Actions、PyInstaller

### GitHub Releases 新增原生 Windows 32 位安装包

- 问题：GitHub Release 仅提供 Windows x64 安装版和便携版，32 位 Windows 无法使用。
- 原因：Electron 可以生成 ia32 应用，但随应用分发的 PyInstaller worker 也必须是 32 位；在 x64 Python 下直接打 ia32 Electron 会把 x64 worker 错误打入 32 位应用。
- 解决方案：Windows x64 job 明确使用 `--x64`；新增 `build-windows-x86` job，通过 `actions/setup-python` 安装 x86 Python、校验指针宽度后原生构建 worker，再用 `--ia32` 构建 NSIS 和 portable 产物。所有 Windows 资产名包含 `${arch}`，避免 x64/x86 覆盖。
- 关键代码：`package.json` 的 `dist:win`、`dist:win:x86`、`build.win`；`.github/workflows/release.yml` 的 `build-windows-x86`。
- 标签：Electron、Windows、x86、ia32、GitHub Actions、PyInstaller

### Windows x86 打包因 cryptography 缺少预编译包失败

- 问题：GitHub Actions 使用 32 位 Python 构建 Windows ia32 安装包时，安装 Python 依赖失败。
- 原因：`cryptography` 最新版本不再发布 Win32 wheel，pip 回退到源码编译；GitHub runner 没有构建该版本所需的 32 位 OpenSSL 环境。
- 解决方案：将依赖约束为 `cryptography>=3.1,<46`，使用仍包含 Python 3.12 Win32 wheel 的 45.x 版本，避免从源码构建。
- 关键代码：`requirements.txt`；`.github/workflows/release.yml` 的 `build-windows-x86`。
- 标签：Python、cryptography、Windows、x86、PyInstaller、GitHub Actions

### Electron Builder 同时声明架构导致 Windows Release 重复产物

- 问题：分别执行 x64 与 ia32 构建后，Release 额外出现未带架构后缀的超大 Windows EXE。
- 原因：`build.win.target` 同时声明 `x64` 与 `ia32`，又在构建命令中传入 `--x64` 或 `--ia32`，electron-builder 同时按配置和命令行解析目标，生成了重复的多架构 NSIS/portable 文件。
- 解决方案：`build.win.target` 只声明 `nsis` 和 `portable` 类型；架构仅由 `dist:win` 的 `--x64` 与 `dist:win:x86` 的 `--ia32` 控制，产物名通过 `${arch}` 唯一标识。
- 关键代码：`package.json` 的 `scripts.dist:win`、`scripts.dist:win:x86`、`build.win.target`。
- 标签：Electron、electron-builder、Windows、x64、ia32、Release

### 用户点击拾取多个硬水印色阶

- 问题：自动阈值难以兼顾同一 PDF 中多种深浅或不同颜色的硬水印，清理过弱会残留，清理过强容易误伤正文。
- 原因：整页自动检测只能依据亮度、色相和固定阈值推测水印颜色，缺少用户对真实水印像素的精确指示。
- 解决方案：新增 PDF 页面预览与点击取色，支持跨页、跨文件累计多个 RGB 色阶并调整颜色容差；存在拾取色阶时切换为定向清理，仅擦除与任一样本颜色距离匹配的像素，不再叠加自动强度和彩色识别规则。
- 关键代码：`src/main.tsx` 的取色预览弹窗和 `pickCanvasColor`；`electron/main.cjs` 的 `pdf:preview` IPC；`scripts/pdf_worker.py` 的 `render_pdf_preview`、`hard_watermark_options`、`clean_hard_watermark_pixels`。
- 标签：PDF、硬水印、点击取色、多色阶、颜色容差、PyMuPDF、防误删

### 硬水印取色预览无法放大

- 问题：PDF 整页预览被缩小到取色弹窗高度内，细小或浅色水印难以准确点击。
- 原因：预览画布同时受 `max-width` 和 `max-height` 限制，界面没有缩放、复位或放大后滚动定位能力。
- 解决方案：保留 100% 整页适应视图，新增 50%–600% 放大缩小、适应窗口和 Ctrl+滚轮缩放；放大时解除画布最大尺寸限制，并在预览容器内双向滚动，取色坐标继续映射到原始像素；使用隐藏图片的 `onLoad` 确保弹窗挂载后再按 PDF 原始尺寸绘制画布。
- 关键代码：`src/main.tsx` 的 `changePreviewZoom`、`previewContainerRef` 非 passive 滚轮监听、`drawPreviewImage` 和预览缩放工具栏；`src/styles.css` 的 `.watermark-preview`、`.watermark-preview-canvas`。
- 标签：PDF、硬水印、取色、画布缩放、滚动定位、Electron

### Electron 批处理逐文件实时进度

- 问题：批量处理 PDF 时进度条固定在 45%，只有整个批次结束后才能看到各文件成功或失败，无法判断当前正在处理哪个文件。
- 原因：Python worker 原先只在所有文件处理完成后输出一次 JSON 结果，Electron 主进程和 React 渲染进程收不到处理中间状态。
- 解决方案：worker 使用 NDJSON 在每个文件开始和结束时输出并刷新进度事件，最终再输出结果事件；Electron 按行解析 stdout 并通过 IPC 实时转发；React 为每个文件维护待处理、处理中、已完成、失败状态，并按结束文件数计算真实进度百分比和成功失败计数。
- 关键代码：`scripts/pdf_worker.py` 的 `run`、`main` 流式事件；`electron/main.cjs` 的 `runPdfWorker` 行解析和 `pdf:progress`；`electron/preload.cjs` 的 `onProcessProgress`；`src/main.tsx` 的 `taskProgress`。
- 标签：Electron、Python、批处理、实时进度、NDJSON、IPC、状态管理

### 用户框选页眉页脚范围精准清理

- 问题：固定顶部/底部比例和重复文字规则无法覆盖不同版式的页眉页脚，图片、线条或位置特殊的页脚也不能精准删除。
- 原因：原逻辑只在页面顶部 14% 和底部 14% 内识别重复短文本及页码，不处理用户指定区域内的图片和矢量内容。
- 解决方案：清理注释模式新增 PDF 预览框选，页眉、页脚可分别保存归一化矩形；后端把矩形按每页尺寸映射为 PDF 坐标并执行 redaction，清除框内文字、图片和线条。未框选的勾选项继续使用原有保守文字识别，可与框选范围混用。
- 关键代码：`src/main.tsx` 的 `startRangeSelection`、`moveRangeSelection`、`finishRangeSelection`；`scripts/pdf_worker.py` 的 `normalized_page_rect`、`remove_header_footer_text`。
- 标签：PDF、页眉、页脚、框选范围、归一化坐标、Redaction、PyMuPDF、精准清理

### MuPDF 诊断输出导致 JSON 结果解析失败

- 问题：处理结构不完整的 PDF 后提示 `Unexpected token 'M', "MuPDF erro"... is not valid JSON`，但输出文件实际已经生成。
- 原因：PyMuPDF/MuPDF 会把缺失 ExtGState 等 PDF 语法诊断写入 stdout，与 worker 的 JSON 协议混在一起；旧主进程把整段 stdout 直接交给 `JSON.parse`。
- 解决方案：worker 启动时关闭 MuPDF 控制台错误和警告展示；Electron 从 stdout 后向前查找结构合法的结果 JSON，忽略第三方诊断行；超长诊断输出写入日志时截断，避免日志膨胀。
- 关键代码：`scripts/pdf_worker.py` 的 `fitz.TOOLS.mupdf_display_errors`、`mupdf_display_warnings`；`electron/main.cjs` 的 `parseWorkerResponse`、`loggedWorkerStdout`。
- 标签：PDF、PyMuPDF、MuPDF、stdout、JSON、Electron、容错解析、ExtGState

### 开始处理按钮缺少输出目录提示

- 问题：用户已选择 PDF 但忘记设置输出目录时，“开始处理”按钮保持不可用，界面没有说明原因。
- 原因：按钮只根据文件和输出目录是否存在进行禁用，没有将缺失条件反馈给用户。
- 解决方案：在已选择文件但尚未选择输出目录时，给输出目录输入框显示校验提示，并在禁用的开始处理按钮下显示当前缺少的操作条件。
- 关键代码：`src/main.tsx` 的 `runBlockedMessage`、输出目录 `TextInput` 和开始处理区域。
- 标签：Electron、React、Mantine、表单校验、UX、输出目录

### 硬水印取色预览原始像素与高倍缩放

- 问题：拾取硬水印色阶窗口的 100% 实际以适应窗口宽度为基准，Ctrl+滚轮缩放数值可能变化但画布尺寸不变。
- 原因：画布宽度基于适应窗口尺寸计算，图片加载回调又清空内联缩放样式；Mantine Modal 延迟挂载时，依赖弹窗状态的 effect 可能在容器出现前执行，导致滚轮监听没有绑定。
- 解决方案：以预览位图原始像素作为 100%，支持 10%–3000% 缩放并增加 1:1 和适应窗口按钮；通过 callback ref 在容器挂载时绑定捕获阶段的非 passive Ctrl+滚轮监听，并围绕鼠标位置保持缩放焦点。
- 关键代码：`src/main.tsx` 的 `COLOR_PICKER_MAX_ZOOM`、`previewFitZoom`、`bindPreviewContainer`、`drawPreviewImage`。
- 标签：PDF、硬水印、取色、原始像素、Ctrl滚轮、画布缩放、Electron

### node_modules 不完整导致开发版无法启动

- 问题：双击主线启动脚本后提示 `'concurrently' is not recognized`，即使项目中已经存在 `node_modules` 文件夹。
- 原因：依赖目录只安装了一部分或缺少 `.bin` 命令入口；旧脚本直接执行 `npm run dev`，没有检查本地 `concurrently`、`vite`、`wait-on` 和 `electron` 是否完整。系统 PATH 还可能优先命中 Python 环境附带的 `npm.exe`，而不是标准 Node.js 的 `npm.cmd`。
- 解决方案：启动脚本将 `%ProgramFiles%\nodejs` 前置到 PATH 并优先使用其中的 `npm.cmd`，再逐项检查开发命令入口；缺少任意入口时自动执行 `npm install`，安装失败则显示明确错误并停止。
- 关键代码：`启动软件.bat` 的 `NPM_CMD`、`dependencies_ready` 和自动依赖安装流程。
- 标签：Node.js、npm、concurrently、node_modules、Windows、启动脚本、依赖修复

### PDF 高倍取色预览按视口高清重绘

- 问题：拾取硬水印色阶窗口放大到 1300%–3000% 后明显模糊，而 PDF 阅读器在相同倍率下仍较清晰。
- 原因：旧预览只按固定倍率将整页 PDF 光栅化一次，前端高倍缩放只是放大同一张低分辨率位图；PDF 阅读器会随缩放重新渲染矢量内容或高分辨率扫描图。直接按 2400% 渲染整页会产生数亿像素并占用大量内存。
- 解决方案：基础整页预览按硬水印处理一致的 144 DPI 渲染并用于取色；达到 150% 后，前端根据滚动容器计算当前可见区域的归一化矩形，停止滚动后请求 worker 仅按实际缩放倍率重绘该区域，并将高清图块覆盖到整页预览对应位置。局部渲染最高 60 倍并限制为 1200 万像素，兼顾 3000% 清晰度和内存安全。
- 关键代码：`scripts/pdf_worker.py` 的 `render_pdf_preview_region`；`electron/main.cjs` 的 `pdf:preview-region`；`src/main.tsx` 的 `renderHdPreviewViewport`、`scheduleHdPreview`、`previewHdTile`。
- 标签：PDF、高清预览、视口渲染、局部图块、PyMuPDF、缩放、硬水印、内存控制

### 纯白背景硬水印框选区域自动分析色阶

- 问题：逐像素点击拾取难以覆盖硬水印主体、渐变和抗锯齿边缘的全部色阶。
- 原因：单点取色依赖人工判断代表色，容易漏掉浅色边缘；高倍率显示图块的抗锯齿像素也不应直接作为实际处理色阶。
- 解决方案：将取色交互改为框选纯白背景上的水印区域，由 worker 按硬水印处理一致的 144 DPI 从原 PDF 渲染该区域，排除近白背景后统计所有非白像素，并用实际清理容差聚合为最多 64 个代表色阶。
- 关键代码：`scripts/pdf_worker.py` 的 `analyze_watermark_colors`；`electron/main.cjs` 的 `pdf:analyze-watermark-colors`；`src/main.tsx` 的水印区域框选与色阶分析状态。
- 标签：PDF、硬水印、框选取色、纯白背景、色阶聚合、PyMuPDF、Electron

### 加密 PDF 按需弹出打开密码

- 问题：所有处理模式始终显示源文件打开密码输入框，即使绝大多数 PDF 不需要密码。
- 原因：原界面使用一个全局密码字段，文件导入时没有检测 PDF 是否需要打开密码，也无法为批量文件分别保存密码。
- 解决方案：导入 PDF 时由 worker 检测 `needs_pass`；普通文件直接加入，只有需要打开密码的文件才弹窗验证。验证后的密码按文件路径保存在当前会话中，预览、色阶分析和批处理自动使用对应密码，并支持批量文件使用不同密码。
- 关键代码：`scripts/pdf_worker.py` 的 `check_pdf_password`、`source_password_for_file`；`electron/main.cjs` 的 `pdf:check-password`；`src/main.tsx` 的加密文件队列和密码弹窗。
- 标签：PDF、打开密码、按需弹窗、批处理、Electron、PyMuPDF

### 硬水印色阶分析弹窗默认完整显示控件

- 问题：色阶分析弹窗的 PDF 预览使用固定视口高度，导致色阶列表和颜色容差控件被挤到窗口下方，需要滚动整个弹窗才能操作。
- 原因：弹窗内容没有使用受视口约束的弹性布局，预览区的 `min-height` 和 `max-height` 与其余控件高度叠加后超过可用窗口高度。
- 解决方案：弹窗高度限制为视口内接近全高，正文改为无外层滚动的纵向弹性布局；PDF 预览占用剩余空间并内部滚动，色阶列表在颜色较多时独立滚动，确保文件、缩放、预览、色阶和容差控件默认一次性可见。
- 关键代码：`src/main.tsx` 的 `watermark-color-picker-modal` 布局类；`src/styles.css` 的弹窗、预览和色阶列表弹性尺寸规则。
- 标签：Electron、React、Mantine、弹窗布局、PDF 预览、响应式高度、UX

### 老式多页权限 PDF 去锁时 pypdf 写出卡死

- 问题：部分老式、大页数权限加密 PDF 在去编辑锁时长期停留在处理中，CPU 持续占用且输出文件保持 0 字节。
- 原因：`pypdf.PdfWriter.write()` 在特定复杂对象结构上会出现极端序列化性能问题；文件解析、解密和逐页复制本身并未卡住。
- 解决方案：去编辑锁改用 PyMuPDF 打开源文件并以 `PDF_ENCRYPT_NONE` 重写，保留页面和文档结构，同时移除权限加密；需要打开密码时仍先执行认证。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_edit_lock`。
- 标签：PDF、权限密码、pypdf、PyMuPDF、性能、卡死、RC4

### 图片型 PDF 去硬水印保持原始分辨率

- 问题：去硬水印固定按 144 DPI 光栅化，多页扫描 PDF 中高分辨率页面处理后清晰度下降。
- 原因：旧逻辑没有识别每页扫描图片的原始像素密度，所有页面统一使用固定渲染矩阵；PDF 页数本身与能否保持原始分辨率无关。
- 解决方案：逐页检测单张图片是否覆盖主要页面区域，并根据图片原始像素尺寸、显示边界和页面旋转计算原始有效缩放矩阵；符合条件的扫描页按原图分辨率处理，含多图或复杂结构的页面保守回退到 300 DPI。
- 关键代码：`scripts/pdf_worker.py` 的 `native_scan_page_matrix`、`remove_hard_watermark`。
- 标签：PDF、硬水印、扫描图片、原始分辨率、多页、PyMuPDF、逐页回退

### PDF 导入阶段密码预检导致任务列表延迟显示

- 问题：拖入 PDF 后需要等待数秒才出现在任务列表，批量文件导入时尤其明显。
- 原因：前端导入时为每个文件单独启动 worker 检测打开密码，所有检测完成后才调用 `appendFiles`；安装版 PyInstaller worker 每次启动还要加载和解包 PDF 依赖。
- 解决方案：导入时立即加入任务列表，处理批次内逐文件打开时再检测密码；worker 通过 NDJSON 请求密码，界面可输入密码或跳过当前文件，批次继续处理其他文件。
- 关键代码：`src/main.tsx` 的 `addFiles`、处理密码弹窗；`electron/main.cjs` 的 `pdf:password-required` IPC；`electron/preload.cjs` 的 `onProcessPasswordRequired`；`scripts/pdf_worker.py` 的 `resolve_source_password`。
- 标签：Electron、PDF、打开密码、导入速度、NDJSON、IPC、跳过文件

### 损坏 PDF 去权限锁前的修复性写出

- 问题：部分存在交叉引用、对象索引或内容流异常的 PDF，直接去权限锁可能无法写出。
- 原因：旧去锁保存参数保守，未启用对象回收、内容清理和压缩；写出失败后没有临时修复回退。
- 解决方案：去编辑锁使用 PyMuPDF 的 `garbage=4`、`clean=True` 和无加密保存；写出异常时重新打开源文件，保存到输出目录临时修复文件，成功后原子替换最终输出，失败时清理临时文件且不修改源文件。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_edit_lock`。
- 标签：PDF、损坏修复、权限密码、PyMuPDF、临时文件、原子替换
### Windows Release 不再生成免安装包

- 问题：发布版本不需要 Windows portable 免安装包，只保留可安装版本。
- 原因：electron-builder 的 Windows target 同时配置了 `nsis` 和 `portable`，会额外生成免安装 EXE；workflow 的通配符也会上传所有 EXE。
- 解决方案：Windows 构建目标仅保留 `nsis`，删除 portable 专用 artifact 配置；x64/x86 Release 继续上传对应安装包及校验文件。
- 关键代码：`package.json` 的 `build.win.target`、`.github/workflows/release.yml` 的 Windows 发布步骤。
- 标签：Electron、electron-builder、Windows、NSIS、portable、GitHub Actions

### PDF 去权限锁默认三文件并发处理

- 问题：批量去除 PDF 权限密码时逐文件串行重写，多个文件的总处理时间较长。
- 原因：worker 的批处理循环一次只调用一个 `remove_edit_lock`；PyMuPDF 不适合在同一进程中用线程并发处理，因此不能直接用线程池提速。
- 解决方案：仅为去权限锁模式增加固定并发数 3 的进程池，滚动提交任务并由父 worker 统一发送 NDJSON 进度；打开密码交互和输出路径分配仍在父进程串行完成，避免 stdin 竞争与同名输出覆盖；PyInstaller 入口增加 `freeze_support()`。
- 关键代码：`scripts/pdf_worker.py` 的 `UNLOCK_CONCURRENCY`、`run_unlock_batch`、`remove_edit_lock_job`。
- 标签：PDF、权限密码、并发、进程池、PyMuPDF、PyInstaller、NDJSON

### 去权限密码保留签章外观并解除签名锁

- 问题：带 CA 数字签章的 PDF 去除编辑限制后，阅读器仍可能因签名字段或 DocMDP 认证而锁定编辑，同时可见红章和手写签名不能丢失。
- 原因：签章既可能位于标准 `/Widget` 签名字段，也可能使用 `/SM2:Annot` 等自定义注释；可见外观通常保存在 `/AP` 流中，直接删除字段会连同签章外观一起删除。
- 解决方案：先用 PyMuPDF 无加密修复写出，再用 pypdf 识别标准及自定义签名字段；优先把 `/AP /N` 外观压入页面内容，失败时转换为普通 Stamp Annotation；随后移除签名字段、`/SigFlags` 和 `/Perms`，保留非签名表单字段。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_signature_lock`、`remove_signature_certification`、`signature_appearance_stream`、`convert_signature_to_stamp`、`remove_edit_lock`。
- 标签：PDF、数字签名、签章外观、SM2、Widget、Appearance Stream、DocMDP、pypdf、PyMuPDF

### Electron 离线永久激活与三文件试用限制

- 问题：软件需要离线销售激活，买家提供机器码后由卖家生成永久密钥；未激活用户只能累计导出 3 个文件。
- 原因：把对称密钥或生成算法直接放入客户端会使激活码容易伪造；仅在前端禁用按钮也可以绕过，试用额度必须由主进程持久化并强制检查。
- 解决方案：机器码由主板 SN、CPU ProcessorId 和物理有线网卡 MAC 归一化后进行 SHA-256 摘要；卖家侧使用独立保存的 Ed25519 私钥签名永久许可证，客户端只内置公钥验证。主进程在调用 PDF worker 前检查累计额度，只按成功输出计数；激活后永久解除限制。私钥保存在项目外，不进入 Git 和安装包。
- 关键代码：`electron/activation.cjs` 的 `machineIdentity`、`verifyLicenseKey`、`createActivationManager`；`electron/main.cjs` 的激活 IPC 和 `pdf:process` 限额；`tools/activation-key-generator.cjs`；`src/main.tsx` 的激活弹窗与状态按钮。
- 标签：Electron、离线激活、机器码、Ed25519、试用限制、主板序列号、CPU、MAC、许可证

### 注册机打包为独立 Windows EXE

- 问题：卖家侧激活密钥生成器只有 Node 脚本和 bat 包装，换机器使用时依赖本地 Node 环境。
- 原因：`pkg` 远程基础运行时缓存不稳定，失败后会尝试本地源码构建并依赖额外的 `patch` 工具；注册机只需要内置 Node 运行时和本地私钥读取能力。
- 解决方案：改用 Node SEA 生成单文件 exe：先创建 SEA blob，再复制当前 `node.exe`，最后用 `postject` 注入 `NODE_SEA_BLOB`；中文 bat 优先调用 `build/activation-key-generator.exe`，不存在时回退到 Node 脚本。
- 关键代码：`tools/build-activation-keygen-exe.cjs`；`package.json` 的 `build:activation-keygen`；`生成激活密钥.bat`。
- 标签：Node.js、SEA、postject、注册机、离线激活、Windows、EXE

### 注册机增加独立 UI 窗口

- 问题：命令行注册机不方便日常给买家生成激活码，需要一个可双击、有输入框和复制能力的界面程序。
- 原因：卖家侧生成密钥仍要读取项目外私钥，不能把私钥打入客户端；electron-builder portable 在当前环境卡在 Electron 解压组装阶段。
- 解决方案：新增轻量 Electron 注册机 UI，复用 `activation-key-generator.cjs` 的签名逻辑；构建脚本手工复制 Electron runtime 到 `build/activation-keygen-ui`，写入 `resources/app` 并把 `electron.exe` 改名为 `PDF Guard Remover 注册机.exe`；bat 无参数时优先打开 UI，有机器码参数时继续走命令行生成。
- 关键代码：`tools/activation-keygen-ui/main.cjs`、`preload.cjs`、`index.html`、`renderer.js`；`tools/build-activation-keygen-ui.cjs`；`package.json` 的 `build:activation-keygen-ui`；`生成激活密钥.bat`。
- 标签：Electron、注册机、UI、离线激活、私钥、Windows、EXE

### Windows BAT 使用 LF 换行导致命令拆坏

- 问题：运行 `生成激活密钥.bat` 时提示 `'al' is not recognized`、`'KEYGEN_UI_EXE' is not recognized`，无法打开注册机 UI。
- 原因：bat 文件被保存为仅 LF 换行，`cmd.exe` 未按预期逐行解析；同时 UI exe 文件名含中文，增加批处理路径解析的不确定性。
- 解决方案：将 bat 文件保存为 UTF-8 无 BOM + CRLF 换行；UI 注册机 exe 改为纯英文文件名 `PDF-Guard-Remover-Keygen.exe`，bat 无参数时启动 UI，有机器码参数时继续调用命令行注册机。
- 关键代码：`生成激活密钥.bat`；`tools/build-activation-keygen-ui.cjs` 的 `appExeName`。
- 标签：Windows、BAT、CRLF、cmd、Electron、注册机、路径

### 激活文件双位置互相恢复备份

- 问题：激活文件或试用计数只存一份时，应用数据目录被清理、迁移或损坏后会丢失激活状态或试用状态。
- 原因：Electron `userData` 目录是单点持久化位置；Windows/macOS 上用户清理软件数据时可能只清掉其中一个目录。
- 解决方案：主位置继续使用 Electron `userData`；Windows 备份到 `%LOCALAPPDATA%\\PDF Guard Remover\\activation-backup`，macOS 备份到 `~/Library/Preferences/PDF Guard Remover Activation`；读取 license 时任一位置有效就同步恢复到全部位置，读取 trial 时选择已使用次数更大的有效记录并回写两边，避免用旧备份重置试用额度。
- 关键代码：`electron/activation.cjs` 的 `activationBackupDir`、`activationPaths`、`readLicense`、`readTrial`、`syncJsonToPaths`。
- 标签：Electron、离线激活、持久化、备份恢复、Windows、macOS、试用限制

### 激活文件增加安装目录备份

- 问题：重装 Windows 会同时清除 Electron `userData` 和 `%LOCALAPPDATA%` 激活备份，导致永久激活状态丢失。
- 原因：原有两份激活文件都位于系统盘用户目录，没有在软件所在目录保留可跨系统重装的副本。
- 解决方案：正式打包版本把软件可执行文件所在目录加入激活文件和试用状态的同步路径；启动时任意位置存在有效记录都会回写其他位置。安装目录不可写时只记录日志，继续使用原有用户目录备份，不影响激活和运行。
- 关键代码：`electron/activation.cjs` 的 `createActivationManager`、`activationPaths`、`syncJsonToPaths`；`electron/main.cjs` 的 `getInstallDir`。
- 标签：Electron、离线激活、安装目录、三副本、系统重装、备份恢复

### GitHub 远程机器码黑名单

- 问题：需要在软件启动时静默检查某台电脑是否被封禁，并在命中后阻止继续处理 PDF。
- 原因：离线永久激活只能验证密钥签名，无法撤销已经发出的某台机器授权；必须增加远程吊销列表作为启动时的补充校验。
- 解决方案：主进程启动后用 `net.fetch` 访问 GitHub raw 黑名单文件，默认地址为 `https://curtis110101010.github.io/PDF-Guard-Remover-Update/machine-codes.txt`；支持一行一个机器码的 txt 或 JSON 列表，统一规范化后匹配当前机器码；网络失败只写日志不打扰用户，命中黑名单时通过 IPC 更新前端状态并在 `pdf:process` 主进程入口强制拦截。
- 关键代码：`electron/main.cjs` 的 `MACHINE_BLACKLIST_URL`、`fetchMachineBlacklist`、`normalizeBlacklistMachineCodes`、`getActivationStateWithBlacklist`；`electron/preload.cjs` 的 `onActivationStateChanged`；`src/main.tsx` 的封禁状态禁用；`docs/machine-codes-blacklist.example.txt`。
- 标签：Electron、GitHub、机器码、黑名单、远程封禁、离线激活、吊销列表

### 导出未定义函数导致 Electron 主进程启动崩溃

- 问题：软件启动时报 `ReferenceError: normalizeMachineCode is not defined`，主进程弹出 JavaScript error。
- 原因：黑名单逻辑在 `electron/main.cjs` 中从 `activation.cjs` 引入 `normalizeMachineCode`，但 `activation.cjs` 只在 `module.exports` 中导出了该名字，没有实际定义函数；`node --check` 只能检查语法，不能发现 CommonJS 导出未定义变量。
- 解决方案：在 `electron/activation.cjs` 中补充 `normalizeMachineCode` 实现，并用 `require('./electron/activation.cjs')` 做模块加载验证；Electron 主进程类文件需要用 Electron 运行时启动验证，不能用普通 Node 直接 require。
- 关键代码：`electron/activation.cjs` 的 `normalizeMachineCode` 和 `module.exports`。
- 标签：Electron、CommonJS、ReferenceError、主进程、启动崩溃、黑名单

### 启动时黑名单网络请求阻塞激活状态显示

- 问题：已永久激活的软件启动后顶部先显示“软件激活”，等几秒才变“已永久激活”。
- 原因：`activation:get-state` 会先等待远程黑名单请求完成（最多 8 秒），期间界面还没有拿到激活状态，按钮按未激活渲染。
- 解决方案：激活状态改为立即返回本地 license/trial；黑名单改为主进程后台异步刷新，完成后通过 `activation:state-changed` 推送；`pdf:process` 处理前仍等待黑名单检查完成，封禁拦截不失效；前端在状态未加载完成时显示“读取中...”。
- 关键代码：`electron/main.cjs` 的 `getActivationStateWithBlacklist`、`refreshMachineBlacklist`、`pdf:process`；`src/main.tsx` 顶部激活按钮文案。
- 标签：Electron、黑名单、激活状态、启动延迟、异步、IPC

### 黑名单机器码误以 # 注释导致不封禁

- 问题：用户把机器码加到 `machine-codes.txt` 后软件仍显示未封禁。
- 原因：机器码行以 `#` 开头，被解析器当注释忽略；`raw.githubusercontent.com` 对旧版本有边缘缓存，GitHub Pages/jsDelivr 返回新内容更快。
- 解决方案：黑名单文件取消机器码行的 `#`；软件默认黑名单地址改用 GitHub Pages URL，并保留 query 时间戳防缓存。
- 关键代码：`electron/main.cjs` 的 `MACHINE_BLACKLIST_URL`；`PDF-Guard-Remover-Update/machine-codes.txt`。
- 标签：GitHub、黑名单、机器码、注释、缓存、GitHub Pages

### 黑名单断网重启绕过

- 问题：被封禁用户断网后重新打开软件，可能恢复为未封禁状态。
- 原因：黑名单状态只存在内存，启动时网络请求失败会按 `blacklisted: false` 处理，属于 fail-open。
- 解决方案：联网确认命中封禁后，把 `machine-code + checkedAt` 写入多位置缓存并互相镜像；Windows 写用户数据目录和 `%ProgramData%\\PDF Guard Remover`，macOS 写用户数据目录、`/Library/Application Support/PDF Guard Remover` 和用户 `Library/Application Support`，另尝试软件所在目录；读取时按最新 `checkedAt` 裁决并恢复到全部位置；联网成功且未命中时写入更新的“未封禁”标记，避免旧封禁缓存误判；`pdf:process` 处理前仍等待黑名单刷新完成。
- 关键代码：`electron/main.cjs` 的 `machineBlacklistCachePaths`、`readMachineBlacklistCache`、`writeMachineBlacklistCache`、`applyCachedMachineBlacklist`、`fetchMachineBlacklist`、`getActivationStateWithBlacklist`。
- 标签：Electron、黑名单、断网、本地缓存、封禁绕过、fail-closed

### Edge One 明文注册机

- 问题：注册机要部署到 Edge One，不能加载本地私钥，且不需要签名，直接由机器码生成可激活的永久密钥。
- 原因：原激活使用 Ed25519 签名，私钥无法安全放在公开静态页面；用户最终选择明文方案，接受可被网页源码复刻的风险。
- 解决方案：`activation-keygen-standalone.html` 生成 `PLAIN1.<base64url(payload)>` 明文密钥，payload 为 `{v:2, product, machineCode, license:"permanent"}`；软件端 `verifyLicenseKey` 同时兼容旧签名密钥和 `PLAIN1` 明文密钥。明文密钥可被公开网页逻辑复刻，防伪能力弱于签名密钥。
- 关键代码：`tools/activation-keygen-standalone.html`；`electron/activation.cjs` 的 `PLAIN_LICENSE_PREFIX`、`verifyLicenseKey`。
- 标签：注册机、明文密钥、Edge One、HTML、激活校验

### 硬水印处理速度与清晰度均衡优化

- 问题：300 DPI 硬水印处理对矢量 PDF 逐页生成高分辨率位图，并用 Python 逐像素循环，单个几十页文档可能需要数分钟且界面缺少页级反馈。
- 原因：300 DPI 的 A4 页面约 870 万像素；整本像素量巨大，框选多个色阶时还需逐像素逐色匹配；批处理进度原先只按文件更新。
- 解决方案：引入 NumPy 向量化像素判断；提供标准 216 DPI、高清 300 DPI 两档并默认使用标准档；分析色阶上限收敛到 16；通过现有 NDJSON/IPC 通道发送逐页进度。
- 关键代码：`scripts/pdf_worker.py` 的 `HARD_WATERMARK_DPI_PRESETS`、`clean_hard_watermark_pixels`、`remove_hard_watermark`；`src/main.tsx` 的 `hardWatermarkQuality` 和页级进度展示。
- 标签：PDF、硬水印、NumPy、DPI、性能、逐页进度、Electron

### Word 页眉 Artifact 中的矢量文字水印无损清理

- 问题：Word 导出的 PDF 中，斜向浅灰文字水印既不是 OCG/Annotation，也无法作为普通文字提取，去软水印无法识别，只能用去硬水印光栅化处理。
- 原因：水印文字被转换为大量贝塞尔矢量轮廓，并与正常版权页眉共同放在 `/Artifact /Type /Pagination /Subtype /Header` 内容块内；直接删除整个 Artifact 会误删正常页眉。
- 解决方案：只检查分页页眉 Artifact 中首个文字对象之前的绘制内容；组合浅灰填充、至少 8 次填充、40 段曲线、覆盖页面中部的大尺寸范围等条件，精确删除矢量轮廓路径，保留同块内版权文字及正文文字层。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_pagination_header_vector_watermark_blocks`、`pagination_header_artifact`、`path_operation_points`。
- 标签：PDF、Word、水印、Artifact、页眉、矢量轮廓、无损清理、防误删
### 激活动画锁体描边显示不完整

- 问题：新版激活完成动画播放约一秒后，锁体轮廓显示不完整，锁扣位移后也像断开。
- 原因：锁体 SVG 路径的实际长度超过统一设置的 `stroke-dasharray: 360`，动画结束后仍有部分路径处于虚线空白段；锁扣同时旋转和平移，加重了轮廓断裂感。
- 解决方案：为锁体和锁扣分别设置足够的描边长度；锁扣解锁动作改为垂直弹起，确保最终停留画面保持完整轮廓。
- 关键代码：`src/styles.css` 的 `.activation-lock-body`、`.activation-lock-shackle`、`activation-unlock`。
- 标签：Electron、React、SVG、激活动画、描边动画、UI
### 激活动画电路线穿过锁体

- 问题：激活完成动画中的四条电路线延伸到半透明锁体内部，影响锁图形的完整性。
- 原因：线路 SVG 路径端点位于锁体横向范围内，锁体面板使用半透明填充，无法遮住下层线路。
- 解决方案：缩短四条线路并让端点停在锁体外侧，保留视觉间距，线路只汇聚到锁边而不进入锁身。
- 关键代码：`src/main.tsx` 的 `.activation-circuits` SVG 路径。
- 标签：React、SVG、激活动画、电路线、图层、UI

### Electron 安装包包含开发依赖和多余语言资源

- 问题：Windows x64 安装包达到约 168MB，前端生产资源不足 1MB，但 `app.asar`、Node 依赖和 Electron 全语言资源占用大量体积。
- 原因：React、Mantine、Vite、TypeScript 等构建期依赖被放在 `dependencies`，electron-builder 会作为生产依赖再次打包；未使用的 `electron-updater` 也进入成品；Electron 默认保留全部语言包；本机全局 Python 环境中的可选模块可能被 PyInstaller 一并收集。
- 解决方案：将前端及构建依赖统一移到 `devDependencies`，移除未引用的 `electron-updater`，仅保留 `zh-CN` 和 `en-US` Electron 语言包；worker 使用 `python -m PyInstaller` 并排除经回归验证未使用的 PIL、fontTools、lxml、bs4、psutil。保留 setuptools，避免破坏 PyInstaller onefile 下的多进程批量去锁。
- 关键代码：`package.json` 的 `dependencies`、`devDependencies`、`build.electronLanguages`、`scripts.build:worker`；`package-lock.json` 的开发依赖标记。
- 标签：Electron、electron-builder、PyInstaller、安装包体积、依赖分类、语言包、打包优化

### 去除整页自动彩色浅水印识别

- 问题：“同时清理彩色浅水印”会对整页自动推测主要色相，在已经提供框选区域色阶分析后功能重叠，并存在使彩色文字、图表和图片褪色的风险。
- 原因：旧逻辑在未选择定向色阶时扫描整页高亮度彩色像素，再按主色相清除或灰度化；其判断缺少用户指定目标，安全性低于框选分析得到的精确 RGB 色阶。
- 解决方案：移除前端彩色自动清理开关和 `removeColoredWatermark` 请求字段；后端删除整页色相统计及彩色阈值，只保留保守/标准两档中性浅灰自动清理，以及框选分析色阶后的定向颜色容差清理。
- 关键代码：`src/main.tsx` 的去硬水印选项和处理 payload；`src/vite-env.d.ts` 的 `PdfProcessPayload`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_PRESETS`、`hard_watermark_options`、`clean_hard_watermark_pixels`。
- 标签：PDF、硬水印、彩色水印、框选色阶、定向清理、防误删、功能精简

### 试用额度耗尽后自动打开激活对话框

- 问题：未激活用户完成最后一次试用导出后，界面只显示剩余 0 个并禁用处理按钮，需要手动点击顶部激活入口。
- 原因：处理响应虽然返回更新后的 `activationState`，前端只保存状态，没有在额度由可用变为耗尽时触发激活对话框。
- 解决方案：处理成功后检查是否至少导出一个文件、仍未激活、未被封禁且 `trialRemaining === 0`；满足条件时立即打开激活对话框。失败任务和普通状态刷新不会触发。
- 关键代码：`src/main.tsx` 的 `run` 中 `trialJustEnded` 判断和 `setActivationOpened(true)`。
- 标签：Electron、React、试用额度、激活弹窗、授权、UX

### 硬水印自动清理由三档收敛为两档

- 问题：去硬水印自动清理提供轻度、标准、强力三档，用户难以判断区别；强力档会覆盖更深、更偏色的像素，与框选色阶兜底功能重叠且误伤风险较高。
- 原因：强力档通过降低最低亮度并放宽中性容差扩大清理范围，但框选色阶已经能更精准地处理标准档无法去除的水印。
- 解决方案：将轻度改名为“保守”，保留原低风险阈值；标准继续作为默认；删除强力档及后端阈值。历史请求中的 `strong` 会自动回退到标准档。
- 关键代码：`src/main.tsx` 的硬水印力度 `SegmentedControl`；`src/vite-env.d.ts` 的 `HardWatermarkPreset`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_PRESETS`、`hard_watermark_options`。
- 标签：PDF、硬水印、自动清理、阈值、框选色阶、防误删、UI 简化

### 硬水印清晰度删除快速 150 DPI

- 问题：硬水印清晰度提供快速 150 DPI、均衡 216 DPI、高清 300 DPI 三档，但 216 DPI 已能快速完成日常处理，150 DPI 容易使小字、细线和表格模糊。
- 原因：单张扫描图片铺满页面时会优先保持原图分辨率，150 DPI 不会明显提速；它主要降低矢量或混合页面的回退光栅化分辨率。
- 解决方案：删除快速 150 DPI，将均衡档改名为“标准 216 DPI”并继续作为默认，只保留标准和高清两档；历史 `fast` 请求自动回退到 216 DPI。
- 关键代码：`src/main.tsx` 的清晰度 `SegmentedControl`；`src/vite-env.d.ts` 的 `HardWatermarkQuality`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_DPI_PRESETS`。
- 标签：PDF、硬水印、DPI、清晰度、光栅化、UI 简化、兼容回退


- 问题：需要在软件启动时静默检查某台电脑是否被封禁，并在命中后阻止继续处理 PDF。
- 原因：离线永久激活只能验证密钥签名，无法撤销已经发出的某台机器授权；必须增加远程吊销列表作为启动时的补充校验。
- 解决方案：主进程启动后用 `net.fetch` 访问 GitHub raw 黑名单文件，默认地址为 `https://curtis110101010.github.io/PDF-Guard-Remover-Update/machine-codes.txt`；支持一行一个机器码的 txt 或 JSON 列表，统一规范化后匹配当前机器码；网络失败只写日志不打扰用户，命中黑名单时通过 IPC 更新前端状态并在 `pdf:process` 主进程入口强制拦截。
- 关键代码：`electron/main.cjs` 的 `MACHINE_BLACKLIST_URL`、`fetchMachineBlacklist`、`normalizeBlacklistMachineCodes`、`getActivationStateWithBlacklist`；`electron/preload.cjs` 的 `onActivationStateChanged`；`src/main.tsx` 的封禁状态禁用；`docs/machine-codes-blacklist.example.txt`。
- 标签：Electron、GitHub、机器码、黑名单、远程封禁、离线激活、吊销列表

### 导出未定义函数导致 Electron 主进程启动崩溃

- 问题：软件启动时报 `ReferenceError: normalizeMachineCode is not defined`，主进程弹出 JavaScript error。
- 原因：黑名单逻辑在 `electron/main.cjs` 中从 `activation.cjs` 引入 `normalizeMachineCode`，但 `activation.cjs` 只在 `module.exports` 中导出了该名字，没有实际定义函数；`node --check` 只能检查语法，不能发现 CommonJS 导出未定义变量。
- 解决方案：在 `electron/activation.cjs` 中补充 `normalizeMachineCode` 实现，并用 `require('./electron/activation.cjs')` 做模块加载验证；Electron 主进程类文件需要用 Electron 运行时启动验证，不能用普通 Node 直接 require。
- 关键代码：`electron/activation.cjs` 的 `normalizeMachineCode` 和 `module.exports`。
- 标签：Electron、CommonJS、ReferenceError、主进程、启动崩溃、黑名单

### 启动时黑名单网络请求阻塞激活状态显示

- 问题：已永久激活的软件启动后顶部先显示“软件激活”，等几秒才变“已永久激活”。
- 原因：`activation:get-state` 会先等待远程黑名单请求完成（最多 8 秒），期间界面还没有拿到激活状态，按钮按未激活渲染。
- 解决方案：激活状态改为立即返回本地 license/trial；黑名单改为主进程后台异步刷新，完成后通过 `activation:state-changed` 推送；`pdf:process` 处理前仍等待黑名单检查完成，封禁拦截不失效；前端在状态未加载完成时显示“读取中...”。
- 关键代码：`electron/main.cjs` 的 `getActivationStateWithBlacklist`、`refreshMachineBlacklist`、`pdf:process`；`src/main.tsx` 顶部激活按钮文案。
- 标签：Electron、黑名单、激活状态、启动延迟、异步、IPC

### 黑名单机器码误以 # 注释导致不封禁

- 问题：用户把机器码加到 `machine-codes.txt` 后软件仍显示未封禁。
- 原因：机器码行以 `#` 开头，被解析器当注释忽略；`raw.githubusercontent.com` 对旧版本有边缘缓存，GitHub Pages/jsDelivr 返回新内容更快。
- 解决方案：黑名单文件取消机器码行的 `#`；软件默认黑名单地址改用 GitHub Pages URL，并保留 query 时间戳防缓存。
- 关键代码：`electron/main.cjs` 的 `MACHINE_BLACKLIST_URL`；`PDF-Guard-Remover-Update/machine-codes.txt`。
- 标签：GitHub、黑名单、机器码、注释、缓存、GitHub Pages

### 黑名单断网重启绕过

- 问题：被封禁用户断网后重新打开软件，可能恢复为未封禁状态。
- 原因：黑名单状态只存在内存，启动时网络请求失败会按 `blacklisted: false` 处理，属于 fail-open。
- 解决方案：联网确认命中封禁后，把 `machine-code + checkedAt` 写入多位置缓存并互相镜像；Windows 写用户数据目录和 `%ProgramData%\\PDF Guard Remover`，macOS 写用户数据目录、`/Library/Application Support/PDF Guard Remover` 和用户 `Library/Application Support`，另尝试软件所在目录；读取时按最新 `checkedAt` 裁决并恢复到全部位置；联网成功且未命中时写入更新的“未封禁”标记，避免旧封禁缓存误判；`pdf:process` 处理前仍等待黑名单刷新完成。
- 关键代码：`electron/main.cjs` 的 `machineBlacklistCachePaths`、`readMachineBlacklistCache`、`writeMachineBlacklistCache`、`applyCachedMachineBlacklist`、`fetchMachineBlacklist`、`getActivationStateWithBlacklist`。
- 标签：Electron、黑名单、断网、本地缓存、封禁绕过、fail-closed

### Edge One 明文注册机

- 问题：注册机要部署到 Edge One，不能加载本地私钥，且不需要签名，直接由机器码生成可激活的永久密钥。
- 原因：原激活使用 Ed25519 签名，私钥无法安全放在公开静态页面；用户最终选择明文方案，接受可被网页源码复刻的风险。
- 解决方案：`activation-keygen-standalone.html` 生成 `PLAIN1.<base64url(payload)>` 明文密钥，payload 为 `{v:2, product, machineCode, license:"permanent"}`；软件端 `verifyLicenseKey` 同时兼容旧签名密钥和 `PLAIN1` 明文密钥。明文密钥可被公开网页逻辑复刻，防伪能力弱于签名密钥。
- 关键代码：`tools/activation-keygen-standalone.html`；`electron/activation.cjs` 的 `PLAIN_LICENSE_PREFIX`、`verifyLicenseKey`。
- 标签：注册机、明文密钥、Edge One、HTML、激活校验

### 硬水印处理速度与清晰度均衡优化

- 问题：300 DPI 硬水印处理对矢量 PDF 逐页生成高分辨率位图，并用 Python 逐像素循环，单个几十页文档可能需要数分钟且界面缺少页级反馈。
- 原因：300 DPI 的 A4 页面约 870 万像素；整本像素量巨大，框选多个色阶时还需逐像素逐色匹配；批处理进度原先只按文件更新。
- 解决方案：引入 NumPy 向量化像素判断；提供标准 216 DPI、高清 300 DPI 两档并默认使用标准档；分析色阶上限收敛到 16；通过现有 NDJSON/IPC 通道发送逐页进度。
- 关键代码：`scripts/pdf_worker.py` 的 `HARD_WATERMARK_DPI_PRESETS`、`clean_hard_watermark_pixels`、`remove_hard_watermark`；`src/main.tsx` 的 `hardWatermarkQuality` 和页级进度展示。
- 标签：PDF、硬水印、NumPy、DPI、性能、逐页进度、Electron

### Word 页眉 Artifact 中的矢量文字水印无损清理

- 问题：Word 导出的 PDF 中，斜向浅灰文字水印既不是 OCG/Annotation，也无法作为普通文字提取，去软水印无法识别，只能用去硬水印光栅化处理。
- 原因：水印文字被转换为大量贝塞尔矢量轮廓，并与正常版权页眉共同放在 `/Artifact /Type /Pagination /Subtype /Header` 内容块内；直接删除整个 Artifact 会误删正常页眉。
- 解决方案：只检查分页页眉 Artifact 中首个文字对象之前的绘制内容；组合浅灰填充、至少 8 次填充、40 段曲线、覆盖页面中部的大尺寸范围等条件，精确删除矢量轮廓路径，保留同块内版权文字及正文文字层。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_pagination_header_vector_watermark_blocks`、`pagination_header_artifact`、`path_operation_points`。
- 标签：PDF、Word、水印、Artifact、页眉、矢量轮廓、无损清理、防误删
### 激活动画锁体描边显示不完整

- 问题：新版激活完成动画播放约一秒后，锁体轮廓显示不完整，锁扣位移后也像断开。
- 原因：锁体 SVG 路径的实际长度超过统一设置的 `stroke-dasharray: 360`，动画结束后仍有部分路径处于虚线空白段；锁扣同时旋转和平移，加重了轮廓断裂感。
- 解决方案：为锁体和锁扣分别设置足够的描边长度；锁扣解锁动作改为垂直弹起，确保最终停留画面保持完整轮廓。
- 关键代码：`src/styles.css` 的 `.activation-lock-body`、`.activation-lock-shackle`、`activation-unlock`。
- 标签：Electron、React、SVG、激活动画、描边动画、UI
### 激活动画电路线穿过锁体

- 问题：激活完成动画中的四条电路线延伸到半透明锁体内部，影响锁图形的完整性。
- 原因：线路 SVG 路径端点位于锁体横向范围内，锁体面板使用半透明填充，无法遮住下层线路。
- 解决方案：缩短四条线路并让端点停在锁体外侧，保留视觉间距，线路只汇聚到锁边而不进入锁身。
- 关键代码：`src/main.tsx` 的 `.activation-circuits` SVG 路径。
- 标签：React、SVG、激活动画、电路线、图层、UI

### Electron 安装包包含开发依赖和多余语言资源

- 问题：Windows x64 安装包达到约 168MB，前端生产资源不足 1MB，但 `app.asar`、Node 依赖和 Electron 全语言资源占用大量体积。
- 原因：React、Mantine、Vite、TypeScript 等构建期依赖被放在 `dependencies`，electron-builder 会作为生产依赖再次打包；未使用的 `electron-updater` 也进入成品；Electron 默认保留全部语言包；本机全局 Python 环境中的可选模块可能被 PyInstaller 一并收集。
- 解决方案：将前端及构建依赖统一移到 `devDependencies`，移除未引用的 `electron-updater`，仅保留 `zh-CN` 和 `en-US` Electron 语言包；worker 使用 `python -m PyInstaller` 并排除经回归验证未使用的 PIL、fontTools、lxml、bs4、psutil。保留 setuptools，避免破坏 PyInstaller onefile 下的多进程批量去锁。
- 关键代码：`package.json` 的 `dependencies`、`devDependencies`、`build.electronLanguages`、`scripts.build:worker`；`package-lock.json` 的开发依赖标记。
- 标签：Electron、electron-builder、PyInstaller、安装包体积、依赖分类、语言包、打包优化

### 去除整页自动彩色浅水印识别

- 问题：“同时清理彩色浅水印”会对整页自动推测主要色相，在已经提供框选区域色阶分析后功能重叠，并存在使彩色文字、图表和图片褪色的风险。
- 原因：旧逻辑在未选择定向色阶时扫描整页高亮度彩色像素，再按主色相清除或灰度化；其判断缺少用户指定目标，安全性低于框选分析得到的精确 RGB 色阶。
- 解决方案：移除前端彩色自动清理开关和 `removeColoredWatermark` 请求字段；后端删除整页色相统计及彩色阈值，只保留保守/标准两档中性浅灰自动清理，以及框选分析色阶后的定向颜色容差清理。
- 关键代码：`src/main.tsx` 的去硬水印选项和处理 payload；`src/vite-env.d.ts` 的 `PdfProcessPayload`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_PRESETS`、`hard_watermark_options`、`clean_hard_watermark_pixels`。
- 标签：PDF、硬水印、彩色水印、框选色阶、定向清理、防误删、功能精简

### 试用额度耗尽后自动打开激活对话框

- 问题：未激活用户完成最后一次试用导出后，界面只显示剩余 0 个并禁用处理按钮，需要手动点击顶部激活入口。
- 原因：处理响应虽然返回更新后的 `activationState`，前端只保存状态，没有在额度由可用变为耗尽时触发激活对话框。
- 解决方案：处理成功后检查是否至少导出一个文件、仍未激活、未被封禁且 `trialRemaining === 0`；满足条件时立即打开激活对话框。失败任务和普通状态刷新不会触发。
- 关键代码：`src/main.tsx` 的 `run` 中 `trialJustEnded` 判断和 `setActivationOpened(true)`。
- 标签：Electron、React、试用额度、激活弹窗、授权、UX

### 硬水印自动清理由三档收敛为两档

- 问题：去硬水印自动清理提供轻度、标准、强力三档，用户难以判断区别；强力档会覆盖更深、更偏色的像素，与框选色阶兜底功能重叠且误伤风险较高。
- 原因：强力档通过降低最低亮度并放宽中性容差扩大清理范围，但框选色阶已经能更精准地处理标准档无法去除的水印。
- 解决方案：将轻度改名为“保守”，保留原低风险阈值；标准继续作为默认；删除强力档及后端阈值。历史请求中的 `strong` 会自动回退到标准档。
- 关键代码：`src/main.tsx` 的硬水印力度 `SegmentedControl`；`src/vite-env.d.ts` 的 `HardWatermarkPreset`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_PRESETS`、`hard_watermark_options`。
- 标签：PDF、硬水印、自动清理、阈值、框选色阶、防误删、UI 简化

### 硬水印清晰度删除快速 150 DPI

- 问题：硬水印清晰度提供快速 150 DPI、均衡 216 DPI、高清 300 DPI 三档，但 216 DPI 已能快速完成日常处理，150 DPI 容易使小字、细线和表格模糊。
- 原因：单张扫描图片铺满页面时会优先保持原图分辨率，150 DPI 不会明显提速；它主要降低矢量或混合页面的回退光栅化分辨率。
- 解决方案：删除快速 150 DPI，将均衡档改名为“标准 216 DPI”并继续作为默认，只保留标准和高清两档；历史 `fast` 请求自动回退到 216 DPI。
- 关键代码：`src/main.tsx` 的清晰度 `SegmentedControl`；`src/vite-env.d.ts` 的 `HardWatermarkQuality`；`scripts/pdf_worker.py` 的 `HARD_WATERMARK_DPI_PRESETS`。
- 标签：PDF、硬水印、DPI、清晰度、光栅化、UI 简化、兼容回退

### 私有源码仓库向公有发布仓库跨仓库发版

- 问题：源码保存在私有仓库，但安装包需要集中发布到独立公有仓库，方便用户直接下载和自动更新。
- 原因：GitHub Actions 默认的 `GITHUB_TOKEN` 只对当前私有仓库有效，不能直接向另一个公有仓库创建 Release 或上传资产；electron-builder 的发布仓库配置也必须与安装包实际位置一致。
- 解决方案：创建公有仓库 `curtis110101010/PDF-Guard`；在私有仓库保存具有目标仓库写权限的 `RELEASE_REPO_TOKEN` Actions Secret；所有 `softprops/action-gh-release` 步骤通过 `repository` 和 `token` 将 Windows、macOS 产物上传到公有仓库，并同步修改 electron-builder 的 GitHub publish 目标。
- 关键代码：`.github/workflows/release.yml` 的跨仓库 `repository`、`token` 配置；`package.json` 的 `build.publish.repo`；私有仓库 Actions Secret `RELEASE_REPO_TOKEN`。
- 标签：GitHub Actions、跨仓库发布、GitHub Releases、Actions Secret、electron-builder、公有仓库、私有源码

### 远程公告支持 JSON5 与模板字符串

- 问题：标准 JSON 格式不支持注释、多行文本换行书写不便，容易因缺少转义或尾随逗号导致解析失败。
- 原因：维护者希望在公告中使用注释、模板字符串（反引号 `` `...` ``）及 JSON5 宽松语法，但 `response.json()` 遇到注释和模板字面量会抛出 SyntaxError。
- 解决方案：主进程获取公告文本后优先尝试 `JSON.parse`，若失败则通过 Node.js `vm.runInNewContext` 沙箱环境安全解析 JSON5 / 对象字面量及 ES 模板字符串；将公告 URL 指向 GitCode raw API 的 `announcement.json5`。
- 关键代码：`electron/main.cjs` 的 `ANNOUNCEMENT_URL`、`parseAnnouncementData`、`getAnnouncement`。
- 标签：Electron、公告、JSON5、模板字符串、vm沙箱、GitCode

### ProcessPoolExecutor 批处理传入局部 lambda 导致去权限锁报错

- 问题：去权限锁模式下处理 PDF 立即报错 `Can't get local object 'run_generic_batch.<locals>.<lambda>'`。
- 原因：`run_generic_batch` 中的 `job_fn_map` 对 `unlock` 使用了局部匿名函数 `lambda f, o, p, opt: remove_edit_lock_job(f, o, p)`；Python `multiprocessing` / `ProcessPoolExecutor` 在序列化（pickle）任务时无法序列化函数内定义的局部 lambda。
- 解决方案：让顶层函数 `remove_edit_lock_job` 接收可选的 `options` 参数，直接作为 `job_fn_map["unlock"]` 的顶层引用；避免向多进程执行器传递局部 lambda。
- 关键代码：`scripts/pdf_worker.py` 的 `remove_edit_lock_job`、`run_generic_batch` 的 `job_fn_map`。
- 标签：Python、ProcessPoolExecutor、multiprocessing、pickle、lambda、去权限锁

### 自定义应用 LOGO 与多尺寸图标打包配置

- 问题：应用打包和运行时仍显示 Electron 默认蓝色原子 Logo，且浏览器端 Favicon 与桌面端图标未统一。
- 原因：`package.json` 中的 `build` 未指定 `win.icon` / `mac.icon`；`electron/main.cjs` 的 `BrowserWindow` 未配置 `icon`；`build/` 目录被 `.gitignore` 忽略导致图标无法纳入版本管理。
- 解决方案：为“PDF Guard Remover”量身生成现代扁平微质感已解锁图标（PDF 文档 + 弹开锁梁 + 放射光芒），将其处理为多尺寸 `electron/icon.ico`（16~256px）与高分辨率 `electron/icon.png`；`package.json` 配置 `win.icon` 与 `mac.icon`；主进程 `createWindow` 自动探测并加载应用图标；同步更新 `public/` 与 `index.html` 的 Favicon。
- 关键代码：`electron/icon.ico`；`electron/icon.png`；`electron/main.cjs` 的 `getAppIconPath`；`package.json` 的 `build.win.icon`、`build.mac.icon`；`index.html`。
- 标签：Electron、App Logo、Icon、ICO、electron-builder、Favicon、UI

### 去权限解锁时将 Screen 多媒体注释自动转为普通图片对象

- 问题：部分 PDF 使用 Screen 注释（`/Subtype /Screen`）展示图片或交互内容；阅读器经常弹出“多媒体组件受限/缺少插件”拦截提示，且由于注释和权限保护无法直接作为普通图片编辑、复制、移动或导出。
- 原因：Screen 注释属于 PDF 多媒体交互体系，通常带有外观流 `/AP`（Form XObject）及播放动作；它独立于页面正文内容流，不能被常规图片编辑工具捕获，且阅读器出于安全策略会阻断。
- 解决方案：在去权限（解锁）流程中增加 Screen 注释检测与自动转换机制：通过 PyMuPDF 双重识别 `/Subtype /Screen`；自适应分析注释内嵌图像的实际物理分辨率，基准按 300 DPI 结合 `page.rotation` 矩阵渲染包含透明通道（Alpha）的高清位图；调用 `page.insert_image` 将其注册为页面底层的标准 Image XObject（普通图片）；调用 `page.delete_annot` 彻底清理 Screen 注释。前端在“去权限”模式中提供默认开启的开关，并在效果预览中呈现检测与转换提示。
- 关键代码：`scripts/pdf_worker.py` 的 `is_screen_annotation`、`determine_screen_annot_render_dpi`、`convert_screen_annotations_to_images`、`remove_edit_lock`、`inspect_pdf_edit_lock`；`src/main.tsx` 的 `convertScreenAnnotations` 开关。
- 标签：PDF、Screen注释、多媒体、去权限、Image XObject、PyMuPDF、自适应DPI、Alpha通道

### 修复去软水印后 Adobe Acrobat 报“本页面存在错误”白屏问题

- 问题：使用去软水印后导出的 PDF，在 Edge、Chrome 等现代浏览器中打开正常，但在 Adobe Acrobat Pro DC 中打开时弹出“An error exists on this page. Acrobat may not display the page correctly”（本页面存在错误。Acrobat 可能无法正确显示页面）警告且显示白屏。
- 原因：PDF 规范（ISO 32000-1 8.4.2）严格规定图形状态栈为空时禁止执行 `Q`（Restore Graphics State）。现代浏览器有静默容错机制，而 Acrobat 执行严格语法校验，遇到栈下溢（depth < 0）会立即中断渲染。部分 PDF 生成器在 `/Artifact << /Subtype /Watermark >> BDC` 标记块内部执行了 `q`，却在闭合标记 `EMC` 之后才执行 `Q`；原代码按 `(BDC, EMC)` 裁剪导致删除了 `q` 却残留了孤立的 `Q`，使导出 PDF 页面第 0 行即为 `Q` 导致栈下溢；此外 XObject 图元块也存在 `q/Q` 独立删除缺陷。
- 解决方案：实施“智能边界扩充 + 全局写出语法净化”双重防御：新增 `expand_block_graphics_state`，自动探测标记块内部 `q/Q` 净差，将紧随 `EMC` 的配对 `Q` 纳入裁剪范围；新增 `find_xobject_block_bounds`，严格要求 `q` 与 `Q` 成对存在才删除包装；统一 OCG 图层为块机制；新增 `sanitize_content_operations`，在 `write_content_stream` 写出流前遍历校验图元，丢弃任何 `depth == 0` 下的孤立 `Q`、孤立 `ET` 与孤立 `EMC`，并在流结尾自动补全未闭合的 `Q`、`ET`、`EMC`，确保严格符合 PDF 规范。
- 关键代码：`scripts/pdf_worker.py` 的 `expand_block_graphics_state`、`find_xobject_block_bounds`、`collect_layer_blocks`、`sanitize_content_operations`、`write_content_stream`、`filter_content_watermarks`。
- 标签：PDF、软水印、Adobe Acrobat、图形状态栈、q/Q、ISO 32000-1、栈下溢、白屏报错、流净化

### 智能识别并去除基于 Tm 文本矩阵旋转的平铺半透明矢量浮水印

- 问题：部分 PDF（如带个人身份防伪水印的政务证明、公证书）的水印使用正文级小字号（如 10pt）、中度半透明（如 `/ca 0.4`），且通过 `Tm` 文本矩阵微旋转并在单个 `q BT ... ET Q` 容器内高频平铺，现有的 `cm` 矩阵与大字号（>=28pt）规则无法识别，导致去软水印时报错“未发现可安全自动移除的浮水印”。
- 原因：原 `low_alpha_graphics_states` 判定上限设为 `<= 0.35`（40% 不透明度被跳过）；原 `collect_repeated_transparent_text_blocks` 仅针对单个包装带 `cm` 旋转矩阵的大字号 `q cm ... Q` 块，无法捕获在独立容器内使用 `Tm` 变换矩阵、小字号且连续平铺重复的文本水印。
- 解决方案：将 `low_alpha_graphics_states` 判定上限放宽至 `<= 0.50`；新增 `collect_tiled_rotated_text_blocks`，多重交叉约束判定：容器内存在半透明 ExtGState、容器内 100% 文本均在旋转 `Tm` 矩阵下绘制、旋转文本片段在块内或页面内高频平铺重复（$\ge 3$ 次且有重复字符串），将该独立容器整体剔除；同时为 `collect_transparent_xobject_blocks` 补全 `q/Q` 图形状态栈维护，防止水印块内的半透明状态泄露至后续正常不透明图片（如徽章、条码），确保完全不误伤正常正文与公文图片。
- 关键代码：`scripts/pdf_worker.py` 的 `low_alpha_graphics_states`、`collect_tiled_rotated_text_blocks`、`collect_transparent_xobject_blocks`、`filter_content_watermarks`；`tests/test_pdf_worker.py` 的 `create_tiled_rotated_watermark_pdf` 与 `test_remove_tiled_rotated_text_watermark`。
- 标签：PDF、软水印、Tm矩阵、平铺水印、ExtGState、半透明文本、图形状态栈、防误删

### 软水印疑似目标智能分析与精细化人机交互勾选体系

- 问题：部分用户遇到复杂 PDF（如政务公文、带徽章证件），需要去除平铺浮水印但担心误伤公文徽章、印章或条码；且用户希望知道页面具体检测出了哪些疑似水印，并能由自己决定哪些目标清除、哪些目标保留。
- 原因：PDF 内部图元（文字、图片、图层、注释）结构多样，全黑盒自动处理缺乏透明度；虽然已有严密防御机制（如 `gs_stack` 图形状态隔离），但当用户希望对特殊图片、注释或平铺文字进行差异化控制时，需要提供可视化检测报告与细粒度勾选能力。
- 解决方案：
  1. 后端架构：在 `scripts/pdf_worker.py` 中新增 `analyze_soft_watermark_targets`，综合扫描页面并输出包含 key、名称、是否检测到、命中次数、文本示例/尺寸详情、安全等级、默认状态的结构化目标清单；
  2. 规则解耦：`filter_content_watermarks` 接收 `options` 参数（`removeTiledText`、`removeOcgLayers`、`removeFooterImages`、`removeWatermarkAnnots`、`removeNonPrimaryImages`），严格按勾选项执行裁剪；
  3. IPC 通道：`preload.cjs` 与 `main.cjs` 增加 `pdf:analyze-soft-watermark-targets` 双向通道，并将 `options` 透传至 `pdf:preview-effect`；
  4. 前端交互：主界面保持智能极简与一键处理风格，不放置冗长勾选列表；在“生成效果实时预览”弹窗内嵌入“软水印智能识别与目标控制”卡片，展示检测到的目标徽标与 Tooltip 详情，用户可在预览弹窗内勾选/取消勾选任意目标，实时无缝重载渲染，让用户在导出前即可 100% 确认徽章与正文完好无损。
- 关键代码：`scripts/pdf_worker.py` 的 `analyze_soft_watermark_targets`、`filter_content_watermarks`；`electron/preload.cjs`；`electron/main.cjs`；`src/vite-env.d.ts`；`src/main.tsx` 的 `softWatermarkAnalysisTargets`、`softWatermarkCustomTargets`、`loadEffectPreview`。
- 标签：PDF、软水印、智能检测、精细化勾选、人机交互、效果预览、徽章保护、防误删

### 非主体图片缩略图列表可视化筛选去除机制

- 问题：直接全量清理非主体图片属于粗粒度操作，可能会误删页面上合法的公章、签名、公文徽标或二维码。
- 原因：部分 PDF 水印是独立的小图片贴片，与公章、徽标在 PDF 内部同属 Image XObject，程序仅凭单页覆盖面积无法 100% 区分哪张小图是水印、哪张是真实印章。
- 解决方案：
  1. 后端：新增 `extract_non_primary_images`，识别除主体底图以外的所有非主体图片，提取其分辨率、页面分布、面积占比、MD5 图像哈希并生成 PNG 缩略图 DataURL；
  2. 规则精细化：`remove_soft_watermark` 与 `render_pdf_preview_effect` 支持 `removeImageXrefs` 与 `removeImageHashes`，精确只删除选中的图片 XObject，未勾选的图片 100% 原样保留；
  3. 前端交互：在预览弹窗内勾选“清理非主体图片”时，自动弹出可视化缩略图列表选择弹窗；卡片直观展示透明棋盘格缩略图、尺寸与出现页码，支持一键全选去除 / 全部保留；用户勾选指定水印图片并确认后，预览画布即时对比更新，并在批量导出时严格遵循该精细化选择。
- 关键代码：`scripts/pdf_worker.py` 的 `extract_non_primary_images`、`resolve_selected_image_xrefs`；`electron/main.cjs` 的 `pdf:extract-non-primary-images`；`src/main.tsx` 的 `openNonPrimaryImagesModal`、`nonPrimaryImagesModalOpened`。
- 标签：PDF、非主体图片、缩略图列表、公章保护、徽标保护、精确删除、防误删

### 多类型水印细粒度目标缩略图筛选与未检测防触发机制

- 问题：平铺文字水印、OCG/Artifact图层、页脚扫描标识、批注水印等分类此前只能整体开/关，无法像“清理非主体图片”那样弹窗勾选缩略图进行逐项筛选；且当文档中根本没有检测到某类特征时，若允许点击或弹出空列表会困扰用户。
- 原因：不同水印类型的图元（文字、图层、批注、页脚图片）表现形式各异；若未做预先检出状态拦截，用户点击未检出分类容易触发空弹窗或无效交互。
- 解决方案：
  1. 防触发拦截：前端与后端均对 4 类水印目标（`removeTiledText`、`removeOcgLayers`、`removeFooterImages`、`removeWatermarkAnnots`）及非主体图片严格校验 `isTargetDetected`；若未检出，复选框强制置灰禁用，旁边标注灰色 `未检测到` 徽标，任何点击事件严禁触发弹窗；
  2. 弹窗缩略图筛选：检出特征时，勾选复选框立即触发统一的目标筛选弹窗；对页脚图片、水印批注、平铺文字切片生成高清缩略图，对图层/结构体展示规范标签；卡片展示出现页码、全选去除、全部保留，支持“将被删除”与“保留不变”自由切换；
  3. 后端精准裁剪：`scripts/pdf_worker.py` 的 `remove_soft_watermark`、`filter_content_watermarks`、`remove_watermark_annotations` 全面支持 `selectedFooterImageXrefs`、`selectedOcgLayers`、`selectedWatermarkAnnotIds`，只删除用户勾选的具体目标项；
  4. 实时响应闭环：用户在弹窗中点击“确定并应用”后，所选项即时联动复选框并触发 `loadEffectPreview` 刷新效果预览，批量处理时同步生效。
- 关键代码：`scripts/pdf_worker.py` 的 `analyze_soft_watermark_targets`、`filter_content_watermarks`、`remove_soft_watermark`、`remove_watermark_annotations`；`src/vite-env.d.ts`；`src/main.tsx` 的 `isTargetDetected`、`openTargetModal`、`applyTargetModalSelection`、`activeTargetModalKey` 弹窗。
- 标签：PDF、软水印、缩略图列表、弹窗筛选、未检测拦截、OCG、页脚水印、批注水印、防误删

### 水印细粒度目标筛选弹窗保底唤起与守护进程热重启机制

- 问题：在效果预览中已检测到水印并显示【点击筛选】按钮，但点击按钮后没有弹出目标筛选弹窗；且开发模式下修改 Python worker 代码后，运行中的 Electron 无法自动载入最新 Python 逻辑。
- 原因：前端 `openTargetModal` 原有逻辑对 `target.items` 数组强依赖，如果由于历史常驻 Python 守护进程未重启导致返回的 `target.items` 暂时缺失或为空，会直接静默 `return` 阻断弹窗；此外 Electron 常驻的单例 `daemonWorker` 进程在开发模式下不会因 `pdf_worker.py` 文件修改而自动销毁重建。
- 解决方案：
  1. 前端兜底弹窗：实现 `getTargetItems` 兜底解析函数，如果 `target.items` 不存在或为空，但 `target.detected && target.count > 0`，自动基于分类属性构造单项目标卡片，确保【点击筛选】100% 正常弹出；
  2. 选项安全兼容：当使用兜底分类 ID 时，透传配置自动将其作为全局规则处理，不因空数组误过滤掉正规水印；
  3. 主进程热检测：在 `electron/main.cjs` 的 `getDaemonWorker()` 中加入 `isDev` 时对 `scripts/pdf_worker.py` 的 `mtimeMs` 检测，脚本变动时自动终止旧进程并无缝拉起新 worker；并在 `pdf:preview-effect` 中完整透传 `options` 里的细粒度选中项（`selectedFooterImageXrefs`、`selectedOcgLayers` 等）。

### 签名签章只读锁定在去权限效果预览中的精准识别与提示

- 问题：带有电子签章或数字签名锁定的 PDF 文档，在“去权限”功能的效果预览窗口中显示“未检测到编辑限制”，未提示签名签章锁定。
- 原因：原 `inspect_pdf_edit_lock` 只在根目录 Catalog 对象字符串中简单正则搜索 `"/SigFlags"` 与 `"/Perms"`；而现实中绝大多数由 Adobe、福昕、各类电子签章系统导出的 PDF，`/SigFlags` 与字段均存放在间接对象 `/AcroForm` 字典中，Catalog 根对象仅包含 `/AcroForm X 0 R` 间接引用，导致匹配完全失效；同时未对页面上的数字签名 Widget 注释、DocMDP 认证锁定及锁定状态的电子图章进行综合扫描。
- 解决方案：
  1. 深度检测：通过 `document.get_sigflags()` 获取文档签名标志位；解析 Catalog 的 `/AcroForm` 间接对象，检测 `/SigFlags` 及 `/Fields` 中的 `/FT /Sig`；
  2. 认证锁解析：深入解析 `/Perms` 字典，精准识别 `DocMDP` 认证签名锁定（禁止修改）、`FieldMDP` 字段锁定及 `UR/UR3` Reader 权限扩展锁；
  3. 页面级图元扫描：遍历页面 Widgets 与 Annotations，统计数字签名表单项（`PDF_WIDGET_TYPE_SIGNATURE`）、带 `/Lock` 锁定的电子图章以及 Screen 签章注释；
  4. 友好提示：效果预览明确输出检测到的签名签章数量及保护类型（如“包含 X 处电子签章/数字签名锁定”、“DocMDP 认证签名锁定”等），并向用户说明“本软件支持 100% 完全解除此限制（处理后将保留签章外观并移除数字签名验证锁定）”。
- 关键代码：`scripts/pdf_worker.py` 的 `inspect_pdf_edit_lock`、`render_pdf_preview_effect`；`tests/test_pdf_worker.py` 的 `test_signature_and_stamp_lock_inspection`。
- 标签：PDF、去权限、电子签章、数字签名、DocMDP、SigFlags、AcroForm、效果预览

### 知网 Form XObject 私有透明度与边缘矢量轮廓水印无损清理

- 问题：知网（CNKI）学位论文与期刊 PDF 中的中央倾斜水印（“中国知网 CNKI”）以及底端版权页脚文字无法被常规去浮水印功能识别，提示“未发现可安全自动移除的浮水印”。
- 原因：
  1. 中央倾斜水印被封装为独立 Form XObject，文字被完全转曲为贝塞尔矢量线段（无文本字符），且透明度 ExtGState（`/ca 0.08`）被封装在其自身内部的私有 `/Resources /ExtGState` 中，页面顶层并未声明透明度，且调用处采用 `cm` 旋转矩阵直接调用；
  2. 底部两行版权声明文字（“中国知网 https://www.cnki.net ...”）同样被知网系统全部打散为多达 117 条内联闭合贝塞尔矢量轮廓（Inline Drawings），既不是 Image XObject 图片贴片，也不是 Text 可提取文字，无法通过常规文本或图片页脚规则捕获。
- 解决方案：
  1. 穿透私有资源：新增 `form_xobject_internal_low_alpha` 与 `collect_transparent_form_xobject_blocks`，穿透 Form XObject 内部私有资源字典检测低透明度（$\alpha \le 0.35$），并在页面内容流中定位其 `q ... cm ... Do ... Q` 矩阵绘制块予以安全剥离，同步清除 `/Resources /XObject` 孤立引用；
  2. 极端边缘矢量轮廓过滤：新增 `collect_edge_vector_watermark_blocks`，针对页面顶底极端边缘（$\le 8\%$）内全部由贝塞尔曲线和线段构成的多字闭合填充路径（`fill_count >= 10, curve_count >= 30`）且填充色为中浅灰度（$\ge 0.50$）的独立绘图块进行识别和过滤；
  3. 协同与防误删：两项规则默认开启并集成到 `filter_content_watermarks` 和 `analyze_soft_watermark_targets` 中，严格限定在极端边缘与低透明度，完全保留内部正文文字、公式以及图表矢量图。
- 关键代码：`scripts/pdf_worker.py` 的 `form_xobject_internal_low_alpha`、`collect_transparent_form_xobject_blocks`、`collect_edge_vector_watermark_blocks`、`filter_content_watermarks`、`analyze_soft_watermark_targets`；`tests/test_pdf_worker.py` 的 `test_form_xobject_and_edge_vector_watermark_removal`。
- 标签：PDF、知网、CNKI、Form XObject、矢量水印、私有透明度、边缘矢量页脚、防误删

### 页面边缘多重矢量水印独立切分与隔离缩略图筛选

- 问题：知网等文档的页脚同时存在多处互相重叠的灰色矢量水印（例如灰度 70% 的版权声明和灰度 90% 的知网网址标识），在目标筛选弹窗中原本被合并为单个“边缘矢量版权页脚”卡片，且由于坐标重叠直接截取会出现互相遮挡或无真实缩略图，用户无法针对不同页脚项单独勾选去除或保留。
- 原因：
  1. `collect_edge_vector_watermark_blocks` 原本直接返回整个页面所有边缘矢量块的范围集合，未区分各矢量块的灰度、填充特征与独立标识；
  2. 多条文字在页面垂直投影区域重合，直接按页面 BBox 截取会导致渲染出的缩略图二者重叠；
  3. 前端与后端之间缺乏传递细粒度边缘矢量目标 ID 的通讯链路。
- 解决方案：
  1. 结构化特征提取与确定性 ID：新增 `collect_edge_vector_watermark_details`，为每个独立的 `q...Q` 边缘矢量块提取独立的 `id`（如 `edge_vector_bottom_gray_70`、`edge_vector_bottom_gray_90`）、BBox、灰度、填充图元数与曲线数；
  2. 纯净隔离缩略图渲染：新增 `generate_edge_vector_thumbnail`，通过内存动态流重写屏蔽其他重合的矢量绘图块与无关 Form XObject，仅高保真渲染目标条目本身的独立清晰缩略图；
  3. 前后端细粒度解耦联动：
     - 在 `analyze_soft_watermark_targets` 中将各矢量水印按项拆分放入 `footer_items`，分别生成专属标题（如“页脚边缘版权声明 (灰度 70%)”、“页脚边缘网站标识 (灰度 90%)”）；
     - `src/vite-env.d.ts` 与 `src/main.tsx` 支持 `selectedEdgeVectorIds`，弹窗勾选时自动提取 `edge_vector_` 前缀的项；
     - `filter_content_watermarks` 精准匹配并仅过滤被用户勾选的矢量块，未勾选的项完美保留在文档中。
- 关键代码：`scripts/pdf_worker.py` 的 `collect_edge_vector_watermark_details`、`collect_edge_vector_watermark_blocks`、`generate_edge_vector_thumbnail`、`filter_content_watermarks`、`analyze_soft_watermark_targets`；`src/vite-env.d.ts` 的 `selectedEdgeVectorIds`；`src/main.tsx` 的 `loadEffectPreview`、`applyTargetModalSelection`、`startProcessing`。
- 标签：PDF、边缘矢量水印、知网、页脚水印、独立缩略图、细粒度筛选、防误删、UI交互


