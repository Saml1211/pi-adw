import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { execFile, execFileSync, execSync, spawn } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";
const VERIFY_TIMEOUT_MS = Number(process.env.PI_ADW_VERIFY_TIMEOUT_MS) > 0 ? Number(process.env.PI_ADW_VERIFY_TIMEOUT_MS) : 300_000;

function resolveJevApiKey(): string | undefined {
  if (process.env.TYPESAFE_API_KEY?.trim()) {
    return process.env.TYPESAFE_API_KEY.trim();
  }
  try {
    const configPath = join(homedir(), ".pi/agent/pi-jev.json");
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      if (cfg.apiKey?.trim()) return cfg.apiKey.trim();
      if (cfg.apiKeyFile) {
        const keyFilePath = cfg.apiKeyFile.replace(/^~(?=$|\/)/, homedir());
        if (existsSync(keyFilePath)) {
          return readFileSync(keyFilePath, "utf8").trim();
        }
      }
    }
  } catch {}
  return undefined;
}

export interface AdwPipelineOptions {
  verifyCommand?: string;
}

export interface AdwPipelineResult {
  goal: string;
  scopeSize: string;
  riskLevel: number;
  testStatus: "pass" | "fail" | "skipped";
  diffSummary: string;
  jevReadiness?: number;
  reportMarkdown: string;
}

