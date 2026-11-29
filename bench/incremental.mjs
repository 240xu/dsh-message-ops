#!/usr/bin/env node
/**
 * bench/incremental.mjs — 增量派生（`src/derived-incremental.js`）的可复现基准。
 *
 * 为什么存在：写盘后 `/messages` 能否跳过全量重读，取决于「把写批次并进派生」的
 * 成本是否远小于读盘（137MB 会话冷读 19.5s，审计实测）。本脚本用合成事件流测
 * 三个量：状态初始化（一次性）、revert 批次合并、restore 批次合并。
 *
 * 用法：
 *   node bench/incremental.mjs            # 默认 20000 事件 + 1 revert + 1 restore
 *   node bench/incremental.mjs 50000      # 指定事件数
 *   node bench/incremental.mjs 20000 --json
 *
 * 纯离线：不读真实日志、不写任何文件、不调 HTTP。输出一行人类可读摘要或 JSON。
 */
import { performance } from "node:perf_hooks";
import { messageTextFull } from "../src/session-file.js";
import { _internals } from "../src/index.js";
import { applyDerivedBatch, primeDerivedIncremental } from "../src/derived-incremental.js";

const { deriveFromEvents } = _internals;

const args = process.argv.slice(2);
const count = Number.parseInt(args.find(a => /^\d+$/.test(a)) || "20000", 10);
const asJson = args.includes("--json");

/** 造一条「每轮 user + assistant + tool/call + tool/result」的合成事件流。 */
function buildEvents(target) {
  const events = [];
  let seq = 0;
  let turn = 0;
  const push = (type, data, extra) => {
    const event = { type, seq: seq++, time: 1_790_000_000_000 + seq, data, ...(extra || {}) };
    events.push(event);
    return event;
  };
  push("session/title", { title: "bench 会话" });
  while (events.length < target) {
    turn += 1;
    push("turn/start", { turn });
    push("step/start", { turn, step: 1 });
    push("user/message", { id: `u${turn}`, role: "user", source: { kind: "user" }, content: [{ type: "text", text: `问题 ${turn}` }] }, { surfaceOp: "append" });
    push("assistant/message", {
      turn, step: 1, stream: [],
      message: { id: `a${turn}`, role: "assistant", source: { kind: "model", provider: "bench", model: "bench" }, content: [{ type: "text", text: `回答 ${turn}` }] },
    }, { surfaceOp: "append" });
    push("tool/call", { turn, step: 1, callId: `c${turn}`, name: "read", input: { path: "/tmp/x" } });
    push("tool/result", { turn, step: 1, callId: `c${turn}`, content: [{ type: "text", text: "ok" }] });
    push("step/end", { turn, step: 1 });
    push("turn/end", { turn, reason: { kind: "completed" } });
  }
  return events;
}

/** 构造一次 revert 批次（合成 turn + marker replace），与 materializeDisk 形态一致。 */
function revertBatch(afterSeq, turn, targetSeq) {
  const seq0 = afterSeq;
  const events = [];
  let seq = seq0;
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: 1_790_000_000_000 + seq, data, ...(extra || {}) });
  push("turn/start", { turn, reason: "message-ops" });
  push("step/start", { turn, step: 1 });
  push(
    "system/message",
    {
      turn, step: 1, opsMarker: "message-ops/v1", text: "[消息回滚] bench",
      message: { id: `m${turn}`, role: "system", source: { kind: "system-prompt" }, content: [] },
    },
    { surfaceOp: { op: "replace", startSeq: targetSeq, endSeq: targetSeq }, sourceEventSeqs: [targetSeq] },
  );
  push("step/end", { turn, step: 1 });
  push("turn/end", { turn, reason: { kind: "completed" } });
  return events;
}

