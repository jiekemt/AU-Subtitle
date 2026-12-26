# AU 字幕助手（AU Subtitle）

适用于 Adobe Audition 的开源 CEP 字幕扩展：用本地语音识别把 Audition 时间轴音频转成带时间戳的文本标记，支持逐句跳转、按句裁剪、批量清理气口/静音、重录检测，以及可选的 AI 错字与重录校对。

> 本项目为独立第三方开源工具，与 Adobe Inc. 无官方隶属关系。

## 特性

- 本地离线语音识别：基于 CrispASR，支持 **Qwen3-ASR 0.6B（Q8，专名更准）** 与 **SenseVoice-Small（Q8，速度极快）** 一键切换。
- 逐字时间轴对齐：所有逐字时间统一由外部 **SPX Aligner** 输出（不再依赖旧的 GGUF 强制对齐器或全精度包）。
- 句级标记与编辑：标记直接贴在波形编辑器上方，点击跳转、按句定位/裁剪、重复起头（重录）检测。
- 气口与静音处理：按阈值识别气口、吸附波形、批量清理；书签条与悬浮条辅助浏览。
- AI 校对（可选）：支持 OpenAI 兼容接口（如 DeepSeek）做错字与重录审查。**API Key 由使用者自行填入本机面板设置**，本仓库不包含任何密钥。
- GPU / CPU 自适应：有 N 卡自动走 CUDA 加速；无 N 卡或勾选「强制 CPU 推理」时自动回退 CPU。

## 运行环境

- Windows 10 / 11（仅支持 Windows，Junction 与底层推理库均面向 Windows）
- Adobe Audition（支持 CEP 扩展的版本，已在 Audition 上实测）
- 外置「语音识别模型包」（Speech-Model-Pack，见下文；插件本体不内置 Python 和模型）

## 1. 下载与安装

1. 下载本仓库代码并解压（或 `git clone`）到一个**纯英文路径**目录，例如 `C:\Adobe\AU-Subtitle-1.4.0`。
2. 完全退出 Adobe Audition。
3. 双击 `install.bat`（或右键 `install.ps1` 使用 PowerShell 运行）。安装脚本会自动：
   - 生成 `panel/js/root.js` 指向你的安装目录（该文件已被 `.gitignore` 忽略）；
   - 开启 CEP 调试模式 `PlayerDebugMode`（CSXS.9 ~ CSXS.28）；
   - 在 `%APPDATA%\Adobe\CEP\extensions\com.dsh.ausubtitle` 建立 **Junction 目录联接**直接指向本目录的 `panel/` 文件夹（不是复制文件，修改 `panel/` 后重载面板即可生效）。
4. 启动 Audition，菜单「窗口 > 扩展 > AU 字幕助手」。

卸载：双击 `uninstall.bat`（只删除 CEP 目录联接，不删你的源码文件夹）。

## 2. 接入语音识别模型包

模型包包含：Qwen3-ASR 0.6B Q8、SenseVoice-Small Q8、SPX Aligner，以及自包含 Python 3.11（PyTorch 2.9.1+cu128）与 `crispasr` 推理库（`asr_engine/`）。

- 模型包目录必须放在**纯英文路径**下（路径含中文会导致底层 `crispasr.dll` 读取失败）。
- **模型包下载（7z 分卷）**：[Release · Speech-Model-Pack v1（AU / PR 通用）](https://github.com/jiekemt/AU-Subtitle/releases/tag/model-pack-v1)。因 GitHub Release 单文件上限为 2 GB，模型包用 7z 分成了 3 卷：`Speech-Model-Pack.7z.001`、`Speech-Model-Pack.7z.002`、`Speech-Model-Pack.7z.003`（附 `SHA256SUMS.txt`）。
- 解压方法：把 3 个 `.7z.00x` 分卷下载到**同一文件夹**，用 7-Zip（或新版 WinRAR / Bandizip）打开 `.001` 解压。解压后得到 `Speech-Model-Pack` 文件夹。

在面板顶部的模型包目录栏点「浏览」选中 `Speech-Model-Pack` 根目录，点「检测模型包」，确认全部就绪即可。顶部「识别模型」下拉可切换 `Qwen3-ASR 0.6B Q8` 与 `SenseVoice Small Q8`；主界面「预热对齐模型」按钮可提前加载 SPX 常驻服务（10 分钟空闲自动退出），按钮变绿即表示已就绪。

### 模型包目录结构（自检/自行组装参考）
```text
Speech-Model-Pack/
  python/python.exe                         # 自包含 Python 3.11（site-packages 含 torch 2.9.1+cu128、spx-aligner 0.1.0rc2 等）
  asr_engine/crispasr.dll                   # CrispASR 原生库（连同 ggml*.dll 放在同目录）
  models/qwen3-asr-0.6b-q8_0.gguf
  models/sensevoice-small-q8_0.gguf
  models/spx-aligner/model.json
  models/spx-aligner/weights.safetensors
```
注：`cublas64_12.dll`、`cublasLt64_12.dll`、`cudart64_12.dll` 在插件首次运行时由 `asr/transcribe.py` 自动硬链接到 `python` 环境内 `torch/lib` 的同名文件，无需手工复制。

## 隐私与配置

- 你的面板设置、模型包路径与 AI API Key 保存在本地的 `settings.json` 中，该文件已在 `.gitignore` 中排除，不会被 Git 提交。
- 识别默认完全在本地运行；只有主动使用 AI 校对功能时才会向你配置的 API 服务发送文本。

## 目录说明

- `panel/`：CEP 前端（HTML/JS/CSS）与 ExtendScript（`jsx/`），入口 `index.html`，清单 `CSXS/manifest.xml`。
- `asr/`：转写主流程 `transcribe.py`、SPX 子进程/常驻服务 `spx_refine.py`、分段规划与 AI 审查脚本。
- `overlay/`：书签条、悬浮条、波形/静音辅助工具。

## 历史版本记录

旧版（含内置运行时/模型时期）的更新日志已归档到 [CHANGELOG.md](./CHANGELOG.md)，其中提到的「内置模型」「全精度整合包」在当前架构中已移除，请以本 README 为准。

## 许可证

- 本仓库插件源码采用 [MIT License](./LICENSE)。
- 第三方模型、CrispASR、PyTorch 与 CUDA 运行库的许可与署名要求见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
