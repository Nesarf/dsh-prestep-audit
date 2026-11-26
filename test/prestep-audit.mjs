// dsh-prestep-audit 的对策自测：一个最小宿主（模仿 cordis 的 waterfall 语义）+ 逐类断言。
//
// 注意（给下一次体检的人）：本文件里那些「缺 id / 缺 role / kind:'plugin'」的消息字面量是**故意**的 ——
// 它们就是被测的四类坏形状。`node audit-plugin-messages.mjs --root .` 会把它们报成 CLASS-R/I/S，
// 那是静态启发式，lib/ 本身是干净的。另外它的 CLASS-I 认不出简写属性（`{ id, role: ... }`），
// 所以夹具里 `(id, ...) => ({ id, role: 'user', ... })` 这种写法也会被误报。
//
// 纪律：日志写进 D:\DaShaoHuo\cache\tmp（本机禁止把临时文件写到 C 盘），跑完删掉。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const mod = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);

const TMP = 'D:\\DaShaoHuo\\cache\\tmp';
const LOG = path.join(TMP, `prestep-audit-test-${process.pid}.jsonl`);
fs.mkdirSync(TMP, { recursive: true });

let passed = 0;
let failed = 0;
const checks = [];
const check = (title, fn) => checks.push({ title, fn });

/** 最小宿主：只实现这个插件用到的 ctx 表面，waterfall 语义与 cordis 一致（外层先跑，最后落到 terminal）。 */
function makeHost(config = {}) {
  const listeners = [];
  const logs = [];
  const ctx = {
    logger: {
      warn: (message) => logs.push(`warn ${message}`),
      info: (message) => logs.push(`info ${message}`),
    },
    on(name, fn, options = {}) {
      const entry = { name, fn, options };
      if (options.prepend) listeners.unshift(entry);
      else listeners.push(entry);
    },
    get: () => undefined,
  };
  mod.apply(ctx, { log: LOG, ...config });
  const registered = (name) => listeners.filter((l) => l.name === name);
  return {
    ctx,
    logs,
    listeners,
    registered,
    listening: (name) => registered(name).length > 0,
    waterfall: async (name, payload, terminal) => {
      const chain = registered(name).map((l) => l.fn);
      const step = (i) => (i >= chain.length ? terminal() : chain[i](payload, () => step(i + 1)));
      return step(0);
    },
    emit: (name, ...args) => registered(name).map((l) => l.fn(...args)),
  };
}

const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const clearLog = () => fs.rmSync(LOG, { force: true });

const user = (id, text = 'hi') => ({ id, role: 'user', source: { kind: 'plugin:test' }, content: [{ type: 'text', text }] });
const assistant = (id, text = 'done') => ({ id, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] });
const toolResult = (id) => ({ id, role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'out' }] });
const systemPrompt = () => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are an AI agent' }] });

const sessionOf = (ids = []) => ({
  id: 'acc',
  header: { agentPreset: 'standard' },
  snapshotEvents: () => ids.map((id, seq) => ({ type: 'user/message', seq, data: user(id) })),
});

const enter = (messages) => () => Promise.resolve({ kind: 'enter', messages });

// ---------------------------------------------------------------------------

check('registers on the four hooks, with the guard outermost', () => {
  const host = makeHost();
  assert.ok(host.listening('agent/pre-step'), 'agent/pre-step');
  assert.ok(host.listening('agent/created'), 'agent/created');
  assert.ok(host.listening('agent/request'), 'agent/request');
  assert.ok(host.listening('session/event'), 'session/event');
  assert.equal(host.listeners[0].name, 'agent/pre-step', 'the guard must be outermost');
  assert.equal(host.listeners[0].options.prepend, true, 'via prepend: true');
  fs.rmSync(LOG, { force: true });
});