function safeExec(cmd: string, cwd: string, timeout = 5000): string {
  try {
    return execSync(cmd, { cwd, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

export async function runAdwScopeCheck(
  goal: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ scopeSize: string; riskLevel: number } | null> {
  const body = {
    state: `Goal: ${goal}`,
    model: JEV_MODEL,
    questions: {
      scope_size: {
        type: "choice",
        instructions: "What is the expected scope size of this engineering goal?",
        criteria: {
          small_fix: "Single-file or small targeted bug fix (< 30 lines)",
          medium_feature: "Multi-file feature or module addition",
          large_refactor: "Architectural overhaul, schema migration, or broad refactor",
        },
      },
      risk_level: {
        type: "noul",
        instructions: "Does this goal touch critical security, authentication, data persistence, or breaking changes?",
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(JEV_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as any;
    const answers = json?.answers;
    if (!answers) return null;

    const allowedScopes = ["small_fix", "medium_feature", "large_refactor"];
    const scopeRaw = answers.scope_size?.choice;
    const scopeSize = allowedScopes.includes(scopeRaw) ? scopeRaw : "small_fix";

    const riskRaw = answers.risk_level?.noul;
    const riskLevel = typeof riskRaw === "number" && Number.isFinite(riskRaw) ? riskRaw : 0.2;

    return { scopeSize, riskLevel };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function detectVerificationCommand(cwd: string): string | undefined {
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (pkg.scripts?.test) {
        if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) {
          return "bun run test";
        }
        return "npm test";
      }
    } catch {}
  }
  if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test";
  if (existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "pyproject.toml"))) {
    return "python3 -m pytest";
  }
  return undefined;
}

export interface BoundedResult { code: number | null; out: string; timedOut: boolean; aborted: boolean; escaped: boolean; strays: boolean; foreign: boolean }
const win = process.platform === "win32";

// Run a shell command in its own process group; on timeout/abort kill the WHOLE group (TERM, then
// KILL after 2 s), so descendants can't outlive it and a timed-out command can never count as a pass.
// A descendant that left the group (setsid) and holds our pipes would block 'close' forever, so the
// call also settles 5 s after the first kill signal no matter what, closing its pipes and reporting escaped: true.
// A command that exits normally but leaves background processes in its group (pipes closed, so 'close'
// still fires) has them killed too, reported as strays: true.
// A signal is only sent to a group we can prove is ours (see keepAnchor); a group that outlived its leader
// without that proof is left alone and reported as foreign: true.
// On native Windows there are no process groups: bash is Pi's configured shell (never WSL's bash.exe), the
// tree is killed with `taskkill /F /T` for both stages, and strays are not detected.
// ponytail: taskkill /T cannot reach processes that left the tree (Pi issue #9129); the 5 s settle still bounds the call.
// ponytail: duplicated from pi-cmux-race (separate repos); setsid escapees are reported, not hunted down.
// Pi's project-trust rule, read-only: the nearest trust.json entry for the project or an ancestor decides.
// ponytail: a trust decision Pi holds only in memory (this session, --trust-project) is invisible here, so that
// project's settings are ignored; upgrade path is passing ctx.isProjectTrusted() down from the tool call.
const projectTrusted = (agentDir: string, cwd: string): boolean => {
  try {
    const trust = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"));
    for (let d = realpathSync(resolvePath(cwd)); ; d = dirname(d)) {
      if (typeof trust[d] === "boolean") return trust[d];
      if (dirname(d) === d) return false;
    }
  } catch { return false; }
};
// The shell Pi itself would use: Pi's merged global + (trusted) project settings, shellPath normalised.
async function windowsShellConfig() {
  const pi: any = await import("@earendil-works/pi-coding-agent");
  let shellPath: string | undefined;
  try {
    const agentDir = pi.getAgentDir(), cwd = process.cwd();
    shellPath = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: projectTrusted(agentDir, cwd) }).getShellPath();
  } catch {}
  const sh = pi.getShellConfig(shellPath);
  if (sh.commandTransport === "stdin") throw new Error("only WSL bash found; install Git for Windows or set shellPath in Pi settings.json");
  const commandKey = sh.commandTransport === "env" ? pi.SHELL_COMMAND_ENV_VAR : undefined;
  if (sh.commandTransport === "env" && !commandKey) throw new Error("Pi did not export its shell command environment key");
  return { shell: sh.shell as string, args: sh.args as string[], commandKey: commandKey as string | undefined };
}
export async function winShell(): Promise<string> {
  return (await windowsShellConfig()).shell;
}
// Pids in process group pgid, never the leader itself (its pid IS the id, so a recycled group would match it); [] if ps fails.
const groupMembers = (pgid: number): number[] => {
  try {
    return execFileSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, g]) => g === pgid && p !== pgid).map(([p]) => p);
  } catch { return []; }
};
// Ownership anchor: a group id is only recycled once the group is empty, so while a member we saw in the group
// is still in it, it is the same group. Returns the refreshed member list, or null when that cannot be shown.
// ponytail: a member pid recycled into a recycled group would fool this; needs two pid wraps inside one cleanup.
const keepAnchor = (anchor: number[], pgid: number): number[] | null => {
  const now = groupMembers(pgid);
  return now.some((p) => anchor.includes(p)) ? now : null;
};
export async function runBounded(cmd: string, o: { cwd: string; timeoutMs: number; signal?: AbortSignal; maxBytes?: number }): Promise<BoundedResult> {
  const none = (out: string, aborted: boolean): BoundedResult => ({ code: null, out, timedOut: false, aborted, escaped: false, strays: false, foreign: false });
  if (o.signal?.aborted) return none("", true); // already cancelled: never start it
  let launch: { shell: string; args: string[]; commandKey?: string } = { shell: "bash", args: ["-c"] };
  if (win) try { launch = await windowsShellConfig(); } catch (e: any) { return none(`runBounded: ${e?.message ?? e}`, false); }
  if (o.signal?.aborted) return none("", true); // cancelled while the shell was resolved (no await between here and spawn)
  const { shell, args, commandKey } = launch;
  // Modern Pi uses env transport for Windows Bash because long argv can execute only a prefix.
  // Use the host's runner too (it unsets this variable before executing the test command).
  return new Promise((resolve) => {
    const child = spawn(shell, commandKey ? args : [...args, cmd], {
      cwd: o.cwd, detached: !win, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: commandKey ? { ...process.env, [commandKey]: cmd } : undefined,
    });
    const max = o.maxBytes ?? 10 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let bytes = 0, truncated = false;
    const add = (b: Buffer) => {
      const room = max - bytes;
      if (room <= 0) { truncated = true; return; }
      const part = b.length > room ? b.subarray(0, room) : b;
      if (part.length < b.length) truncated = true;
      chunks.push(part);
      bytes += part.length;
    };
    child.stdout!.on("data", add);
    child.stderr!.on("data", add);
    let timedOut = false, aborted = false, escaped = false, foreign = false, done = false;
    let killTimer: NodeJS.Timeout | undefined, settleTimer: NodeJS.Timeout | undefined;
    const reaped = () => child.exitCode !== null || child.signalCode !== null;
    // While our leader is unreaped its pid (= the group id) cannot be recycled. Once it is reaped, the members
    // seen at that moment anchor the group: remembered at 'exit' and re-proven before every signal.
    let anchor: number[] = [];
    child.on("exit", () => { if (!win && groupAlive(child.pid!)) anchor = groupMembers(child.pid!); });
    const mine = () => {
      if (!reaped()) return true;
      const kept = keepAnchor(anchor, child.pid!);
      if (kept) anchor = kept;
      return !!kept;
    };
    const group = (sig: NodeJS.Signals) => {
      if (win) { if (!reaped()) execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true }, () => {}); return; }
      if (mine()) { try { process.kill(-child.pid!, sig); } catch {} }
      else if (groupAlive(child.pid!)) foreign = true;
    };
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      o.signal?.removeEventListener("abort", onAbort);
      // Members left in the group: the id cannot be reused while they live, so it is ours if the anchor holds.
      const live = !win && groupAlive(child.pid!);
      const ours = live && mine();
      const strays = ours && !killTimer;
      if (killTimer) { clearTimeout(killTimer); group("SIGKILL"); } // sweep stragglers still in the group
      else if (live && !ours) foreign = true;
      const result = () => ({ code, out: Buffer.concat(chunks).toString("utf8") + (truncated ? "\n… (output truncated)" : ""), timedOut, aborted, escaped, strays, foreign });
      if (!strays) return resolve(result());
      group("SIGTERM");
      setTimeout(() => { group("SIGKILL"); resolve(result()); }, 500);
    };
    const stop = () => {
      group("SIGTERM");
      killTimer ??= setTimeout(() => group("SIGKILL"), 2000);
      settleTimer ??= setTimeout(() => {
        escaped = true;
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish(child.exitCode);
      }, 5000);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, o.timeoutMs));
    const onAbort = () => { aborted = true; stop(); };
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => { chunks.push(Buffer.from(String(e))); });
    child.on("close", (code) => finish(code));
  });
}

