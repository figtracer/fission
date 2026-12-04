import { readFile, open, rename, mkdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve, basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { directory, load, save, readJSON, locked, providerId } from "./state.mjs";
import { request, recoverCreate, execute, validRemoteId, CreateNotPurchased, verifyGpu } from "./provider.mjs";
import { hasTerminationReservation, BudgetRejected } from "./budget.mjs";

// Published gateway price for exec, status, and terminate; reject a higher charge.
export const operationCap = "0.0001";
const recipeDirectory = fileURLToPath(new URL("../recipes/", import.meta.url));
export const terminal = (state) => ["terminated", "expired"].includes(state.phase);
const preparationDeadline = (state) => state.task ? Math.min(
  Date.parse(state.requestedAt) + (state.task.timing.provisioningSeconds + state.task.timing.preparationSeconds) * 1000,
  state.task.deadline - state.task.timing.cleanupSeconds * 1000,
  Date.parse(state.providerExpiresAt || state.deadlineEstimate) - state.task.timing.cleanupSeconds * 1000,
) : undefined;
// Compatibility for recorded source jobs and caches; new tasks have no ecosystem modes.
export const sourceRecipes = {
  "foundry-source": ["forge", "cast", "anvil", "chisel"],
  "reth-source": ["reth"],
  "base-reth-source": ["base-reth-node"],
  "tempo-source": ["tempo"],
};

export async function recipe(input = "linux") {
  const value = typeof input === "object" && input !== null ? input
    : JSON.parse(await readFile(input === "linux" ? join(recipeDirectory, "linux.json") : resolve(input), "utf8"));
  return validateRecipe(value);
}

export function validateRecipe(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Recipe must be an object.");
  if (typeof value.name !== "string" || !Array.isArray(value.prepare) || !Array.isArray(value.artifacts))
    throw new Error("Recipe requires name, prepare argv arrays, and artifact paths.");
  if (Object.keys(value).some((key) => !["schemaVersion", "name", "description", "prepare", "artifacts", "readiness", "afterCheckout", "checks"].includes(key)))
    throw new Error("Unknown recipe field. Recipes cannot change payment or runtime settings.");
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) throw new Error("Unsupported recipe schemaVersion.");
  if (value.checks !== undefined) {
    if (!Array.isArray(value.checks)) throw new Error("checks must be named scoped probes.");
    const names = new Set();
    for (const check of value.checks) {
      if (!check || Object.keys(check).some((key) => !["name", "scope", "argv", "result"].includes(key)) ||
          !/^[a-z][a-z0-9-]*$/.test(check.name || "") || !/^[a-z][a-z0-9-]*$/.test(check.scope || "") ||
          !["exit", "json"].includes(check.result) || names.has(check.name)) throw new Error("Invalid or duplicate readiness check.");
      names.add(check.name);
    }
  }
  if (value.readiness !== undefined && !Array.isArray(value.readiness)) throw new Error("Readiness must be argv arrays.");
  if (value.afterCheckout !== undefined && !Array.isArray(value.afterCheckout)) throw new Error("afterCheckout must be argv arrays.");
  for (const args of [...value.prepare, ...(value.afterCheckout || []), ...(value.readiness || []), ...(value.checks || []).map((check) => check.argv)])
    if (!Array.isArray(args) || !args.length || !args[0] || args.some((arg) => typeof arg !== "string" || arg.includes("\0")))
      throw new Error("Each preparation command must be an argv array.");
  const names = new Set();
  for (const path of value.artifacts) {
    remotePath(path);
    if (names.has(basename(path))) throw new Error("Artifact basenames must be unique.");
    names.add(basename(path));
  }
  return { ...value, digest: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
}

export function duration(text) {
  const match = /^(\d+)(s|m|h|d)$/.exec(text || "");
  if (!match) throw new Error("Specify a duration, such as 15m, 2h or 3d.");
  const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
  // Date/JSON arithmetic must remain representable; provider quotes determine
  // feasible leases, not an arbitrary one-day product ceiling.
  if (!Number.isSafeInteger(seconds * 1000 + Date.now()) || seconds < 60 || !Number.isFinite(new Date(Date.now() + seconds * 1000).getTime()))
    throw new Error("Duration must be at least 60 seconds and have a representable deadline.");
  return seconds;
}

export function deadlineCommand(deadline) {
  return ["python3", "-c", `import datetime,json,pathlib,subprocess,sys,time
from pathlib import Path
deadline=float(sys.argv[1])
assert deadline-time.time()>=60, 'Task deadline too close to arm guest shutdown'
when=datetime.datetime.fromtimestamp(deadline,datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')
unit='fission-deadline-'+str(int(deadline))
p=Path('/workspace/.fission/deadline.json'); p.parent.mkdir(parents=True,exist_ok=True)
old=json.loads(p.read_text()) if p.exists() else None
def status():
 r=subprocess.run(['systemctl','show',unit+'.timer','-p','ActiveState','-p','SubState','-p','NextElapseUSecRealtime'],capture_output=True,text=True)
 return dict(line.split('=',1) for line in r.stdout.splitlines() if '=' in line)
props=status()
if props.get('ActiveState')!='active':
 subprocess.run(['systemd-run','--unit',unit,'--description','Fission task deadline shutdown','--on-calendar',when,'--timer-property','AccuracySec=1s','systemctl','poweroff'],check=True)
 props=status()
assert props.get('ActiveState')=='active' and props.get('SubState')=='waiting', 'Guest shutdown timer not armed'
# Keep the old timer until the replacement is armed. Repeating this command
# reconciles the same named timer after an interrupted acknowledgement.
if old and old.get('unit','fission-deadline')!=unit:
 subprocess.run(['systemctl','stop',old.get('unit','fission-deadline')+'.timer'],check=True)
record={'deadline':deadline,'calendar':when,'unit':unit,'timer':props,'observedAt':time.time()}
tmp=p.with_suffix('.tmp'); tmp.write_text(json.dumps(record)); tmp.replace(p)
print(json.dumps(record))`, String(deadline / 1000)];
}

export async function start(name, prepared) {
  prepared = { ...prepared, provider: providerId(prepared.provider) };
  return locked(name, async () => {
    const previous = await readJSON(join(directory(name), "state.json"));
    if (previous && previous.phase !== "not_submitted")
      throw new Error("That name already has saved state. Reconcile it or choose a different name for a new task.");
    const state = { ...prepared, phase: "provisioning_unknown", createRequest: randomUUID(), requestedAt: new Date().toISOString(), remoteId: null };
    if (state.task) state.task.deadline = Date.parse(state.requestedAt) + state.durationSeconds * 1000;
    await save(state);
    let response;
    try { response = await request(state, "create", state.body, state.creationCap, state.createRequest); }
    catch (error) {
      if (error instanceof BudgetRejected) {
        state.phase = "not_submitted";
        state.preparationError = error.message;
        await save(state);
      } else if (error instanceof CreateNotPurchased) {
        state.phase = "not_purchased";
        state.preparationError = error.message;
        if (state.task) {
          state.task.outcome = "not_purchased";
          state.task.lastError = error.message;
        }
        await save(state);
        return state;
      }
      throw error;
    }
    if (!validRemoteId(state, response.sandbox_id)) throw new Error("Creation response has no valid machine ID. Reconcile before another purchase.");
    state.remoteId = response.sandbox_id;
    state.receivedAt = new Date().toISOString();
    // Gateway exposes no server creation timestamp. Show an estimated deadline,
    // never treat a local countdown as confirmation of remote termination.
    state.deadlineEstimate = new Date(Date.parse(state.requestedAt) + state.durationSeconds * 1000).toISOString();
    state.phase = "preparing";
    await save(state);
    // Dependent resource purchases occur only in this approved creation path.
    // Recovery and the supervisor may observe them, but cannot buy replacements.
    if (state.task?.watchdog) await (await import("./watchdog.mjs")).registerWatchdog(state);
    if (state.task?.browser) await (await import("./browser.mjs")).createBrowser(state);
    // Managed tasks return after purchase; the detached owner performs preparation.
    return state.task ? state : prepareState(state);
  });
}

async function prepareState(state) {
  if (!state.asyncPreparation || !state.remoteId || !["preparing", "preparation_pending"].includes(state.phase))
    throw new Error("This workspace is not awaiting preparation.");
  if (state.bootstrapJob) throw new Error("Bootstrap already recorded. Observe its existing job; do not launch it again.");
  const deadline = preparationDeadline(state);
  if (deadline !== undefined && Date.now() >= deadline)
    throw new Error(`Preparation cutoff ${new Date(deadline).toISOString()} passed; no bootstrap launched.`);
  if (state.provider === "compute-mpp") {
    const compute = await import("./compute.mjs");
    if (state.lease) {
      if (!await compute.prepareLease(state, { deadline })) return state;
    } else {
      await compute.prepareAccess(state, { deadline });
      await compute.verifyInitialization(state, "direct", { deadline });
      await compute.verifyGuest(state, { deadline });
    }
  }
  // Saved Modal sandbox records keep the GPU in their creation body.
  const gpu = state.gpu || state.body?.gpu;
  if (gpu && !state.guestGpu) {
    // One nvidia-smi check before bootstrap. Its request ID is saved first, so an
    // interrupted check is read back from its saved response. A paid Modal check is
    // never repeated; a VM check is a free read-only SSH command and runs again.
    state.gpuCheckRequest ??= randomUUID();
    await save(state);
    const requests = join(directory(state.name), "requests");
    let result;
    if (await readJSON(join(requests, `${state.gpuCheckRequest}.json`))) {
      try { result = JSON.parse(await readFile(join(requests, `${state.gpuCheckRequest}.response.json`), "utf8")); }
      catch { /* An empty or partial response leaves the check unresolved. */ }
      if (!Number.isInteger(result?.returncode)) {
        if (state.provider !== "compute-mpp")
          throw new Error(`GPU check request ${state.gpuCheckRequest} is unresolved; inspect ${requests}. It is not repeated.`);
        result = undefined;
        state.gpuCheckRequest = randomUUID();
        await save(state);
      }
    }
    result ??= await execute(state, ["sh", "-c", "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits"],
      operationCap, state.gpuCheckRequest, { deadline });
    state.guestGpu = verifyGpu(gpu, result);
    if (!state.guestGpu.verified) {
      state.phase = "prepare_failed";
      state.preparationError = `GPU check failed: ${state.guestGpu.problems.join("; ")}. No bootstrap launched. ${state.task ? "Managed cleanup will follow." : `Close with advanced close ${state.name} --discard-output.`}`;
      await save(state);
      return state;
    }
    await save(state);
  }
  const { launch } = await import("./jobs.mjs");
  const commands = [...state.recipe.prepare];
  if (state.source) commands.unshift(["python3", "-c", "import shutil,subprocess; subprocess.run(['apt-get','update'],check=True) if not shutil.which('git') else None; subprocess.run(['apt-get','install','-y','git','ca-certificates'],check=True) if not shutil.which('git') else None"]);
  if (state.source) commands.push(["python3", "-c", "import subprocess,pathlib,sys,json; p=pathlib.Path('/workspace/source'); p.mkdir(); subprocess.run(['git','init',str(p)],check=True); subprocess.run(['git','-C',str(p),'fetch','--depth','1',sys.argv[1],sys.argv[2]],check=True); subprocess.run(['git','-C',str(p),'checkout','--detach','FETCH_HEAD'],check=True); actual=subprocess.check_output(['git','-C',str(p),'rev-parse','HEAD'],text=True).strip(); assert actual==sys.argv[2]; subprocess.run(['git','-C',str(p),'submodule','update','--init','--recursive'],check=True); print(json.dumps({'commit':actual,'submodules':subprocess.check_output(['git','-C',str(p),'submodule','status','--recursive'],text=True)}))", state.source.url, state.source.commit]);
  commands.push(...(state.recipe.afterCheckout || []));
  if (state.task && state.provider === "compute-mpp") commands.unshift(deadlineCommand(state.task.deadline));
  // The job identity is persisted before launch. An ambiguous result is observed,
  // never automatically replayed or mistaken for failed preparation.
  if (deadline !== undefined && Date.now() >= deadline)
    throw new Error(`Preparation cutoff ${new Date(deadline).toISOString()} passed; no bootstrap launched.`);
  const seconds = state.task
    ? Math.min(state.durationSeconds, state.task.timing.preparationSeconds, Math.floor((deadline - Date.now()) / 1000))
    : state.durationSeconds;
  if (seconds <= 0) throw new Error(`Preparation cutoff ${new Date(deadline).toISOString()} passed; no bootstrap launched.`);
  state.bootstrapJob = "bootstrap";
  state.recipe = { ...state.recipe, artifacts: [...new Set([...state.recipe.artifacts, "/workspace/.fission/jobs/bootstrap/output.log",
    ...(state.task && state.provider === "compute-mpp" ? ["/workspace/.fission/deadline.json"] : [])])] };
  await save(state);
  await launch(state, "bootstrap", commands, seconds, state.recipe.readiness || []);
  return state;
}

export const prepare = (name, remaining) => locked(name, async () => {
  const state = await load(name);
  if (remaining !== undefined) {
    const minimumSeconds = duration(remaining);
    if (!state.lease || !state.resizeRequest || state.bootstrapJob || !["preparing", "preparation_pending"].includes(state.phase) || minimumSeconds > state.durationSeconds)
      throw new Error("An explicit shorter minimum applies only to an already-resized lease awaiting bootstrap.");
    state.preparationAcceptance = { minimumSeconds, originalMinimumSeconds: state.durationSeconds, acceptedAt: new Date().toISOString(), providerExpiresAt: state.providerExpiresAt };
    await save(state);
  }
  return prepareState(state);
});

export const repair = (name, seconds) => locked(name, async () => {
  const state = await active(name, false);
  if (state.repairJob) throw new Error("Repair already recorded. Observe its existing job; do not launch it again.");
  if (state.resizePending || state.phase !== "prepare_failed" || !state.bootstrapJob)
    throw new Error("Repair requires a completed failed bootstrap with no pending resize.");
  const { getJob, launch } = await import("./jobs.mjs");
  const bootstrap = await getJob(name, state.bootstrapJob);
  const step = bootstrap.observation?.step;
  // A timeout or supervisor error does not identify a safely completed failing
  // command. Only an observed nonzero command exit permits explicit repair.
  if (bootstrap.phase !== "failed" || !Number.isInteger(bootstrap.observation?.returncode) || bootstrap.observation.returncode === 0 ||
      !Number.isSafeInteger(step) || step < 0 || step >= bootstrap.spec.commands.length)
    throw new Error("Repair requires an observed bootstrap command failure, not an unknown launch, timeout, or supervisor error.");
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > state.durationSeconds ||
      Date.parse(state.providerExpiresAt || state.deadlineEstimate) <= Date.now())
    throw new Error("Repair duration must fit a workspace with remaining lease time.");
  state.repairJob = "repair";
  state.phase = "preparing";
  await save(state);
  await launch(state, state.repairJob, bootstrap.spec.commands.slice(step), seconds, bootstrap.spec.readiness, bootstrap.spec.cwd);
  return state;
});

