#!/usr/bin/env node
import "./warnings.js";
import { Command, CommanderError } from "commander";
import chalk from "chalk";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "readline/promises";
import { createCLI, formatGroupedHelp } from "./cli.js";
import { stopP2P } from "./nodeConnection.js";
import { destroyProviders } from "./rpcRegistry.js";
import {
  out,
  errMsg,
  detectOutputFormat,
  outputFormatConflict,
  type ErrorCode,
} from "./output.js";

/** Shared message for a rejected ambiguous --output-format invocation. */
const OUTPUT_FORMAT_CONFLICT_MSG =
  "Conflicting --output-format values: specify it at most once (got both 'human' and 'json').";

let program: Command;
const supportedCommands: string[] = [];
// Canonical command names only (no aliases) — used for TAB completion so the
// REPL does not offer near-duplicate British/American alias pairs
// (e.g. listFavouriteNodes / listFavoriteNodes). Aliases stay valid to type
// and run because `supportedCommands` (above) still includes them.
const completionCommands: string[] = [];

/** Map a thrown error to a best-effort ErrorCode for the JSON envelope. */
function codeForError(error: unknown): ErrorCode {
  const msg = errMsg(error);
  if (msg.startsWith("No Ocean Node set")) return "NO_NODE";
  if (error instanceof CommanderError) return "INVALID_ARGUMENT";
  if (typeof (error as { httpStatus?: unknown })?.httpStatus === "number")
    return "NODE_ERROR";
  if (/not an admin/i.test(msg)) return "NOT_OWNER";
  return "UNKNOWN";
}

/**
 * Prepare commander for REPL use: make it throw instead of calling process.exit
 * on errors / help / version, and colorize its own error output (e.g. "missing
 * required argument"). Both must be applied to every subcommand, not just the
 * root program: a subcommand parse error is raised and written by the subcommand
 * itself, which would otherwise kill the REPL and print an uncolored message.
 */
function configureForLoop(cmd: Command): void {
  cmd.exitOverride();
  cmd.configureOutput({
    outputError: (str, write) => write(chalk.red(str)),
  });
  for (const sub of cmd.commands) configureForLoop(sub);
}

/**
 * Split a command line into tokens while honoring single/double quotes, so that
 * JSON arguments (e.g. startCompute resources/datasets) survive intact. Runs of
 * whitespace collapse and produce no empty tokens.
 */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let hasContent = false;

  for (const ch of line) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasContent = true;
    } else if (ch === " " || ch === "\t") {
      if (hasContent) {
        tokens.push(current);
        current = "";
        hasContent = false;
      }
    } else {
      current += ch;
      hasContent = true;
    }
  }
  if (hasContent) tokens.push(current);
  return tokens;
}

/**
 * Strip an optional leading `npm run cli` or `ocean-cli` prefix so that a pasted
 * example command (from either the contributor docs or the global-install docs)
 * behaves identically to the bare command form.
 */
function stripNpmPrefix(tokens: string[]): string[] {
  if (tokens[0] === "npm" && tokens[1] === "run" && tokens[2] === "cli") {
    return tokens.slice(3);
  }
  if (tokens[0] === "ocean-cli") {
    return tokens.slice(1);
  }
  return tokens;
}

/**
 * Run a single already-tokenized command through commander. `from: 'user'`
 * tells commander the tokens are raw user args (no node/script prefix), so bare
 * start and initial-command start behave identically. Errors never terminate the
 * REPL: commander parse errors / help / version already write their own output,
 * so only unexpected runtime (action) errors are surfaced here.
 */
