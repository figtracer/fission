import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { root, directory, readJSON, writeJSON, providerId } from "./state.mjs";
import { units, reserve, releaseRejectedCreate, BudgetRejected } from "./budget.mjs";

const endpoint = "https://modal.mpp.tempo.xyz/sandbox/";
const tempo = process.env.FISSION_TEMPO || process.env.LOANER_TEMPO || join(homedir(), ".tempo/bin/tempo");

export const money = units;

// GPU types accepted by --gpu. Compute catalog plans match on the operator's GPU
// type and whole-device memory; fractional vGPU plans never match. The guest is
// checked with nvidia-smi after purchase. Memory floors are MiB as reported by
// nvidia-smi; the A100 types differ only by memory. Patterns allow vGPU suffixes
// such as A100D-80C. T4, L4 and A10G remain for saved Modal sandbox records.
const gpuModels = {
  T4: { pattern: /\bT4\b/, minMiB: 15000, catalogType: "NVIDIA_T4", memoryGB: 16 },
  L4: { pattern: /\bL4\b/, minMiB: 22000, catalogType: "NVIDIA_L4", memoryGB: 24 },
  A10G: { pattern: /\bA10G\b/, minMiB: 22000, catalogType: "NVIDIA_A10G", memoryGB: 24 },
  A16: { pattern: /\bA16\b/, minMiB: 15000, catalogType: "NVIDIA_A16", memoryGB: 16 },
  A40: { pattern: /\bA40\b/, minMiB: 45000, catalogType: "NVIDIA_A40", memoryGB: 48 },
  L40S: { pattern: /\bL40S/, minMiB: 45000, catalogType: "NVIDIA_L40S", memoryGB: 48 },
  "A100-40GB": { pattern: /\bA100/, minMiB: 39000, maxMiB: 60000, catalogType: "NVIDIA_A100", memoryGB: 40 },
  "A100-80GB": { pattern: /\bA100/, minMiB: 79000, catalogType: "NVIDIA_A100", memoryGB: 80 },
  H100: { pattern: /\bH100/, minMiB: 79000, catalogType: "NVIDIA_H100", memoryGB: 80 },
  H200: { pattern: /\bH200/, minMiB: 139000, catalogType: "NVIDIA_H200", memoryGB: 141 },
  B200: { pattern: /\bB200/, minMiB: 178000, catalogType: "NVIDIA_B200", memoryGB: 192 },
};

export function gpuSpec(value) {
  const match = /^([A-Z0-9-]+)(?::([1-8]))?$/.exec(value || "");
  if (!match || !Object.hasOwn(gpuModels, match[1]))
    throw new Error(`--gpu must be one of ${Object.keys(gpuModels).join(", ")}, optionally with :COUNT (1-8), such as H100 or A100-80GB:2.`);
  return { model: match[1], count: Number(match[2] || 1) };
}

// True when a compute catalog plan carries exactly the requested whole GPUs.
export function gpuMatches(value, machine) {
  const { model, count } = gpuSpec(value), expected = gpuModels[model];
  return machine.gpu_type === expected.catalogType && machine.gpu_vram_gb === expected.memoryGB * count;
}

// Checks one nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits result.
export function verifyGpu(value, result) {
  const { model, count } = gpuSpec(value), expected = gpuModels[model];
  const lines = typeof result?.stdout === "string" ? result.stdout.trim().split("\n").filter(Boolean) : [];
  const devices = lines.map((line) => {
    const [name, memory] = line.split(",").map((part) => part.trim());
    return { name, memoryMiB: Number(memory) };
  });
  const problems = [];
  if (result?.returncode !== 0) problems.push(`nvidia-smi exited ${result?.returncode}`);
  if (devices.length !== count) problems.push(`expected ${count} GPU(s), observed ${devices.length}`);
  for (const device of devices)
    if (!device.name || !expected.pattern.test(device.name) || !Number.isFinite(device.memoryMiB) ||
        device.memoryMiB < expected.minMiB || (expected.maxMiB && device.memoryMiB >= expected.maxMiB))
      problems.push(`${device.name || "unnamed device"} with ${device.memoryMiB} MiB does not match ${model}`);
  return { requested: value, devices, verified: problems.length === 0, problems,
    stderr: typeof result?.stderr === "string" ? result.stderr.slice(0, 2048) : "", observedAt: new Date().toISOString() };
}