async function refreshState(state, options) {
  if (!state.remoteId) throw new Error("No remote ID yet. Run reconcile to recover the saved create response.");
  const response = await request(state, "status", { sandbox_id: state.remoteId }, operationCap, undefined, options);
  if (!["running", "terminated"].includes(response.status)) throw new Error(`Unexpected status ${response.status}; inspect the saved response.`);
  state.observedAt = new Date().toISOString();
  state.remoteStatus = response.status;
  state.returncode = response.returncode;
  if (response.status === "terminated") {
    if (state.task && !terminal(state)) {
      delete state.task.report;
      if (state.task.lastError?.startsWith("Cleanup remains unconfirmed.")) delete state.task.lastError;
    }
    state.phase = "terminated";
    state.closedAt ??= state.observedAt;
  } else if (terminal(state)) {
    // A termination acknowledgement can precede the provider's actual exit.
    state.phase = "termination_unknown";
    delete state.closedAt;
  }
  await save(state);
  return state;
}

export const refresh = (name, options) => locked(name, async () => refreshState(await load(name), options));

export async function reconcile(name) {
  return locked(name, async () => {
    const state = await load(name);
    if (!state.remoteId) {
      try { state.remoteId = await recoverCreate(state); }
      catch (error) {
        if (!(error instanceof CreateNotPurchased)) throw error;
        state.phase = "not_purchased";
        state.preparationError = error.message;
        if (state.task) {
          state.task.outcome = "not_purchased";
          state.task.lastError = error.message;
        }
        await save(state);
        return state;
      }
      if (!state.remoteId)
        throw new Error(`No recoverable response for request ${state.createRequest}. Do not create again. Preserve ${directory(name)} for provider/payment reconciliation.`);
      state.phase = "preparation_pending";
      state.deadlineEstimate = new Date(Date.parse(state.requestedAt) + state.durationSeconds * 1000).toISOString();
      await save(state);
    }
    // Reconciliation observes only; it never repeats preparation or payment.
    return refreshState(state);
  });
}

