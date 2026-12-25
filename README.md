# Paper Atlas 论文阅读工作台

面向本地论文库的 Electron 桌面应用：把项目管理、PDF 阅读、标注、翻译、笔记、论文结构化分析和 AI 对话放在一个本地优先的工作区里。首次启动会读取 `data/papers.local.json`（若存在）或仓库内置的示例 `data/papers.json`，把其中登记且存在于本机的 PDF 导入默认项目「灵巧手与强化学习」，只记录路径和元数据，不复制 PDF 文件。

## 功能

- **项目**：新建 / 重命名 / 删除项目（侧边栏 `⋯` 菜单），名称去重与长度校验，删除项目不影响磁盘上的 PDF
- **论文**：添加单篇/多篇 PDF、导入整个文件夹（递归扫描）、SHA-256 去重、从项目移除；监听导入的文件夹，每 5 秒自动发现新增 PDF
- **阅读器**：本地 pdf.js 5.7 渲染（HiDPI 画布 + 可选中文本层）、翻页、缩放、适应宽度、可拖拽分析栏分隔条
- **标注与笔记**：选中文本后高亮 / 下划线（归一化坐标保存，缩放后仍对齐）、标注列表与删除、阅读笔记、阅读进度自动保存
- **翻译**：选中文本翻译，支持设置中的 OpenAI 兼容 API 或本地 Argos Translate（未安装时给出明确提示）
- **结构化分析**：后台队列生成「主要解决问题 / 使用的模型 / 训练 / 创新点 / 关键词 / 证据片段 / 局限」，有 API Key 时调用 Agent，没有时用 `pdftotext` 生成本地 `heuristic-draft` 草稿
- **AI 对话**：阅读器右侧新增「AI 对话」标签页，分析完成后可直接就当前论文提问；每次请求自动携带论文基本信息、结构化分析、关键词、证据片段、局限、阅读笔记、标注片段和 `pdftotext` 提取的论文全文（最多 60000 字符），并带最近 16 条对话历史；对话按论文保存在 SQLite，可清空；支持 Enter 发送、Shift+Enter 换行、发送中禁用与错误恢复
- **搜索与筛选**：按标题、中文标题、文件名、关键词、分析内容搜索；全部 / 最近阅读 / 已标注筛选；按最近添加或标题排序
- **导出**：把分析、笔记和标注导出为 Markdown（弹出保存对话框）
- **设置**：齿轮弹窗配置 API Key、模型、Base URL、翻译方式，仅保存在本机 userData 目录

## 架构

```text
Electron Main (src/main.js)
  ├── 自定义 pa://app/ 协议（仅服务 src/ 与 pdfjs-dist，带路径穿越防护）
  ├── SQLite（内置 node:sqlite，回退 better-sqlite3）— src/database.js
  ├── 分析队列 + 目录监听 + IPC 校验 — src/main.js
  ├── 论文分析 / 文本提取 / 翻译 — src/agent_runner.js
  └── 自检 — scripts/self_check.js

Preload (src/preload.js) — contextBridge 暴露 window.paperAPI，无 Node 权限泄漏

Renderer (src/renderer.js, index.html, styles.css)
  ├── pdf.js 5.7（本地 node_modules/pdfjs-dist，通过 pa://app/pdf/ 加载）
  ├── pdf_compat.js — 为 Electron 40 的 Chromium 补齐 Map.getOrInsertComputed / Math.sumPrecise
  └── pdf_worker_entry.js — 先加载兼容补丁再启动 pdf.js worker
```

数据保存在 Electron 的 `userData` 目录：`paper-atlas.sqlite`（项目、论文、分析、标注、进度、笔记、监听目录、AI 对话记录）与 `settings.json`（权限 0600）。

### IPC 通道

`db-status`、`self-check`、`get-settings`、`save-settings`、`test-api`、`projects:list|create|rename|delete`、`papers:list|remove|get|read-bytes|open-external|reveal|touch|analyze`、`import:pick-folder|pick-files|paths`、`watch:list|remove`、`annotations:list|save|delete`、`progress:get|save`、`notes:get|save`、`translate`、`chat:history|send|clear`、`export:save`。

所有 IPC 处理函数由主进程统一 try/catch，错误以 `{ __error }` 返回，preload 转成被拒绝的 Promise，渲染层用 `runSafely` 显示 toast。

## 启动

需要 Node.js 20+ 和 Linux 桌面环境（或用 `DISPLAY` 指定的显示）。

```bash
cd Paper-Atlas
npm install
npm start
```

也可以运行 `./start.sh`。开发时用 `npm run dev` 打开 DevTools。

测试时可用环境变量隔离数据与端口：

```bash
PAPER_ATLAS_USER_DATA=/tmp/pa-test npm start
```

## 检查与测试