export const paymentTerms = { chainId: 4217, token: "0x20c000000000000000000000b9537d11c60e8b50", currency: "USDC.e" };
const paymentOptions = ["--payment-intent", "charge", "--payment-token", paymentTerms.token, "--network", "tempo"];

// Recorded incidents apply to providers; machine state remains independent.
const providerIncidents = new Set(["compute-mpp", "smol-orthogonal"]);
const failureFile = (provider) => join(root, ".provider-failures", encodeURIComponent(providerId(provider)) + ".json");
export const providerWarning = (provider) => providerIncidents.has(providerId(provider)) || existsSync(failureFile(provider))
  ? "Recorded provider failure; see docs/rental.md#provider-support."
  : null;

export async function recordProviderFailure(provider) {
  const path = failureFile(provider);
  if (!existsSync(path)) await writeJSON(path, { provider: providerId(provider), recordedAt: new Date().toISOString() });
}

function provisioningRecovery(response) {
  return typeof response?.error === "string" && response.details?.cleanup === "destroyed" &&
    response.details.cleanup_error === null && Number.isFinite(response.details.credited) && response.details.credited > 0
    ? " Provider reports automatic destruction and account credit; credit access and payment recovery remain unverified."
    : "";
}

// tempo request 1.0.0 checks the access key's limit before it signs and reports
// E_LIMIT_EXCEEDED, naming the charge token. Nothing reaches the provider then.
const limitRefusedBeforeSigning = (stderr) => /^code: E_LIMIT_EXCEEDED$/m.test(stderr) &&
  stderr.toLowerCase().includes(`token ${paymentTerms.token}`) &&
  (stderr.includes("holds no limit that a charge spends") || stderr.includes("exceeds the access key's limit"));

export const rejectedCreate = (state, operation, result, responseText, metaText) => state.provider === "compute-mpp" && operation === "create" &&
  result.code === 4 && !result.interruption && !result.stdout.trim() && !responseText && !metaText &&
  /^retryable: false$/m.test(result.stderr) && (limitRefusedBeforeSigning(result.stderr) ||
  /^code: E_PAYMENT$/m.test(result.stderr) &&
  result.stderr.includes("Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)") &&
  result.stderr.toLowerCase().includes(`delegated key may not cover payment token ${paymentTerms.token}`));

export class CreateNotPurchased extends Error {
  constructor(requestId) {
    super(`Payment credential creation was rejected by its spending limit for request ${requestId}; no paid create was dispatched.`);
    this.requestId = requestId;
  }
}

async function finalizeRejectedCreate(state, id, error) {
  const path = join(directory(state.name), "requests", `${id}.resolution.json`);
  let resolution = await readJSON(path);
  if (!resolution) {
    resolution = { schemaVersion: 1, requestId: id, classification: "tempo-charge-spending-limit-v1",
      recordedAt: new Date().toISOString(), errorSha256: createHash("sha256").update(JSON.stringify(error)).digest("hex"),
      note: "Payment credential creation rejected before paid provider dispatch. Onchain fee outflow remains separately unverified." };
    await writeJSON(path, resolution);
  }
  if (resolution.schemaVersion !== 1 || resolution.requestId !== id || resolution.classification !== "tempo-charge-spending-limit-v1")
    throw new Error("Create request has an unrecognized resolution record.");
  await releaseRejectedCreate(state, id, resolution);
  throw new CreateNotPurchased(id);
}