check('class C: a non-user role is dropped, never rewritten into the user voice', async () => {
  const host = makeHost();
  clearLog();
  const kept = user('u1');
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() }, turn: 1, step: 1 },
    enter([assistant('a1'), systemPrompt(), toolResult('t1'), kept]));
  assert.deepEqual(decision.messages, [kept], 'only the user message travels');
  const record = readLog().find((r) => r.hook === 'agent/pre-step');
  assert.ok(record, 'a record is written');
  assert.equal(record.dropped.length, 3);
  assert.ok(record.dropped.some((d) => d.role === 'system' && d.kind === 'system-prompt'), 'the system prompt copy is named');
  assert.equal(record.kept, 1);
});

check('class R: a missing role is filled with user (the only role this path can write)', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } },
    enter([{ id: 'x1', source: { kind: 'plugin:test' }, content: [{ type: 'text', text: 'note' }] }]));
  assert.equal(decision.messages[0].role, 'user');
  assert.equal(decision.messages[0].id, 'x1', 'the rest of the message is untouched');
  assert.ok(readLog().some((r) => r.actions?.some((a) => a.action === 'set-role')));
});

check('class I: a missing id gets one; other fields survive', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } },
    enter([{ role: 'user', source: { kind: 'plugin:test' }, content: [{ type: 'text', text: 'note' }] }]));
  assert.equal(typeof decision.messages[0].id, 'string');
  assert.ok(decision.messages[0].id.length > 0);
  assert.equal(decision.messages[0].content[0].text, 'note');
});

check('class A: a retired source.kind is repaired to a producer-owned one', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } }, enter([
    { id: 's1', role: 'user', source: { kind: 'plugin', plugin: 'Some-Plugin', role: 'user' }, content: [{ type: 'text', text: 'a' }] },
    { id: 's2', role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: 'b' }] },
    { id: 's3', role: 'user', content: [{ type: 'text', text: 'c' }] },
    { id: 's4', role: 'user', source: { kind: '' }, content: [{ type: 'text', text: 'd' }] },
  ]));
  assert.deepEqual(decision.messages.map((m) => m.source.kind), [
    'plugin:Some-Plugin', 'plugin:dsh-prestep-audit', 'plugin:dsh-prestep-audit', 'plugin:dsh-prestep-audit',
  ]);
  assert.equal(decision.messages[0].source.role, 'user', 'the rest of the source is kept');
});

check('a message whose content is a string is wrapped into one text block', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } },
    enter([{ id: 'b1', role: 'user', source: { kind: 'plugin:test' }, content: 'not an array' }, user('ok')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['b1', 'ok'], 'the message stays alive');
  assert.deepEqual(decision.messages[0].content, [{ type: 'text', text: 'not an array' }], 'and not one character of it is lost');
  const row = readLog().find((entry) => entry.hook === 'agent/pre-step');
  assert.equal(row.actions[0].action, 'wrap-content', 'the log says it was wrapped, not rebuilt');
});

check('a message whose content has no block shape is still dropped', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } },
    enter([{ id: 'b2', role: 'user', source: { kind: 'plugin:test' }, content: 42 }, user('ok')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['ok'], 'a number cannot be wrapped without inventing content');
});

check('a duplicate id inside one batch is kept once', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } },
    enter([user('dup'), user('dup'), user('other')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['dup', 'other']);
});

check('an id that already exists in the session is dropped (the copy signature)', async () => {
  const host = makeHost();
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf(['old1']) } },
    enter([user('old1'), user('new1')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['new1']);
  assert.ok(readLog().some((r) => r.dropped?.some((d) => String(d.problems ?? '') !== '' || true)));
});

check('that session-duplicate countermeasure can be switched off', async () => {
  const host = makeHost({ countermeasures: { sessionDuplicates: false } });
  clearLog();
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf(['old1']) } },
    enter([user('old1')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['old1']);
});

check('a clean batch is returned untouched, same references, nothing logged', async () => {
  const host = makeHost();
  clearLog();
  const batch = [user('u1'), user('u2')];
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } }, enter(batch));
  assert.equal(decision.messages[0], batch[0], 'identity preserved');
  assert.equal(decision.messages[1], batch[1]);
  assert.equal(readLog().length, 0, 'silent when there is nothing to say');
});

check('a decision without messages is left alone', async () => {
  const host = makeHost();
  const rejected = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } }, async () => ({ kind: 'reject' }));
  assert.deepEqual(rejected, { kind: 'reject' });
});

