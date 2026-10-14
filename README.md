# dsh-prestep-audit

会话消息的**守卫 + 诊断**。它管一条线：任何插件想往会话里塞消息，都得先过它。

- **对策**：在消息真正落盘之前，把它们弄成 v4 日志能接受的形状；弄不成的（在这条线上没有合法归宿的）就丢掉，
  记下是谁给的。宁可少一条注入，也不要一整段历史报废。
- **诊断**：万仍有非法行进了内存日志，把事件类型、槽位、那条消息、以及**调用栈**写进日志 —— 栈就是生产者的名字。

日志：`E:\DaShaoHuo\logs\prestep-violations.jsonl`（每行一个 JSON；只记有问题/有改动的，正常一步不写）。

## 四类坏消息与各自的对策

| 类 | 症状 / 报错 | 对策 |
| --- | --- | --- |
| **A** `source.kind` 缺失 / 空串 / 字面量 `"plugin"` | `format v4 message requires a producer-owned source kind` | 能救就救：退役写法 `{kind:'plugin', plugin:'<包名>'}` 改写成 `plugin:<包名>`；救不回来换成 `plugin:dsh-prestep-audit` |
| **R** `role` 缺失 / 空串 | `session event at seq N message must have role "user"`、provider 侧 ``missing field `role` `` | 补 `role: "user"` —— 这条路径（`agent/pre-step` 载荷是 `UserMessage[]`，写盘只会写成 `user/message`）唯一的合法值 |
| **I** `id` 缺失 / 空串 | 同上（读盘校验要求 `id`） | 补一个新的 uuid |
| **C** 事件类型与 role **不配对**（`user/message` 里装着 system / assistant / tool 的消息） | `session event at seq N message must have role "user"`；`developer/message and developer role must occur together`；请求侧 `DeepSeek Messages tool result has no matching call` | **丢弃**。写盘路径只能产出 `user/message`，别的 role 没有合法归宿；绝不改写成 `user`（那会把 assistant 的话变成用户的话）。另加两条衍生对策：批内 id 重复只留第一条；id **已存在于会话日志**的消息也丢（那就是「副本」的指纹） |

C 的实战案例（2026-10-14）：`Oishikunaare-Moe-Moe-Kyun` 0.9.9 的 `agent/pre-step` 自检钩子
`return { ...decision, messages: [...injected, ...messages] }`，而 `messages` 来自 `observedMessages()`
= 会话 tail（上限 60）+ 本步消息。`dsh-agent-loop` 把返回列表逐条 `append("user/message", message)`，
于是 system 提示词、assistant 回复、tool 结果被整段复制进日志：585 个坏事件、8 条会话直接打不开。
本插件的对策在**任何生产者**身上都生效，不依赖那个插件被修好。

## 三个挂钩点（为什么是这三个）

1. `agent/pre-step`（`prepend: true`，做成**最外层**）：整条链跑完后看到最终 `decision`，在
   `dsh-agent-loop` 真正 append 之前把 `messages` 合法化。这是 C 的唯一拦截点 —— 事件 append 时已经
   `deepFreeze`，`session/event` 里改不动。
2. `agent/created`：包一层 `agent.send()`（`inject` / `steer` / `followup` 都汇聚到它）。消息是先以
   `agent/inbox/spliced` 事件落盘的，那一行同样过读盘校验（`source.kind`），所以在入收件箱时就拦，
   比等到下一步更早、归属更清楚。结构性非法的消息**不送入收件箱**。
3. `agent/request` / `agent/error` / `session/event`：诊断。前两个里 `agent/request` 是 waterfall，
   必须 `return next()` —— 不调用 `next()` 就是否决整条链，`prepareRequest` 会拿到 `undefined` 并抛
   `Cannot read properties of undefined (reading 'provider')`。**默认不记**，见下面的 `diagnostics.requests`。

## 纪律

本插件**永远不能成为故障源**：所有对策都包在 `try/catch` 里，出错就把原样的 `decision` 交回去并留一条日志；
`next()` 的异常照原样往上抛（吞掉它等于否决整条链）。`countermeasures.preStep` / `countermeasures.inbox` /
`countermeasures.sessionDuplicates` 可分别关掉，默认全开。

`diagnostics.requests` **默认关**：打开后每个 `agent/request` 都记一条。关着是有理由的 —— 记每个请求会把
「只记有问题的」这条纪律自己破掉，本机实测被灌到 1.9 MB / 1899 行，而真正的非法行是 0 条。需要现场时打开，查完再关。

## 用法

```yaml
# profiles/<name>/package.json 的 dsh.profile.bundles 里加一行
- dsh-prestep-audit
```

```jsonc
// 可选配置（cordis.patch.yml 的 config）
{ "log": "E:\\DaShaoHuo\\logs\\prestep-violations.jsonl",
  "countermeasures": { "preStep": true, "inbox": true, "sessionDuplicates": true },
  "diagnostics": { "requests": false } }
```

自测：`node test/prestep-audit.mjs`（25 项，含两个复刻真实故障的 integration 用例）。
装/改完先体检：`node E:\DaShaoHuo\scripts\audit-plugin-messages.mjs --root .`