async function terminate(state) {
  state.phase = "termination_unknown";
  await save(state);
  try {
    const response = await request(state, "terminate", { sandbox_id: state.remoteId }, operationCap);
    if (response.status !== "terminated") throw new Error("Provider did not acknowledge termination.");
  } catch (error) {
    // A live VM DELETE timed out after destruction. Observe once, never replay
    // the mutation merely because its acknowledgement was lost.
    try { await refreshState(state); } catch { /* Keep the unresolved record. */ }
    if (terminal(state)) return state;
    throw new Error(`Termination is unconfirmed: ${error.message}. Run status --refresh before another close.`);
  }
  state.terminationAcknowledgedAt = new Date().toISOString();
  state.remoteStatus = "termination_acknowledged";
  await save(state);
  // The gateway can acknowledge before the process has actually exited.
  return refreshState(state);
}

function remotePath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || /[\0\r\n]/.test(path) || basename(path) === "." || basename(path) === "..")
    throw new Error("Use an absolute remote file path.");
  return path;
}

export async function active(name, requireReady = true) {
  const state = await load(name);
  if (!state.remoteId || terminal(state) || ["termination_unknown", "closing"].includes(state.phase))
    throw new Error(`Workspace is ${state.phase}; inspect status before executing work.`);
  if (requireReady && state.resizePending)
    throw new Error("Provider resize is pending. Observe with status --refresh before submitting work.");
  if (requireReady && (state.asyncPreparation || state.bootstrapJob) && state.phase !== "ready")
    throw new Error("Bootstrap is not ready. Inspect its job before submitting work.");
  // The local deadline is informational; only the provider knows actual expiry.
  return state;
}