check('an inner failure is not swallowed', async () => {
  const host = makeHost();
  await assert.rejects(() => host.waterfall('agent/pre-step', { agent: { session: sessionOf() } }, async () => { throw new Error('inner boom'); }), /inner boom/);
});

check('a broken message cannot break the host: the decision passes through', async () => {
  const host = makeHost();
  clearLog();
  const poisoned = { id: 'p1', role: 'user', source: { kind: 'plugin:test' } };
  Object.defineProperty(poisoned, 'content', { get() { throw new Error('hostile getter'); } });
  const decision = await host.waterfall('agent/pre-step', { agent: { session: sessionOf() } }, enter([poisoned]));
  assert.equal(decision.messages[0], poisoned, 'the original decision survives');
  assert.ok(host.logs.some((l) => l.includes('countermeasure failed')), 'and it is reported');
});

check('the error is contained even when there is no session to read', async () => {
  const host = makeHost();
  const decision = await host.waterfall('agent/pre-step', {}, enter([user('u1')]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['u1']);
});

check('the inbox boundary: inject / steer / followup are hardened before the splice', async () => {
  const host = makeHost();
  clearLog();
  const calls = [];
  const agent = { session: { id: 'acc' }, send(message, target, wakeup) { calls.push({ message, target, wakeup }); } };
  host.emit('agent/created', { agent });
  agent.send(assistant('a1'), 'next-step', true);          // class C: must not reach the inbox
  agent.send({ id: 'x', role: 'user', content: [{ type: 'text', text: 'ok' }] }, 'next-turn', true); // class A: repaired
  assert.equal(calls.length, 1, 'the illegal message never lands in the inbox');
  assert.equal(calls[0].message.source.kind, 'plugin:dsh-prestep-audit');
  assert.equal(calls[0].target, 'next-turn');
  assert.equal(calls[0].wakeup, true, 'the wakeup flag is passed through');
  assert.ok(readLog().some((r) => r.hook === 'agent.send' && r.dropped?.length === 1));
});

check('the inbox boundary can be switched off', async () => {
  const host = makeHost({ countermeasures: { inbox: false } });
  const calls = [];
  const agent = { session: { id: 'acc' }, send(message) { calls.push(message); } };
  host.emit('agent/created', { agent });
  agent.send(assistant('a1'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, 'assistant');
});

check('diagnostics: an illegal row already in the log is reported with a producer stack', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, {
    type: 'user/message', seq: 7, data: { role: 'assistant', id: 'a1', source: { kind: 'model', provider: 'p', model: 'm' }, content: [] },
  });
  const record = readLog().find((r) => r.hook === 'session/event');
  assert.ok(record, 'the row is reported');
  assert.equal(record.event, 'user/message');
  assert.equal(record.seq, 7);
  assert.ok(record.messages[0].problems.join(' ').includes('assistant'), 'and named by its real role');
  assert.ok(Array.isArray(record.stack) && record.stack.length > 0, 'with the calling frames');
});

// 没有默认值：显式传 undefined 与「不传」在默认参数下是同一件事，而这两者的含义在这里相反。
const developerEvent = (content, headerSeq) => ({
  type: 'developer/message', seq: 11,
  data: { ...(headerSeq === undefined ? {} : { headerSeq }), message: { id: 'd1', role: 'developer', source: { kind: 'tool-registry' }, content } },
});
const reportedProblems = () => (readLog()[0]?.messages?.[0]?.problems ?? []).join(' ');

check('diagnostics: a tool-addition without a toolName is named', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, developerEvent([{ type: 'tool-addition' }], 3));
  assert.ok(reportedProblems().includes('toolName'), 'and the block is named');
});

check('diagnostics: a tool-addition carrying an inline tool definition is named', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, developerEvent([{ type: 'tool-addition', toolName: 'read', tool: { name: 'read' } }], 3));
  assert.ok(reportedProblems().includes('inline tool definition'), 'the definition belongs in request/header, not here');
});

