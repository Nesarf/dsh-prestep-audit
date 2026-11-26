// dsh-prestep-audit —— 观察 + **对策**。
//
// 这个插件管的是同一件事的两个半边：把「插件往会话里塞的消息」变成合法形状（对策），
// 以及当合法化做不到时，把现场记下来指向生产者（诊断，本插件原来的那半边）。
//
// ---------------------------------------------------------------------------
// 四类已经被本机实战证明过的坏消息，以及各自的对策
// ---------------------------------------------------------------------------
//
//   A  source.kind 缺失 / 空串 / 字面量 "plugin"
//      报错：format v4 message requires a producer-owned source kind
//      现场：事件已进内存日志、尚未编码写盘（读盘时同样拦），所以只在待落盘的事件里可见。
//      对策：能救就救（退役写法 {kind:'plugin', plugin|name|id:'<包名>'} 说明生产者，改写成
//            plugin:<包名>）；救不回来就换成自己的生产者名 plugin:dsh-prestep-audit。
//            这类消息还会被 agent/inbox/spliced 原样持久化，所以在**入收件箱**那一层就要拦。
//
//   R  role 缺失 / 空串（有 content 没 role）
//      报错：session event at seq N message must have role "user"，provider 侧 missing field `role`
//      对策：`agent/pre-step` 的载荷类型本来就是 UserMessage[]，写盘路径也只会写成 user/message，
//            所以补 role:'user'（不是猜，是这条路径唯一的合法值），并记一条日志。
//
//   I  id 缺失 / 空串
//      对策：补一个新的 uuid。id 是消息身份，不是内容；缺了就是坏行。
//
//   C  **事件类型与 role 不配对** —— user/message 里装着 system / assistant / tool 的消息
//      报错：session event at seq N message must have role "user"；
//            developer/message and developer role must occur together；
//            请求侧 DeepSeek Messages tool result has no matching call。
//      成因（2026-10-14 实测）：某个 agent/pre-step 钩子把**它读到的整段会话**当本步消息返回
//            （Oishikunaare-Moe-Moe-Kyun 0.9.9：messages: [...injected, ...messages]，而 messages
//            来自 observedMessages() = 会话 tail + 本步消息），dsh-agent-loop 把返回列表逐条
//            append("user/message", message) —— 类型写死，role 原样带走，于是 system 提示词、
//            assistant 回复、tool 结果被整段复制进日志，585 个坏事件、8 条会话直接打不开。
//      对策：写盘路径只能产出 user/message，所以 role ≠ 'user' 的消息在这条线上没有任何合法
//            归宿 —— 丢弃（并记下生产者），绝不改写成 user（那会把 assistant 的话变成用户的话）。
//            另外两条同类对策：
//              · 同一批里 id 重复 → 只留第一条（重复注入是这类故障的常见前兆）；
//              · id 已经存在于会话日志里 → 丢弃（那就是「副本」的指纹，正是 C 的signature）。
//
// ---------------------------------------------------------------------------
// 挂钩点（为什么是这三个）
// ---------------------------------------------------------------------------
//   1) agent/pre-step      —— prepend:true，做成**最外层**监听器：整条链跑完后看到最终 decision，
//                             在 dsh-agent-loop 真正 append 之前把 messages 合法化。这是 C 的
//                             唯一拦截点（事件 append 时已经 deepFreeze，session/event 改不动）。
//   2) agent/created       —— 包一层 agent.send()（inject/steer/followup 都汇聚到它）：消息是先以
//                             agent/inbox/spliced 事件落盘的，那一行同样会被读盘校验（source.kind），
//                             所以在入收件箱时就把 A/R/I 拦掉，比等到下一步更早、归属更清楚。
//   3) agent/request / agent/error / session/event —— 诊断：agent/request 与 agent/pre-step 是
//                             waterfall（必须把 next() 交回去），agent/error 与 session/event 是 emit。
//                             session/event 里抓一次调用栈：事件构造完就看不到了，但栈还指着生产者。
//
// 纪律：本插件**永远不能成为故障源**。所有对策都包在 try/catch 里；出错就把原样的 decision 交回去，
//       只留一条日志。next() 的异常照原样往上抛（吞掉它等于把整条链否决）。
//
// 日志：D:\DaShaoHuo\logs\prestep-violations.jsonl（每行一个 JSON，只记有问题/有改动的，正常不写）
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const DEFAULT_LOG = 'D:\\DaShaoHuo\\logs\\prestep-violations.jsonl';
const PRODUCER_KIND = 'plugin:dsh-prestep-audit';