/** 构造一次 restore 批次（重放 2 条 + notice）。 */
function restoreBatch(afterSeq, turn, restoreSeq, sources) {
  const events = [];
  let seq = afterSeq;
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: 1_790_000_000_000 + seq, data, ...(extra || {}) });
  push("turn/start", { turn, reason: "message-ops" });
  push("step/start", { turn, step: 1 });
  for (const [index, src] of sources.entries()) {
    push(
      src.type,
      src.type === "user/message"
        ? { turn, step: index + 1, content: [{ type: "text", text: "恢复的问题" }], role: "user", source: { kind: "user" }, id: `r${src.seq}`, replayedFrom: src.seq }
        : {
            turn, step: index + 1, stream: [],
            message: { id: `r${src.seq}`, role: "assistant", source: { kind: "model", provider: "bench", model: "bench" }, content: [{ type: "text", text: "恢复的回答" }] },
          },
      { surfaceOp: "append" },
    );
  }
  push(
    "system/message",
    {
      turn, step: sources.length + 1, opsMarker: "message-ops/v1", text: "[消息恢复] bench",
      message: { id: `n${turn}`, role: "system", source: { kind: "system-prompt" }, content: [] },
      restoresSeq: restoreSeq, restoredSourceSeqs: sources.map(s => s.seq),
    },
    { surfaceOp: "append" },
  );
  push("step/end", { turn, step: sources.length + 1 });
  push("turn/end", { turn, reason: { kind: "completed" } });
  return events;
}

const base = buildEvents(count);
const header = { type: "session", version: 4, id: "session-bench", createdAt: 1, cwd: "/tmp/bench" };

/** 时间一次执行（取 3 次最小，抵消 GC/调度抖动）。 */
function best(fn, rounds = 3) {
  let min = Infinity;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    fn();
    min = Math.min(min, performance.now() - t0);
  }
  return min;
}

const derived = deriveFromEvents(header, base);
const primeMs = best(() => {
  // 每次 prime 到新的派生对象上（同名对象已 prime 会直接返回 true，不计成本）
  const copy = { ...derived };
  primeDerivedIncremental(copy, base);
});

const lastTurn = Math.max(...base.map(e => e.data && Number.isSafeInteger(e.data.turn) ? e.data.turn : 0));
const target = base.find(e => e.type === "user/message" && e.data && e.data.turn === undefined) || base.find(e => e.type === "user/message");
const revert = revertBatch(base.at(-1).seq + 1, lastTurn + 1, target.seq);
const restoreSources = [
  { seq: target.seq, type: "user/message" },
  { seq: base.find(e => e.type === "assistant/message").seq, type: "assistant/message" },
];
const restore = restoreBatch(revert.at(-1).seq + 1, lastTurn + 2, revert.find(e => e.data && e.data.opsMarker).seq, restoreSources);

// 增量：先 prime（读盘路径一次性建表），再测稳态 apply。
const primed = deriveFromEvents(header, base);
primeDerivedIncremental(primed, base);
const baseTexts = __textsOf(primed, base);
const revertMs = best(() => applyDerivedBatch(primed, revert, { texts: baseTexts }));
const afterRevert = applyDerivedBatch(primed, revert, { texts: baseTexts });
const afterTexts = __textsOf(afterRevert, base.concat(revert));
const restoreMs = best(() => applyDerivedBatch(afterRevert, restore, { texts: afterTexts }));
const fullDeriveMs = best(() => deriveFromEvents(header, base.concat(revert, restore)));

/** 与 index.js 的 derivedTexts 同口径：每个消息行的 seq → messageTextFull。 */
function __textsOf(d, events) {
  const map = new Map();
  const eventsBySeq = new Map(events.map(e => [e.seq, e]));
  for (const row of d.messages) map.set(row.seq, messageTextFull(eventsBySeq.get(row.seq)));
  return map;
}

const summary = {
  events: base.length,
  revertBatch: revert.length,
  restoreBatch: restore.length,
  primeMs: Number(primeMs.toFixed(2)),
  revertApplyMs: Number(revertMs.toFixed(2)),
  restoreApplyMs: Number(restoreMs.toFixed(2)),
  fullDeriveAllEventsMs: Number(fullDeriveMs.toFixed(2)),
  fullDeriveRatio: Number((fullDeriveMs / (revertMs + restoreMs)).toFixed(1)),
};

if (asJson) console.log(JSON.stringify(summary));
else {
  console.log(`增量派生基准（${summary.events} 事件）`);
  console.log(`  状态初始化一次        ${summary.primeMs}ms`);
  console.log(`  revert 批(${summary.revertBatch} 事件)   ${summary.revertApplyMs}ms`);
  console.log(`  restore 批(${summary.restoreBatch} 事件)  ${summary.restoreApplyMs}ms`);
  console.log(`  全量重算全部事件      ${summary.fullDeriveAllEventsMs}ms（是增量合并的 ${summary.fullDeriveRatio}×）`);
}
