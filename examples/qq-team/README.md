# 一个机器人、多个成员：每人只看自己的项目

这个例子让一个**专用 QQ 号**同时服务多个人：每个人用自己的 QQ 号私聊这个机器人，各自的任务和卡片只回到自己的私聊。成员之间看不到彼此的项目、卡片和结果。

它适合这种场景：一个团队共用一台 Agent 中台、一个机器人号，但每个人有自己的项目目录和上下文，不想把所有人的活混进同一个会话。

## 为什么能隔离

`qq-source` 把私聊消息变成 `qq.task` 事件时，`subject` 是 `qq-private-<发送者QQ号>`，`reply` 也是同一个私聊；见 [`plugins/qq-source/bridge.ts`](../../plugins/qq-source/bridge.ts)。NapCat 通道按卡片的 `reply` 发回原私聊。所以：

- Alice 的任务只会进 `qq-private-<Alice QQ>` 这一条 lane；
- 卡片只发回 Alice 的私聊，Bob 和 Carol 看不到；
- 每条规则用 `when.subjects` 精确匹配自己的私聊对象，别人的事件不会进来；
- `parallel` 让每个人、每个 `/项目名` 各自成事项，互不合并。

这里没有“按人查看项目”的 ACL：隔离来自**一人一个 QQ、只走私聊、按 QQ 号拆规则**。群聊天然对群成员可见，不适合放私密项目。

## 先准备

1. 一个专门给 Agent Autoloop 用的机器人 QQ 号，并让它登录 NapCat。
2. 每位成员的 QQ 号，以及各自项目在机器上的绝对目录。
3. NapCat 已启用 OneBot HTTP 和正向 WebSocket。
4. 每个项目自己的目录和权限。不要让不同成员共用同一个 `cwd`；那等于把文件也混在一起。

## 生成密钥

```bash
agent-autoloop key new source qq
agent-autoloop key new channel qq-source
agent-autoloop key new channel napcat
agent-autoloop key new worker this-machine
agent-autoloop key new owner me
```

把 `rules.json` / `config.json` 里的 `REPLACE_WITH_*` 换成上一步的密钥。

## 替换占位符

把下面这些换成真实值：

- `ALICE_QQ`、`BOB_QQ`、`CAROL_QQ`：成员各自的 QQ 号；
- `BOT_QQ_NUMBER`：机器人 QQ 号；
- `~/work/shop-alice` 等：各成员项目的实际绝对目录；
- `REPLACE_WITH_*`：密钥。

`allowed`、`answerers` 和 `sources.qq.policy.allowlist` 三处都要列出成员 QQ 号。少一处，对应的人会派不了单或答不了卡片。

## 合并配置

- 把 `rules.json` 的 `sources`、`agents`、`channels` 和 `rules` 合并到 `~/.agent-autoloop/rules.json`。
- 把 `config.json` 的 `channels`、`worker`、`owner` 合并到 `~/.agent-autoloop/config.json`。
- 不要配置 `groups`：这个方案只走私聊。群消息不会生成任务。

## 规则要点

每位成员一条规则，关键是 `subjects` 精确到自己的私聊对象：

```json
"when": {
  "source": "qq",
  "types": ["qq.task", "card.answered"],
  "subjects": ["qq-private-ALICE_QQ"]
}
```

`qq.task` 是新任务，`card.answered` 是本人回答卡片后继续。两个都要写。

如果同一个人还要在私聊里分多个项目，可以保留 `parallel`，让他用 `/项目名` 开头：

```text
/shop 结算页报错，看一下
/site 首页图片加载慢
/shop 刚才那个问题修好了吗？
```

对应的 `subject` 是 `qq-private-<QQ号>/shop`、`qq-private-<QQ号>/site`；因为规则写的是精确值 `qq-private-<QQ号>`，这种带前缀的任务不会命中。需要子项目时，把 `subjects` 改成前缀：

```json
"subjects": ["qq-private-ALICE_QQ*"]
```

注意 `"qq-private-ALICE_QQ*"` 也会匹配 `qq-private-ALICE_QQ...` 这类更长的 QQ 号前缀，所以 QQ 号必须写完整，不要截短。

## 使用

1. 启动或重启：`agent-autoloop service install`（或前台 `agent-autoloop up`）。
2. 检查：`agent-autoloop doctor`，确认 `qq-source` 和 `napcat` 在线。
3. 每位成员用自己的 QQ 私聊机器人，直接发任务文字。
4. Agent 需要拍板时，卡片只回到该成员的私聊；引用卡片回复 `#1`、`#2`，或只有一张待答卡片时直接回编号。
5. 完成通知回到原私聊。

## 安全边界

- 隔离靠 QQ 号身份，不靠文字。成员不能通过说“我是 Alice”进入 Alice 的 lane。
- 只有 `allowed` 里的 QQ 号能派任务；只有 `answerers` 里的 QQ 号能回答群卡片。私聊卡片还要求回答者就是收件人。
- 成员的项目目录应互相不可读；否则隔离的是对话，不是文件权限。
- 机器人号是共用的，但每位成员只能看到自己私聊里的卡片。
- 一个人如果同时出现在别人的私聊里（例如被拉进群），群里的卡片对群成员可见，不要用群承载私密项目。