/** 事件类型 -> 该类型必须携带的消息 role（dsh-session 的 MESSAGE_ROLE_BY_TYPE）。 */
const MESSAGE_ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
};

export const name = 'dsh-prestep-audit';

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------
function makeSink(logPath) {
  return function write(record) {
    try {
      fs.mkdirSync(logPath.replace(/[\\/][^\\/]*$/, ''), { recursive: true });
      fs.appendFileSync(logPath, JSON.stringify(record) + '\n');
    } catch {
      /* 诊断插件绝不干扰宿主 */
    }
  };
}

/** 生产者署名：能从不合规的 source 里救回名字就救，救不回来就用自己的。 */
function producerKindFrom(source) {
  if (source === null || typeof source !== 'object') return PRODUCER_KIND;
  for (const key of ['plugin', 'name', 'id', 'package', 'producer']) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0 && value !== 'plugin') {
      return value.startsWith('plugin:') ? value : `plugin:${value}`;
    }
  }
  return PRODUCER_KIND;
}

/**
 * 把「不是数组」的 content 包成合法块数组，或判定它没有安全的重建方式。
 *
 * 内核的校验是 Array.isArray(message.content)（dsh-session 的 assertMessageEventShape，第 272 行）。
 * 字符串包成一个 text 块一个字符都不丢，单个带 type 的块包成单元素数组也不改它的意思 —— 这两种
 * 救得回来，而且比丢弃好：丢掉的往往是调用方唯一想说的话。null / undefined / 数字 / 布尔没有
 * 对应的块形状，包了就是替调用方编内容，那几种仍然丢弃。
 *
 * @param content - 待包的 content（任何东西）。
 * @returns 块数组；undefined 表示没有安全的重建方式。
 */
function blocksFromContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (content !== null && typeof content === 'object' && !Array.isArray(content) && typeof content.type === 'string') {
    return [content];
  }
  return undefined;
}

/** 一条消息在「会被写成 user/message」这条路径上必须满足的形状。 */
function problemsWith(message, { requireUserRole = true } = {}) {
  const problems = [];
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return ['not an object'];
  if (!Array.isArray(message.content)) problems.push('content not an array');
  if (typeof message.role !== 'string' || message.role.length === 0) problems.push('role missing');
  else if (requireUserRole && message.role !== 'user') problems.push(`role "${message.role}" cannot be written as user/message`);
  if (typeof message.id !== 'string' || message.id.length === 0) problems.push('id missing');
  const source = message.source;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) problems.push('source missing');
  else if (typeof source.kind !== 'string' || source.kind.length === 0) problems.push('source.kind missing');
  else if (source.kind === 'plugin') problems.push('source.kind === "plugin" (retired)');
  return problems;
}

function describeMessage(message, index, problems) {
  return {
    index,
    role: message?.role ?? null,
    id: message?.id ?? null,
    kind: message?.source?.kind ?? null,
    messageKeys: message && typeof message === 'object' && !Array.isArray(message) ? Object.keys(message) : null,
    blocks: Array.isArray(message?.content) ? message.content.map((block) => block?.type ?? null) : null,
    preview: JSON.stringify(message?.content ?? null)?.slice(0, 300) ?? null,
    problems,
  };
}

// ---------------------------------------------------------------------------
// 对策：把一条待写入的消息变成合法形状（或判定它不该进去）
// ---------------------------------------------------------------------------
/**
 * 合法化一条消息。返回值里的 message 为 null 表示「丢弃」——不是失败，是这条路径上唯一安全的结论。
 *
 * 只在必须先创建对象时用 spread 补齐字段（{...message, role}），从不重建消息：重建会丢掉
 * 调用方放的字段，AGENTS.md 里那条硬规则的成因正是重建式写法。
 *
 * @param message - 待合法化的消息（可能是任何东西）。
 * @param options - 现场信息：来源 hook、批次内已见 id、会话已有 id、是否丢会话重复。
 * @returns {{ message: object|null, actions: Array<{action: string, detail?: string}> }}
 */