async function fingerprint(file) {
  const info = await file.stat();
  if (!info.isFile() || !Number.isSafeInteger(info.size)) throw new Error("Transfer requires a regular file of a supported size.");
  const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
  for (let offset = 0; offset < info.size;) {
    // Explicit positions leave the descriptor at its start for the SSH child.
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset);
    if (!bytesRead) throw new Error("File changed while calculating its digest.");
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { size: info.size, sha256: hash.digest("hex") };
}

export async function upload(state, local, remote, options = {}) {
  if (options.secret || state.task?.inputs?.some((input) => input.secret && input.remote === remote))
    throw new Error("Recorded secret inputs are no longer supported; no file was read or sent.");
  remotePath(remote);
  if (providerId(state.provider) === "compute-mpp") {
    const source = await open(resolve(local), constants.O_RDONLY | constants.O_NONBLOCK);
    const staging = remote + ".fission-" + randomUUID();
    try {
      const expected = await fingerprint(source);
      const script = await readFile(new URL("../harness/transfer.py", import.meta.url), "utf8");
      const result = await execute(state, ["python3", "-c", script, "receive", staging, remote, String(expected.size), expected.sha256], operationCap, undefined, { ...options, inputFd: source.fd });
      if (result.returncode) throw new Error("Upload verification or publication failed; destination must not exist.");
      const received = JSON.parse(result.stdout);
      if (received.size !== expected.size || received.sha256 !== expected.sha256) throw new Error("Unrecognized upload acknowledgement.");
      return { remote, bytes: expected.size, sha256: expected.sha256 };
    } catch (error) {
      throw new Error(`${error.message} Inspect destination ${remote} and staging ${staging}; no transfer was retried.`);
    } finally { await source.close(); }
  }
  const bytes = await readFile(resolve(local));
  // The paid gateway rejected larger chunks because its payment-challenge
  // headers also carry request data.
  const chunkBytes = 4 * 1024;
  const temp = remote + ".fission-" + randomUUID();
  const script = "import sys,base64,pathlib,os; os.umask(0o077); p=pathlib.Path(sys.argv[1]); p.parent.mkdir(parents=True,exist_ok=True); f=p.open(sys.argv[2]); f.write(base64.b64decode(sys.argv[3])); f.close()";
  for (let offset = 0; offset < Math.max(bytes.length, 1); offset += chunkBytes) {
    const result = await execute(state, ["python3", "-c", script, temp, offset ? "ab" : "xb", bytes.subarray(offset, offset + chunkBytes).toString("base64")], operationCap, undefined, options);
    if (result.returncode) throw new Error("Upload interrupted; remote staging file retained. No command was retried.");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  const finish = await execute(state, ["python3", "-c", "import sys,hashlib,os; p=sys.argv[1]; assert hashlib.sha256(open(p,'rb').read()).hexdigest()==sys.argv[3]; os.link(p,sys.argv[2]); os.unlink(p)", temp, remote, digest], operationCap, undefined, options);
  if (finish.returncode) throw new Error("Upload verification or publication failed. Destination must not exist.");
  return { remote, bytes: bytes.length, sha256: digest };
}

export async function download(state, remote, local, options = {}) {
  // Preserve old private-export intent instead of silently collecting plaintext.
  if (state.task?.encryptTo || options.encryptTo || state.task?.inputs?.some((input) => input.secret))
    throw new Error("This recorded task uses removed private-transfer options; collection skipped. Existing files are preserved.");
  remotePath(remote);
  const destination = resolve(local);
  await mkdir(resolve(destination, ".."), { recursive: true });
  const target = await open(destination, "wx+", 0o600);
  const script = "import sys,json,hashlib,base64; f=open(sys.argv[1],'rb'); b=f.read(); i=int(sys.argv[2]); print(json.dumps({'size':len(b),'sha256':hashlib.sha256(b).hexdigest(),'data':base64.b64encode(b[i:i+49152]).decode()}))";
  let expected, offset = 0;
  const hash = createHash("sha256");
  try {
    if (providerId(state.provider) === "compute-mpp") {
      const script = await readFile(new URL("../harness/transfer.py", import.meta.url), "utf8");
      const metadata = await execute(state, ["python3", "-c", script, "metadata", remote], operationCap, undefined, options);
      if (metadata.returncode) throw new Error("Remote file could not be read.");
      expected = JSON.parse(metadata.stdout);
      if (!Number.isSafeInteger(expected.size) || expected.size < 0 || !/^[a-f0-9]{64}$/.test(expected.sha256)) throw new Error("Invalid file manifest.");
      if (options.expected && (expected.size !== options.expected.size || expected.sha256 !== options.expected.sha256 ||
          !Number.isSafeInteger(options.expected.maximum) || expected.size > options.expected.maximum))
        throw new Error("Remote file differs from the expected digest, size, or byte limit; no export stream started.");
      const result = await execute(state, ["python3", "-c", script, "send", remote, String(expected.size), expected.sha256], operationCap, undefined, { ...options, outputFd: target.fd });
      if (result.returncode) throw new Error("Export interrupted or file changed.");
      const actual = await fingerprint(target);
      if (actual.size !== expected.size || actual.sha256 !== expected.sha256) throw new Error("Export digest mismatch.");
      await target.sync();
      return { local: destination, remote, bytes: actual.size, sha256: actual.sha256 };
    }
    do {
      const result = await execute(state, ["python3", "-c", script, remote, String(offset)], operationCap, undefined, options);
      if (result.returncode) throw new Error("Remote file could not be read.");
      const part = JSON.parse(result.stdout);
      if (!Number.isSafeInteger(part.size) || part.size < 0 || !/^[a-f0-9]{64}$/.test(part.sha256)) throw new Error("Invalid file manifest.");
      expected ??= part;
      if (options.expected && (expected.size !== options.expected.size || expected.sha256 !== options.expected.sha256 ||
          !Number.isSafeInteger(options.expected.maximum) || expected.size > options.expected.maximum))
        throw new Error("Remote file differs from the expected digest, size, or byte limit; export stopped.");
      if (expected.sha256 !== part.sha256 || expected.size !== part.size) throw new Error("File changed during export. Quiesce the writer and try a new output path.");
      const bytes = Buffer.from(part.data, "base64");
      if (bytes.length !== Math.min(49152, expected.size - offset)) throw new Error("Incomplete file chunk.");
      await target.writeFile(bytes);
      hash.update(bytes);
      offset += bytes.length;
    } while (offset < expected.size);
    if (hash.digest("hex") !== expected.sha256) throw new Error("Export digest mismatch.");
    await target.sync();
    return { local: destination, remote, bytes: offset, sha256: expected.sha256 };
  } catch (error) {
    throw new Error(`${error.message} Partial output retained at ${destination}; inspect provider status. No termination was requested by this export.`);
  } finally { await target.close(); }
}

export async function close(name, options) {
  return locked(name, async () => {
    const state = await load(name);
    if (terminal(state)) return state;
    if (!state.remoteId) throw new Error("Run reconcile before closing an unresolved creation.");
    if (state.cacheHost && !options["discard-output"])
      throw new Error("Closing this cache VPS destroys its remote caches. Re-run with --discard-output only after reviewing cache list and accepting that loss.");
    if (state.phase === "termination_unknown" && await hasTerminationReservation(state)) {
      // A lost DELETE acknowledgement never authorizes a duplicate mutation.
      return refreshState(state);
    }
    if (!options["discard-output"] && state.recipe.artifacts.length && !options.output)
      throw new Error("Choose --output DIR to save declared files, or --discard-output to delete without saving.");
    if (options.output) {
      const output = resolve(options.output);
      const staging = `${output}.partial-${randomUUID()}`;
      await mkdir(staging, { recursive: false, mode: 0o700 });
      for (const path of state.recipe.artifacts) await download(state, path, join(staging, basename(path)));
      // Require a fresh destination; do not merge with or overwrite existing work.
      const reserved = await open(`${output}.fission-reservation`, "wx", 0o600);
      await reserved.close();
      try {
        await mkdir(output, { recursive: false });
        await rename(staging, output);
      } catch (error) { throw new Error(`Export retained at ${staging}: ${error.message}`); }
      finally { await unlink(`${output}.fission-reservation`); }
      state.exportedTo = output;
      await save(state);
    }
    return terminate(state);
  });
}
