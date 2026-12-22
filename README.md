# 线上剧本杀通用引擎

把剧本杀实体包（角色本扫描图、线索卡、组织者手册、真相）变成可异地多人联机的网页应用：原图展示、分幕阅读、AP 调查线索、私聊/公聊、投票复盘，并支持 AI 主持、AI 补位、本地大模型、Edge-TTS 语音合成与 WebRTC 语音房。

> **版权说明**：本仓库只包含通用引擎代码，**不包含任何剧本素材**（角色本、线索卡、剧情文字、线索文本、真相手册等）。请只导入你拥有合法使用权或获得授权的剧本包；`packs/`、`data/`、`logs/` 已在 `.gitignore` 中排除。

## 功能

### 房间与游戏流程
- 房间码 + 邀请链接，手机/电脑浏览器直接加入，断线重连保留身份（localStorage）。
- 权威服务器 + SSE 实时同步；状态、聊天、线索、投票、事件日志持久化到 SQLite。
- 分幕剧本阅读：原图展示、点击放大；每幕按剧本配置解锁页面。
- **已读完剧本 → 进入下一阶段**：玩家先点击「已读完剧本」开放线索调查，再点击「进入下一阶段」；全部玩家同意后自动进入下一幕，房主可直接推进。
- **顺序调查**：每幕按 `speakingOrder` 决定发言/线索调查顺序（未配置时随机）；每人每次调查消耗 1 AP 抽一条线索，轮到下一位；房主或当前调查人可跳过。
- 线索可公开、私下转交；公共线索墙；主持台可手动发放任意线索（含深入线索）。
- 讨论区发言顺序高亮与切换；第二幕一对一私聊（需对方同意），第三幕禁止私聊。
- 个人任务（来自角色本）、私密笔记区（剧本页右侧边看边记，自动保存）。
- 特殊事件流程（如密码事件）：由 `manifest.json` 的 `special` 配置驱动。
- 最终暗投 + 公开投票 + 有效暗投票合并计票，解锁结局页与真相手册。
- 主持台：玩家状态、线索堆、发线索、DM 资料（组织者手册/真相/角色本）、导出整局 JSON 记录。

### 地点推理模式（PVE · v7）
- 适用于 4 名玩家 + 1 名法官的 PVE 推理还原本：法官不给出搜索地址，玩家根据已知线索在「调查」页提交下一个调查地点（可输入地点、人物或场所名）。
- 推理正确：团队调查得分 +1，解锁该地点四名角色各自的场景剧本与公共线索；条件不足会提示先调查前置地点；没有直接匹配的提议进入法官确认区。
- 法官（房主）：可在「调查」页直接解锁任意地点、把待确认提议判为正确或错误（判错 -1）、手动调整团队得分，并查看全部地点与线索总览。
- 线索分为物品 / 环境两类；环境线索离开场景后收回但仍可回看，物品线索由团队共同持有。
- 小剧场（集结 / 入夜 / 犹豫 / 终章）以逐页必读台词的形式出现在「小剧场」页，按角色区分。
- 结局按团队调查得分判定（`endings[].condition` 支持 `minScore` / `maxScore`）；AI 补位在地点推理模式下只参与讨论和准备，不替真人提出调查地点。

### 主持与推理辅助（v6）
- **房主补位**：大厅可由房主接管 AI/空缺席位；游戏中也可在主持台把某位真人玩家转为 AI 自动补位，或由房主接管 AI 角色（继承其线索、AP、已读文件与标记）。
- **阶段计时**：每幕按 `phases[].durationSeconds` 自动初始化倒计时，所有玩家顶部实时可见；房主可自定义分钟数、暂停/继续、+1/+5/+10 分钟延时与清除，时间到会提示全体。
- **搜索、筛选与重点标记**：线索墙支持按编号/标题/区域搜索、按 A/B/C 类筛选、只看重点；必读资料支持搜索、已读/未读筛选与只看重点。可给线索和资料打 ★ 重点标记（仅自己可见）。
- **推理白板**：所有玩家共享并实时同步的时间线、人物关系图（SVG）与线索便签；可关联线索/资料图片，创建者或房主可删除。
- **AI 主持分级提示**：玩家可向 AI 主持请求三级提示（思考方向 / 关键线索与矛盾点 / 当前阶段可直接确认的答案）。优先使用已配置的大模型，失败或未配置时回退到 manifest 的阶段 `hints` 文本；提示仅请求者本人可见。
- **多结局、任务判定与复盘报告**：游戏结束时按 manifest 的 `endings` 条件判定结局；自动生成每位玩家的评分明细（投票正确、暗投有效、个人任务、公开线索、必读文件等，由 `scoring` 配置）与个人任务完成情况（本人或房主可在复盘页勾选判定）。

### AI 主持与 AI 玩家
- **AI 主持（规则引擎）**：自动推进阶段、处理调查/AP、特殊事件、计票与复盘；支持关闭后由房主手动主持。
- **AI 补位**：大厅可为空缺角色添加 AI 玩家，自动读本、按顺序调查、选择是否公开线索、回答特殊事件与投票。
- **大模型 AI 玩家**：支持任意 OpenAI 兼容接口（推荐本地 Ollama，也支持其他兼容服务）。AI 会按角色秘密/目标、私有线索与公共讨论进行发言、回应、调查、选择是否公开线索与投票；未配置或失败时自动回退规则模式。
- AI 设置入口：房主 → 主持台 → AI 设置；支持「检测本地 Ollama（推荐）」自动探测 `127.0.0.1:11434`、列出本地模型并一键填充。API Key 只保存在服务器端。