async function runTokens(tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;

  const commandName = tokens[0];
  // Give every REPL command its own output scope. The preAction hook calls
  // out.begin() again for commands that reach an action (idempotent); this also
  // covers the paths that never reach it (unknown command, parse error).
  out.begin(detectOutputFormat(tokens), commandName);

  // Reject an ambiguous --output-format (both 'human' and 'json') rather than letting
  // argument order decide. Done before commander parses so no command output is produced.
  if (outputFormatConflict(tokens)) {
    out.fail("INVALID_ARGUMENT", OUTPUT_FORMAT_CONFLICT_MSG);
    out.end();
    return;
  }

  // Let commander handle option-style tokens (e.g. --help, --version); only
  // reject unknown command names.
  if (
    !commandName.startsWith("-") &&
    !supportedCommands.includes(commandName)
  ) {
    out.fail(
      "INVALID_ARGUMENT",
      `Invalid option: ${commandName}. Type 'help' to see the available commands.`,
    );
    out.end();
    return;
  }

  try {
    await program.parseAsync(tokens, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      // --help / --version print text and exit 0 — they are not errors. Suppress the
      // JSON envelope (text-only output) instead of recording a bogus failure.
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.version" ||
        error.exitCode === 0
      ) {
        out.suppressEnvelope();
      } else if (out.isJson()) {
        // commander already printed it (human/stderr). In JSON mode, record it so
        // the envelope is ok:false — but don't re-print it.
        out.fail(codeForError(error), errMsg(error), error);
      }
    } else {
      out.fail(codeForError(error), `Command error: ${errMsg(error)}`, error);
    }
  } finally {
    // Emit the JSON envelope (if any) and reset the scope for the next command.
    // The REPL keeps running regardless, so process.exitCode is left untouched.
    out.end();
  }
}

const PROMPT =
  "Enter command ('exit' | 'quit' | ESC or CTRL-C to terminate):\n";

/**
 * Discard whatever the user typed while a command was running and no prompt was visible.
 *
 * A command can run for a long time (a DHT search, a chain call, an interactive enquirer
 * wizard), during which the REPL's readline is paused and the terminal buffers every
 * keystroke. Left in place, that blind type-ahead is delivered to the REPL the moment it
 * resumes — so an impatient key-mash, an up-arrow+enter recalling the previous command, or a
 * line an enquirer wizard fed back re-runs a command the user never meant to submit (e.g.
 * re-launching the search wizard). Draining first makes every command one the user actually
 * saw the prompt for and typed.
 *
 * Must be async: on a TTY, buffered input is delivered through asynchronous `data` events, not
 * synchronous `read()` — a `read()` loop returns null and drains nothing. So we briefly put
 * the stream in flowing mode, swallow whatever `data` arrives, then pause again.
 *
 * TTY-only: piped stdin (tests, scripts) is never drained, so scripted input is untouched.
 */
const INPUT_FLUSH_MS = 80;
async function discardBufferedInput(): Promise<void> {
  if (!input.isTTY) return;
  await new Promise<void>((resolve) => {
    const onData = (): void => {
      /* swallow buffered keystrokes */
    };
    input.on("data", onData);
    input.resume();
    setTimeout(() => {
      input.pause();
      input.off("data", onData);
      resolve();
    }, INPUT_FLUSH_MS);
  });
}

/**
 * Tab-completion for the command name (the first token only). readline completes
 * to the longest common prefix of the matches, or lists them when there is more
 * than one. Returns all known commands when the line is still empty.
 */
function completer(line: string): [string[], string] {
  // Only complete the command name, not its arguments.
  if (line.includes(" ")) return [[], line];
  const hits = completionCommands
    .filter((name) => name.startsWith(line))
    .sort();
  return [hits, line];
}

/**
 * Read commands from stdin until the user exits or input is exhausted (EOF).
 *
 * Two shapes, because an interactive terminal and a pipe have opposite needs:
 *
 * - Interactive (TTY): a fresh readline interface per prompt, fully closed around command
 *   execution. This matters because a command may open its OWN stdin reader — notably the
 *   enquirer search wizard — and a persistent readline keeps its `data`/`keypress` listeners
 *   attached even when paused, so it competes for keystrokes and captures blind type-ahead (or
 *   a line the wizard fed back) into its queue, which then replays as a command. Closing it
 *   first gives the command exclusive stdin; the async flush after runs with no reader
 *   attached, so anything typed blind is actually discarded instead of re-run.
 * - Piped (scripts/tests): a single persistent interface consumed via its async iterator, so
 *   backpressure is respected and no buffered line is dropped — recreating per prompt would
 *   silently discard piped input beyond the first line. No drain (there is no blind wait).
 */
