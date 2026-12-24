# 月白chat

> 仓库名 `yuebai-chat`。产品名取自作者自己的角色「月白」——只是名字，不是规定。
> 你 clone 下来完全可以换成别人：人设写在 `roles/`，模板在 `examples/roles/`，仓库不附带月白本人。

一个给 **dsh** 用的消息桥与**独立聊天窗口**：接上之后，你的 agent 可以在桌面/网页聊天窗里说话，也能接 QQ。

**它不是装进 DSH 菜单里的 UI 插件，也不是独立的聊天模型。** 分工很简单：**DSH 在后台当大脑**（通过 `~/.dsh/plugins/yuebai-presets/` 把人格、守卫和 MCP 挂进 preset），**聊天窗口在 `yuebai-chat` 自己这边看**（`yuebai-chat.exe` 桌面壳，或浏览器访问 `http://127.0.0.1:4102/`），不需要去 DSH 设置里找聊天页。

> 第一版只对 dsh 做过完整验证，所以 README 只写这条路。
> `openai` 那条（任何 OpenAI 兼容端点）代码在，但不是主路径，后面再补文档。

---

## 它做什么

- **消息进出**：内置网页聊天窗口（支持 WebView2 桌面托盘壳）和 QQ（OneBot 11）两个平台，同一时刻只挂一个
- **合并连发**：你连发几条，合成一次请求（默认 8 秒安静窗口），避免她答在半句话上；支持打字续命与窗口内无痛撤回
- **发送权在模型**：调 `send` 才发言，想分几条、夹什么表情自己定，不调就是这一轮不说
- **人格独立 + 首次引导建卡**：角色卡 + 说话契约 → 构建成 dsh 的 preset，首次打开直接走浏览器引导页填表或选示例卡建角
- **多角色好友 & 茶水间（群聊 Beta）**：除主角色外可添加多位独立好友私聊，也可开一间 1–3 位 AI 同桌聊天的茶水间
- **独立插件生态**：自带分层记忆（`memory-v2`）、自定闹钟（`heartbeat`）、手账本（`fish-notebook`）、桌角小玩具（`toys`）、窗外天气与节气（`weather-solar`），放进 `plugins/` 即热发现，设置界面由插件 `manifest.json` 声明
- **一个控制台**：看账与花费、改人格、调参数、切平台、测投递、管理插件、搜索历史与看日志

---

## 界面预览

**主聊天窗口**
![主聊天窗口](docs/screenshots/主聊天窗口.png)

**茶水间（多 AI 群聊 Beta）**
![茶水间群聊](docs/screenshots/茶水间群聊.png)

**控制台总览与设置页**
![控制台设置页](docs/screenshots/控制台设置页.png)

---

## 环境要求

| 项 | 说明 |
|---|---|
| Node | ≥ 22.13 |
| dsh | 桌面版，且能用它的 preset 机制 |
| Windows | 窗口壳（WebView2）和权限收紧只在 Windows 写过；core 本身跨平台 |
| WebView2 + .NET Framework | 只有想编译 `yuebai-chat.exe` 这个壳时才需要 |
| QQ 接入工具（可选） | 只在把 QQ 接进来时需要：任意兼容 OneBot v11 的工具（推荐 NeroNet，也可 LLBot / NapCat / SnowLuma），开一个 HTTP + 一个正向 WebSocket |

---

## 快速开始（窗口模式）

### 方式一：Windows 便携版（最省心，推荐）

直接去仓库右侧 **Releases** 下载 `yuebai-chat-v0.1.0-win-x64.zip`，解压后双击 **`yuebai-chat.exe`** 即可（已内置 `runtime\node.exe` 和依赖，无需装 Node 或 Git）。首次打开会自动进入创建角色引导页；以后升级只需退出程序，把新版 ZIP 直接解压覆盖到原文件夹即可（不含任何个人数据，原有配置、角色卡和记忆库不会丢失）。

### 方式二：从源码启动（引导页零配置）

```powershell
# 1 安装依赖
npm install

# 2 启动控制台（会自动打开 http://127.0.0.1:4102/）
npm run console
# 或者直接双击根目录的 console.bat
```

首次打开浏览器会自动进入**创建角色引导页**：

1. 起个名字、选一张示例卡（或贴/写你自己的角色卡），点「写好这一页」—— 后端会自动从 `config.example.json` 生成带随机 token 的 `config.json`、补齐契约、安装 `dsh-plugin`、构建 preset 并拉起桥。
2. **重启一次 DSH 桌面版**让它扫描到新 preset，页面检测到就绪后直接推门开聊。

### 方式三：命令行手动配置（可选 / 进阶）

