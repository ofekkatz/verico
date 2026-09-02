const baseUrl = (process.env.VERICO_SAMPLE_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const password = process.env.VERICO_SAMPLE_PASSWORD ?? "VericoLocal123!";
const suffix = process.env.VERICO_SAMPLE_SUFFIX ?? "mvp";
const requesterEmail = process.env.VERICO_SAMPLE_REQUESTER_EMAIL ?? `requester-${suffix}@verico.local`;
const providerEmail = process.env.VERICO_SAMPLE_PROVIDER_EMAIL ?? `provider-${suffix}@verico.local`;

async function session(email, displayName, accountType) {
  let response = await fetch(`${baseUrl}/api/v1/auth/signup`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, display_name: displayName, password, account_type: accountType, accept_terms: true }),
  });
  if (response.status === 409) {
    response = await fetch(`${baseUrl}/api/v1/auth/signin`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
  }
  await requireOk(response, `authenticate ${email}`);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";", 1)[0];
  if (!cookie.startsWith("verico_session=")) throw new Error(`No session cookie returned for ${email}`);
  return cookie;
}

async function post(path, cookie, body, extraHeaders = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, ...extraHeaders },
    body: JSON.stringify(body),
  });
  return requireOk(response, path);
}

async function requireOk(response, operation) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${operation} failed (${response.status}): ${body.detail ?? JSON.stringify(body)}`);
  return body;
}

const requesterCookie = await session(requesterEmail, "Local Requester", "buyer");
const prompts = Array.from({ length: 12 }, (_, index) => ({ id: `sample-${String(index + 1).padStart(2, "0")}`, prompt: `In one sentence, describe useful idea number ${index + 1}.` }));
const jobRequest = {
  workload_type: "HUGGINGFACE_TEXT_GENERATION",
  display_name: "Local tiny model batch",
  description: "End-to-end VISTA Class-A sample",
  model: { repo_id: "sshleifer/tiny-gpt2", revision: "main" },
  input_jsonl: `${prompts.map((row) => JSON.stringify(row)).join("\n")}\n`,
  settings: { max_new_tokens: 128, reproducibility: "DETERMINISTIC", base_seed: 42, dtype: "FLOAT32" },
  resources: { required_gpu: false, minimum_vram_mb: 0, minimum_system_ram_mb: 4096 },
  budget: { maximum_cost_micros: 2_000_000 }, deadline_seconds: 14_400, regulated_data_ack: true,
  class_a: {
    another_live_worker: false, shared_mutable_remote_state: false, collective_communication: false,
    distributed_synchronization: false, distributed_locks: false, multi_machine_gradient_exchange: false,
    remote_activation_exchange: false, barriers: false, peer_to_peer_gpu_communication: false,
  },
};
const created = await post("/api/v1/vista/jobs", requesterCookie, jobRequest, { "Idempotency-Key": `vista-local-${suffix}` });
const providerCookie = await session(providerEmail, "Local Compute Provider", "provider");
const invite = await post("/api/v1/provider/invitations", providerCookie, { expires_in_seconds: 3600 });

console.log(`Requester: ${requesterEmail}`);
console.log(`Provider:  ${providerEmail}`);
console.log(`Password:  ${password} (local development only)`);
console.log(`Job:       ${baseUrl}/developer/jobs/${created.job.id}`);
console.log(`Manifest:  ${created.job.manifest_hash}`);
console.log(`Provider connection pass: ${invite.invitation.token}`);
console.log("\nNext: export VERICO_ENROLLMENT_TOKEN to this pass, enroll the worker, then run it.");