function hardenMessage(message, options) {
  const actions = [];
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return { message: null, actions: [{ action: 'drop', detail: 'not a message object' }] };
  }
  let hardened = message;
  // content 的救法：字符串与单个块包成数组；其余没有安全的重建方式，仍按丢弃处理。
  if (!Array.isArray(hardened.content)) {
    const blocks = blocksFromContent(hardened.content);
    if (blocks === undefined) {
      return { message: null, actions: [{ action: 'drop', detail: 'content is not an array and has no block shape' }] };
    }
    hardened = { ...hardened, content: blocks };
    actions.push({ action: 'wrap-content', detail: `content (${typeof message.content}) wrapped into one block` });
  }

  // C：role 与写盘类型不配对 —— 写盘路径只能产出 user/message，别的 role 没有合法归宿。
  if (typeof hardened.role !== 'string' || hardened.role.length === 0) {
    hardened = { ...hardened, role: 'user' };
    actions.push({ action: 'set-role', detail: 'missing role filled with "user"' });
  } else if (hardened.role !== 'user') {
    return { message: null, actions: [{ action: 'drop', detail: `role "${hardened.role}" would be written as user/message` }] };
  }

  // I：身份。
  if (typeof hardened.id !== 'string' || hardened.id.length === 0) {
    hardened = { ...hardened, id: randomUUID() };
    actions.push({ action: 'set-id', detail: 'missing id filled with a fresh uuid' });
  }

  // A：生产者署名。
  const source = hardened.source;
  const kindBad = source === null || typeof source !== 'object' || Array.isArray(source)
    || typeof source.kind !== 'string' || source.kind.length === 0 || source.kind === 'plugin';
  if (kindBad) {
    const kind = producerKindFrom(source);
    hardened = { ...hardened, source: { ...(source !== null && typeof source === 'object' ? source : {}), kind } };
    actions.push({ action: 'set-source', detail: `source.kind -> ${kind}` });
  }

  // C 的两条衍生对策：批内重复、以及「id 已在会话日志里」——后者就是副本的指纹。
  if (options.batchIds !== undefined) {
    if (options.batchIds.has(hardened.id)) {
      return { message: null, actions: [{ action: 'drop', detail: `duplicate id ${hardened.id} inside this batch` }] };
    }
    options.batchIds.add(hardened.id);
  }
  if (options.sessionIds !== undefined && options.sessionIds.has(hardened.id)) {
    return { message: null, actions: [{ action: 'drop', detail: `id ${hardened.id} already exists in this session (a copied message)` }] };
  }

  return { message: hardened, actions };
}

/**
 * 合法化一整批消息，并保留「丢掉哪几条、为什么、是谁给的」。
 * @param list - 待合法化的消息数组。
 * @param options - 见 hardenMessage；另加 keepDropped 记录被丢弃消息的形状。
 * @returns {{ messages: unknown[], actions: object[], dropped: object[] }}
 */
function hardenMessages(list, options = {}) {
  const messages = [];
  const actions = [];
  const dropped = [];
  const batchIds = new Set();
  for (const [index, message] of list.entries()) {
    const problems = problemsWith(message);
    const { message: hardened, actions: taken } = hardenMessage(message, {
      ...options,
      // 批内去重永远开：同一批里出现同一个 id 就是重复注入，留第一条。
      batchIds,
    });
    if (hardened === null) {
      dropped.push(describeMessage(message, index, problems));
      for (const action of taken) actions.push({ index, ...action });
      continue;
    }
    if (taken.length > 0) {
      for (const action of taken) actions.push({ index, ...action });
    }
    messages.push(hardened);
  }
  return { messages, actions, dropped };
}