```powershell
# 1 依赖
npm install

# 2 配置
Copy-Item config.example.json config.json
#   gateway.token          → 填一串随机字符（留空 = 本机任何进程都能往桥里投消息）
#   agents.dsh.agentPreset → preset 名，起个你喜欢的，例如 chat（默认 yuebai-chat）

# 3 dsh 插件包
Copy-Item -Recurse dsh-plugin\* "$HOME\.dsh\plugins\yuebai-presets\"

# 4 人格 + preset
New-Item -ItemType Directory -Force roles | Out-Null
Copy-Item examples\roles\templates\*.md roles\   # 三张示例角色卡（夏梨/江可乐/沈栀），换成你自己的 .md 也行
Copy-Item examples\roles\*.txt roles\             # contract.txt / group.txt / friend-contract.txt
#   在 roles\ 里写你自己的角色卡（.md，直接放在 roles\ 根下，不要放子目录）和 contract.txt
node tools/build-preset.mjs

# 5 （只有从旧版升级才需要）清掉 profile 里遗留的 mcp-yuebai-chat
node tools/setup-dsh.mjs --dry-run
#   确认有残留再去掉 --dry-run 跑一遍；全新安装没有这条，跑不跑都行

# 6 启动控制台 + 后台拉起桥（自动打开 http://127.0.0.1:4102/）
npm run console
# （注意：`node src/guard.js` 只起桥 4101/4103，不起控制台 4102；日常统一跑 `npm run console` 或 `console.bat` 即可）
```

> 桌面便携版打包（Windows，可选）：准备 `dist/yuebai-chat` 目录后运行 `.\pack.ps1` 可用系统自带 .NET `csc.exe` 将 `desktop/shell.cs` 编译为带系统托盘与通知的 `yuebai-chat.exe`（仅改 JS 时可加 `-NoBuild`）。`desktop/` 内附带的 `Microsoft.Web.WebView2.*.dll` / `WebView2Loader.dll` 属于 Microsoft WebView2 SDK 运行时组件，受微软许可协议约束。

---

## 如何更新（不丢数据）

你的配置（`config.json`）、角色卡（`roles/`）、聊天记录与账本（`state/`）、表情图库（默认 `~/.dsh/meme-packs`，或 `config.json` 的 `stickers.packsDir`）和各插件数据（`plugins/*/data/`）都已被 `.gitignore` 隔离开，**更新不会覆盖任何个人数据**：

- **用 `git clone` 下载的（推荐）**：直接双击根目录的 **`update.bat`**（或命令行跑 `git pull --ff-only`）。它会自动拉取最新代码、依赖有变化时补跑 `npm install`、并同步 `dsh-plugin/*.mjs` 守卫脚本；完成后重启控制台和桥即可（若改动了 MCP 或守卫脚本，再重启一次 DSH）。
- **直接点 GitHub「Download ZIP」下载的**：先关闭桥和控制台，把新版 ZIP **直接解压覆盖到原文件夹**即可（仓库本身不含任何个人数据文件，原有记忆与角色卡会自动保留）；若 `package.json` 有新依赖再跑一次 `npm install`。
- 更新前如果想多一层保险，先把整个项目文件夹复制一份备份（至少保留 `config.json`、`roles/`、`state/`、`plugins/*/data/`）。

**preset 名只有一处配**：`config.json` 的 `agents.dsh.agentPreset`。`build-preset.mjs` 按它生成 `presets/<id>.patch.yml`，人格面板也按它比对。**dsh 只在启动时扫描 presets 目录**，构建完必须重启 dsh，否则聊天里还是旧人格。

**MCP 挂在 preset 里，不挂 profile。** `build-preset.mjs` 生成 preset 时会带上 `mcp-yuebai-chat` 这一条（`serverName` 决定工具名 `mcp__<serverName>__send`）。这样 `send` / `sticker_list` / `sticker_look` 只在跑这个 preset 的会话里出现——标准模式、你另开的私人会话都看不到它们，也不会各起一份 MCP 进程。

其余 MCP（搜索、手账、以后的抖音等）同理：**要装新的 MCP，写进对应 preset 的 `plugins`，别写进 profile 的 `- insert:`**。写进 profile 就是全局挂载，所有模式、所有会话都会看见，还会占上下文、诱导模型乱调。

---

## 窗口模式长什么样