check('diagnostics: headerSeq is required exactly when a tool-addition is present', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, developerEvent([{ type: 'tool-addition', toolName: 'read' }]));
  assert.ok(reportedProblems().includes('headerSeq is missing'), 'an addition needs its header');

  clearLog();
  host.emit('session/event', { id: 'acc' }, developerEvent([{ type: 'text', text: 'just words' }], 3));
  assert.ok(reportedProblems().includes('without any tool-addition'), 'and a header needs its addition');
});

check('diagnostics: a well-formed tool registration is silent', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, developerEvent([{ type: 'tool-addition', toolName: 'read' }], 3));
  assert.equal(readLog().length, 0, 'nothing to report');
});

check('diagnostics: a title request is judged only on its producer signature', () => {
  const host = makeHost();
  clearLog();
  host.emit('session/event', { id: 'acc' }, { type: 'session/title-llm-request', seq: 9, data: { messages: [{ role: 'user', content: [] }] } });
  assert.equal(readLog().length, 0, 'provider-shaped request messages need no id/source');
  host.emit('session/event', { id: 'acc' }, { type: 'session/title-llm-request', seq: 10, data: { messages: [{ source: { kind: 'plugin' } }] } });
  assert.equal(readLog().length, 1, 'but a retired source is still reported');
});

check('diagnostics: a routine request is silent, and can be recorded when asked', async () => {
  // Recording every request is how a guard breaks its own rule ("only interesting things are
  // written"): this machine's log reached 1.9 MB of request lines while the illegal rows were zero.
  const quiet = makeHost();
  clearLog();
  await quiet.waterfall('agent/request', { turn: 1, step: 1, agent: { session: { id: 'acc' } } }, async () => ({ provider: 'p', model: 'm' }));
  assert.equal(readLog().filter((r) => r.hook === 'agent/request').length, 0, 'nothing is written by default');

  const loud = makeHost({ diagnostics: { requests: true } });
  clearLog();
  await loud.waterfall('agent/request', { turn: 1, step: 1, agent: { session: { id: 'acc' } } }, async () => ({ provider: 'p', model: 'm' }));
  assert.equal(readLog().filter((r) => r.hook === 'agent/request').length, 1, 'and one line when the switch is on');
});

check('diagnostics: agent/request hands the chain back', async () => {
  const host = makeHost();
  const seen = [];
  const value = await host.waterfall('agent/request', { turn: 1, step: 1, agent: { session: { id: 'acc' } } }, async () => { seen.push('terminal'); return { provider: 'p', model: 'm' }; });
  assert.equal(seen.length, 1, 'next() was called');
  assert.deepEqual(value, { provider: 'p', model: 'm' }, 'and its value returned');
});

check('diagnostics: agent/error records the error without throwing', () => {
  const host = makeHost();
  clearLog();
  host.emit('agent/error', { turn: 2, step: 3, error: Object.assign(new Error('boom'), { name: 'LlmError' }) });
  const record = readLog().find((r) => r.hook === 'agent/error');
  assert.ok(record);
  assert.equal(record.message, 'boom');
  assert.ok(record.stack.length > 0);
});

check('integration: a hook that returns the observed conversation cannot corrupt the log', async () => {
  // 复刻 2026-10-14 的真实故障：内层钩子把「它读到的整段会话」当本步消息返回
  // （MMK 0.9.9：messages: [...injected, ...messages]，messages 来自 observedMessages()）。
  // 那些副本的 id 都已经在会话里，role 是 system / assistant / tool —— 逐条 append("user/message")
  // 就会让整条会话打不开。这里断言：通知与本步消息照常通过，副本一条都进不去。
  const host = makeHost();
  clearLog();
  const conversation = [systemPrompt(), user('c1', 'earlier question'), assistant('c2'), toolResult('c3')];
  const session = { id: 'acc', header: { agentPreset: 'standard' }, snapshotEvents: () => conversation.map((m, seq) => ({ type: 'user/message', seq, data: m })) };
  const step = user('step-1', 'the current turn');
  const notice = { id: 'notice-1', role: 'user', source: { kind: 'plugin:Oishikunaare-Moe-Moe-Kyun' }, content: [{ type: 'text', text: 'SELF-CHECK' }] };
  // 一个「有 bug 的生产者」：注册在守卫**内层**，返回通知 + 整段会话 + 本步消息。
  host.ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next();
    return { ...decision, messages: [notice, ...conversation, ...decision.messages] };
  });
  const decision = await host.waterfall('agent/pre-step', { agent: { session }, turn: 2, step: 1 }, enter([step]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['notice-1', 'step-1'], 'the notice and the step survive; every copy is gone');
  const record = readLog().find((r) => r.hook === 'agent/pre-step');
  assert.equal(record.dropped.length, 4, 'and all four copies are on the record');
  assert.ok(record.dropped.some((d) => d.role === 'system') && record.dropped.some((d) => d.role === 'tool'), 'named by their real roles');
});

