// One job of a workflow, for one matrix combination, compiled into the bash program a worker runs
// (outrun/README.md "outrun run"): the steps in order, as GitHub's runner runs them on Linux. What the
// CLI knows when the job starts (github, inputs, matrix, needs, strategy) is evaluated here; what only
// the running job knows (a step's outputs and outcome, the env) is read by the program as it runs:
// `$GITHUB_ENV`, `$GITHUB_OUTPUT` and `$GITHUB_PATH` written by each step, each step's `if:` decided
// from the job's status so far (its value for each status computed here), `continue-on-error`,
// `timeout-minutes`, `defaults.run`, `shell`, `working-directory`, and the job's outputs. Its result,
// `$OUTRUN_RUN_RESULT` (`{outputs, steps: [{name, outcome, conclusion, ms, load?}]}`), is what the CLI
// reads back; `load`: the VM's CPU (permille of its `cpus`, mean and peak) and memory (MB, peak and
// total) sampled each second during the step, also printed in the job's log after the step.
import { condition, evaluate, ExprError, type Node, type Scope, template, toText, type Value } from "./expr.ts";
import { type Job, readsRuntime, runtimeRef, shellCommand, type Workflow } from "./workflow.ts";

const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
type Raw = { readonly [key: string]: unknown };
const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

// A string whose `${{ }}` the job resolves as it runs, as one bash word: its literal text quoted, each
// runtime reference read where it stands, the rest evaluated now.
const word = (text: string, scope: Scope): string => {
  const parts = template(text);
  if (parts.length === 0) return "''";
  return parts
    .map((part) => {
      if (!("expr" in part)) return q(part.text);
      const ref = runtimeRef(part.expr);
      if (ref) return refWord(ref);
      return q(toText(evaluate(part.expr, scope)));
    })
    .join("");
};

// A mapping of env values (workflow, job or step), evaluated now.
const envOf = (raw: unknown, scope: Scope): [string, string][] =>
  isObject(raw)
    ? Object.entries(raw).map(([key, value]) => [key, typeof value === "string" ? toText(evaluateText(value, scope)) : toText(value as Value)])
    : [];
const evaluateText = (text: string, scope: Scope): Value => {
  const parts = template(text);
  if (parts.length === 1 && "expr" in parts[0]! && text.trim().startsWith("${{") && text.trim().endsWith("}}")) return evaluate(parts[0].expr, scope);
  return parts.map((part) => ("expr" in part ? toText(evaluate(part.expr, scope)) : part.text)).join("");
};

const defaultsOf = (raw: unknown) => (isObject(raw) && isObject(raw.run) ? raw.run : {});

// A step's `if:` under each status of the job so far: a bash test of whether it runs after success,
// after a failure. What reads steps or env is decided as the job runs (stepCondition), the rest now.
const runsWhen = (node: Node, scope: Scope) => ({
  success: testOf(stepCondition(node, { ...scope, status: "success" })),
  failure: testOf(stepCondition(node, { ...scope, status: "failure" })),
});
type Decided = { readonly value: boolean } | { readonly test: string };
const testOf = (d: Decided) => ("test" in d ? d.test : String(d.value));
// The shape workflow.ts `runtimeConditionProblem` admits: a whole reference (its truthiness, a string
// being true when not empty), == or != between references and string literals (GitHub compares
// strings ignoring case), under !, && and ||.
const stepCondition = (node: Node, scope: Scope): Decided => {
  if (!readsRuntime(node)) return { value: truthyOf(evaluate(node, scope)) };
  const ref = runtimeRef(node);
  if (ref) return { test: `[ -n ${refWord(ref)} ]` };
  if (node.kind === "not") {
    const inner = stepCondition(node.operand, scope);
    return "test" in inner ? { test: `! { ${inner.test}; }` } : { value: !inner.value };
  }
  if (node.kind === "binary" && (node.op === "&&" || node.op === "||")) {
    const left = stepCondition(node.left, scope);
    const right = stepCondition(node.right, scope);
    if ("value" in left) return node.op === "&&" ? (left.value ? right : left) : left.value ? left : right;
    if ("value" in right) return node.op === "&&" ? (right.value ? left : right) : right.value ? right : left;
    return { test: `{ ${left.test}; } ${node.op} { ${right.test}; }` };
  }
  if (node.kind === "binary" && (node.op === "==" || node.op === "!=")) {
    const side = (n: Node) => {
      const r = runtimeRef(n);
      return r ? `"$(lower ${refWord(r)})"` : q(String(evaluate(n, scope)).toLowerCase());
    };
    return { test: `[ ${side(node.left)} ${node.op === "==" ? "=" : "!="} ${side(node.right)} ]` };
  }
  throw new ExprError("a step's if: outside what outrun run v1 decides while the job runs");
};
const refWord = (ref: readonly string[]) =>
  ref[0] === "env" ? `"\${${ref[1]}-}"` : ref.length === 4 ? `"$(out ${q(ref[1]!)} ${q(ref[3]!)})"` : `"$(state ${q(ref[1]!)} ${q(ref[2]!.toLowerCase())})"`;