- 打开 exe 或访问 4102，`/` 是聊天页，`/index.html` 是设置页；4103 是聊天窗口专用的接口（`/in` `/out` `/history` `/media` `/stickers` `/upload`），4101 是网关（外部往桥里投消息）
- 聊天页：气泡（按内容自适应宽）、时间胶囊、头像、历史搜索、空状态
  - 发图：「图」按钮，多选 png/jpg/gif/webp，单张 4MB
  - 发表情：「☺」按钮展开面板（读取 meme-packs 图库，点别处收起，点图直接发）
  - 右键菜单：引用（我的和她的都能引，引一段就只贴那一段）/ 撤回（只对还在合并窗口内的我的消息）
  - 引用块可点，滚回原消息并闪一下；点图看大图
  - 草稿存 `localStorage`，切页面不丢；窗口在后台时标题变 `(1) 月白chat`；发送失败把字放回输入框
- 设置页七个面板：总览、人格、账本与花费、参数、启停与日志、平台、插件
- 样式集中在 `src/console/public/chat.html` 顶部的 `:root` 变量里，改外观只动那一段

**窗口平台默认用 `webchat` 当 platform、`owner` 当 conversationId。**
想和 QQ 共用同一段记忆有两个办法：

- **配别名（推荐）**：在 `agents.dsh.memoryAliases` 里写 `{"webchat:private:owner": "onebot11:private:123456789"}`。会话键仍是 `webchat:private:owner`（adapter 如实报自己的平台），只有交给 dsh 的那个 key 换成身后那个人 —— 两边就是同一个 session。
- **改 platform（旧做法，不推荐）**：把 `adapters.webchat.platform` 改成 `onebot11`、`conversationId` 改成那个 QQ 号。能用，但等于让 `platform` 同时承担「来源」和「身份」两个意思；以后接第三个平台，要么再撒一次谎，要么 key 对不上。

`memoryKey` 就是为这件事留的插槽：**默认等于会话键**，不配别名时行为一点没变。

---

## 茶水间（群聊 Beta）

「茶水间」是内置在聊天窗口里的**多 AI 群聊框架**（群聊测试版，会保留 Beta 标识）。它和私聊分开：私聊照常走你的 `yuebai-chat` preset 与记忆插件，茶水间里则是一套干净的群聊规则。

### 产品规则（当前版本固定）

- **初始为空、同时只能有一间**：首次打开茶水间是一间空屋子，在聊天区点「创建茶水间群聊」。创建后不能再建第二间；想换人、换角色卡或重来，必须先删除原来的茶水间。
- **房间大小**：1–3 位 AI + 一个你（上限 3 位）。成员人格读取 **`roles/*.md`**（角色卡直接放在 `roles/` 根目录下，文件名即角色名），可给每人单独设群昵称（不能重名，同一张角色卡不能选两次）。
- **A 方案 · 每人独立 preset**：创建时按「角色卡正文 + `contract.txt` + `group.txt` 群聊契约」为每位成员生成独立 DSH preset（`room-<随机串>-m1` 等），带 `--agent=m1/m2/m3` 和工具守卫 `yuebai-restrict.mjs`，自动登记进 `~/.dsh/plugins/yuebai-presets/package.json`。若 `roles/` 下没写 `contract.txt` / `group.txt`，自动回退用 `examples/roles/` 里的公开模板。
- **顶栏齿轮删除**：茶水间创建后顶栏右侧出现齿轮按钮，可查看成员与 preset 信息、解散房间并**删除相关聊天历史和本次生成的 preset**（详见下方「删除到底删什么」）。
- **Beta 边界 · 插件默认全关、按需声明接入**：
  - 群聊内默认**不启用 `memory-v2` 或任何其他桥侧插件**（不注入 prompt、不写插件记忆库）；preset 的 MCP 工具守卫默认也只放行 `send` / `sticker_list` / `sticker_look` / `rest` 四个聊天工具。
  - 想让你的桥侧插件支持茶水间？在它自己的 `manifest.json`（或 `plugin.json`）里加 `"allowInGroup": true` 即可，**不用改宿主代码**（详见下方「插件（桥侧）」）。若插件走 MCP 工具，还需在房间 preset 的 `yuebai-restrict.mjs` 白名单里自行放行对应工具名。
  - 群聊历史只在本群会话上下文里保留（最多 400 条内存/聊天流展示），删房即清；不生成私聊交接单、不写记忆库。

### 三分钟上手

1. **确保桥与控制台跑的是最新代码**：源码运行直接重启 `node src/guard.js`；`dist/` 运行副本先执行 `npm run sync`，再在控制台「控制」页重启桥并重启控制台（`guard` 启动时也会自动逐字节比对 `src/` 与 `plugins/` 同步到 dist）。浏览器里刷新 `http://127.0.0.1:4102/`。
2. **点左侧「茶水间」→「创建茶水间群聊」**：挑 1–3 位角色卡、改昵称。
   - 还没往 `roles/` 放卡？弹窗右上角点 **「导入示例卡」**，一键把 `examples/roles/templates/` 里的示例角色卡复制进 `roles/`（不会覆盖同名文件）；也可以在折叠区现场新建一张角色卡。