export function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", interruption;
    if (options.signal?.aborted) return resolve({ code: null, stdout, stderr, interruption: "interrupted" });
    const grouped = process.platform !== "win32";
    const child = spawn(command, args, { stdio: [options.inputFd ?? "ignore", options.outputFd ?? "pipe", "pipe"], detached: grouped });
    const stop = (reason) => {
      interruption = reason;
      if (!child.pid) return;
      try {
        // Stop the local request process group before releasing its operation lock.
        // A payment may already have escaped; the request remains unresolved.
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) { if (error.code !== "ESRCH") reject(error); }
    };
    const abort = () => stop("interrupted");
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => stop("observation_deadline"), options.timeoutMs);
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
    child.stdout?.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", (error) => { cleanup(); reject(error); });
    child.on("close", (code, signal) => { cleanup(); resolve({ code, signal, stdout, stderr, interruption }); });
  });
}

function requestURL(provider, operation) {
  if (operation === "browser-create") return "https://mpp.browserbase.com/browser/session/create";
  if (provider === "compute-mpp" && operation === "create") return "https://compute.x402layer.cc/compute/provision";
  if (provider === "modal-tempo" && ["create", "exec", "status", "terminate"].includes(operation)) return endpoint + operation;
  if (provider === "judge0" && operation === "execute-code") return "https://judge0.mpp.paywithlocus.com/judge0/execute-code";
  throw new Error(`Unsupported ${provider} operation ${operation}; no request submitted.`);
}

// Tempo rejects dry runs above its own default spend cap (10), so callers pass the
// cap they compare the quote against. A dry run never pays.
export async function quote(operation, body, provider = "modal-tempo", state, maximum) {
  provider = providerId(provider);
  const { url, headers = [] } = operation === "extend"
    ? await (await import("./compute.mjs")).extensionEndpoint(state) : { url: requestURL(provider, operation) };
  const result = await runProcess(tempo, ["request", ...paymentOptions, ...headers, ...(maximum === undefined ? [] : ["--max-spend", maximum]), "--dry-run", "-m", "60", "-X", "POST", "--json", JSON.stringify(body), url], { timeoutMs: 60000 });
  if (result.code !== 0) {
    let detail = "";
    try {
      const response = JSON.parse(result.stdout);
      detail = [response.error, response.detail, response.details, response.message]
        .filter((value) => typeof value === "string").join("; ");
    } catch { /* Non-JSON bodies are not useful provider diagnostics. */ }
    // Keep upstream explanations alongside CLI status, bounded and safe for terminals.
    const diagnostic = stripVTControlCharacters([result.stderr.trim(), detail].filter(Boolean).join("; "))
      .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 2048);
    const reason = result.interruption === "observation_deadline" ? "dry-run timed out after 60000ms" : diagnostic || `quote command exited ${result.code}`;
    throw new Error(`Quote unavailable from ${provider}${body.plan ? ` for ${body.plan} in ${body.region}` : ""}: ${reason}. No payment submitted.`);
  }
  let offer;
  try { offer = JSON.parse(result.stdout); } catch { throw new Error("Provider returned an unreadable quote."); }
  // tempo request 1.0.0 writes camelCase keys; older versions wrote snake_case.
  offer.payment_required ??= offer.paymentRequired;
  offer.chain_id ??= offer.chainId;
  // A plain HTTP status instead of a challenge means the route is gone or failing,
  // not that the terms changed.
  if (offer.payment_required === false && Number.isInteger(offer.status))
    throw new Error(`Quote unavailable from ${provider}${body.plan ? ` for ${body.plan} in ${body.region}` : ""}: HTTP ${offer.status} instead of a payment challenge. No payment submitted.`);
  if (offer.payment_required !== true || offer.intent !== "charge" || offer.method !== "tempo" ||
      offer.chain_id !== paymentTerms.chainId || offer.token?.toLowerCase() !== paymentTerms.token)
    throw new Error("Provider changed its payment terms. No payment submitted.");
  money(offer.amount);
  return offer;
}

// Raised before any reservation or request record, so a failed check leaves no
// allocation behind. start() records the workspace as not_submitted.
export class PaymentPreflightFailed extends BudgetRejected {}

