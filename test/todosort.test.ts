import { test } from "node:test";
import assert from "node:assert/strict";
import { flatOrder, flatCompare } from "../src/data/todosort.ts";

const mk = (o: Partial<{ id: string; score: number; due: string | null; priority: string; importance: string; createdMs: number }>) => ({
  id: o.id || "x",
  score: o.score,
  due: o.due ?? null,
  priority: o.priority || "none",
  importance: o.importance || "none",
  createdMs: o.createdMs ?? 0,
});

test("採点済みが未採点より先", () => {
  assert.equal(flatCompare(mk({ score: 50 }), mk({})) < 0, true);
  assert.equal(flatCompare(mk({}), mk({ score: 50 })) > 0, true);
});

test("score 昇順（1が先）", () => {
  const r = flatOrder([mk({ id: "b", score: 30 }), mk({ id: "a", score: 5 }), mk({ id: "c", score: 90 })]);
  assert.deepEqual(r.map((t) => t.id), ["a", "b", "c"]);
});

test("同score → 期日昇順（超過が先・無しは最後）", () => {
  const r = flatOrder([
    mk({ id: "nodue", score: 20, due: null }),
    mk({ id: "future", score: 20, due: "2999-01-01" }),
    mk({ id: "overdue", score: 20, due: "2000-01-01" }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["overdue", "future", "nodue"]);
});

test("同score・同期日 → priority高い順 → 作成古い順", () => {
  const r = flatOrder([
    mk({ id: "low_new", score: 20, priority: "low", createdMs: 200 }),
    mk({ id: "high", score: 20, priority: "high", createdMs: 100 }),
    mk({ id: "low_old", score: 20, priority: "low", createdMs: 50 }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["high", "low_old", "low_new"]);
});

test("同着タイブレーク: 期日・priority同じ → importance高い方が先", () => {
  const r = flatOrder([
    mk({ id: "imp_low", score: 20, priority: "med", importance: "low", createdMs: 100 }),
    mk({ id: "imp_high", score: 20, priority: "med", importance: "high", createdMs: 200 }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["imp_high", "imp_low"]);
});

test("importance も同じなら createdMs 古い順（先入れ先出し）", () => {
  const r = flatOrder([
    mk({ id: "new", score: 20, priority: "med", importance: "med", createdMs: 500 }),
    mk({ id: "old", score: 20, priority: "med", importance: "med", createdMs: 10 }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["old", "new"]);
});

test("未採点どうしも緊急度順", () => {
  const r = flatOrder([
    mk({ id: "u_nodue" }),
    mk({ id: "u_soon", due: "2001-01-01" }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["u_soon", "u_nodue"]);
});

test("全部混在: 採点(score昇順) → 未採点(緊急度)", () => {
  const r = flatOrder([
    mk({ id: "unscored" }),
    mk({ id: "s90", score: 90 }),
    mk({ id: "s3", score: 3 }),
  ]);
  assert.deepEqual(r.map((t) => t.id), ["s3", "s90", "unscored"]);
});