3. **重启一次 DSH，再点「我已重启 DSH」**：桥已经把房间热加载好了（**不用重启桥**），但 **DSH 只在启动时扫描 preset 目录**。新建 preset 后第一次发言前必须重启一次 DSH；重启完桥会自动重新连上 DSH 新端口，回到茶水间顶部黄色提示条点「我已重启 DSH」，提示消失、输入框解锁，就能开聊了。

### 删除到底删什么（齿轮 → 勾选确认 → 删除茶水间）

| 会清掉 | 不会动 |
|---|---|
| 房间配置 `config.json` 的 `rooms.main`、运行期房间与所有唤醒/重排定时器 | `roles/` 里的角色卡原文件（包括示例卡和你手写的卡） |
| 本群全部聊天历史：`webchat` 内存历史、磁盘 `state/webchat-history.jsonl` 里属于本群的行（同时通过 SSE 通知已打开的聊天页清空本群气泡） | 私聊记录、私聊历史、好友记录 |
| 「昨天这屋」缓存 `state/room-digest.json` 中本群的条目 | 其他房间（若有）的回顾缓存 |
| 群成员的 bus 在途轮与合并队列、`agent.reset` 会话映射（`state/dsh-sessions.json`）、`state/wake.json` 群聊计时 | 私聊的会话映射、私聊记忆插件数据库（`memory-v2` 的数据一概不碰） |
| 本次生成的 `room-*` preset patch 文件与 `package.json` 中的 bundle 登记（只放行严格匹配 `^room-[A-Za-z0-9_-]+$` 的 id） | `yuebai-chat` 等私聊 preset、任何非 `room-` 前缀文件 |

补充两点：
- 已经加载进 DSH 内存的 preset，要**下次重启 DSH** 才会从 DSH 内部卸载；但房间、配置、会话映射和 patch 文件都已经清掉，重建后会用全新的 `room-` preset id，不会认领上一轮的旧会话（`room-` 前缀已豁免 DSH 旧会话自动认领）。
- 首次创建时会重置一次 `platform:group:main.m<槽位>` 的旧会话映射，所以同一坑位 `m1` 重建后也是全新会话。

### 她们在群里怎么醒、你怎么说话

- 每位成员有自己的节奏参数 `T`（平均安静多久看一眼，默认 18 秒）与批次 `K`（默认最多攒 2 个发言批次），也会互相错开，不是你说一句三个人同时抢答。默认 `maxChainDepth: 8`（她们之间连续接话最多 8 轮后冷一冷）、每天发言/轮数有上限、`keepAllAwake` 保证有人歇业时也不全睡死。
- **你说话时**：你发的每句话先进入房间广播并投进各成员队列，再触发房间节奏；她们手里的窗口会按 `T`/`K` 合并你的连发，而不是每打一个字就打断重开一轮（你发得密，她们那批攒的就多；你不说了，安静一会儿她们自然接上）。也有合并上限，不会因为你一直发而永远轮不到。
- 她们会沉默（觉得没必要接就不说话），也可能用 `rest` 去歇一会儿（默认 5–240 分钟，会攒着消息等回来或提前醒）。**群里安静是正常的**，别当成掉线；齿轮弹窗里能看到每位成员「多少秒后看群里动静」的实时状态。
- 想微调节奏可以直接改 `config.json` 的 `rooms.main`（`T`、`K`、`maxChainDepth`、`rest` 等），保存后桥热加载参数，无需删房；**换成员/换角色卡请走齿轮删除后重建**，因为成员会话的 preset 在创建时定死。

### 边界说明

- 茶水间跑在**内置网页聊天**里（浏览器或 WebView2 壳访问 4102/4103），**不是 QQ 群消息适配器**。`config.json` 里 QQ 群的 `allow.onebot11.groups` 白名单不影响茶水间（茶水间内部唤醒走桥内旁路凭证，不会被 QQ 白名单误拦）。
- 群聊发言在桥内热生效的前提是你的桥 `sendMode` 为 `mcp`（默认即是；茶水间创建/删除接口通过桥网关 `/tea-room` 调用，桥未启动或网关连不上时页面会提示「茶水间管理服务暂时连不上桥」并提供重试按钮）。
- 旧版升级：如果你以前的 `config.json` 里已经有一间手写的 `rooms.main`，升级后它会原样显示为一间已存在的茶水间（成员、角色卡配置不动），同样受「先删才能再建」约束。

---

## 接 QQ（OneBot 11）

