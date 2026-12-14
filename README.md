# DeepSeek Harness for Zotero

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）塞进 Zotero 的 PDF 阅读器：读论文时在右侧栏直接问 DSH，选中文字/公式右键就问，框选截图也能问，还能让 DSH 直接写条目笔记——笔记里的公式用 `$$…$$` 原样保留，由 KaTeX 渲染成真公式。

- Zotero 插件 id：`dsh-zotero-reader@dsh.local`
- 版本：**0.1.7**（Zotero 7–10，声明 `strict_min_version` 6.999 / `strict_max_version` 10.*）
- 配套仓库：[zotero-rich-annotations](https://github.com/YaleShaw-XY/zotero-rich-annotations)（富文本批注卡片）

> 本仓库只是 **Zotero 侧**的插件。真正回答问题的是 DSH 侧的 bundle（注册 `zotero_*` 工具、起本地 sidecar、把 DSH 网页地址写给 Zotero），那部分代码不在这里；没有它，侧栏会显示“未连接到 DeepSeek Harness”。

## 功能

1. **阅读器侧栏问 DSH**：PDF 阅读器工具栏左侧多一个 `DSH` 按钮，点开右侧栏加载 DSH 网页界面（带登录 token），和这篇文献绑定的会话会被自动打开。换文献时自动切到对应会话，没有就新建。
2. **选中文字/公式右键提问**：在 PDF 里选中一段文字，右键最上方就是 `询问 DSH 关于这段内容…`；弹窗里显示选中的原文，可以留空（让 DSH 解释这段在全文里的作用）或输入问题。DSH 会拿到文献元数据、页码、选中文本、前后文、本页文本层，以及整篇 PDF 的检索能力。
3. **截图提问**：`截图提问（框选区域）…` 在页面上拉框，或 `截图提问（选中区域）…` 直接截选中区域；也可以 `询问 DSH（当前页）…`。截图存成本地 PNG，路径写进消息，DSH 自己读图回答。
4. **生成/修改条目笔记**：让 DSH「把这段整理成条目笔记」，它会调用 `zotero_write_note` 写回 Zotero。笔记用 markdown 生成，公式以 `$$…$$`（独立）与 `$…$`（行内）写进 markdown，插件把它们转成 Zotero 笔记编辑器**原生的公式节点**（`<pre class="math">` / `<span class="math">`），打开笔记时由 KaTeX 渲染成公式，不再是红色源码。
5. **回答存成批注**：侧栏标题栏的 `＋` 按钮把当前对话的最后一条回答插成当前页的富文本批注（需要装 [rich-annotations](https://github.com/YaleShaw-XY/zotero-rich-annotations)）。

右键菜单还包含 `在侧栏打开 DSH`。

## 安装

### 0. 前置条件

- Zotero 7 及以上（开发环境为 Zotero 10.0.10，按 `6.999`–`10.*` 声明兼容）
- DeepSeek Harness 桌面版，且 **DSH 侧的 `dsh-plugin` bundle 已安装并启用**（负责 sidecar、`host.json` 与 `zotero_*` 工具）
- Zotero 的本地 HTTP 服务：`设置 → 高级 → 其他 → 允许此电脑上的其他应用与 Zotero 通讯`（端口默认 23119）

### 1. 构建 / 安装

```powershell
# 打包 + 安装到本机 Zotero profile（会先关 Zotero，装完再启动）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# 只打包，不碰 Zotero
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -BuildOnly
```

`install.ps1` 做的事：

1. 把 `manifest.json` / `bootstrap.js` / `prefs.js` / `content\**` 打成 `dist\dsh-zotero-reader-<版本>.xpi`（白名单打包，`.git`、README、`dist` 不会进 xpi）
2. 在 `%APPDATA%\Zotero\Zotero\Profiles` 下找 profile（或用 `-ProfileDir` 指定）
3. 先关 Zotero（运行中的 Zotero 会把已装的 `.xpi` 内存映射住，不关就替换不了）
4. 复制到 `<profile>\extensions\dsh-zotero-reader@dsh.local.xpi`
5. 刷新 `extensions.json` 里的记录（版本、路径、rootURI），再启动 Zotero

也可以只打包，然后到 Zotero 里 `工具 → 插件 → 齿轮 → 从文件安装插件…` 选那个 xpi。

> xpi 里的条目名必须用 `/`：用 `[System.IO.Compression.ZipFile]::CreateFromDirectory` 会写成反斜杠，Zotero 的 jar 加载器解析不了。

### 2. 验证

打开一篇 PDF，工具栏左侧出现 `DSH` 按钮；点开右侧栏能看到 DSH 界面并自动进入该文献的会话。在 PDF 里右键，菜单最上方应是 5 个 DSH 项。

## 使用

- **不填问题**：直接回车，DSH 会解释选中的内容并说明它在全文论证中的作用。
- **公式**：选中公式附近的文字（论文公式多为矢量轮廓，选不中公式本身），让 DSH 结合本页文本层 + 截图解释。
- **写笔记**：例如「把这一节整理成条目笔记，标题叫「Δ(lnA) 的区域分解」，公式用 `$$…$$`」。
- **改笔记**：先让 DSH `zotero_list_notes` 找到 `noteKey`，再用 `zotero_write_note`（`mode: append` / `replace`）。

## 配置

Zotero 端（`about:config`，前缀 `extensions.zotero.dsh-zotero-reader.`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不注入按钮/菜单 |
| `paneWidth` | `460` | 右侧栏宽度（像素） |
| `includePageText` | `true` | Zotero 侧是否把本页文本层一起发过来（是否真正写进提示词由 DSH 端的 `promptPageText` 决定） |
| `dshHome` | 空 | DSH 主目录，空则用 `%USERPROFILE%\.dsh` |

## 工作原理

```
Zotero 阅读器
 ├─ 工具栏按钮 / 右键菜单 / 截图
 ├─ 右侧栏 XUL <browser remote> ──加载──> DSH 网页 (127.0.0.1:48010, ?token=…#session=…)
 │                                         └─ 客户端插件 client.js 监听 #session= 并打开会话
 └─ 提问 ──HTTP──> DSH sidecar (127.0.0.1:随机端口, x-dsh-zotero-reader-token)
                     └─ 组装消息（元数据/页码/选中/上下文/本页文本/截图路径）→ 发给该会话

DSH 会话 ──zotero_* 工具──HTTP──> Zotero 本地 API (127.0.0.1:23119, x-dsh-zotero-token)
                                 /dsh-zotero-reader/{ping,context,text,open,notes.*,ui.*}
```

- Zotero 侧持有 bridge token（`<profile>\dsh-zotero-reader\bridge-token`），sidecar 与 DSH→Zotero 的调用都用它。
- DSH 侧把网页地址写进 `~/.dsh/dsh-zotero-reader/host.json`，Zotero 侧读它来加载界面——不需要手填 URL。
- 会话按条目绑定存在 `~/.dsh/dsh-zotero-reader/state.json`。
- 绑定的会话被删除/归档时，`client.js` 会标记失败，Zotero 侧 6 秒后丢弃旧绑定并新建会话再重载面板。

## 目录

```
manifest.json  prefs.js  bootstrap.js
content/
  dsh-zotero-reader.js   主逻辑：hooks、token、endpoints、右键菜单、提问流程
  pane.js                右侧栏（splitter + <browser>）、未连接提示
  screenshot.js          框选/选中区域截图、页面裁切、PNG 编码
  text.js                PDF 页文本、全文、选中定位（前后文）
  items.js               条目/附件解析、元数据
  notes.js               markdown → 笔记 HTML、读写条目笔记
  markdown.js            轻量 markdown 渲染（`$$…$$` / `$…$` → Zotero 原生公式节点）
install.ps1              构建 + 安装
```

调试端点在 Zotero 本地 API 上（需要 `x-dsh-zotero-token`）：
`/dsh-zotero-reader/{ping,context,text,open,notes.list,notes.read,notes.write,notes.delete,notes.repair,debug,ui.open,ui.open-note,ui.close,ui.host,ui.pane,ui.ask,ui.ask-dialog,ui.screenshot}`。

## 排错

| 现象 | 处理 |
| --- | --- |
| 侧栏显示“未连接到 DeepSeek Harness” | DSH 没开或 bundle 没启用。确认 `~/.dsh/dsh-zotero-reader/host.json` 存在；改完 bundle 后在 DSH 里重新加载插件 |
| 右侧栏空白 | 确认 `host.json` 里的 `gui.url` 带 `?token=`；DSH 网页若升级改了鉴权，重装 bundle 让地址刷新 |
| 右键没有 DSH 菜单 | 确认 Zotero 本地 HTTP 服务开启；重启 Zotero；看 `%TEMP%\dsh-ztr-boot.log` 是否有 `onStartup ok` |
| DSH 工具报“未检测到 Zotero 插件” | Zotero 端没启动 token 文件；打开一篇 PDF 后重试 `zotero_status` |
| 截图截歪/截不到 | 截图用的是 PDF.js 视图内部坐标；高 DPI / 双屏下若偏移，先刷新侧栏 |
| `zotero_*` 工具在会话里看不到 | DSH 的 `tools.register()` 要求每个工具声明 `output: { schema, render }`，缺了会抛 `must declare output` |
| 公式在笔记里显示为红色 `$…$` 源码 | 旧版写入把独立公式包成 `<span class="math math-display">`，Zotero 只剥一层 `$`。0.1.1 起改为原生节点；旧笔记调 `notes.repair`（`{"noteKey":"…"}`）一键修好 |
| 右键提示“请先在 PDF 里选中一段文字” | 右键本身会清掉 PDF.js 选区。0.1.2 起菜单展开时就缓存选区；若仍出现，重新划选一次 |
| 侧栏打开了但不回话 | 绑定的对话被归档，DSH 会拒绝执行。0.1.3 起会自动新建对话并提示 |
| 笔记里公式还是纯文本 | 打开笔记**标签页**时由 KaTeX 渲染；左侧条目预览区的轻量渲染不跑 KaTeX，属正常 |

## 变更

- **0.1.7**：`manifest.json` 补上 `update_url`。Zotero 10 的 `Extension.sys.mjs` 对 profile 里的 xpi 会强制校验这个字段，缺了直接判 `Extension is invalid`，连导入都进不去（旧版 0.1.6 就是因此装不上）。同时补齐 GitHub Releases + `update.json` 自动更新链路；代码行为与 0.1.6 一致。
- **0.1.6**：提示词瘦身默认值调到 `promptMeta=once`、`promptPageText=auto`；笔记写入支持图片（`![说明](路径)` → 内联 base64）；修 `Zotero.File.getBinaryContentsAsync` 返回二进制字符串导致图片 0 字节的问题。
- **0.1.5**：提示词瘦身。每条提问不再重复整份文献信息与本页文字，之后每条只留一行地标 `[Zotero] 《标题》 (年份) · p.81/194（印刷 57） · 条目 KEY`。新增 `promptMeta` / `promptPageText` / `promptContextChars` 三个设置；同一段选区的消息体量 2200 字 → 首条约 540 字。
- **0.1.4**：新增「回答 → 富文本批注」：侧栏 `＋` 按钮、工具 `zotero_insert_annotation`、sidecar 端点 `/last-answer`（读 DSH 会话日志最后一轮回答）。
- **0.1.3**：修「对话归档后提问没反应」——复用会话前检查归档状态，归档就新建并重新绑定。
- **0.1.2**：修「已经选中了文字，右键却提示再选」——菜单展开时缓存选区；「截图提问（选中区域）」拿不到几何时退回框选。
- **0.1.1**：修正笔记公式的 HTML 结构（Zotero 原生 `pre.math` / `span.math` 节点）；标题不再整体下移一级，Better Notes 大纲能正常建树；`notes.repair` 一并修复层数与换行；`install.ps1` 先关 Zotero 再替换 xpi 并同步 `extensions.json`。

## 已知限制

- 只支持 Zotero 7 的阅读器（PDF/EPUB）；不能在阅读器里直接选公式对象（公式多为矢量轮廓，用截图提问更可靠）。
- 侧栏嵌入的是 DSH 网页界面，DSH 升级若改动登录方式/客户端 API，需要同步更新 DSH 侧 bundle。
- 本机若装了 IDM 等接管 `http://` 的软件，测试时别让它们抢焦点。

## 官方来源与许可

**唯一官方来源**是本仓库：

- 源码：<https://github.com/YaleShaw-XY/zotero-dsh-reader>
- 下载：<https://github.com/YaleShaw-XY/zotero-dsh-reader/releases/latest>，文件名为 `dsh-zotero-reader-<版本>.xpi`
- 自动更新走 `update.json`（`manifest.json` 里的 `update_url` 指向本仓库 main 分支）

v0.1.7 校核值（下载后可比对）：

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `dsh-zotero-reader-0.1.7.xpi` | 44821 字节 | `bce73d8e6ba085319c07dce722adaaebfe03b7ab44818a79cdea45abd771c736` |

许可：[MIT](LICENSE)。fork、修改、再分发都允许，但请务必：

1. 改掉 `manifest.json` 里的插件 id `dsh-zotero-reader@dsh.local` 和 `update_url`——两份同 id 的包会在用户机器上互相顶掉；
2. 不要用改过的包冒充本仓库的发布。