const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

export async function executeAdwPipeline(
  goal: string,
  opts: AdwPipelineOptions = {},
  cwd = process.cwd(),
  ctx?: ExtensionContext,
  signal?: AbortSignal,
): Promise<AdwPipelineResult> {
  const apiKey = resolveJevApiKey();
  const effectiveSignal = signal || ctx?.signal;

  // 1. Prime & Scope Phase
  let scopeSize = "small_fix";
  let riskLevel = 0.2;
  if (apiKey) {
    const scope = await runAdwScopeCheck(goal, apiKey, effectiveSignal);
    if (scope) {
      scopeSize = scope.scopeSize;
      riskLevel = scope.riskLevel;
    }
  }

  // 2. Planning (Ponytail Senior Dev Constraints)
  const branch = safeExec("git branch --show-current || git rev-parse --abbrev-ref HEAD", cwd) || "unknown";
  const verifyCmd = opts.verifyCommand || detectVerificationCommand(cwd);

  // No compaction here: ctx.compact() aborts the running agent, which would discard this
  // tool's report and stall the run. Context management belongs to self-compact.

  // 3. Verification (pass | fail | skipped). verifyCmd is a shell command string by design
  // ("npm test", "cargo test"), the same trust level as the agent's own bash tool.
  let testStatus: "pass" | "fail" | "skipped" = "skipped";
  let testOutput = "";
  const cleanupNotes: string[] = []; // reported whatever the verdict: a PASS must not hide them
  if (verifyCmd) {
    // async (Pi stays responsive); own process group so timeout/abort kills descendants too.
    // Timeout and abort are tracked independently of the exit code: neither can ever be a pass.
    const r = await runBounded(verifyCmd, { cwd, timeoutMs: VERIFY_TIMEOUT_MS, signal: effectiveSignal });
    testStatus = r.code === 0 && !r.timedOut && !r.aborted ? "pass" : "fail";
    const escaped = r.escaped ? "; a descendant escaped the group and may still be running" : "";
    // header first, output tail after: a long log must not push the timeout/escape notice out of the report
    const tail = r.out.slice(-1400);
    testOutput = r.timedOut
      ? `Timed out after ${VERIFY_TIMEOUT_MS / 1000}s (process group killed${escaped})\n${tail}`
      : r.aborted
      ? `Aborted (process group killed${escaped})\n${tail}`
      : tail;
    if (r.strays) cleanupNotes.push("the verify command left background processes behind; they were killed");
    if (r.foreign) cleanupNotes.push("a process group left by the verify command could not be proven ours, so it was not signalled and may still be running");
  }

  // 5. Harvest & Diff Summary (both staged and unstaged)
  const unstaged = safeExec("git diff --stat", cwd);
  const staged = safeExec("git diff --cached --stat", cwd);
  const diffParts: string[] = [];
  if (staged) diffParts.push(`Staged:\n${staged}`);
  if (unstaged) diffParts.push(`Unstaged:\n${unstaged}`);
  const diffSummary = diffParts.join("\n\n") || "No git changes detected";

  // 6. TypeSafe Jev Readiness Check
  let jevReadiness: number | undefined;
  if (apiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const body = {
        state: `Goal: ${goal}\nVerification: ${testStatus}\nDiff: ${diffSummary.slice(0, 1000)}`,
        model: JEV_MODEL,
        questions: {
          ready_for_review: {
            type: "noul",
            instructions: "Is this change verified, clean, and ready for code review?",
          },
        },
      };
      const res = await fetch(JEV_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: effectiveSignal ? AbortSignal.any([controller.signal, effectiveSignal]) : controller.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        const noul = json?.answers?.ready_for_review?.noul;
        if (typeof noul === "number" && Number.isFinite(noul)) {
          jevReadiness = noul;
        }
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }

  const statusLabel =
    testStatus === "pass"
      ? "✅ PASS"
      : testStatus === "fail"
      ? "❌ FAIL"
      : "⚠️ SKIPPED (No test runner detected)";

  const sections: string[] = [
    `### 🏭 AI Developer Workflow (ADW) Report`,
    `- **Goal:** ${goal}`,
    `- **Scope Classification:** \`${scopeSize}\` | **Risk Level:** ${Math.round(riskLevel * 100)}%`,
    `- **Branch:** \`${branch}\``,
    `- **Verification (${verifyCmd || "none"}):** ${statusLabel}`,
  ];

  for (const note of cleanupNotes) sections.push(`- ⚠️ **Cleanup:** ${note}`);

  if (jevReadiness !== undefined) {
    sections.push(`- **Jev Readiness Score:** ${Math.round(jevReadiness * 100)}% confidence`);
  }

  sections.push(`\n**Diff Stat:**\n\`\`\`\n${diffSummary}\n\`\`\``);

  if (testStatus === "fail" && testOutput) {
    sections.push(`\n**Test Failures:**\n\`\`\`\n${testOutput}\n\`\`\``);
  }

  return {
    goal,
    scopeSize,
    riskLevel,
    testStatus,
    diffSummary,
    jevReadiness,
    reportMarkdown: sections.join("\n"),
  };
}

export default function (pi: ExtensionAPI) {
  // 1. Tool: adw (conforming to Pi's 5-argument execute signature)
  pi.registerTool({
    name: "adw",
    label: "ADW Verification Gate",
    description:
      "Preflight/verification gate for a goal: TypeSafe Jev scope & risk classification, runs the verify command (auto-detected from package.json / Cargo.toml / pytest if omitted), reports staged+unstaged diff stat and a Jev review-readiness score. It does not plan or edit code.",
    promptSnippet: "Use adw before declaring a goal done: it runs the tests and scores review readiness.",
    parameters: Type.Object({
      goal: Type.String({ description: "The feature, bug fix, or refactor goal to execute" }),
      verifyCommand: Type.Optional(
        Type.String({ description: "Optional test verification command (auto-detected if omitted)" }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const effectiveCtx: ExtensionContext | undefined = ctx || (signal && (signal as any).cwd ? (signal as any) : undefined);
      const effectiveSignal: AbortSignal | undefined = signal instanceof AbortSignal ? signal : effectiveCtx?.signal;

      effectiveCtx?.ui?.notify?.(`[pi-adw] Initiating software factory cycle: "${params.goal.slice(0, 35)}..."`, "info");
      const result = await executeAdwPipeline(
        params.goal,
        { verifyCommand: params.verifyCommand },
        effectiveCtx?.cwd || process.cwd(),
        effectiveCtx,
        effectiveSignal,
      );

      return {
        content: [{ type: "text", text: result.reportMarkdown }],
      };
    },
  });

  // 2. Slash Command: /adw <goal>
  pi.registerCommand("adw", {
    description: "Run the ADW verification gate (Jev scope, tests, diff stat, readiness) against a goal",
    handler: async (args, ctx) => {
      const goal = args?.trim();
      if (!goal) {
        ctx.ui?.notify?.("Usage: /adw <goal description>", "warning");
        return;
      }

      ctx.ui?.notify?.(`[pi-adw] Running ADW cycle for: ${goal}`, "info");
      const result = await executeAdwPipeline(goal, {}, ctx.cwd || process.cwd(), ctx);
      ctx.ui?.notify?.(
        `[pi-adw] Cycle finished: ${result.testStatus} (${result.scopeSize})`,
        result.testStatus === "fail" ? "error" : "info",
      );
      // The full report was previously dropped; put it in the transcript (no new turn).
      pi.sendMessage({ customType: "adw-report", content: result.reportMarkdown, display: true });
    },
  });
}
