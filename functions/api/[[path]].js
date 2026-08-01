const SESSION_COOKIE = "summer_session";
const SESSION_DAYS = 30;
const PASSWORD_ITERATIONS = 100000;
const MAX_STATE_BYTES = 5 * 1024 * 1024;

const encoder = new TextEncoder();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function empty(status = 204, extraHeaders = {}) {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store", ...extraHeaders },
  });
}

function fail(message, status = 400, code = "bad_request", details) {
  return json({ error: message, code, ...(details || {}) }, status);
}

function bytesToHex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function randomHex(length = 32) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(length)));
}

function randomInviteCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const values = crypto.getRandomValues(new Uint8Array(8));
  return [...values].map((value) => alphabet[value % alphabet.length]).join("");
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function cleanText(value, max = 120) {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, max);
}

function parseCookies(request) {
  const result = {};
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0) result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex) {
  const salt = new Uint8Array(saltHex.match(/.{1,2}/g).map((part) => Number.parseInt(part, 16)));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PASSWORD_ITERATIONS },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function readBody(request) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_STATE_BYTES + 100000) throw new Error("request_too_large");
  try {
    return await request.json();
  } catch {
    throw new Error("invalid_json");
  }
}

function sessionCookie(token) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function publicUser(row) {
  return { id: row.id, name: row.name, email: row.email };
}

function publicWorkspace(row) {
  return {
    id: row.id,
    name: row.name,
    inviteCode: row.invite_code,
    role: row.role,
    createdAt: row.created_at,
  };
}

async function createSession(db, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const id = crypto.randomUUID();
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', ?))",
    )
    .bind(id, userId, tokenHash, `+${SESSION_DAYS} days`)
    .run();
  return token;
}

async function requireSession(request, env) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.name, u.email, u.active_workspace_id, s.id AS session_id
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
  )
    .bind(tokenHash)
    .first();
  return row || null;
}

async function activeWorkspace(db, user) {
  let row = null;
  if (user.active_workspace_id) {
    row = await db
      .prepare(
        `SELECT w.id, w.name, w.invite_code, w.created_at, wm.role
           FROM workspaces w
           JOIN workspace_members wm ON wm.workspace_id = w.id
          WHERE w.id = ? AND wm.user_id = ?`,
      )
      .bind(user.active_workspace_id, user.id)
      .first();
  }
  if (!row) {
    row = await db
      .prepare(
        `SELECT w.id, w.name, w.invite_code, w.created_at, wm.role
           FROM workspaces w
           JOIN workspace_members wm ON wm.workspace_id = w.id
          WHERE wm.user_id = ?
          ORDER BY wm.joined_at ASC
          LIMIT 1`,
      )
      .bind(user.id)
      .first();
    if (row) {
      await db.prepare("UPDATE users SET active_workspace_id = ? WHERE id = ?").bind(row.id, user.id).run();
      user.active_workspace_id = row.id;
    }
  }
  return row;
}

async function workspaceList(db, userId) {
  const result = await db
    .prepare(
      `SELECT w.id, w.name, w.invite_code, w.created_at, wm.role
         FROM workspaces w
         JOIN workspace_members wm ON wm.workspace_id = w.id
        WHERE wm.user_id = ?
        ORDER BY wm.joined_at ASC`,
    )
    .bind(userId)
    .all();
  return (result.results || []).map(publicWorkspace);
}

async function membersFor(db, workspaceId) {
  const result = await db
    .prepare(
      `SELECT u.id, u.name, u.email, wm.role, wm.joined_at
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ?
        ORDER BY CASE wm.role WHEN 'owner' THEN 0 ELSE 1 END, wm.joined_at ASC`,
    )
    .bind(workspaceId)
    .all();
  return (result.results || []).map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    joinedAt: row.joined_at,
  }));
}

async function stateFor(db, workspaceId) {
  const row = await db
    .prepare(
      `SELECT ws.data_json, ws.version, ws.updated_at, ws.updated_by,
              COALESCE(u.name, '') AS updated_by_name
         FROM workspace_states ws
         LEFT JOIN users u ON u.id = ws.updated_by
        WHERE ws.workspace_id = ?`,
    )
    .bind(workspaceId)
    .first();
  if (!row) return { state: null, version: 0, updatedAt: null, updatedBy: null, updatedByName: "" };
  let state = null;
  if (row.data_json) {
    try {
      state = JSON.parse(row.data_json);
    } catch {
      state = null;
    }
  }
  return {
    state,
    version: Number(row.version || 0),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
  };
}

