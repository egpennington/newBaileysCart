/**
 * WP-D (R5 §3.2, CM-WPD-R4-06): non-echoing email prompt for the operator tools.
 *
 * The email address never appears on argv (process list, shell history, transcripts), is never
 * echoed to the terminal, and is never written to stdout, stderr, a file or a log.
 *
 * TTY: the prompt label goes to the output stream (stderr); the terminal is put in raw mode with echo
 * off BEFORE any byte is read; typed bytes are buffered and never written back (no masking characters
 * either); Enter ends the line; Backspace edits the buffer; Ctrl-C or Ctrl-D aborts. Raw mode is
 * restored on completion, on abort, and on SIGINT/SIGTERM/exit.
 *
 * Non-TTY (piped input): exactly one line per prompt from the input stream, never echoed.
 */

export interface PromptInputStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data" | "end", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data" | "end", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface PromptOutputStream {
  write(text: string): unknown;
}

export interface PromptProcessHooks {
  once(event: "SIGINT" | "SIGTERM" | "exit", listener: () => void): unknown;
  removeListener(event: "SIGINT" | "SIGTERM" | "exit", listener: () => void): unknown;
}

export class PromptAbortedError extends Error {
  readonly code = "PROMPT_ABORTED";
  constructor() {
    super("PROMPT_ABORTED");
  }
}

const MAX_LINE = 320; // longer than any valid address (EMAIL pattern: 64 + 1 + 255)

/** One prompter per process: keeps unread piped input between successive prompts (exactly one line each). */
export function createPrompter(input: PromptInputStream, output: PromptOutputStream, proc?: PromptProcessHooks) {
  let pending = ""; // non-TTY only: bytes read past the end of the previous line
  let ended = false;

  return async function ask(label: string): Promise<string> {
    output.write(label);
    return input.isTTY === true && typeof input.setRawMode === "function" ? askTty() : askPiped();
  };

  function askTty(): Promise<string> {
    const setRaw = input.setRawMode!.bind(input);
    setRaw(true); // echo off before the first byte can arrive
    return new Promise<string>((resolve, reject) => {
      let buf = "";
      const restore = () => {
        input.removeListener("data", onData);
        try {
          setRaw(false);
        } catch {
          /* terminal already gone */
        }
        input.pause();
        if (proc) for (const s of ["SIGINT", "SIGTERM", "exit"] as const) proc.removeListener(s, onSignal);
      };
      const onSignal = () => {
        restore();
        reject(new PromptAbortedError());
      };
      const onData = (chunk: Buffer | string) => {
        for (const ch of typeof chunk === "string" ? chunk : chunk.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            restore();
            output.write("\n"); // end the prompt line; nothing of the input is written
            resolve(buf);
            return;
          }
          if (ch === "\u0003" || ch === "\u0004") {
            restore();
            output.write("\n");
            reject(new PromptAbortedError());
            return;
          }
          if (ch === "\u007f" || ch === "\b") {
            buf = buf.slice(0, -1);
            continue;
          }
          if (ch < " ") continue; // ignore other control bytes
          if (buf.length >= MAX_LINE) continue;
          buf += ch;
        }
      };
      if (proc) for (const s of ["SIGINT", "SIGTERM", "exit"] as const) proc.once(s, onSignal);
      input.on("data", onData);
      input.resume();
    });
  }

  function takeLine(): string | null {
    const i = pending.search(/\r?\n/);
    if (i < 0) return null;
    const line = pending.slice(0, i);
    pending = pending.slice(pending[i] === "\r" ? i + 2 : i + 1);
    return line;
  }

  function askPiped(): Promise<string> {
    const ready = takeLine();
    if (ready !== null) return Promise.resolve(ready.slice(0, MAX_LINE));
    if (ended) return Promise.reject(new PromptAbortedError());
    return new Promise<string>((resolve, reject) => {
      const done = (fn: () => void) => {
        input.removeListener("data", onData);
        input.removeListener("end", onEnd);
        input.pause();
        fn();
      };
      const onData = (chunk: Buffer | string) => {
        pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const line = takeLine();
        if (line !== null) done(() => resolve(line.slice(0, MAX_LINE)));
      };
      const onEnd = () => {
        ended = true;
        const rest = pending;
        pending = "";
        done(() => (rest.length > 0 ? resolve(rest.slice(0, MAX_LINE)) : reject(new PromptAbortedError())));
      };
      input.on("data", onData);
      input.on("end", onEnd);
      input.resume();
    });
  }
}
