import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyTransition } from "../src/data/mcpstatus.ts";

test("fail→ok は復帰(up)", () => assert.equal(classifyTransition("fail", "ok"), "up"));
test("auth→ok は復帰(up)", () => assert.equal(classifyTransition("auth", "ok"), "up"));
test("ok→fail はダウン(down)", () => assert.equal(classifyTransition("ok", "fail"), "down"));
test("ok→timeout はダウン(down)", () => assert.equal(classifyTransition("ok", "timeout"), "down"));
test("初出(prev=undefined)は none", () => assert.equal(classifyTransition(undefined, "ok"), "none"));
test("同値は none", () => assert.equal(classifyTransition("ok", "ok"), "none"));
test("fail→timeout(どちらも非ok)は none", () => assert.equal(classifyTransition("fail", "timeout"), "none"));