async function runLoop(): Promise<void> {
  if (input.isTTY) {
    await runInteractiveLoop();
  } else {
    await runPipedLoop();
  }
}

/** REPL for an interactive terminal. See runLoop for why the interface is recreated per line. */
async function runInteractiveLoop(): Promise<void> {
  // Drop any type-ahead buffered while the initial argv command ran (before any readline
  // existed), so a blind key-mash during a slow first command doesn't replay as a command.
  await discardBufferedInput();

  // Command history is carried across prompts even though the interface is recreated each
  // time: readline references (does not copy) this array as its history and mutates it in
  // place on each committed line, so passing the same array back preserves ↑/↓ recall.
  let history: string[] = [];

  for (;;) {
    const rl = createInterface({ input, output, completer, history });
    // Escape exits the REPL (Ctrl-C terminates via SIGINT; `exit`/`quit`/`\q`/EOF also work).
    const onKeypress = (_str: string, key?: { name?: string }): void => {
      if (key?.name === "escape") {
        output.write("\n");
        rl.close();
      }
    };
    input.on("keypress", onKeypress);
    rl.setPrompt(PROMPT);
    rl.prompt();

    // Resolve on the first line, or null when the interface closes (EOF or Escape).
    const rawLine = await new Promise<string | null>((resolve) => {
      rl.once("line", (l) => resolve(l));
      rl.once("close", () => resolve(null));
    });
    // Re-capture the history array in case readline swapped in a new one (it normally mutates
    // the passed array in place, but this keeps recall correct regardless).
    history = (rl as unknown as { history?: string[] }).history ?? history;
    input.off("keypress", onKeypress);
    rl.close();

    if (rawLine === null) break; // EOF or Escape
    const line = rawLine.trim();
    if (line === "quit" || line === "exit" || line === "\\q") break;
    if (line === "") continue;

    const tokens = stripNpmPrefix(tokenize(line));
    // The interface is closed, so a command's own prompt (the enquirer wizard) and the flush
    // below both get exclusive, un-intercepted stdin.
    await runTokens(tokens);
    await discardBufferedInput();
  }
}

/** REPL for piped stdin (scripts/tests). Persistent interface; see runLoop. */
async function runPipedLoop(): Promise<void> {
  const rl = createInterface({ input, output, completer });
  rl.setPrompt(PROMPT);
  rl.prompt();
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line === "quit" || line === "exit" || line === "\\q") break;
      if (line === "") {
        rl.prompt();
        continue;
      }
      const tokens = stripNpmPrefix(tokenize(line));
      rl.pause();
      await runTokens(tokens);
      rl.resume();
      rl.prompt();
    }
  } finally {
    rl.close();
  }
}

/**
 * Wait until everything written to stdout/stderr has actually been handed over, so a
 * forced process.exit() cannot truncate it. Writing an empty chunk queues the callback
 * behind any pending writes on the stream.
 */
async function flushOutput(): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((resolve) => {
          if (stream.writableLength === 0) return resolve();
          stream.write("", () => resolve());
        }),
    ),
  );
}

