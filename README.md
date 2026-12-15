# 今天吃什么 · QQ 机器人

配套 [what-can-i-eat](https://github.com/jeefies/what-can-i-eat) 的 QQ 官方 API v2 机器人。用户私聊授权一次，之后可在 QQ 群和私聊建房、分享房间、加入并就绪、调整参与大区和分阶段抽取。

机器人主动连接 QQ 的 [WebSocket 网关](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html) 接收事件，通过 QQ HTTP API 回复消息。机器人只需要出站 HTTPS 和 WSS 连接，无需公网域名、入站端口或反向代理。

## 本地体验

需要 Node.js 24.12+，本地使用 24.22。源码由 Node 直接运行，SQLite 使用 Node 内置模块。在项目根目录执行

```sh
npm ci
npm run check
npm test
npm run demo
```

演示使用内存数据库和模拟网站，无需 QQ 凭证。测试在本机启动模拟 WebSocket 网关，覆盖鉴权、心跳、断线补发、消息去重、授权轮询、网站交互和 SQLite 重启恢复。测试中的 QQ 错误码 40034024 和 4014 分别模拟关联身份错误和订阅权限不足。

## 使用

群里开启「接收所有消息」后，直接发 **吃什么** 即可。未开启时请发 **@机器人 吃什么**。第一人发送后，机器人建房并回复一句「吃什么」。其他人跟着发同一句就会加入并就绪。第二人加入后立即展示房间卡片，若无人跟发，5 秒后展示。发起人重复发送不会提前触发。已在房间的人重复发送只查看状态。房主仍需发 `/ready AB23` 就绪。请先私聊 `/login` 授权。

群内建房会绑定该房间。群内没有绑定时，用 /join 加入也会建立绑定。已开奖、已关闭或找不到房间时，再发「吃什么」会开新房。群内 `/room` 可以直接开新房并切换，`/room AB23` 仅分享，不切换。私聊不会触发「吃什么」。

群内使用英文斜杠命令时请 **@机器人**。私聊直接发送。以下用 `AB23` 代表四位房间号。命令和房间号均不区分大小写。

| 指令 | 用途 |
| --- | --- |
| `/help` | 查看常用命令 |
| `/broadcast` | 查看本群摇人广播状态。群主或管理员可用 `/broadcast off` 关闭，`/broadcast on` 开启，无需绑定网站账号。 |
| `/login`、`/status`、`/logout` | 仅私聊。发起登录、查看授权进度或本地绑定、取消等待或解除绑定。 |
| `/link` | 在目标群发送 `@机器人 /link` 主动领取关联码，无需先建房。已自动关联时可跳过。 |
| `/link 关联码` | 领码后 5 分钟内由本人私聊发送，关联目标群。私聊单发 `/link` 可查看步骤。 |
| `/room` | 使用个人条件缺省值创建房间，房主初始未就绪。 |
| `/room AB23` | 只读刷新或宣传。与建房共用相同卡片，不会加入。 |
| `/join AB23` | 加入并就绪，已有成员不重置本轮条件。 |
| `/ready AB23`、`/unready AB23` | 非房主取消就绪会退出。房主保留席位。 |
| `/area AB23` | 显示网站返回的大区和当前选择。点击增减，或发 `/area AB23 +3`、`/area AB23 -1`、`/area AB23 1,3`。最后一种只保留 1、3。 |
| `/prefs` | 查看网站入口。个人条件只在网站设置，关联 [Issue #8](https://github.com/jeefies/what-can-i-eat/issues/8)。 |
| `/draw AB23` | 依次抽大区、抽饭店。已开奖时查看结果。也可明确发 `/drawarea AB23` 或 `/drawplace AB23`。 |
| `/redrawarea AB23`、`/redraw AB23` | 重新抽区或由网站按已抽记录换店。 |

例如房主先发 `/room`，再用 `/area AB23` 选择范围，最后发 `/ready AB23`。另一人发 `/join AB23` 后，如果已满两人且全员就绪，网站自动抽大区。房主发 `/draw AB23` 即可抽饭店。单人可直接分两次抽取。网站管理员也可操作房间大区与抽取。

默认菜单把增减指令放在对应的大区名称旁。群里点「移除」或「选中」填入命令，私聊点完整命令直接发送。命令末尾的 `v1` 表示生成菜单时房间的版本号为 1。房间更新后，点击旧指令会提示刷新。手动输入命令时可以省略版本号，机器人会读取最新状态。

房间卡片附网站房间页地址。分享前请留意，群里所有人都能看到房间号、成员昵称、口味地区、就绪、偏好摘要、拉黑数量、参与大区、候选统计及抽取结果。成员较多时折叠末尾成员，完整信息见网页。卡片是发送时的快照，可用 `/room AB23` 手动刷新。

## 群聊同步与摇人广播

先部署支持机器人事件流的网站，再升级机器人。沿用已有网站配置，机器人通过出站 SSE 连接 `GET /api/bot/v1/events`。网站代理需关闭该路径的缓冲和缓存。无需新增环境变量或开放机器人入站端口。

- 网站就绪、加入、退出、改区和条件变化会同步到绑定群。同一房间由两个计时器控制推送：1.5 秒内没有新事件，或者距离上次推送已满 5 秒，任一条件先满足就推送一次卡片，因此持续变更时最多每 5 秒一张。抽区或抽店立即推送。没有变更时两个计时器都不会自己触发推送。两个计时器都按房间计，同一房间的多个群共享。操作所在群已收到的版本不会再次推送。
- 同一房间可关联多个群。房间关闭或本群最后一位可识别的参与者退出房间时自动解绑，其他群不受影响。成员判断依赖机器人已确认的 QQ 与网站账号关联，无法识别从未关联过的群成员。旧令牌自动补全身份，旧群绑定在识别到对应群时迁移。
- 同一房间成功摇人 10 次时广播一次。机器人只向已登记、开启广播且未绑定任何房间的群发送完整房间卡片，成功后再单发「吃什么」。一分钟内跟发「吃什么」可加入最新邀请并绑定房间。超过一分钟仍可使用卡片上的加入指令。默认开启，关闭广播不影响绑定房间的状态同步。
- 群通过群消息或入群事件登记。没有主动消息权限时跳过该群。机器人按每分钟总计 30 条、单群每分钟 20 条、单群滚动 24 小时 1000 条保守限流。广播任务最多等待 5 分钟，已跳过的群不补发。主动广播无法确认是否送达时不重复投递，以免刷屏。
- 事件游标和待发消息保存在本地 SQLite。断线后续传，首次启动或游标失效时重新核对已绑定房间，不补发历史广播。

## 私聊授权

1. 私聊发送 `/login`。机器人通过 `POST /api/bot/v1/authorizations` 申请一次性链接，链接有效期为 5 分钟。请只打开自己发起的授权链接。
2. 在网站确认后，机器人每 3 秒通过 `GET /api/bot/v1/authorizations/{state}` 检查待处理请求。网站首次返回 `approved` 时交付 30 天令牌，机器人加密保存并私聊通知。临近链接过期才批准时，网站会保留至少 60 秒供领取。
3. `/status` 可查看当前进度。拒绝、过期、请求不存在或令牌已被领取时停止轮询。若领取时网络中断，网站可能只返回 `consumed`，无法补发令牌。请在网站「我的」检查授权，撤销未使用的令牌后重新发送 `/login`。
4. 重新发送 `/login` 会替换未完成的请求，`/logout` 可取消等待或撤销现有令牌。若在网站直接撤销令牌，机器人会在下次网站操作时清除失效绑定。重启后会从 SQLite 恢复仍在领取期限内的请求。

## QQ 点击能力与身份

- [官方文本交互](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/text-chain.html) 明确区分 Markdown 指令标签。默认使用 `qqbot-cmd-enter` 让私聊用户点击直接发送，群聊使用 `qqbot-cmd-input` 填入命令，用户确认并发送。普通网页链接打开房间页。房间卡片降级为纯文本时保留文字指令，群聊无法用链接直接代发消息。
- [自定义消息按钮](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/msg-btn.html) 文档标注需内邀，默认关闭。已获权限可开启 `QQ_KEYBOARD=true`，使用 `action.type=2`。按[发送群聊消息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html)的限制，`enter=true` 仅用于单聊。遇到明确的键盘或 Markdown 格式、权限错误时依次降级为内联指令及纯文本。
- [单聊事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html) 与[群聊事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html) 的用户字段不同。双方都有相同的非空 `union_openid` 时自动识别。缺失时，机器人会提示原发送者在 5 分钟内私聊 `/link 关联码`。机器人拿原群消息 ID 向该私聊用户发一条验证回复，只有 QQ 返回发送成功才记录关联。根据[单聊消息接口](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html)，该回复需要好友关系，且目标用户必须是原群消息发送者。关联码本身不能取得授权。每个群、每次新授权分别验证，完成后重发原命令。
- 群内房间操作要求账号已绑定。对[全量群消息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html)通过 `mentions[].is_you` 识别发给本机器人的 @ 指令。无 @ 时仅匹配去除首尾空白后恰好为「吃什么」的文本，其他普通群消息仅用于登记群及确认已有账号关联，消息正文不入队、不保存。不会向群里发送授权链接或令牌。

## 部署

使用 Node.js 24.12+，在项目根目录操作。请只运行一个机器人实例。

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，取得 AppID 和 AppSecret，配置群 @、单聊事件及网站链接所需的域名权限。按平台实际要求配置斜杠指令入口。代码也能处理直接输入的 `/` 命令。
2. 首次部署时把 `.env.example` 复制为 `.env`。Windows PowerShell 用 `Copy-Item .env.example .env`，Linux 用 `cp .env.example .env`。已有配置请直接沿用。
3. 填入 `QQ_APP_ID`、`QQ_APP_SECRET`、`SITE_ORIGIN`、`SITE_SHARED_SECRET` 和 `BOT_STORAGE_KEY`。如果还没有密钥，可运行下面的命令生成两行独立的随机值。第一行填入网站和机器人共用的 `SITE_SHARED_SECRET`，第二行仅用于机器人的 `BOT_STORAGE_KEY`。已有数据库时请保留原密钥。

   ```sh
   node -e "for (let i=0;i<2;i++) console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

4. 确认网站已支持授权轮询，并在网站服务端配置与机器人相同的 `SITE_SHARED_SECRET`。若网站在反向代理后，建议把网站的 `SITE_PUBLIC_ORIGIN` 设为与机器人 `SITE_ORIGIN` 相同的 HTTPS 源地址，确保授权链接通过同源校验。网站及代理不要缓存授权响应或记录含票据、授权状态标识的 URL。保持两端时钟同步。
5. 安装生产依赖并启动机器人。

   ```sh
   npm ci --omit=dev
   npm start
   ```

6. 机器人使用 [GET /gateway](https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html) 获取 WSS 地址，在登录时订阅 [GROUP_AND_C2C_EVENT](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html)，处理 `C2C_MESSAGE_CREATE` 和 `GROUP_AT_MESSAGE_CREATE`。要支持无 @ 的「吃什么」，请在 QQ 侧开启「接收所有消息」，确认目标群能推送 `GROUP_MESSAGE_CREATE`。日志出现 `QQ WebSocket 已就绪 READY` 即已登录。
7. 在 QQ 沙箱用两个好友账号联调。先验证 `/help`、私聊授权与群关联，再检查房间同步及两阶段抽取。测试群指令是否正确带上 @机器人，以及授权和房间域名能否打开。

| 配置 | 含义 |
| --- | --- |
| QQ_APP_ID、QQ_APP_SECRET | QQ 平台凭证。自动获取并缓存 [QQ Access Token](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html)。 |
| SITE_ORIGIN | 用户访问的公网 HTTPS 源地址，用于授权、房间和个人设置链接，不带尾斜杠。 |
| SITE_API_ORIGIN | 可选。机器人请求网站 API 的 HTTP 或 HTTPS 源地址，不带路径或尾斜杠。未配置时沿用 `SITE_ORIGIN`。 |
| SITE_SHARED_SECRET | 仅网站服务端与机器人共享的 64 位十六进制密钥。 |
| BOT_STORAGE_KEY | 机器人本地独立的 64 位十六进制密钥。与数据库分别备份。 |
| DB_FILE | 默认 `./data/bot.sqlite`。需持久化且限制目录权限，包含 QQ 身份索引及加密数据。 |
| QQ_KEYBOARD | 默认 false，使用 Markdown 内联指令。 |
| LLM_BASE_URL、LLM_MODEL | 可选，需同时配置。启用群内 `@机器人` 非指令发言的 OpenAI 兼容模型回复（支持同机 `http://127.0.0.1:4000/v1` 或 `https://.../v1`）。 |
| LLM_API_KEY | 可选。模型接口 Bearer 密钥。 |
| LLM_EMBEDDING_MODEL | 可选。启用记忆时用于语义召回的 OpenAI 兼容嵌入模型（如 `bge-small-zh-v1.5`）；未配置或调用失败时自动降级为 2-gram 匹配。 |
| LLM_SYSTEM_PROMPT | 可选。自定义系统提示词。 |
| LLM_MAX_TOKENS、LLM_MAX_CHARS | 可选。上游 `max_tokens`（默认 512）与本地回复字符截断上限（默认 300）。 |
| LLM_TIMEOUT_MS | 可选。模型请求超时毫秒数（默认 25000，范围 1000–60000）。 |
| LLM_USER_LIMIT、LLM_GROUP_LIMIT、LLM_WINDOW_SEC、LLM_MAX_CONCURRENCY | 可选。单用户（默认 5）与单群（默认 20）在滑动窗口（默认 60 秒）内的请求限流，以及最大并发数（默认 3）。 |
| LLM_MEMORY、LLM_MEMORY_BATCH | 可选。`LLM_MEMORY=true` 开启按群隔离的时序+遗忘曲线演化记忆（默认 `false`），每累积 `LLM_MEMORY_BATCH`（默认 4）轮对话后台异步演化。 |

### 同机部署

如果网站在本机 3000 端口提供服务，可在机器人 `.env` 中配置

```env
SITE_ORIGIN=https://eat.jeefy.top
SITE_API_ORIGIN=http://127.0.0.1:3000
```

重启机器人后，授权申请、轮询和房间操作会直连本机，避开 Cloudflare。发给用户的链接仍使用公网域名。只修改 `SITE_API_ORIGIN` 不影响已保存的绑定。API 请求携带密钥和令牌，跨主机连接请使用 HTTPS。

### 可选群聊模型回复

同时配置 `LLM_BASE_URL` 与 `LLM_MODEL` 后，群内 `@机器人` 发送的非斜杠、非「吃什么」文本将调用 OpenAI 兼容的 `/chat/completions` 接口生成简短回复；未 `@` 的普通群消息与私聊普通文本依然忽略，且无需绑定网站账号、不透传任何网站令牌。内置单用户/单群滑动窗口限流、并发上限、输入输出长度截断与超时降级；未配置时行为与默认完全一致。

如需群内多轮接话与长期口味/群梗记忆，可额外设置 `LLM_MEMORY=true`（按群加密存于现有 SQLite，支持艾宾浩斯遗忘曲线衰减、间隔强化、时序失效与后台异步演化；可选配置 `LLM_EMBEDDING_MODEL` 开启语义向量召回，故障时自动降级回 2-gram）。

## 运行边界

- 当前使用单进程和单分片。机器人按网关指定的周期发送心跳。断线或心跳未获确认时，自动退避重连并尝试恢复会话。会话失效时重新登录。若平台明确拒绝重试（例如 4014 无订阅权限），排查后重启服务。
- 消息入 SQLite 后更新会话序号。会话信息保存在内存，进程重启会重新登录，不能保证补发停机期间的消息。已入队消息去重 24 小时，未完成任务保留 5 分钟，启动时恢复。发送失败最多尝试 3 次，复用回复和 `msg_seq`。网站端也要实现幂等及版本检查。若发生超时请先查房，避免再次建房。
- 令牌及队列内容用 AES-256-GCM 加密。不要提交 `.env`、数据库、WAL 和备份。数据库与存储密钥、AppID、网站源地址绑定，切换时需迁移或使用新库重新授权。
