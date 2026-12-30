import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import esbuild from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "ai-edit-"));
const require = createRequire(import.meta.url);
const stub = { name: "mobile", setup(build) {
  build.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "mock" }));
  build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
    export const Platform = { isMobile: true };
    export const moment = { locale: () => globalThis.locale ?? "en" };
    export const requestUrl = async ({body}) => {
      globalThis.sent = JSON.parse(body);
      if (globalThis.reply instanceof Error) throw globalThis.reply;
      return globalThis.reply;
    };
    export class Notice { noticeEl = { addClass(){} }; hide(){} }
    export class Plugin {}
    export class Modal {}
    export class MarkdownView {}
    export class MarkdownRenderer {}
    export class ItemView {}
    export class PluginSettingTab {}
    export class SuggestModal {}
    export class Menu {}
    export class Setting {}
    export class TFile {}
    export function debounce(fn){return fn;}
    export function setIcon(){}
    export function loadPdfJs(){}
  ` }));
} };
globalThis.window = globalThis;
try {
  const outfile = join(dir, "plugin.cjs");
  await esbuild.build({
    entryPoints: ["src/main.ts"],
    bundle: true, platform: "node", format: "cjs", outfile, plugins: [stub],
    external: ["electron", "@electron/remote"], logLevel: "error",
  });
  const Plugin = require(outfile).default;
  const original = "笔记内容 ".repeat(10000);
  const view = { file: { path: "test.md" } };
  const writes = [];
  const editor = {
    getSelection: () => "", lastLine: () => 0, getLine: () => original,
    getRange: () => original, replaceRange: text => writes.push(text),
    posToOffset: () => 0, offsetToPos: ch => ({line: 0, ch}), setSelection() {},
  };
  const plugin = new Plugin();
  plugin.app = { workspace: { getLeavesOfType: () => [], getActiveViewOfType: () => view } };
  plugin.persistHistory = () => {};
  plugin.settings = { stream: false, noSelection: "note", warnOver: 0 };
  const config = { baseUrl: "https://test.invalid/v1", apiKey: "test", model: "custom", maxTokens: 0 };
  const action = { name: "Edit", mode: "replace", prompt: "Proofread" };
  const response = (content, finish_reason) => ({ choices: [{ message: { content }, finish_reason }] });
  const send = async (body, status = 200, id) => {
    globalThis.reply = body instanceof Error ? body : { status, text: JSON.stringify(body) };
    globalThis.sent = undefined;
    if (id) await plugin.continueAction(id);
    else await plugin.runAction(action, editor, view, undefined, config);
    assert.equal(sent.messages[1].content, original);
    assert.equal(sent.stream, false);
    assert.equal("max_tokens" in sent, false);
    return plugin.history.at(-1);
  };
  for (const [status, body, hint] of [
    [400, { error: { code: "context_length_exceeded" } }, /context window/],
    [200, { error: { message: "prompt is too long" } }, /context window/],
    [413, {}, /shorter passage/],
    [504, {}, /streaming/],
    [0, new Error("The request timed out"), /streaming/],
    [200, response("", "length"), /output limit/],
    [200, response(null, "stop"), /50000/],
  ]) {
    const entry = await send(body, status);
    assert.equal(entry.status, "error");
    assert.match(entry.error, hint);
  }
  for (const reason of ["length", "max_tokens", "max_output_tokens"]) {
    const entry = await send(response("first", reason));
    assert.equal(entry.truncated, true);
    await send(response("", "stop"), 200, entry.id);
    assert.equal(entry.truncated, true);
    assert.match(entry.error, /shorter passage/);
    await send({error: "n_ctx exceeded"}, 400, entry.id);
    assert.match(entry.error, /context window/);
    assert.deepEqual(writes, []);
  }
  await send(response(" second", "stop"), 200, plugin.history.at(-1).id);
  assert.equal(sent.messages[2].content, "first");
  assert.deepEqual(writes, ["first second "]);
  await send(response("corrected " + original.trim(), "stop"));
  assert.deepEqual(writes, ["first second ", "corrected " + original]);
  console.log("PASS mobile whole-note edits, request limits, empty responses and continuation");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