async function main(): Promise<void> {
  try {
    program = await createCLI();
    for (const command of program.commands) {
      completionCommands.push(command.name());
      supportedCommands.push(command.name());
      // aliases() (plural): alias() would only ever return the first one.
      const aliases = command.aliases();
      supportedCommands.push(...aliases);
    }

    // Handle help/version flags without initializing a signer, and exit so
    // they print once and never drop into the REPL below. createCLI() already
    // skips env validation for these invocations. The bare positional forms
    // `help`/`h` are treated the same as `--help` (print and exit) to match
    // createCLI()'s configuration-free behavior; `help <command>` still routes
    // to the registered help command below.
    const cmdTokens = process.argv.slice(2);
    const isBareHelp =
      cmdTokens.length === 1 &&
      (cmdTokens[0] === "help" || cmdTokens[0] === "h");
    if (
      process.argv.includes("--help") ||
      process.argv.includes("-h") ||
      isBareHelp
    ) {
      // Help is human-only text in both formats. Write straight to stdout so it is
      // unaffected by the JSON safety net (which rebinds console.log to stderr).
      process.stdout.write(formatGroupedHelp(program) + "\n");
      return;
    }
    if (process.argv.includes("--version") || process.argv.includes("-V")) {
      if (detectOutputFormat(process.argv.slice(2)) === "json") {
        out.begin("json", "version");
        out.result({ version: program.version() });
        out.end();
      } else {
        console.log(program.version());
      }
      return;
    }

    if (process.env.AVOID_LOOP_RUN === "true") {
      // Reject an ambiguous --output-format before running the command (createCLI already
      // opened the scope; its startup lines go to stderr in JSON mode, so stdout stays a
      // single clean document — the rejection envelope).
      if (outputFormatConflict(process.argv.slice(2))) {
        out.fail("INVALID_ARGUMENT", OUTPUT_FORMAT_CONFLICT_MSG);
        if (!out.end()) process.exitCode = 1;
        return;
      }
      // One shot. In JSON mode make commander throw (exitOverride) instead of
      // calling process.exit() itself on a bad option, so the error reaches the
      // catch below and the envelope is still emitted.
      if (detectOutputFormat(process.argv.slice(2)) === "json") {
        configureForLoop(program);
      }
      try {
        await program.parseAsync(process.argv);
      } catch (error) {
        out.fail(codeForError(error), `Program Error: ${errMsg(error)}`, error);
      }
      // A failed command exits non-zero in one-shot mode, both formats (D3).
      if (!out.end()) process.exitCode = 1;
      return;
    }

    // In loop mode, commander must throw (not exit) on any error so a bad
    // command never terminates the REPL, and its errors are colorized.
    configureForLoop(program);

    // Run the initial command passed on argv once (if any), surfacing errors.
    // When started with no command at all, show the help menu up front so the
    // user sees what's available instead of facing a bare prompt.
    const initialTokens = process.argv.slice(2);
    if (initialTokens.length > 0) {
      await runTokens(initialTokens);
    } else {
      console.log(formatGroupedHelp(program));
    }

    // Then loop on stdin until the user exits or input is exhausted.
    await runLoop();
  } catch (error) {
    out.fail(codeForError(error), `Program Error: ${errMsg(error)}`, error);
    out.end();
    // Flush before exiting: process.exit() discards whatever a piped stdout/stderr
    // still has buffered, which could swallow the message just written. Exiting
    // here (rather than falling through to the finally) keeps failures immediate —
    // the process is going away, so libp2p needs no orderly shutdown.
    await destroyProviders();
    await flushOutput();
    process.exit(1);
  } finally {
    // Once libp2p has started the process can no longer end on its own: stopping
    // it cleanly still leaves a MessagePort holding the event loop open. So stop
    // it and, if it had been running, exit explicitly — after draining stdout,
    // since a piped stdout (tests, scripts) can still hold buffered output that
    // process.exit() would discard. Reached on every non-throwing path out of the
    // try above; when nothing was started, Node exits on its own and drains the
    // streams as part of that.
    // Providers hold poller timers that also keep the event loop alive — tear them
    // down too, the same class of problem as the libp2p MessagePort below.
    await destroyProviders();
    if (await stopP2P()) {
      await flushOutput();
      process.exit(process.exitCode ?? 0);
    }
  }
}

main();