```bash
npm run self-check   # 检查关键文件、SQLite 驱动、pdf.js 资源、pdftotext、Electron、模块加载
npm test             # 数据库与 agent_runner 单元测试（node:test，25 项）
npm run test:e2e     # 启动真实 Electron（隔离 userData），经 CDP 驱动跑完整端到端流程（43 项）
npm run check        # 依次执行以上三项
```

端到端测试默认使用仓库附带的 `data/sample.pdf` 作为测试语料，可用 `PAPER_ATLAS_SMOKE_PDF` 指定其他 PDF。测试会临时启动 Electron 并在结束时清理隔离目录；AI 对话测试使用本机随机端口的 Mock OpenAI 兼容服务，不会访问外网。

## API 设置与自动分析

在界面右上角齿轮按钮填写 API Key、模型名和 Base URL，保存在本机 userData 的 `settings.json`，不会写入项目源码。也可以启动前通过环境变量配置：

```bash
export OPENAI_API_KEY="你的 API Key"
export OPENAI_MODEL="你的模型名"
export OPENAI_BASE_URL="https://你的服务/v1"
npm start
```

- 有 API Key 时分析走 Agent，按 `skills/paper-analysis-agent/SKILL.md` 规范输出 JSON；失败自动退回 `heuristic-draft` 草稿并标记错误
- 没有 API Key 时用 `pdftotext` 提取文本生成本地草稿，不伪造 Agent 结果
- 新建记录默认是 `pending`，启动时只对 `pending` 记录运行本地草稿分析，不会在未明确触发时批量调用付费 API；点击「重新调用 Agent 分析」才会主动调用 API
- 目录监听发现的新 PDF 会自动进入分析队列

## 翻译

- 设置中可选 API 翻译（使用同一套 API 配置）或本地 Argos 语言包
- 需要离线翻译时安装语言包：

```bash
./scripts/install_argos_en_zh.sh
```

- 未安装语言包且未配置 API 时，翻译弹窗会明确显示原因，不会显示空结果
- 单次翻译上限 8000 字符，调用本地 Python 子进程时不会继承 API Key 环境变量

## AI 对话

- 打开论文后切换到右侧「AI 对话」标签页，即可围绕当前论文提问，无需离开阅读器
- 每次请求由主进程组装上下文：论文标题/中文标题/文件名、结构化分析、关键词、证据片段、局限、阅读笔记、标注片段、`pdftotext` 全文（截断到 60000 字符），并附带最近 16 条历史消息
- 对话按论文持久化在 SQLite 的 `chat_messages` 表（删除论文时级联清理），支持「清空对话」
- 未配置 API Key 时会明确提示并保留输入，不会写入空记录；API 调用失败会保留已发送的问题并显示错误
- 同一篇论文同一时间只允许一个进行中的请求；发送中按钮与输入框禁用，避免重复提交
- 输入框支持 Enter 发送、Shift+Enter 换行，并处理中文输入法组合态；单条问题上限 8000 字符

## 论文导入与分析流程

1. 选择项目，点击「添加论文」或「导入文件夹」
2. 扫描 `.pdf`（文件夹递归扫描），按 SHA-256 去重；重复论文会直接加入当前项目
3. 新论文写入 SQLite 并加入分析队列
4. 有 API Key 走 Agent 分析，否则用 `pdftotext` 生成本地草稿
5. 结果写入 SQLite，卡片与右侧分析面板通过事件实时刷新，另有 4 秒轮询兜底

## 自检

应用启动时会运行 `scripts/self_check.js`，检查关键文件、SQLite 驱动、pdf.js 构建与资源、`pdftotext`、Electron 和主进程模块是否可以加载。失败时在页面顶部显示横幅与详情按钮。

## 已知限制

- 仅为扫描件（无文本层）的 PDF 无法自动分析，会明确标记为提取失败
- 离线 Argos 翻译需要另行安装 en→zh 语言包
- 翻译与 Agent 分析依赖外部服务，网络不可用时回退到本地草稿并提示错误
- 不改动磁盘上的 PDF 文件本身，也不支持同步或云备份

## 本地论文初始目录

- `data/papers.json` 是仓库内置的示例种子，指向随仓库附带的 `data/sample.pdf`（可用 `pdftotext` 提取文本，便于首次运行演示）
- 如需在本机预置自己的论文列表，创建 `data/papers.local.json`（已加入 `.gitignore`，不会提交到仓库），格式与示例相同；启动时会优先读取该文件
- 路径支持 `~/` 展开；相对路径按项目根目录解析；种子导入只登记本机确实存在的 PDF，不存在的条目会被跳过

## 从 GitHub 获取

```bash
git clone https://github.com/LIU478/Paper-Atlas.git
cd Paper-Atlas
npm install
npm start
```

## License

MIT License，详见 [LICENSE](LICENSE)。