你的桥本身**只认标准 OneBot 11 协议**（HTTP 发动作 + 正向 WebSocket 收事件），不绑定某一家协议端。QQ 协议端请自行下载安装（本项目不打包任何第三方协议端二进制；此类非官方协议端存在腾讯风控/封号风险，建议用 QQ 小号而非大号）。

> 背景：2026 年 11 月 SnowLuma、NapCat 官方仓库先后下线/清空代码。老用户本地已有的 SnowLuma 可继续用到协议不兼容为止；新装机建议直接用仍在维护、提供现成安装包的工具。

### 最简单的方式：在控制台填三格（不用手改 JSON）

先默认用内置网页窗口把角色跑通（`config.example.json` 默认 `"adapter": "webchat"`，无需装 QQ 工具），接 QQ 时：

1. **下载并启动 QQ 接入工具**：
   - 新装机推荐 [NeroNet](https://github.com/RinkaSK/NeroNet/releases/latest)：Windows 下载 `*-win-x64-with-node.zip`（约 37 MB），正常登录你的机器人 QQ（桌面官方 QQ），解压双击 `start.bat`。首次启动默认开 HTTP `127.0.0.1:3000` 和正向 WS `127.0.0.1:3001`，正好对上桥的默认值。
   - 也可以用 **LLBot（LuckyLillia）/ NapCat / SnowLuma**：只要开启 **HTTP 服务 + 正向 WebSocket** 即可。
2. **打开本项目的控制台 →「平台」页 →「QQ 聊天」卡片**，按页面上的 1-2-3 引导填：
   - **连接密码**：NeroNet 在管理页 `http://127.0.0.1:5099` 的「OneBot 配置」复制访问令牌（就一串）。SnowLuma 是收、发两个不同 token，卡片会自动切到「分开填两个密码」模式。
   - **你自己的 QQ 号**：写入私聊白名单 `allow.onebot11.private`（不填别人的，陌生人发消息她不理；留空保存则保持原名单不变）。
   - **她的 QQ 号**：点「**测试连接**」会自动调 `get_login_info` 带出来，一般不用手填。
3. **先勾着「先试聊看看」（`dryRun`）**：点「保存并开启」，桥自动重启。在 QQ 给她发一句话，到控制台「启停与日志」里搜 `dryRun` 看她想回什么；确认正常后取消勾选保存，即可正式收发。

> 密码框**留空 = 保持已保存的密码不变**（接口也不会把完整 token 回传给前端，只回布尔值，不会把脱敏后的 `前6••••后4` 写回配置文件）。

### 手动改 `config.json`（进阶 / 批量部署）

```json
"adapter": "onebot11",
"adapters": {
  "onebot11": {
    "wsUrl":   "ws://127.0.0.1:3001",
    "wsToken": "<WS 服务的 accessToken>",
    "httpUrl": "http://127.0.0.1:3000",
    "httpToken": "<HTTP 服务的 accessToken>",
    "selfId":  123456789,
    "dryRun":  true
  }
},
"allow": {
  "onebot11": { "private": [你自己的QQ号], "groups": [] }
}
```

- **SnowLuma 特别注意**：它的 HTTP 和 WS 是两个不同 token（在 `onebot_<QQ>.json` 里分别看 `wsServers` 和 `httpServers` 下的 `accessToken`）。`wsToken` / `httpToken` 分开填即可；NeroNet 等只有一个 token 的实现把两个都填成同一个（或界面只填一次）即可
- WS 鉴权走 `?access_token=`（Node 内置 WebSocket 改不了 header，OneBot 实现两种都收），HTTP 走 `Authorization: Bearer`
- SnowLuma 的 WS 会广播给所有连接，本桥可和别的桥同时挂在一个 3001 上（影子模式）；两边都会收到同一帧，去重必须开着
- `dryRun: true` 时只打印不发送（日志前缀 `[onebot11][dryRun]`）—— 先看它想说什么，再决定放不放
- 心跳看门狗：连续 2 倍心跳间隔收不到帧就主动 `close()` 重建。没有它，连接僵住时既不报错也不断开，现象是「日志一片安静、她不回话」
- 消息段兼容标准 OneBot 11 的 text / image / reply / at / face（以及 `mface`、`image sub_type=1` 表情包识别）；不支持的动作或消息段因协议端而异，业务核心不依赖协议端私有扩展

白名单按平台分组（`allow.onebot11.private`），不是扁平列表 —— QQ 的 `123` 和别的平台的 `123` 是两个人。`allow.onebot11.groups` 是外部 QQ 群准入，**与茶水间无关**（茶水间在内置网页里运行，走桥内可信旁路）。

- **信息页「我们的小档案」的初见日**：在 `config.json` 里加 `"about": { "firstMeet": "YYYY-MM-DD" }`（按北京时间自然日算「相识第 N 天」）；留空或没配时，浏览器会在第一次打开信息页那天自动记下本机的初见日。

---

## dsh 端口发现

dsh 桌面版每次启动挑的端口会变。桥不会改你的配置，而是三级解析，结果写进 `state/dsh-port.json`：

1. 缓存能用就用 —— 但**先探活**，避免缓存指向一个已经关掉的实例
2. 现场发现：`tasklist` 找 `DeepSeek Harness.exe` 的 PID → `netstat` 取这些 PID 的 LISTENING 端口 → 逐个 `GET /api/agent/sessions`
3. 都不行就退回 `config.json` 写的地址

第 2 步只认 **401 和 200**：这台机器上 dsh 会同时开两个端口，一个是真 API（未鉴权回 401），另一个任何路径都回 404。

---

## 已定的约定

- **会话键 `platform:kind:id`**，私聊和群聊天然隔离，接第二个平台不会串号
- **会话键 ≠ 记忆身份**：交给 agent 的是 `memoryKey`（默认等于会话键，配了 `memoryAliases` 才变）。前者回答「谁发来的」，后者回答「这是谁」
- **每轮一条 `state/turns.jsonl`**，失败也记。`parts` 是对象数组 `[{type:"text", ok:true}]`，不是条数 —— 以后加表情/语音不用迁移日志
- **`ok` 三态**：`true` 已确认送达 / `null` 未确认（不等于没发出去）—— 逐条发时第 3 条失败不代表第 4 条没发
- **每轮记一个 `outcome`**：`sent` 已发送 / `silent` 模型选择沉默 / `empty_send` 调了 send 却没给内容 / `tool_unavailable` 工具没连上或报了错 / `deliver_failed` 发的过程出错。**沉默是合法的，所以它必须和故障分开** —— 否则「MCP 没连上」这种事会一直躲在「她这轮不想说话」后面。`tool_unavailable` 还记起轮前后的在场状态（`mcpAliveBefore` / `mcpAliveAfter`），分得出「起轮就没连上」和「跑到一半断了」
- **沉默不是错误**：`{ parts: [], silent: true }` 是合法结果；给了空 text 又没声明 silent 才算违约
- **合并窗口有上限**：默认 8 秒安静窗口，另有 30 秒最长等待（`behavior.aggregateMaxMs`）。一个人一直说也不能把这一轮无限往后推；到上限先交这两句，后面的话走「接续」接着回
- **合并窗口落盘**：还压在窗口里没送出去的批次写 `state/pending.json`。崩溃重启后 5 分钟内的照常问，更旧的写进 `state/pending-dropped.json` 并在总览上亮一条 —— 只提示，不自动回。隔了一夜突然接上昨晚那句话，比不回更奇怪
- **判忙按记忆身份，不按来源**：两个平台映射到同一个人时，它们共用一条队列、同一个后端会话，所以不会各起一轮去抢同一个 session
- **租约只解忙，不中断**：一轮跑太久只解除该会话的忙碌状态，不杀在途请求；旧轮要靠 `gen` 凭证确认自己还有资格放行下一批
- **hint 不进聊天**：`hint` 是一段 core 完全不理解的字符串，原样交给 agent，永不经过 adapter
- **白名单 fail-closed**：配了 allow 之后，名单外一律拒；没配会启动时警告「谁都能唤醒她」
- **多用户只能轮流**：`send` 不带会话标识，桥靠「当前只有一个回合在途」判断发给谁。两个会话同时在跑时会返回 `AMBIGUOUS`，不会猜。要真并发得给每个会话独立的发送通道，暂不做
- **茶水间（群聊 Beta）**：内置网页聊天的单房间多 AI 群聊已放出测试版（见上节）；QQ 群适配器里的通用群聊仍不开（`enableGroup` 默认 false，说话人归属与群记忆归属不在本期范围）

---

## 已知限制（诚实版）

1. **单活跃会话**。`deliverCurrent` 遇到两个不同会话同时 ask 会抛 `AMBIGUOUS`，后一轮的 `send` 直接被拒。当前面向单人使用；**多用户/多会话投递在后续版本里做**。
2. **茶水间仍是 Beta，且仅限网页聊天窗口**：1–3 位 AI + 你、每人独立 `room-*` preset；群聊不挂记忆与其他插件；删房才能重建；QQ 群消息侧的通用群聊未开放。
3. **语音不支持**。
4. **合并窗口不做自适应**。8 秒对短句的人是慢的；带引用/图片的消息也没有单独缩短（`aggregate` 只看文本，判断不了带没带图）。上限 30 秒是另加的兜底，不是自适应。
5. **撤回只在合并窗口内成立**。窗口关了就拦不住，接口会如实回报 `dropped: 0`。只能撤用户消息，她自己发出去的话删不掉。
6. **`dist/` 是运行副本，不是源码**。exe 跑 `dist/yuebai-chat`，改的是根 `src/`。这条已经不用靠人记：`guard` 每次拉起子进程前逐字节比对一遍（不看 mtime —— 复制、解压、git checkout 都会骗人），不一致就当场复制，并先把被冲掉的旧文件存进 `state/sync-backup/`；`main` 启动时也补一次（那一次要再重启才生效）。
7. **窗口没鉴权**。只监听 `127.0.0.1`，别 bind 到 `0.0.0.0` 暴露出去。

---

## 目录

```
src/
  core/          不认识平台的中间层（bus / router / aggregate / split / dedupe / access / schedule / log / usage / selfsync）
  adapters/      边界①：onebot11 / webchat / echo
  agents/        边界②：dsh / openai / echo
  policies/      可选：醒来提示、之后排什么表
  mcp/           模型能调的工具：send / sticker_list / sticker_look / rest（其他插件工具按插件挂载）
  rooms/         茶水间群聊调度：T/K 醒觉、发言链深度、撞车避开、歇业与「昨天这屋」
  tea-room.js    茶水间单房间生命周期服务（创建/删除/preset 生成清理/历史与映射清理），跑在桥内
  console/       4102：聊天页 + 设置页 + 运维 API（含 api/tea-room.js 与 public/tea-room.js）
  plugins/       插件宿主 host.js（扫描顶层 plugins/，按开关加载）
  load.js        唯一知道三件东西放哪的地方
  preset-builder.js  preset 构建核心（角色卡+契约+MCP → preset，桥内直接 import，自动同步 dist）
  main.js        按 config 装配
  guard.js       守护：崩了重启，连崩 5 次就停
roles/           你的角色卡与说话契约（根目录 .gitignore 的 /roles/ 只挡私人卡，examples/roles/ 正常入库）
examples/roles/  公开契约模板（contract.txt / group.txt）与 templates/*.md 示例角色卡
plugins/         桥侧插件：memory-v2（分层记忆）/ heartbeat（自定闹钟）/ fish-notebook（手账）/ toys（桌角小玩具）/ weather-solar（天气与节气）
desktop/         桌面壳源码与资源（shell.cs / app.ico / app-icon.svg / app-icon-unread.ico / app-icon-unread.svg / WebView2 运行文件），pack.ps1 会同步到便携版根目录并编译 yuebai-chat.exe
dsh-plugin/      dsh 侧插件包（preset 守卫 + 工具白名单），复制到 ~/.dsh/plugins/yuebai-presets/
tools/           build-preset.mjs（preset-builder 的命令行薄壳）/ sync-dist.mjs / setup-dsh.mjs / test-tea-room.mjs
state/           运行时数据（不入库）：turns.jsonl 账本 / pending.json 没送出去的批次 / pending-dropped.json 崩溃后放弃的 / sync-backup 自动同步冲掉的旧文件 / router.json 会话映射
docs/            说明
```

---

## 插件（桥侧）

`plugins/` 下每个目录是一个插件。桥启动时扫一遍，之后每 5 秒再看一眼：新丢进去的会加载，删掉的会从内存移除。每个插件一个 `manifest.json`（也认 `plugin.json`）：

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "0.1.0",
  "description": "一句话说明它做什么",
  "entry": "./index.mjs"
}
```

`entry` 导出 `setup({ root, stateDir, log, manifest, pluginDir })`，返回几个可选钩子（`beforePrompt` / `afterTurn` / `shouldRotate` / `onAction` / `dispose` 等）。

manifest 里还有几个可选的准入字段，用来声明插件愿意跑在哪些会话里（桥按通用字段判断，不写死插件名）：

- `"allowInGroup": true`：允许在群聊（含茶水间）会话里运行。不写默认群聊一律不加载；好友会话仍受下面的好友规则约束。
- `"friendSelectable": true` / `"friendDefault": true`：允许在「好友私聊」会话里挂载 / 挂载时默认开启（不加 `friendSelectable` 默认不进好友会话，避免单人插件数据串线）。主私聊不受这两个字段限制。

设置页有「插件」面板：开关写 `state/plugins.json`（桥每 5 秒看一眼，下一轮就生效），卸载是真删目录 —— 连插件自己的数据一起删，没有回收站，要留档自己先备份。

### 插件设置页（声明式，不改核心面板）

控制台的插件设置面板不认识任何具体插件，界面由插件自己的 `manifest.json` 声明：

- `"settings"`：`{ "defaults": {…}, "groups": [{ "title", "hint", "keys": [...] }], "fields": { "键": { "label", "type", "step", "options", "placeholder" } } }`，核心面板按它通用渲染表单、写回 `config.json → plugins.<id>`；`type` 支持 `bool` / `number` / `time` / `text` / `select`（不写则按默认值推断）。
- `"panel": "public/panel.js"`：可选。插件目录 `public/` 下的浏览器 ES 模块，控制台通过 `/plugin/<id>/public/panel.js` 动态加载，导出 `render({ body, api, plugin, params, refresh, state })` 即可挂自己的数据面板（比如记忆库编辑、闹钟列表、手账记录）。

### 记忆插件

当前只有 `plugins/memory-v2/`（SQLite + FTS5 分层记忆 + 后台整理）。它在会话醒来时按 scope 注入常驻记忆、召回相关旧事并带回未收口的悬念；数据在 `plugins/memory-v2/data/memory.db`，设置页「插件 → memory-v2」里可以直接看和改。

旧版 `plugins/memory/` 已移除；`plugins/memory-v2/lib/migrate-v1.mjs` 与 `compare-test.mjs` 仍保留着，但只有在自备旧版 `plugins/memory/data` 数据时才能跑。

---

## dsh 插件包

preset 里引用工具守卫做白名单，仓库 `dsh-plugin/` 内提供三份：

- `yuebai-restrict.mjs`：只放行 `send` / `sticker_list` / `sticker_look` / `rest` 4 个基础聊天工具（茶水间群聊与普通预设默认使用）
- `yuebai-restrict-douyin.mjs`：在 `mcp__yuebai-chat__*`（按已启用私聊插件暴露）之外，额外放行 9 个抖音只读工具（`douyin_open` / `douyin_search` / `douyin_open_video` / `douyin_next` / `douyin_previous` / `douyin_status` / `douyin_observe` / `douyin_play` / `douyin_pause`）；私聊主预设 `yuebai-chat` 默认用它
- `yuebai-restrict-friend.mjs`：通用好友空壳模板（`friend-shell`）守卫，只放行 `mcp__yuebai-chat__*`（具体工具再由 `mcp/server.js` 按插件 `allowFriends` 把关），严格拒绝 shell/文件等外部工具

两层机制：`ctx.tools.restrict({ deny })` 把这一层看得见的非白名单工具从 schema 摘掉（省 token、防乱调），`ctx.tools.guard` 在执行期兜底拒绝名单外的调用。日志写同目录 `_restrict.log`。

兼容性：DSH 0.2.x 用 `ctx.tools.schemas()` 列工具名，0.3.0 起该接口已下线，改走 `ctx.tools.getAll()`（返回 `ToolDefinition[]`，名字在 `.name`）；守卫优先用 `getAll()`，旧版回退 `schemas()`。扫描节奏：前 40 次每 1.5 秒，之后每 15 秒扫 10 次就停（不常驻定时器），后面新注册的工具会被补 deny。

插件包在仓库 `dsh-plugin/` 里：`package.json`（`dsh.bundle.patch` 列出 preset 文件）与上述三份守卫脚本（白名单 + 执行期 guard，自包含）。

装法就是快速开始第 3 步：复制到 `~/.dsh/plugins/yuebai-presets/`，`presets/` 子目录由 `build-preset.mjs` 生成。`build-preset.mjs` 默认给 `yuebai-chat` 挂 `yuebai-restrict-douyin.mjs`，其他 preset 挂 `yuebai-restrict.mjs`，需要时用 `--restrict=<文件名>` 覆盖。

> 注意：工具白名单是按**注册名**匹配的（`mcp__<serverName>__send`，本仓库默认 `serverName: yuebai-chat`）。`serverName` 现在写在 preset 里（由 `build-preset.mjs` 生成），不在 profile 里。改 `serverName` 必须同时改 `build-preset.mjs` 里生成的那条和守卫的白名单，否则 `send` 会被摘掉 —— 她一个字都说不出来。

---

## 许可

MIT + NO CLAUDE License（MITNC-1.0 / `LicenseRef-MITNC-1.0`）。除明确排除的 Anthropic, PBC 及其关联方、爬虫、训练/评估管线与 Claude 等产品外，其他任何人都可以随便用、随便改、商用；唯一要求是保留版权声明、许可原文及第 2 条排除条款 —— 全文见 `LICENSE`。

第三方组件：
- 界面字体 Iansui：Copyright 2022 The Iansui Project Authors，SIL Open Font License 1.1，许可证见 `src/console/public/assets/fonts/OFL.txt`。
- `plugins/memory-v2/data/zh-dict.txt`：来源 jieba 词典（MIT License），见文件头说明。
- `desktop/` 内的 Microsoft WebView2 运行组件受微软许可协议约束。