// Reads the paying wallet and access key before a purchase. Only clear evidence
// refuses: an unreadable or unavailable whoami lets the payment client decide.
export async function paymentPreflight(amount) {
  if (amount === undefined || amount === null) return { checked: false };
  const result = await runProcess(tempo, ["wallet", "whoami", "--format", "json"], { timeoutMs: 30000 });
  let who;
  try { who = result.code === 0 ? JSON.parse(result.stdout) : null; } catch { who = null; }
  if (!who || !Array.isArray(who.balances)) return { checked: false };
  const matches = (item) => item?.token?.toLowerCase() === paymentTerms.token;
  const balance = who.balances.find(matches)?.amount ?? "0";
  if (units(balance) < units(amount))
    throw new PaymentPreflightFailed(`The wallet holds ${balance} ${paymentTerms.currency}, below the ${amount} quote. ` +
      `Add ${paymentTerms.currency} (Bridged USDC) on Tempo mainnet to ${who.account}, or swap into it. No payment submitted.`);
  const key = who.key;
  const selected = key?.name ? ` --key ${key.name}` : "";
  if (key && Array.isArray(key.limits)) {
    const limit = key.limits.find(matches);
    if (!limit)
      throw new PaymentPreflightFailed(`Access key ${key.name} holds no ${paymentTerms.currency} limit, so tempo refuses it before signing. ` +
        `Pay with a key that has one (TEMPO_ACCESS_KEY=NAME) or create one with tempo wallet keys create NAME --limit AMOUNT:${paymentTerms.currency}. No payment submitted.`);
    if (limit.remaining !== undefined && units(limit.remaining) < units(amount))
      throw new PaymentPreflightFailed(`Access key ${key.name} has ${limit.remaining} ${paymentTerms.currency} left of its limit, below the ${amount} quote. ` +
        `Pay with another key (TEMPO_ACCESS_KEY=NAME) or create one with a higher limit. No payment submitted.`);
  }
  if (key?.published === false)
    console.error(`⚠ Access key ${key.name} is not registered on chain yet. Some providers refuse a key's first payment; ` +
      `registering it first costs only a fee: tempo wallet send 0.01 ${paymentTerms.currency} ${who.account}${selected}`);
  return { checked: true, balance, key: key?.name };
}