async function bootstrap(request, env, user) {
  const workspace = await activeWorkspace(env.DB, user);
  if (!workspace) return fail("没有可用的家庭工作区", 409, "workspace_missing");
  const [workspaces, members, document, activity] = await Promise.all([
    workspaceList(env.DB, user.id),
    membersFor(env.DB, workspace.id),
    stateFor(env.DB, workspace.id),
    env.DB.prepare(
      `SELECT a.id, a.action, a.created_at, u.name AS user_name
         FROM activity_logs a
         JOIN users u ON u.id = a.user_id
        WHERE a.workspace_id = ?
        ORDER BY a.created_at DESC
        LIMIT 12`,
    )
      .bind(workspace.id)
      .all(),
  ]);
  return json({
    user: publicUser(user),
    workspace: publicWorkspace(workspace),
    workspaces,
    members,
    document,
    activity: (activity.results || []).map((row) => ({
      id: row.id,
      action: row.action,
      createdAt: row.created_at,
      userName: row.user_name,
    })),
  });
}

async function register(request, env) {
  const body = await readBody(request);
  const name = cleanText(body.name, 40);
  const email = normalizeEmail(body.email);
  const password = String(body.password || "");
  if (name.length < 2) return fail("姓名至少需要 2 个字");
  if (!/^\S+@\S+\.\S+$/.test(email)) return fail("请输入有效邮箱");
  if (password.length < 8) return fail("密码至少需要 8 位");
  const exists = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (exists) return fail("该邮箱已经注册", 409, "email_exists");

  const userId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const salt = randomHex(16);
  const passwordHash = await hashPassword(password, salt);
  const inviteCode = randomInviteCode();
  const workspaceName = cleanText(body.workspaceName, 50) || `${name}的家庭学习空间`;

  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, name, email, password_hash, password_salt) VALUES (?, ?, ?, ?, ?)",
      ).bind(userId, name, email, passwordHash, salt),
      env.DB.prepare(
        "INSERT INTO workspaces (id, name, invite_code, owner_user_id) VALUES (?, ?, ?, ?)",
      ).bind(workspaceId, workspaceName, inviteCode, userId),
      env.DB.prepare(
        "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')",
      ).bind(workspaceId, userId),
      env.DB.prepare(
        "INSERT INTO workspace_states (workspace_id, data_json, version) VALUES (?, NULL, 0)",
      ).bind(workspaceId),
      env.DB.prepare("UPDATE users SET active_workspace_id = ? WHERE id = ?").bind(workspaceId, userId),
    ]);
  } catch (error) {
    if (String(error).toLowerCase().includes("unique")) return fail("该邮箱已经注册", 409, "email_exists");
    throw error;
  }
  const token = await createSession(env.DB, userId);
  const user = { id: userId, name, email, active_workspace_id: workspaceId };
  const response = await bootstrap(request, env, user);
  const headers = new Headers(response.headers);
  headers.append("set-cookie", sessionCookie(token));
  return new Response(response.body, { status: response.status, headers });
}

async function login(request, env) {
  const body = await readBody(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || "");
  const user = await env.DB.prepare(
    "SELECT id, name, email, password_hash, password_salt, active_workspace_id FROM users WHERE email = ?",
  )
    .bind(email)
    .first();
  if (!user) return fail("邮箱或密码不正确", 401, "invalid_credentials");
  const candidate = await hashPassword(password, user.password_salt);
  if (!constantTimeEqual(candidate, user.password_hash)) {
    return fail("邮箱或密码不正确", 401, "invalid_credentials");
  }
  const token = await createSession(env.DB, user.id);
  const response = await bootstrap(request, env, user);
  const headers = new Headers(response.headers);
  headers.append("set-cookie", sessionCookie(token));
  return new Response(response.body, { status: response.status, headers });
}

async function logout(request, env) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (token) {
    const tokenHash = await sha256Hex(token);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
}

async function createWorkspace(request, env, user) {
  const body = await readBody(request);
  const name = cleanText(body.name, 50);
  if (name.length < 2) return fail("工作区名称至少需要 2 个字");
  const workspaceId = crypto.randomUUID();
  const inviteCode = randomInviteCode();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO workspaces (id, name, invite_code, owner_user_id) VALUES (?, ?, ?, ?)",
    ).bind(workspaceId, name, inviteCode, user.id),
    env.DB.prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')",
    ).bind(workspaceId, user.id),
    env.DB.prepare(
      "INSERT INTO workspace_states (workspace_id, data_json, version) VALUES (?, NULL, 0)",
    ).bind(workspaceId),
    env.DB.prepare("UPDATE users SET active_workspace_id = ? WHERE id = ?").bind(workspaceId, user.id),
  ]);
  user.active_workspace_id = workspaceId;
  return bootstrap(request, env, user);
}

