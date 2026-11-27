# AGY Claude Codex Studio

面向 macOS Antigravity Desktop 的独立扩展套件。需要 Node.js 22 或更新版本，无需安装 npm 依赖。

## 源插件与致谢

- 上游美化源插件（MIT License） [0DNANCY/agy-claude-style](https://github.com/0DNANCY/agy-claude-style)
- 查 Token 额度环（GPL-3.0-only） [suseirin-lab/agy-quota-rings](https://github.com/suseirin-lab/agy-quota-rings)
- 社区设计参考 [AlexByoung/Claudized-Antigravity](https://github.com/AlexByoung/Claudized-Antigravity)、[nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)

本项目采用 GPL-3.0-only。第三方组件的授权和版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 功能

- 默认使用 Claude 桌面端暖色调和简体中文，支持亮色和暗色。设置中仍可切换 Obsidian、Claude 和宿主配色。
- 保留首页用量仪表盘和涟漪、输入框像素螃蟹、每轮 Token 徽章、输入区内联统计、Claude 推理强度滑块及侧边栏样式。
- 在侧边栏底部显示当前模型的 5 小时和每周额度环。
- 在回复的本地文件链接旁提供直接打开和在 Finder 中显示的操作。

## 启动与还原

### 日常打开方式

在项目根目录运行 `./scripts/install-macos-app.sh` 安装或重装。启动器会从这个项目目录加载套件，移动项目后需要重装。

在 Finder 打开 `~/Applications/AGY Claude Studio.app`，也可以把它拖到 Dock 的应用区，或按 `⌘Space` 搜索 **AGY Claude Studio**。启动器会在后台停用原版进程并拉起 Antigravity，无需打开终端。再次打开时会激活 Antigravity 窗口。

日志位于 `~/Library/Logs/agy-claude-codex-studio.log`，后台进程的 PID 记录在 `~/Library/Application Support/agy-claude-codex-studio/launcher.pid`。

### 首次设置与还原

1. 在 **macOS 系统设置 → 通用 → 登录项（或登录项与扩展）** 移除原版 AGY Claude Style 的登录项，并关闭其后台运行项。
2. 如需在终端前台运行，双击 `Start-AGY-Claude-Codex.command`。刷新页面或重新打开 Antigravity 后，运行中的启动器会重新附加。
3. 要还原界面，先停止 Studio 启动器。通过 App 启动时，打开「活动监视器」，按 PID 文件中的编号找到 `node` 进程后退出该进程。通过终端启动时，按 `Ctrl+C`。保持 Antigravity 和 CDP 开启，在项目根目录运行 `npm run restore`，清理注入的样式、组件、监听和计时器。下次启动仍可使用保存在本地的 Studio 设置。

| 命令 | 行为 |
| --- | --- |
| `npm start` 或 `node src/studio-launcher.mjs --launch` | 附加到已开启 CDP 的 Antigravity，或者带 CDP 启动 App |
| `npm run attach` 或 `node src/studio-launcher.mjs --attach` | 只附加到已开启 CDP 的 App |
| `npm run restore` 或 `node src/studio-launcher.mjs --restore` | 清理当前 CDP 页面并退出 |
| `node src/studio-launcher.mjs --help` | 显示帮助 |

默认探测 `9222` 和 Antigravity 的 `DevToolsActivePort`。可用 `npm run attach -- --port=9223` 等命令指定端口，启动时的默认端口为 `9222`。如果 Antigravity 已经打开且没有开启 CDP，请先正常退出 Antigravity，再启动本套件。停止启动器会关闭文件直开服务，页面可通过还原命令清理。

## 架构

`src/studio-launcher.mjs` 启动文件直开服务，并通过 Node.js 原生 Fetch 和 WebSocket 探测 CDP 页面。守护循环先检查页面状态，只对新页面、刷新后的页面或缺少组件的页面发送完整注入包。

`src/payload-builder.mjs` 按基础 CSS、暖色主题 CSS、配置与原版运行时、独立额度环、文件链接增强的顺序构建注入包，并提供还原脚本。运行资产随套件存放在 `vendor/`。额度环源码及其 GPL-3.0 许可证见 [quota-rings.js](vendor/quota-rings.js) 和 [许可证](vendor/quota-rings.LICENSE)。

## 本地文件服务与字体

文件直开服务只监听 `127.0.0.1`。每次启动生成新的随机 Bearer token，同一启动会话内的点击复用该凭证。服务检查绝对路径、文件存在性和符号链接的真实目标。脚本、安装包、应用包和带执行权限的无扩展名文件只在 Finder 中显示。调用 macOS `open` 时通过独立参数传递路径。

`AnthropicSerifWebText-Multilingual.ttf` 为用户自备字体，仓库不包含该文件。文件服务依次在 `~/Library/Fonts` 和 `~/Downloads` 查找该字体。若本机未安装或提供 Anthropic Serif，对话正文会自动回退到 Georgia、宋体等系统衬线字体。界面使用 macOS 系统字体，代码优先使用已安装的 JetBrains Mono 并回退到 SF Mono、Menlo 等等宽字体。暖色主题无需另行安装字体，额度环可尝试从 Google Fonts 加载 Google Sans。

运行 `npm test` 检查文件直开、主题规则和套件集成。