### 语音房与 TTS
- **WebRTC 语音房**：游戏内「语音」页，支持加入/离开、静音、成员列表与连接状态；服务器仅通过 SSE 转发信令，不中转音频。
- 麦克风需要安全上下文（HTTPS 或 localhost）。可自行配置 HTTPS 反向代理 / Tunnel，或使用项目内置的可选 HTTPS 监听（`data/certs/server.crt` + `server.key`）。
- **Edge-TTS**：服务端 `POST /api/rooms/:code/tts` 调用 `edge-tts` 合成 MP3 并缓存；讨论页 AI/主持消息可单独朗读，语音页可开启自动朗读。角色音色由 `manifest.json` 的 `roles[].ttsVoice` 配置。
- 本地部署说明：项目虚拟环境需安装 `edge-tts`：
  ```bash
  uv venv --python 3.12 .venv
  uv pip install --python .venv/bin/python edge-tts
  ```

### 导入剧本包
首页「＋ 导入新剧本包」进入 `/import.html`：
1. 基本信息、角色列表、分幕页码（如 `1-7` / `8-11` / `12` / `14`）。
2. 角色剧本：图片或 PDF，自动压缩为 JPEG 上传。
3. 区域与线索：配置 `区域ID|区域名|编号范围|房主角色ID`；上传线索图片（识别 `1A.jpg / 2B.jpg`），或上传含 3×3 九个线索的 PDF，在浏览器内用 pdf.js 自动拆分并裁边。
4. 组织者手册 / 真相 / 公共资料：图片或 PDF。
5. 一键生成 `packs/<id>/manifest.json` 与优化图片资源。

## 运行

要求：Node.js 24+（使用内置 `node:sqlite`）、Python 3.12 + `edge-tts`（仅语音合成需要）。

```bash
npm install   # 本项目零 npm 依赖，可跳过
./start.sh    # 启动服务（默认端口 8790，HTTPS 可选 8791）
# 浏览器打开 http://127.0.0.1:8790/
```

可选环境变量：`PORT`、`HTTPS_PORT`、`PUBLIC_URL`（用于生成邀请链接）、`EDGE_TTS_PYTHON`、`JUBENSHA_LLM_BASE_URL/API_KEY/MODEL`、`OLLAMA_URL`。

`data/` 存放 SQLite 数据库、LLM 配置、TTS 缓存、自签证书（全部不入库）。`packs/` 存放导入的剧本包（不入库）。

## 公网联机方式

- 内网穿透 / 隧道（Tailscale Funnel、Cloudflare Tunnel、ngrok、frp 等）：把本机 8790 映射为公网 HTTPS，适合不固定 IP 的家庭网络。
- Tailscale/ZeroTier 等虚拟局域网：朋友加入同一 tailnet 后访问内网地址；WebRTC 语音穿透更稳。
- 公网 VPS + Docker：最稳定，适合长期在线。
- 语音为 WebRTC P2P + STUN；跨公网对称 NAT 环境建议增加 TURN（如 coturn）中继。

## 剧本包 manifest 概要

```text
packs/<packId>/
  manifest.json
  assets/...
```

- `roles[]`: `id/name/realName/cover/segmentPages({"1":[],"2":[],"3":[]})/endingImage/tasks({act1,act2,act3})/ttsVoice`
- `phases[]`: `id/name/shortName/segment/apGrant/allowedRounds/openAreas/privateChat/allowSafe/isVote/isReveal/instructions/speakingOrder?/durationSeconds/hints({"1","2","3"})`
- `areas[]`: `id/name/ownerRole/numbers`
- `clues[]`: `id/number/round/area/title/image`
- `speakingOrder`: 角色 id 顺序；省略则每幕随机
- `docs`: `public/organizer/truth/background`
- `special`: 特殊事件配置（如密码事件、步骤与有效性规则）
- `scoring`: 评分规则，如 `{correctVote, validSpecialVote, taskEach, shareClue, docRead, max}`
- `endings[]`: 多结局配置，`{id,title,text,image?,condition}`；`condition` 支持 `accusedEquals/accusedNotEquals/accusedIn/voteTie/noVote`
- `ai`: `opening/dmVoice/murdererRoleId/roleProfiles`
- 地点推理模式扩展：`mode: "pve"`、`locationMode: true`、`locations[]`（`id/name/phaseId/scene/aliases/clueIds/requires/scripts{roleId:[urls]}`）、`phases[].locationIds/requireSolvedCount/requireLocationIds`、`clues[].type`（物品/环境）。
- 最终猎杀模式扩展：`huntMode: true`、`hunt: {dealPhaseId, cardCount, roles}`；进入 `dealPhaseId` 指定幕时给每位角色随机发放 `cardCount` 张线索卡（其余公开），`phases[]` 中标记 `isHunt: true` 的阶段由玩家同时秘密提交猎杀目标，全员提交后结算死亡与个人结局。`hunt.roles[roleId]` 支持 `targetRoleId`、`successIf`（`selfAlive` / `targetDead` / `othersDead` / `allDead`）、`successEnding`、`failEnding`。搭配 `isReveal` 阶段展示真相与结局。

## 说明与限制

- 原图权限为朋友局级别，不含强反作弊；公网部署建议增加房间口令/访问控制。
- AI 主持与 AI 补位为规则引擎；接入大模型后 AI 玩家发言更自然，但取决于本地模型能力与硬件性能。
- 第三方依赖：浏览器端 PDF 拆分使用 `pdf.js`（Apache-2.0）；TTS 使用 `edge-tts`；本地模型可用 Ollama。