/** 抓一次调用栈：事件已经构造完，栈是唯一还能指向生产者的东西。 */
function producerStack() {
  const stack = new Error().stack ?? '';
  return stack.split('\n').slice(1).filter((line) => !line.includes('dsh-prestep-audit')).slice(0, 10);
}

/** 一个事件里真正会被持久化的消息槽位（与 assertV4SourceRowAdmission 认定的槽位一致）。 */
function eventMessages(event) {
  const data = (event && event.data) || {};
  switch (event && event.type) {
    case 'user/message': return [data];
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result': return [data.message];
    case 'agent/inbox/spliced': return Array.isArray(data.inserted) ? data.inserted : [];
    case 'session/title-llm-request': return Array.isArray(data.messages) ? data.messages : [];
    default: return [];
  }
}

/**
 * 只取**已经成为对话**的槽位（surface 的五种消息事件）。
 *
 * 收件箱 splice 与标题请求的消息不算：它们还没上 surface。把它们算进来会制造一个致命误判 ——
 * 排队中的用户提示词先以 agent/inbox/spliced 落盘、随后被 claim 进 decision.messages，
 * 那时它的 id 「已经存在于日志里」，守卫就会把它当成副本丢掉，用户的话就没了。
 * @param event - 事件。
 * @returns 已进入对话的消息数组。
 */
function conversationMessages(event) {
  const type = event?.type;
  if (type !== 'user/message' && type !== 'system/message' && type !== 'developer/message' && type !== 'assistant/message' && type !== 'tool/result') return [];
  const data = (event && event.data) || {};
  return type === 'user/message' ? [data] : [data.message];
}

/**
 * developer/message 里 tool-change 块的形状。
 *
 * 这几条不在 assertMessageEventShape 里，而在 dsh-session 的 surface 校验里（types/surface.js 第 124-148 行），
 * 所以上面那套通用检查看不到它们。内核自己在 dsh-agent-loop 里 append developer/message 来登记工具增删，
 * 插件想照做就会踩到 —— 而内核的报错只说「requires headerSeq exactly when tool additions are present」，
 * 不说是哪一个块。这里把它说清楚。
 *
 * @param data - developer/message 事件的 data。
 * @returns 问题描述数组。
 */
function problemsForDeveloperMessage(data) {
  const problems = [];
  const blocks = Array.isArray(data?.message?.content) ? data.message.content : [];
  const additions = blocks.filter((block) => block?.type === 'tool-addition');
  const removals = blocks.filter((block) => block?.type === 'tool-removal');
  for (const block of [...additions, ...removals]) {
    if (typeof block.toolName !== 'string' || block.toolName.length === 0) problems.push(`${block.type} without a nonempty toolName`);
  }
  for (const block of additions) {
    if (Object.hasOwn(block, 'tool')) problems.push(`tool-addition "${block.toolName}" carries an inline tool definition`);
  }
  const hasAdditions = additions.length > 0;
  const hasHeaderSeq = data?.headerSeq !== undefined;
  if (hasAdditions && !hasHeaderSeq) problems.push('tool-addition present but headerSeq is missing');
  if (!hasAdditions && hasHeaderSeq) problems.push('headerSeq present without any tool-addition');
  return problems;
}

