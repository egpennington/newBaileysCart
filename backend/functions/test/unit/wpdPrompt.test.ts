/**
 * WP-D foundational proof F-4 / acceptance A-64 (R5 §3.2): non-echoing email input.
 *
 * A fake TTY records the order of terminal-mode changes and every byte written to the output
 * stream. Real-console confirmation on the PL's Windows terminal is a separate recorded D2 check
 * (the test environment has no interactive console).
 */
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { PromptAbortedError, createPrompter } from "../../src/ops/promptInput.js";

class FakeTty extends EventEmitter {
  readonly isTTY = true;
  raw = false;
  readonly log: string[] = [];
  setRawMode(mode: boolean) {
    this.raw = mode;
    this.log.push(`raw:${mode}`);
  }
  resume() {
    this.log.push("resume");
  }
  pause() {
    this.log.push("pause");
  }
  type(text: string) {
    assert.equal(this.raw, true, "raw mode (echo off) is active whenever a byte is delivered (A-64 detector)");
    this.emit("data", Buffer.from(text, "utf8"));
  }
}
class FakePipe extends EventEmitter {
  readonly isTTY = false;
  resume() {}
  pause() {}
}
class Out {
  text = "";
  write(s: string) {
    this.text += s;
  }
}
class FakeProc extends EventEmitter {}

describe("WP-D F-4 / A-64: non-echoing prompt", () => {
  test("TTY: raw mode is enabled before reading and restored after; no input byte reaches the output stream", async () => {
    const tty = new FakeTty();
    const out = new Out();
    const ask = createPrompter(tty, out, new FakeProc());
    const p = ask("Email: ");
    assert.deepEqual(tty.log.slice(0, 2), ["raw:true", "resume"], "echo is turned off before input is consumed");
    tty.type("Joe@Exam");
    tty.type("ple.test\r");
    assert.equal(await p, "Joe@Example.test");
    assert.equal(tty.raw, false, "raw mode restored after Enter");
    assert.equal(out.text, "Email: \n", "only the label and a newline are written (A-64 detector: no echo)");
    assert.ok(!out.text.includes("@"), "no part of the address is written to the output stream");
  });

  test("TTY: backspace edits the buffer without writing anything; control bytes are ignored", async () => {
    const tty = new FakeTty();
    const out = new Out();
    const ask = createPrompter(tty, out);
    const p = ask("Email: ");
    tty.type("a@b.cx\u007f\u0001o\r");
    assert.equal(await p, "a@b.co");
    assert.equal(out.text, "Email: \n");
  });

  test("TTY: Ctrl-C aborts and restores the terminal", async () => {
    const tty = new FakeTty();
    const ask = createPrompter(tty, new Out());
    const p = ask("Email: ");
    tty.type("a@b\u0003");
    await assert.rejects(p, PromptAbortedError);
    assert.equal(tty.raw, false, "raw mode restored after Ctrl-C");
  });

  test("TTY: SIGINT while prompting restores the terminal and aborts", async () => {
    const tty = new FakeTty();
    const proc = new FakeProc();
    const ask = createPrompter(tty, new Out(), proc);
    const p = ask("Email: ");
    proc.emit("SIGINT");
    await assert.rejects(p, PromptAbortedError);
    assert.equal(tty.raw, false, "raw mode restored on SIGINT");
  });

  test("piped input: exactly one line per prompt, in order, never echoed", async () => {
    const pipe = new FakePipe();
    const out = new Out();
    const ask = createPrompter(pipe, out);
    const first = ask("Email: ");
    pipe.emit("data", Buffer.from("a@b.co\r\nA@B.CO\n"));
    assert.equal(await first, "a@b.co");
    assert.equal(await ask("Confirm: "), "A@B.CO");
    assert.equal(out.text, "Email: Confirm: ", "labels only; no input echoed");
  });

  test("piped input: end of input without a line aborts", async () => {
    const pipe = new FakePipe();
    const ask = createPrompter(pipe, new Out());
    const p = ask("Email: ");
    pipe.emit("end");
    await assert.rejects(p, PromptAbortedError);
  });
});