const truthyOf = (v: Value) => !(v === null || v === false || v === 0 || v === "" || (typeof v === "number" && Number.isNaN(v)));

// The helpers the program defines: a file of GitHub's `name=value` / `name<<DELIM` format applied to
// the env, to step outputs, the path; a step's outputs and state read back.
// `$<` stands for `${` (a template literal would read it).
const HELPERS = String.raw`
# GitHub's file format: name=value, or name<<DELIM, the lines, DELIM.
ghfile() {
  local file=$1 fn=$2 line name delim value
  [ -s "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"<<"* && ( "$line" != *"="* || "$<line%%<<*}" != *"="* ) ]]; then
      name=$<line%%<<*}; delim=$<line#*<<}; value=""
      local first=1
      while IFS= read -r line || [ -n "$line" ]; do
        [ "$line" = "$delim" ] && break
        if [ $first = 1 ]; then value=$line; first=0; else value+=$'\n'"$line"; fi
      done
      "$fn" "$name" "$value"
    elif [[ "$line" == *"="* ]]; then
      "$fn" "$<line%%=*}" "$<line#*=}"
    fi
  done < "$file"
}
setenv() { export "$1=$2"; }
out() { cat "$OUTRUN_RUN_DIR/steps/$1/outputs/$2" 2>/dev/null || true; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
state() { cat "$OUTRUN_RUN_DIR/steps/$1/$2" 2>/dev/null || true; }
ms() { local t; t=$(date +%s%3N); [[ "$t" != *N ]] || t=$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000' 2>/dev/null) || t=$(( $(date +%s) * 1000 )); echo "$t"; }
# A step's timeout-minutes, replacing the step's shell: GNU timeout's exit 124, its process group
# killed; macOS has no timeout (a job of runs-on: outrun-macos-26-5-vcpu-10gb), so perl's alarm there.
steptimeout() {
  local s=$1; shift
  if command -v timeout >/dev/null 2>&1; then exec timeout --kill-after=10 "$s" "$@"; fi
  exec perl -MPOSIX=:sys_wait_h -e 'my $s = shift; my $pid = fork() // exit 125; if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 } $SIG{ALRM} = sub { kill "TERM", -$pid; for (1 .. 100) { exit 124 if waitpid($pid, WNOHANG) > 0; select(undef, undef, undef, 0.1) } kill "KILL", -$pid; exit 124 }; alarm $s; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$s" "$@"
}
writeout() { printf '%s' "$2" > "./$1"; }
record() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$<5:-}" >> "$OUTRUN_RUN_DIR/steps.tsv"; }
# The VM's load, sampled every second while the job runs, to load.tsv: the time (ms), the CPU busy
# in permille of all the VM's cores, the memory used and the total (MB). Linux from /proc; macOS from
# ps and vm_stat. Never fails the job: no sample, no load line.
vmcpus() { nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0; }
sampler() {
  local out=$OUTRUN_RUN_DIR/load.tsv pt=0 pi=0 u n s i w q sq st t idle mem
  if [ -r /proc/stat ]; then
    while :; do
      read -r _ u n s i w q sq st _ < /proc/stat || return 0
      t=$((u + n + s + i + w + q + sq + st)); idle=$((i + w))
      mem=$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf "%d\t%d", (t - a) / 1024, t / 1024 }' /proc/meminfo)
      [ "$pt" -gt 0 ] && [ "$t" -gt "$pt" ] && printf '%s\t%s\t%s\n' "$(ms)" $(( 1000 * ((t - pt) - (idle - pi)) / (t - pt) )) "$mem" >> "$out"
      pt=$t; pi=$idle; sleep 1
    done
  fi
  local cpus page total
  cpus=$(vmcpus); page=$(sysctl -n hw.pagesize 2>/dev/null || echo 4096); total=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1048576 ))
  [ "$cpus" -gt 0 ] && [ "$total" -gt 0 ] || return 0
  while :; do
    printf '%s\t%s\t%s\t%s\n' "$(ms)" \
      "$(ps -A -o %cpu= | awk -v n="$cpus" '{ s += $1 } END { v = int(s * 10 / n); print (v > 1000 ? 1000 : v) }')" \
      "$(vm_stat | awk -v p="$page" '/Pages active|Pages wired|occupied by compressor/ { gsub(/\./, "", $NF); s += $NF } END { printf "%d", s * p / 1048576 }')" "$total" >> "$OUTRUN_RUN_DIR/load.tsv"
    sleep 1
  done
}
# A step's load from its samples since $1 (ms): "avg peak memPeak memTotal" (permille, MB), or nothing.
# A step shorter than the sampling (or a sampler slow to start) gets the job's latest sample.
stepload() { awk -F '\t' -v t="$1" '{ last = $0 } $1 >= t { n++; s += $2; if ($2 > p) p = $2; if ($3 > m) m = $3; tot = $4 } END { if (n) printf "%d %d %d %d", s / n, p, m, tot; else if (last != "") { split(last, f, "\t"); printf "%d %d %d %d", f[2], f[2], f[3], f[4] } }' "$OUTRUN_RUN_DIR/load.tsv" 2>/dev/null; }
# The line the job's log gets after a step: its time and the VM's load during it.
loadline() {
  local label=$1 took=$2 avg peak mem tot
  read -r avg peak mem tot <<<"$3"
  if [ -n "$<avg:-}" ]; then
    printf '── %s: %d.%d s · CPU %d%% avg, %d%% peak of %s vCPU · memory %d.%d GB peak of %d GB\n' "$label" $((took / 1000)) $((took % 1000 / 100)) $(((avg + 5) / 10)) $(((peak + 5) / 10)) "$OUTRUN_CPUS" $((mem / 1024)) $((mem % 1024 * 10 / 1024)) $(((tot + 512) / 1024))
  else
    printf '── %s: %d.%d s\n' "$label" $((took / 1000)) $((took % 1000 / 100))
  fi
}
`.replaceAll("$<", "${");