/** 事件槽位里的一条消息「按它落盘的类型」应该是什么形状。 */
function problemsForEventSlot(event, message) {
  if (event.type === 'session/title-llm-request') {
    // 这一槽位的消息是 provider 形状的请求消息：不要求 id/role，只要求带出去的生产者署名合法。
    const kind = message?.source?.kind;
    return kind === undefined ? [] : (typeof kind !== 'string' || kind.length === 0 || kind === 'plugin' ? ['source.kind illegal'] : []);
  }
  const expected = MESSAGE_ROLE_BY_TYPE[event.type];
  if (expected === undefined) {
    // agent/inbox/spliced：收件箱里的消息迟早会以 user/message 落盘，所以按 user 要求它。
    if (event.type === 'agent/inbox/spliced') return problemsWith(message, { requireUserRole: true });
    return [];
  }
  const problems = problemsWith(message, { requireUserRole: false });
  const role = message?.role;
  if (typeof role === 'string' && role.length > 0 && role !== expected) problems.push(`role "${role}" != "${expected}" for ${event.type}`);
  if (event.type === 'developer/message') problems.push(...problemsForDeveloperMessage(event.data));
  return problems;
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------
export function apply(ctx, config) {
  const row = config && typeof config === 'object' ? config : {};
  const countermeasures = row.countermeasures && typeof row.countermeasures === 'object' ? row.countermeasures : {};
  const diagnostics = row.diagnostics && typeof row.diagnostics === 'object' ? row.diagnostics : {};
  const settings = {
    log: typeof row.log === 'string' && row.log.length > 0 ? row.log : DEFAULT_LOG,
    preStep: countermeasures.preStep !== false,
    inbox: countermeasures.inbox !== false,
    sessionDuplicates: countermeasures.sessionDuplicates !== false,
    // 每个 agent/request 都记一条，会把「只记有问题的」这条纪律自己破掉：本机的日志在一天里
    // 被它灌到 1.7 MB / 1899 行，而真正的非法行是 0 条。所以默认关，需要现场时再打开。
    diagRequests: diagnostics.requests === true,
  };
  const write = makeSink(settings.log);
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[prestep-audit] ${message}`);
    } catch {
      /* 记不下来不是失败的理由 */
    }
  };

  /** 每条会话的增量事实：已存在的消息 id（「副本」指纹）与 user/message 条数（判断是否首步）。
   *  首次使用时整扫一遍，之后由 session/event 增量喂 —— 大会话上不做每步全扫。 */
  const sessionFacts = new WeakMap();
  const factsOf = (session) => {
    if (session === null || typeof session !== 'object') return undefined;
    let facts = sessionFacts.get(session);
    if (facts === undefined) {
      facts = { ids: new Set(), userMessages: 0, scanned: false };
      sessionFacts.set(session, facts);
    }
    if (!facts.scanned) {
      facts.scanned = true;
      try {
        for (const event of session.snapshotEvents?.() ?? []) {
          if (event?.type === 'user/message') facts.userMessages += 1;
          // 只认已经进入对话的消息：排队中的收件箱消息（agent/inbox/spliced）不算，
          // 否则「排队 → 被 claim → 写入」的正常用户提示词会被当成副本丢掉。
          for (const message of conversationMessages(event)) if (typeof message?.id === 'string') facts.ids.add(message.id);
        }
      } catch {
        /* 读不到就当没有：缺了这条对策只是少拦一种，不是故障 */
      }
    }
    return facts;
  };

  // 1) 对策（主拦截点）：整条链跑完之后，在 dsh-agent-loop append 之前把 messages 合法化。
  //    prepend:true —— 做成最外层，否则内层监听器加进来的东西看不到。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next(); // 异常照原样往上抛：吞掉它就是否决整条链
    if (!settings.preStep) return decision;
    try {
      if (decision === null || typeof decision !== 'object' || !Array.isArray(decision.messages)) return decision;
      const agent = payload?.agent;
      const session = agent?.session;
      const facts = factsOf(session);
      const { messages, actions, dropped } = hardenMessages(decision.messages, {
        sessionIds: settings.sessionDuplicates ? facts?.ids : undefined,
      });
      if (actions.length === 0) return decision;
      write({
        hook: 'agent/pre-step',
        at: new Date().toISOString(),
        session: session?.id ?? null,
        preset: session?.header?.agentPreset ?? null,
        turn: payload?.turn ?? null,
        step: payload?.step ?? null,
        firstStep: (facts?.userMessages ?? 0) === 0,
        proposed: decision.messages.length,
        kept: messages.length,
        actions,
        dropped,
        stack: producerStack(),
      });
      return { ...decision, messages };
    } catch (error) {
      warn(`agent/pre-step countermeasure failed: ${error?.message ?? error}`);
      return decision;
    }
  }, { prepend: true });

  // 2) 对策（更早一层）：inject / steer / followup 都汇聚到 agent.send()，消息是以
  //    agent/inbox/spliced 事件先落盘的，所以在入收件箱时就把 A/R/I 拦掉。
  ctx.on('agent/created', ({ agent } = {}) => {
    if (!settings.inbox) return;
    try {
      const original = agent?.send;
      if (typeof original !== 'function' || agent.__prestepAuditWrapped === true) return;
      const wrapped = function send(message, target, wakeup) {
        let safe = message;
        let dropped_ = false;
        try {
          const { messages, actions, dropped } = hardenMessages([message]);
          safe = messages[0];
          dropped_ = safe === undefined;
          if (actions.length > 0) {
            write({
              hook: 'agent.send',
              at: new Date().toISOString(),
              session: agent?.session?.id ?? null,
              target: target ?? null,
              proposed: 1,
              kept: messages.length,
              actions,
              dropped,
              stack: producerStack(),
            });
          }
        } catch (error) {
          warn(`agent.send countermeasure failed: ${error?.message ?? error}`);
        }
        // 结构性非法（role 非 user / content 不是数组）时**不送入收件箱**：送进去它必然以
        // user/message 落盘，把整条会话变成打不开的日志。少一条注入，好过一整段历史报废。
        if (dropped_) return undefined;
        return original.call(this, safe, target, wakeup);
      };
      Object.defineProperty(agent, 'send', { value: wrapped, configurable: true, writable: true });
      Object.defineProperty(agent, '__prestepAuditWrapped', { value: true, configurable: true });
    } catch (error) {
      warn(`could not guard the inbox boundary: ${error?.message ?? error}`);
    }
  });

  // 3) 诊断（默认关，见 settings.diagRequests）：请求组装完。**必须** return next()：
  //    cordis 的 waterfall 里不调用 next() 就是否决整条链，prepareRequest 会拿到 undefined 并抛
  //    "Cannot read properties of undefined (reading 'provider')"。
  ctx.on('agent/request', (payload, next) => {
    if (!settings.diagRequests) return next();
    try {
      write({
        hook: 'agent/request',
        at: new Date().toISOString(),
        session: payload?.agent?.session?.id ?? null,
        turn: payload?.turn ?? null,
        step: payload?.step ?? null,
        payloadKeys: payload && typeof payload === 'object' ? Object.keys(payload) : null,
      });
    } catch {
      /* ignore */
    }
    return next();
  });

  // 4) 诊断：agent 循环抛出的错误（message + stack 指向构造事件的那个调用点）。
  ctx.on('agent/error', (payload) => {
    try {
      const error = payload?.error;
      write({
        hook: 'agent/error',
        at: new Date().toISOString(),
        turn: payload?.turn ?? null,
        step: payload?.step ?? null,
        name: error?.name ?? null,
        message: String(error?.message ?? error ?? '').slice(0, 2000),
        stack: String(error?.stack ?? '').split('\n').slice(0, 25),
      });
    } catch {
      /* ignore */
    }
  });

  // 5) 诊断（最后一道观察点）：每一个刚进内存日志、即将编码写盘的事件。
  //    这里的事件已经 deepFreeze，改不动了 —— 但能记下事件类型 + 槽位 + 那条消息 + 调用栈，
  //    而栈就是生产者的名字。只记有问题的，正常事件不写，避免刷屏。
  ctx.on('session/event', (session, event) => {
    try {
      const messages = eventMessages(event);
      if (messages.length === 0) return;
      // 增量喂缓存：只有已经进入对话的消息才进「已存在」集合（见 conversationMessages）。
      const facts = sessionFacts.get(session);
      if (facts !== undefined) {
        if (event?.type === 'user/message') facts.userMessages += 1;
        for (const message of conversationMessages(event)) if (typeof message?.id === 'string') facts.ids.add(message.id);
      }
      const rows = [];
      for (const [index, message] of messages.entries()) {
        const problems = problemsForEventSlot(event, message);
        if (problems.length > 0) rows.push(describeMessage(message, index, problems));
      }
      if (rows.length === 0) return;
      write({
        hook: 'session/event',
        at: new Date().toISOString(),
        session: session?.id ?? null,
        event: event?.type ?? null,
        seq: event?.seq ?? null,
        illegal: rows.length,
        messages: rows,
        stack: producerStack(),
      });
    } catch {
      /* ignore */
    }
  });
}