export async function request(state, operation, body, maximum, id = randomUUID(), options = {}) {
  state.provider = providerId(state.provider);
  if ((options.inputFd !== undefined || options.outputFd !== undefined) && (state.provider !== "compute-mpp" || operation !== "exec"))
    throw new Error("File streams require the VM SSH transport.");
  if (state.provider === "compute-mpp" && !["create", "extend", "browser-create"].includes(operation))
    return (await import("./compute.mjs")).computeRequest(state, operation, body, id, options);
  const service = operation === "browser-create" ? "browserbase" : state.provider;
  const { url, headers = [] } = operation === "extend"
    ? await (await import("./compute.mjs")).extensionEndpoint(state) : { url: requestURL(service, operation) };
  const dir = join(directory(state.name), "requests");
  const intent = join(dir, `${id}.json`);
  const responsePath = join(dir, `${id}.response.json`);
  const metaPath = join(dir, `${id}.meta.json`);
  if (await readJSON(intent)) throw new Error(`Request ${id} already exists. Reconcile it; do not pay again.`);
  if (operation === "create" && providerWarning(state.provider))
    console.error(`⚠ Provider history: ${providerWarning(state.provider)}`);
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    const error = new Error("Request deadline passed; no request dispatched.");
    error.notDispatched = true;
    throw error;
  }
  if (state.provider === "compute-mpp" && operation === "create") await paymentPreflight(state.creationQuote);
  await reserve(state, operation, maximum, id);
  await writeJSON(intent, { id, operation, body, maximum, submittedAt: new Date().toISOString(), state: "submitting" });
  for (const path of [responsePath, metaPath]) {
    const file = await open(path, "wx", 0o600); await file.close();
  }
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    await writeJSON(intent, { id, operation, body, maximum, state: "not_dispatched", finishedAt: new Date().toISOString() });
    const error = new Error("Request deadline passed while recording intent; no request dispatched.");
    error.notDispatched = true;
    throw error;
  }
  const result = await runProcess(tempo, ["request", ...paymentOptions, ...headers, "--max-spend", maximum, "-m", "180", "-X", "POST", "--json", JSON.stringify(body), "-o", responsePath, "--write-meta", metaPath, url], { signal: options.signal, timeoutMs: Math.max(1, Math.min(180000, (options.deadline || Infinity) - Date.now())) });
  const responseText = await readFile(responsePath, "utf8");
  const metaText = await readFile(metaPath, "utf8");
  let response;
  try { response = JSON.parse(responseText); } catch { /* Preserve the raw response for recovery. */ }
  await writeJSON(intent, { id, operation, body, maximum, state: result.code === 0 ? "received" : "unknown", exitCode: result.code, interruption: result.interruption, finishedAt: new Date().toISOString() });
  if (result.code !== 0 || !response) {
    const error = { code: result.code, stderr: result.stderr, stdout: result.stdout };
    await writeJSON(join(dir, `${id}.error.json`), error);
    if (rejectedCreate(state, operation, result, responseText, metaText)) await finalizeRejectedCreate(state, id, error);
    if (!result.interruption) await recordProviderFailure(service);
    const recovery = state.provider === "compute-mpp" && operation === "create" ? provisioningRecovery(response) : "";
    throw new Error(`Provider outcome is unresolved for ${operation} (${id}).${recovery} Saved response: ${responsePath}. Do not repeat the payment.`);
  }
  if (response.error || response.detail) {
    await recordProviderFailure(service);
    throw new Error(`Provider rejected ${operation}; inspect ${responsePath}.`);
  }
  if (state.provider === "compute-mpp" && operation === "create") {
    const { adopt } = await import("./compute.mjs");
    return { sandbox_id: await adopt(state, response) };
  }
  return response;
}

export async function recoverCreate(state) {
  const dir = join(directory(state.name), "requests"), id = state.createRequest;
  const path = join(dir, `${id}.response.json`);
  let responseText;
  try { responseText = await readFile(path, "utf8"); } catch { return null; }
  let response;
  try { response = JSON.parse(responseText); } catch { /* Preserve empty or malformed evidence for exact rejection classification. */ }
  if (!response) {
    const intent = await readJSON(join(dir, `${id}.json`)), error = await readJSON(join(dir, `${id}.error.json`));
    const metaText = await readFile(join(dir, `${id}.meta.json`), "utf8");
    const result = { code: intent?.exitCode, interruption: intent?.interruption, stdout: error?.stdout || "", stderr: error?.stderr || "" };
    if (error && rejectedCreate(state, "create", result, responseText, metaText)) await finalizeRejectedCreate(state, id, error);
  }
  if (providerId(state.provider) === "compute-mpp" && response) {
    const recovery = provisioningRecovery(response);
    if (recovery) throw new Error(`Creation remains unresolved.${recovery} Saved response: ${path}. Do not repeat the payment.`);
    return (await import("./compute.mjs")).adopt(state, response);
  }
  return response && /^sb-[A-Za-z0-9]+$/.test(response.sandbox_id || "") ? response.sandbox_id : null;
}

export const validRemoteId = (state, id) => providerId(state.provider) === "compute-mpp"
  ? /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id || "")
  : /^sb-[A-Za-z0-9]+$/.test(id || "");

export async function execute(state, command, maximum, id, options) {
  if (!Array.isArray(command) || !command.length || command.some((arg) => typeof arg !== "string" || arg.includes("\0")))
    throw new Error("Supply a command and its arguments after --.");
  const result = await request(state, "exec", { sandbox_id: state.remoteId, command }, maximum, id, options);
  if (!Number.isInteger(result.returncode) || typeof result.stdout !== "string" || typeof result.stderr !== "string")
    throw new Error("Unrecognized command result; inspect the saved response before retrying.");
  return result;
}