async function joinWorkspace(request, env, user) {
  const body = await readBody(request);
  const code = cleanText(body.code, 16).toUpperCase();
  if (!code) return fail("请输入邀请码");
  const workspace = await env.DB.prepare("SELECT id FROM workspaces WHERE invite_code = ?").bind(code).first();
  if (!workspace) return fail("邀请码不存在", 404, "invite_not_found");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'member')",
    ).bind(workspace.id, user.id),
    env.DB.prepare("UPDATE users SET active_workspace_id = ? WHERE id = ?").bind(workspace.id, user.id),
  ]);
  user.active_workspace_id = workspace.id;
  return bootstrap(request, env, user);
}

async function switchWorkspace(request, env, user) {
  const body = await readBody(request);
  const workspaceId = cleanText(body.workspaceId, 80);
  const membership = await env.DB.prepare(
    "SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(workspaceId, user.id)
    .first();
  if (!membership) return fail("你还不是该工作区成员", 403, "not_a_member");
  await env.DB.prepare("UPDATE users SET active_workspace_id = ? WHERE id = ?").bind(workspaceId, user.id).run();
  user.active_workspace_id = workspaceId;
  return bootstrap(request, env, user);
}

async function getState(request, env, user) {
  const workspace = await activeWorkspace(env.DB, user);
  if (!workspace) return fail("没有可用的家庭工作区", 409, "workspace_missing");
  const document = await stateFor(env.DB, workspace.id);
  const since = Number(new URL(request.url).searchParams.get("since"));
  if (Number.isFinite(since) && since === document.version) {
    return json({ unchanged: true, version: document.version });
  }
  return json({ unchanged: false, document });
}

async function putState(request, env, user) {
  const workspace = await activeWorkspace(env.DB, user);
  if (!workspace) return fail("没有可用的家庭工作区", 409, "workspace_missing");
  const body = await readBody(request);
  const version = Number(body.version);
  if (!Number.isInteger(version) || version < 0) return fail("同步版本号无效");
  if (!body.state || !Array.isArray(body.state.tasks)) return fail("任务数据格式不正确");
  const serialized = JSON.stringify(body.state);
  if (encoder.encode(serialized).byteLength > MAX_STATE_BYTES) {
    return fail("云端数据超过 5 MB，请删除过大的任务图片后重试", 413, "state_too_large");
  }
  const action = cleanText(body.action, 120) || "更新了学习计划";
  const update = await env.DB.prepare(
    `UPDATE workspace_states
        SET data_json = ?, version = version + 1, updated_at = datetime('now'), updated_by = ?
      WHERE workspace_id = ? AND version = ?`,
  )
    .bind(serialized, user.id, workspace.id, version)
    .run();
  if (!update.meta || Number(update.meta.changes || 0) !== 1) {
    const current = await stateFor(env.DB, workspace.id);
    return fail("云端已有其他成员的新修改", 409, "version_conflict", {
      currentVersion: current.version,
      currentState: current.state,
      updatedAt: current.updatedAt,
      updatedByName: current.updatedByName,
    });
  }
  await env.DB.prepare(
    "INSERT INTO activity_logs (id, workspace_id, user_id, action) VALUES (?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), workspace.id, user.id, action)
    .run();
  const document = await stateFor(env.DB, workspace.id);
  return json({ ok: true, document });
}

async function route(request, env) {
  if (!env.DB) return fail("D1 binding DB 未配置", 503, "db_not_configured");
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return empty(204, { allow: "GET, POST, PUT, OPTIONS" });
  if (method === "GET" && path === "health") {
    return json({ ok: true, service: "summer-checkin-cloudflare-saas", database: "connected" });
  }
  if (method === "POST" && path === "auth/register") return register(request, env);
  if (method === "POST" && path === "auth/login") return login(request, env);
  if (method === "POST" && path === "auth/logout") return logout(request, env);

  const user = await requireSession(request, env);
  if (!user) return fail("请先登录", 401, "unauthorized");

  if (method === "GET" && path === "bootstrap") return bootstrap(request, env, user);
  if (method === "POST" && path === "workspaces/create") return createWorkspace(request, env, user);
  if (method === "POST" && path === "workspaces/join") return joinWorkspace(request, env, user);
  if (method === "POST" && path === "workspaces/switch") return switchWorkspace(request, env, user);
  if (method === "GET" && path === "state") return getState(request, env, user);
  if (method === "PUT" && path === "state") return putState(request, env, user);
  return fail("接口不存在", 404, "not_found");
}

export async function onRequest({ request, env }) {
  try {
    return await route(request, env);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (message === "invalid_json") return fail("请求内容不是有效 JSON");
    if (message === "request_too_large") return fail("请求内容过大", 413, "request_too_large");
    console.error("API error", error);
    return fail("服务器暂时无法处理请求", 500, "internal_error");
  }
}