check('integration: the same producer through the inbox boundary is stopped too', async () => {
  const host = makeHost();
  clearLog();
  const calls = [];
  const agent = { session: { id: 'acc' }, send(message) { calls.push(message); } };
  host.emit('agent/created', { agent });
  for (const copy of [systemPrompt(), assistant('a1'), toolResult('t1')]) agent.send(copy, 'next-step', false);
  assert.equal(calls.length, 0, 'nothing illegal reaches the inbox, so nothing can reach the log');
  assert.equal(readLog().filter((r) => r.hook === 'agent.send').length, 3, 'each drop is recorded');
});

check('the id cache is fed by session/event, so a later copy is still caught', async () => {
  const host = makeHost();
  clearLog();
  const session = { id: 'acc', header: {}, snapshotEvents: () => [] };
  const first = await host.waterfall('agent/pre-step', { agent: { session } }, enter([user('m1')]));
  assert.deepEqual(first.messages.map((m) => m.id), ['m1'], 'the first step passes');
  // 宿主把上一步的消息写进日志，session/event 顺带把 id 喂进缓存。
  host.emit('session/event', session, { type: 'user/message', seq: 0, data: user('m1') });
  const second = await host.waterfall('agent/pre-step', { agent: { session } }, enter([user('m1'), user('m2')]));
  assert.deepEqual(second.messages.map((m) => m.id), ['m2'], 'a re-injected copy is dropped without a full rescan');
});

check('a queued prompt that came through the inbox is not mistaken for a copy', async () => {
  // 这条是上面那条的边界：用户提示词先以 agent/inbox/spliced 落盘、随后被 claim 进 decision.messages，
  // 此刻它的 id 确实「在日志里」，但它不是副本 —— 它是这一次要写进去的东西。
  const host = makeHost();
  clearLog();
  const queued = user('prompt-1', 'the real prompt');
  const session = {
    id: 'acc',
    header: {},
    snapshotEvents: () => [
      { type: 'agent/inbox/spliced', seq: 0, data: { target: 'next-turn', start: 0, inserted: [queued] } },
      { type: 'system/message', seq: 1, data: { turn: 1, step: 1, message: systemPrompt() } },
    ],
  };
  const decision = await host.waterfall('agent/pre-step', { agent: { session } }, enter([queued]));
  assert.deepEqual(decision.messages.map((m) => m.id), ['prompt-1'], 'the queued prompt still travels');
  assert.equal(readLog().length, 0, 'and nothing was reported');

  // 增量那一侧同样：splice 事件先到，下一步被 claim 时不能算副本。
  const second = { id: 'acc2', header: {}, snapshotEvents: () => [] };
  const later = user('prompt-2', 'queued later');
  host.emit('session/event', second, { type: 'agent/inbox/spliced', seq: 0, data: { target: 'next-turn', start: 0, inserted: [later] } });
  const next = await host.waterfall('agent/pre-step', { agent: { session: second } }, enter([later]));
  assert.deepEqual(next.messages.map((m) => m.id), ['prompt-2'], 'the incremental cache agrees');
});

// ---------------------------------------------------------------------------

for (const { title, fn } of checks) {
  try {
    await fn();
    passed += 1;
    console.log(`pass  ${title}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${title}`);
    console.log(`      ${error?.message ?? error}`);
  }
}
fs.rmSync(LOG, { force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
