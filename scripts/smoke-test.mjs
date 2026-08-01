import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { onRequest } from "../functions/api/[[path]].js";

const miniflare = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('ok') } }",
  d1Databases: { DB: "summer-checkin-test" },
});

const DB = await miniflare.getD1Database("DB");
const schema = await readFile(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const statements = schema
  .split(";")
  .map((statement) => statement.trim())
  .filter(Boolean);
await DB.batch(statements.map((statement) => DB.prepare(statement)));

async function call(path, { method = "GET", body, cookie } = {}) {
  const headers = new Headers();
  if (body) headers.set("content-type", "application/json");
  if (cookie) headers.set("cookie", cookie);
  const request = new Request(`https://example.test/api/${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const response = await onRequest({ request, env: { DB } });
  const payload = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : null;
  return { response, payload, cookie: response.headers.get("set-cookie") };
}

function assert(condition, message) {
  if (!condition) throw new Error(`Smoke test failed: ${message}`);
}

const health = await call("health");
assert(health.response.status === 200 && health.payload.database === "connected", "health endpoint");

const owner = await call("auth/register", {
  method: "POST",
  body: { name: "妈妈", email: "owner@example.test", password: "password-123", workspaceName: "小宇的暑假计划" },
});
assert(owner.response.status === 200 && owner.cookie, "owner registration");
const ownerCookie = owner.cookie.split(";")[0];
const inviteCode = owner.payload.workspace.inviteCode;

const firstSave = await call("state", {
  method: "PUT",
  cookie: ownerCookie,
  body: { version: 0, action: "初始化计划", state: { tasks: [{ id: "task-1", title: "阅读", done: false }] } },
});
assert(firstSave.response.status === 200 && firstSave.payload.document.version === 1, "first state save");

const member = await call("auth/register", {
  method: "POST",
  body: { name: "爸爸", email: "member@example.test", password: "password-456" },
});
assert(member.response.status === 200 && member.cookie, "member registration");
const memberCookie = member.cookie.split(";")[0];

const joined = await call("workspaces/join", {
  method: "POST",
  cookie: memberCookie,
  body: { code: inviteCode },
});
assert(joined.response.status === 200 && joined.payload.members.length === 2, "join by invite code");

const memberState = await call("state?since=0", { cookie: memberCookie });
assert(memberState.payload.document.version === 1, "member receives shared state");

const ownerUpdate = await call("state", {
  method: "PUT",
  cookie: ownerCookie,
  body: { version: 1, action: "完成阅读", state: { tasks: [{ id: "task-1", title: "阅读", done: true }] } },
});
assert(ownerUpdate.response.status === 200 && ownerUpdate.payload.document.version === 2, "owner update");

const staleMemberUpdate = await call("state", {
  method: "PUT",
  cookie: memberCookie,
  body: { version: 1, action: "调整任务", state: { tasks: [{ id: "task-1", title: "阅读 20 分钟", done: false }] } },
});
assert(staleMemberUpdate.response.status === 409 && staleMemberUpdate.payload.code === "version_conflict", "optimistic concurrency conflict");

console.log("API smoke test passed: auth, workspace invite, shared state, and conflict detection.");
await miniflare.dispose();