/**
 * The push's base in the run's checkout, as GitHub's checkout of the pushed commit has it. The VM
 * commits the base's tree on its warm commit under another sha (outrun/mac agent `changeCommits`), so a
 * workflow given the base's sha (`-f base=<sha>`) could not find it. This writes the base's own commit
 * object (`raw`, `git cat-file commit <sha>` on the caller's side: the same sha), makes it a shallow
 * boundary (its parents are not in the VM), and puts the run's tree on it: HEAD~1 is then the base
 * itself, and `git diff`/`merge-base` against it see the push's change only. Done only when HEAD~1
 * holds the base's tree; otherwise the checkout stays as it is, and says so.
 */
export const basePrelude = (sha: string, raw: string) => {
  const commit = q(sha);
  return `if outrun_base=$(echo ${Buffer.from(raw).toString("base64")} | base64 -d | git hash-object -t commit -w --stdin 2>/dev/null) && [ "$outrun_base" = ${commit} ] && [ "$(git rev-parse -q --verify 'HEAD~1^{tree}')" = "$(git rev-parse -q --verify ${q(`${sha}^{tree}`)})" ]; then
  echo ${commit} >> "$(git rev-parse --git-path shallow)"
  git reset -q --soft "$(git log -1 --format=%B HEAD | git -c user.name=outrun -c user.email=check@outrun.sh commit-tree 'HEAD^{tree}' -p ${commit} -F -)"
else
  echo ${q(`outrun: the push's base ${sha} is not in this checkout`)} >&2
fi
`;
};

// The longest job outrun runs (control-plane checks.ts RUN_MAX_MS, which refuses more). A job asking
// more, GitHub's default 360 included, gets this cap, as GitHub caps a job at its runner's 35 days
// (OUT-56: a job without timeout-minutes was refused, 400).
export const RUN_MAX_MINUTES = 15;

export interface Compiled {
  readonly script: string;
  // The job's deadline: its timeout-minutes, else GitHub's default (360), at most RUN_MAX_MINUTES.
  readonly timeoutMs: number;
  // What the job asked, in minutes, when over RUN_MAX_MINUTES (`timeoutMs` is the cap); `byDefault`:
  // it set no timeout-minutes.
  readonly capped?: { readonly minutes: number; readonly byDefault: boolean };
}

/**
 * The program of one job cell. `scope`: its contexts (github, inputs, matrix, needs, strategy, runner).
 * `env`: what GitHub sets for every step (GITHUB_*, RUNNER_*), beside the workflow's and the job's env.
 */
export const compileJob = (workflow: Workflow, job: Job, scope: Scope, env: Readonly<Record<string, string>>): Compiled => {
  const staticScope: Scope = { ...scope, runtime: new Set(["steps", "env"]) };
  const timeout = job.raw["timeout-minutes"];
  const minutes = timeout === undefined ? 360 : Number(typeof timeout === "string" ? evaluateText(timeout, scope) : timeout);
  const defaults = { ...defaultsOf(workflow.raw.defaults), ...defaultsOf(job.raw.defaults) };
  const lines: string[] = [
    "set -uo pipefail",
    HELPERS,
    // Removed when the job ends, whatever its outcome (OUT-56: never removed, 419 left on a laptop by
    // the tests); its result is written outside it (OUTRUN_RUN_RESULT).
    `export OUTRUN_RUN_DIR=$(mktemp -d "\${TMPDIR:-/tmp}/outrun-run.XXXXXX")`,
    'mkdir -p "$OUTRUN_RUN_DIR/tmp" "$OUTRUN_RUN_DIR/steps"',
    ': > "$OUTRUN_RUN_DIR/steps.tsv"',
    // The VM's load while the job runs (`sampler`), stopped with the job. Off the job's output: its
    // `sleep 1`, left running a moment after the kill, held the job's stdout open, so whoever read it
    // to its end (a pipe, outrun/oss's tests) waited up to 1 s more for each job (27 s instead of 3
    // for run.test.ts, the one-file presubmit's longest check, 2026-11-11).
    "OUTRUN_CPUS=$(vmcpus); sampler </dev/null >/dev/null 2>&1 & outrun_sampler=$!",
    'trap \'kill "$outrun_sampler" 2>/dev/null; rm -rf "$OUTRUN_RUN_DIR"\' EXIT',
    'export RUNNER_TEMP="$OUTRUN_RUN_DIR/tmp" GITHUB_WORKSPACE="$PWD" GITHUB_STEP_SUMMARY="$OUTRUN_RUN_DIR/summary.md"',
    "export GITHUB_SHA=$(git rev-parse HEAD)",
    // A job with no actions/checkout gets no tree, as on GitHub: an empty workspace.
    ...(job.steps.some((step) => typeof step.raw.uses === "string")
      ? []
      : ['mkdir -p "$OUTRUN_RUN_DIR/workspace" && cd "$OUTRUN_RUN_DIR/workspace"', 'export GITHUB_WORKSPACE="$PWD"']),
    ...Object.entries(env).map(([k, v]) => `export ${k}=${q(v)}`),
    // A Linux check worker may land on an x86_64 host (MS-A2) or an arm64 Mini: match RUNNER_ARCH to the guest CPU.
    'case "$(uname -m)" in x86_64|amd64) export RUNNER_ARCH=X64 ;; aarch64|arm64) export RUNNER_ARCH=ARM64 ;; esac',
    ...[...envOf(workflow.raw.env, scope), ...envOf(job.raw.env, scope)].map(([k, v]) => `export ${k}=${q(v)}`),
    "status=success",
  ];
  job.steps.forEach((step, i) => {
    const raw = step.raw;
    const name =
      typeof raw.name === "string"
        ? toText(evaluateText(raw.name, scope))
        : raw.run !== undefined
          ? `Run ${toText(raw.run as Value)
              .split("\n")[0]!
              .trim()}`
          : `Run ${String(raw.uses)}`;
    const id = typeof raw.id === "string" ? raw.id : `__${i}`;
    const when = runsWhen(condition(raw.if as string | undefined), scope);
    const label = `step ${i + 1}/${job.steps.length} · ${name}`;
    const dir = `"$OUTRUN_RUN_DIR/steps/"${q(id)}`;
    const body: string[] = [`echo ${q(`── ${label}`)}`, `mkdir -p ${dir}/outputs`, "t=$(ms)"];
    const continueOnError =
      raw["continue-on-error"] === true || (typeof raw["continue-on-error"] === "string" && truthyOf(evaluateText(raw["continue-on-error"], scope)));
    if (typeof raw.uses === "string") {
      // actions/checkout of the run's own repository: the worker's checkout is already the run's tree
      // (the warm commit, the change applied and committed: $GITHUB_SHA); ignored files (the warm's
      // caches) stay, untracked ones are gone (the apply's git clean).
      body.push('echo "checkout: the run\'s tree at $GITHUB_SHA"', "code=0");
    } else {
      const stepDefaults = defaults;
      const shellName = typeof raw.shell === "string" ? raw.shell : typeof stepDefaults.shell === "string" ? stepDefaults.shell : undefined;
      const shell = shellCommand(shellName)!;
      const wd =
        typeof raw["working-directory"] === "string"
          ? raw["working-directory"]
          : typeof stepDefaults["working-directory"] === "string"
            ? stepDefaults["working-directory"]
            : undefined;
      const file = `"$OUTRUN_RUN_DIR/step-${i}.sh"`;
      const stepTimeout =
        raw["timeout-minutes"] === undefined
          ? undefined
          : Number(typeof raw["timeout-minutes"] === "string" ? evaluateText(raw["timeout-minutes"], scope) : raw["timeout-minutes"]);
      const command = shell.replace("{0}", file);
      body.push(
        `: > "$OUTRUN_RUN_DIR/env" ; : > "$OUTRUN_RUN_DIR/path" ; : > ${dir}/output`,
        `(`,
        `  export GITHUB_ENV="$OUTRUN_RUN_DIR/env" GITHUB_PATH="$OUTRUN_RUN_DIR/path" GITHUB_OUTPUT=${dir}/output`,
        ...(isObject(raw.env)
          ? Object.entries(raw.env).map(([k, v]) => `  export ${k}=${typeof v === "string" ? word(v, staticScope) : q(toText(v as Value))}`)
          : []),
        `  printf '%s' ${word(toText(raw.run as Value), staticScope)} > ${file}`,
        ...(wd ? [`  cd ${word(wd, staticScope)} || exit 1`] : []),
        `  ${stepTimeout ? `steptimeout ${Math.max(1, Math.round(stepTimeout * 60))}` : "exec"} ${command}`,
        `) </dev/null; code=$?`,
        'ghfile "$OUTRUN_RUN_DIR/env" setenv',
        `while IFS= read -r p || [ -n "$p" ]; do [ -z "$p" ] || export PATH="$p:$PATH"; done < "$OUTRUN_RUN_DIR/path"`,
        `( cd ${dir}/outputs && ghfile ${dir}/output writeout )`,
      );
    }
    body.push(
      'took=$(( $(ms) - t )); load=$(stepload "$t")',
      'if [ "$code" = 0 ]; then outcome=success; else outcome=failure; fi',
      `conclusion=$outcome; ${continueOnError ? '[ "$outcome" = success ] || conclusion=success' : ":"}`,
      `printf '%s' "$outcome" > ${dir}/outcome; printf '%s' "$conclusion" > ${dir}/conclusion`,
      '[ "$conclusion" = success ] || status=failure',
      `[ "$code" = 0 ] || echo ${q(`── ${label}: `)}"exit $code"`,
      `loadline ${q(label)} "$took" "$load"`,
      `record ${q(name)} "$outcome" "$conclusion" "$took" "$load"`,
    );
    lines.push(
      `if { [ "$status" = success ] && ${when.success}; } || { [ "$status" = failure ] && ${when.failure}; }; then`,
      ...body.map((l) => `  ${l}`),
      "else",
      `  mkdir -p ${dir}; printf skipped > ${dir}/outcome; printf skipped > ${dir}/conclusion`,
      `  record ${q(name)} skipped skipped 0`,
      "fi",
    );
  });
  // The job's outputs, then the result the worker sends back. An output's value reaches jq through a
  // file, never as an argument: one argument of a command holds 128 KB at most on Linux, so a larger
  // output ended the program with no result ("jq: Argument list too long", 2026-11-15). printf is
  // bash's own, with no such limit.
  const outputs = isObject(job.raw.outputs) ? Object.entries(job.raw.outputs) : [];
  lines.push(
    `printf '{}' > "$OUTRUN_RUN_DIR/outputs.json"`,
    ...outputs.flatMap(([key, value]) => [
      `printf '%s' ${word(typeof value === "string" ? value : toText(value as Value), staticScope)} > "$OUTRUN_RUN_DIR/output.value"`,
      `jq -c --arg k ${q(key)} --rawfile v "$OUTRUN_RUN_DIR/output.value" '. + {($k): $v}' "$OUTRUN_RUN_DIR/outputs.json" > "$OUTRUN_RUN_DIR/outputs.next"; mv "$OUTRUN_RUN_DIR/outputs.next" "$OUTRUN_RUN_DIR/outputs.json"`,
    ]),
    `jq -c --arg cpus "\${OUTRUN_CPUS:-0}" --rawfile steps "$OUTRUN_RUN_DIR/steps.tsv" '{outputs: ., steps: ($steps | split("\\n") | map(select(length > 0) | split("\\t") | {name: .[0], outcome: .[1], conclusion: .[2], ms: (.[3] | tonumber)} + ((.[4] // "") | split(" ") | if length == 4 then {load: {cpu: (.[0] | tonumber), cpuPeak: (.[1] | tonumber), memMb: (.[2] | tonumber), memTotalMb: (.[3] | tonumber), cpus: ($cpus | tonumber)}} else {} end)))}' "$OUTRUN_RUN_DIR/outputs.json" > "\${OUTRUN_RUN_RESULT:-/dev/null}"`,
    '[ "$status" = success ]',
  );
  return {
    script: lines.join("\n"),
    timeoutMs: Math.min(Math.max(1, minutes), RUN_MAX_MINUTES) * 60_000,
    ...(minutes > RUN_MAX_MINUTES ? { capped: { minutes, byDefault: timeout === undefined } } : {}),
  };
};
