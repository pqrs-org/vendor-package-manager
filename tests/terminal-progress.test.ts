import assert from "node:assert/strict";
import { test } from "node:test";
import { terminalPackageProgress } from "../src/terminal-progress.ts";

test("redraws concurrent progress bars and keeps final rows in package order", () => {
  const frames: string[] = [];
  const start = terminalPackageProgress({ columns: 80, write: (text) => frames.push(text) });
  const first = start("==> [1/2] first (v1)");
  const second = start("==> [2/2] second (v1)");
  first.status("Fetching");
  first.received(25);
  second.received(75);

  const frame = frames.at(-1) ?? "";
  const [firstLine, secondLine] = frame.trimEnd().split("\n");
  const firstFill = firstLine.match(/#+/)?.[0].length ?? 0;
  const secondFill = secondLine.match(/#+/)?.[0].length ?? 0;
  assert(firstLine.startsWith("\x1b[2F\x1b[2K==> [1/2] first"));
  assert(firstFill > 0 && firstFill < secondFill);
  assert.equal(firstLine.replace("\x1b[2F", "").indexOf("#"), secondLine.indexOf("#"));

  second.status("Cached");
  second.finish(true);
  const waiting = frames.at(-1) ?? "";
  assert(!waiting.includes("second"));
  assert(waiting.endsWith("\x1b[2K\n\x1b[1F"));
  first.finish(false);
  const completed = frames.at(-1) ?? "";
  assert.match(completed, /first .*Failed\n.*second .*#+ +Cached\n$/);
  assert.equal(completed.split("\n").length, 3);
});
