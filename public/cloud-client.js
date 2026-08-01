(() => {
  function taskIdFromPath(pathname = window.location.pathname) {
    const match = pathname.match(/^\/task\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]) : "";
  }

  let taskRouteId = taskIdFromPath();
  const defaultDocumentTitle = document.title;
  const POLL_INTERVAL = 12000;

  let cloudReady = false;
  let cloudHydrating = false;
  let cloudSyncBusy = false;
  let cloudSaveTimer = null;
  let cloudPollTimer = null;
  let cloudVersion = 0;
  let cloudBaseState = null;
  let cloudLastSnapshot = "";
  let cloudPendingAction = "更新了学习计划";
  let cloudData = null;

  const originalSaveState = saveState;
  const originalOpenDetail = openDetail;
  const originalCloseModal = closeModal;
  const originalCelebrateTaskCompletion = celebrateTaskCompletion;

  function html(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetch(`/api/${path}`, {
      credentials: "same-origin",
      ...options,
      headers,
      body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body,
    });
    let data = null;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) data = await response.json();
    if (!response.ok) {
      const error = new Error((data && data.error) || `请求失败（${response.status}）`);
      error.status = response.status;
      error.code = data && data.code;
      error.data = data || {};
      throw error;
    }
    return data;
  }

  function syncedState() {
    const copy = deepClone(state);
    delete copy.selectedDate;
    return copy;
  }

  function freshTemplate() {
    return migrateLoadedState({
      tasks: deepClone(DEFAULT_TASKS),
      bufferDays: [],
      bufferHistory: [],
      selectedDate: START,
    });
  }

  function same(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function mergeTasks(baseTasks = [], localTasks = [], remoteTasks = []) {
    const base = new Map(baseTasks.map((task) => [task.id, task]));
    const local = new Map(localTasks.map((task) => [task.id, task]));
    const remote = new Map(remoteTasks.map((task) => [task.id, task]));
    const ids = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
    const merged = [];
    let conflicts = 0;

    for (const id of ids) {
      const before = base.get(id);
      const mine = local.get(id);
      const theirs = remote.get(id);
      let chosen;
      if (!before) {
        if (mine && theirs && !same(mine, theirs)) conflicts += 1;
        chosen = mine || theirs;
      } else if (!mine && !theirs) {
        chosen = null;
      } else if (!mine) {
        if (same(theirs, before)) chosen = null;
        else {
          conflicts += 1;
          chosen = theirs;
        }
      } else if (!theirs) {
        if (same(mine, before)) chosen = null;
        else {
          conflicts += 1;
          chosen = mine;
        }
      } else if (same(mine, theirs)) {
        chosen = mine;
      } else if (same(mine, before)) {
        chosen = theirs;
      } else if (same(theirs, before)) {
        chosen = mine;
      } else {
        conflicts += 1;
        chosen = mine;
      }
      if (chosen) merged.push(chosen);
    }
    return { tasks: merged, conflicts };
  }

  function mergeStates(baseValue, localValue, remoteValue) {
    const base = baseValue || freshTemplate();
    const local = localValue || freshTemplate();
    const remote = remoteValue || freshTemplate();
    const result = { ...remote };
    const taskResult = mergeTasks(base.tasks, local.tasks, remote.tasks);
    result.tasks = taskResult.tasks;
    let conflicts = taskResult.conflicts;
    const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    keys.delete("tasks");
    keys.delete("selectedDate");
    for (const key of keys) {
      const before = base[key];
      const mine = local[key];
      const theirs = remote[key];
      if (same(mine, theirs)) result[key] = mine;
      else if (same(mine, before)) result[key] = theirs;
      else if (same(theirs, before)) result[key] = mine;
      else if (Array.isArray(mine) && Array.isArray(theirs)) {
        result[key] = [...new Set([...theirs, ...mine].map((item) => JSON.stringify(item)))].map((item) => JSON.parse(item));
        conflicts += 1;
      } else {
        result[key] = mine;
        conflicts += 1;
      }
    }
    return { state: result, conflicts };
  }

  function installShell() {
    document.body.insertAdjacentHTML(
      "afterbegin",
      `<div id="cloudAuth" class="cloud-auth" aria-live="polite">
        <div class="cloud-auth-card">
          <div class="cloud-brand-mark">🐶</div>
          <div>
            <p class="cloud-eyebrow">2026 暑假宝典</p>
            <h2>家庭云协作学习空间</h2>
            <p class="cloud-auth-copy">登录后，任务、打卡、拖拽排程和 Delay +1 天都会自动同步到家庭成员的设备。</p>
          </div>
          <div class="cloud-auth-tabs">
            <button type="button" data-auth-tab="login" class="active">登录</button>
            <button type="button" data-auth-tab="register">注册</button>
          </div>
          <form id="cloudLoginForm" class="cloud-auth-form">
            <label>邮箱<input name="email" type="email" autocomplete="email" required placeholder="name@example.com"></label>
            <label>密码<input name="password" type="password" autocomplete="current-password" required minlength="8" placeholder="至少 8 位"></label>
            <button class="cloud-submit" type="submit">登录云端工作区</button>
          </form>
          <form id="cloudRegisterForm" class="cloud-auth-form" hidden>
            <label>你的称呼<input name="name" required minlength="2" maxlength="40" placeholder="例如：妈妈"></label>
            <label>邮箱<input name="email" type="email" autocomplete="email" required placeholder="name@example.com"></label>
            <label>密码<input name="password" type="password" autocomplete="new-password" required minlength="8" placeholder="至少 8 位"></label>
            <label>家庭工作区名称<input name="workspaceName" maxlength="50" placeholder="例如：小宇的暑假计划"></label>
            <button class="cloud-submit" type="submit">注册并创建工作区</button>
          </form>
          <p id="cloudAuthError" class="cloud-form-error"></p>
          <button id="cloudRetry" class="cloud-retry" type="button" hidden>重新连接</button>
        </div>
      </div>`,
    );

    const app = document.querySelector(".app");
    app.insertAdjacentHTML(
      "afterbegin",
      `<section id="cloudBar" class="cloud-bar" hidden>
        <div class="cloud-workspace-main">
          <span class="cloud-online-dot"></span>
          <div><small>家庭工作区</small><strong id="cloudWorkspaceName">正在连接…</strong></div>
        </div>
        <div class="cloud-members" id="cloudMembers" aria-label="协作成员"></div>
        <div class="cloud-bar-actions">
          <span id="cloudSyncStatus" class="cloud-sync-status">正在连接</span>
          <button id="cloudManage" class="cloud-bar-button" type="button">成员与工作区</button>
          <button id="cloudLogout" class="cloud-bar-button cloud-quiet" type="button">退出</button>
        </div>
      </section>`,
    );

    document.body.insertAdjacentHTML(
      "beforeend",
      `<div id="cloudWorkspaceOverlay" class="cloud-workspace-overlay" hidden>
        <section class="cloud-workspace-dialog" role="dialog" aria-modal="true" aria-labelledby="cloudWorkspaceTitle">
          <header><div><p class="cloud-eyebrow">云端协作</p><h2 id="cloudWorkspaceTitle">成员与工作区</h2></div><button id="cloudWorkspaceClose" type="button" aria-label="关闭">×</button></header>
          <div id="cloudWorkspaceContent"></div>
        </section>
      </div>`,
    );

    document.querySelectorAll("[data-auth-tab]").forEach((button) => {
      button.addEventListener("click", () => showAuth(button.dataset.authTab));
    });
    document.getElementById("cloudLoginForm").addEventListener("submit", submitLogin);
    document.getElementById("cloudRegisterForm").addEventListener("submit", submitRegister);
    document.getElementById("cloudRetry").addEventListener("click", initCloud);
    document.getElementById("cloudManage").addEventListener("click", openWorkspaceDialog);
    document.getElementById("cloudWorkspaceClose").addEventListener("click", closeWorkspaceDialog);
    document.getElementById("cloudWorkspaceOverlay").addEventListener("click", (event) => {
      if (event.target.id === "cloudWorkspaceOverlay") closeWorkspaceDialog();
    });
    document.getElementById("cloudLogout").addEventListener("click", logoutCloud);
  }

  function showAuth(mode = "login", error = "") {
    document.body.classList.add("cloud-locked");
    const overlay = document.getElementById("cloudAuth");
    overlay.hidden = false;
    overlay.classList.add("show");
    const login = mode !== "register";
    document.getElementById("cloudLoginForm").hidden = !login;
    document.getElementById("cloudRegisterForm").hidden = login;
    document.querySelectorAll("[data-auth-tab]").forEach((button) => {
      button.classList.toggle("active", button.dataset.authTab === (login ? "login" : "register"));
    });
    document.getElementById("cloudAuthError").textContent = error;
  }

  function setAuthBusy(busy) {
    document.querySelectorAll(".cloud-auth-form button").forEach((button) => {
      button.disabled = busy;
    });
  }

  function formDataObject(form) {
    return Object.fromEntries(new FormData(form).entries());
  }

  async function submitLogin(event) {
    event.preventDefault();
    setAuthBusy(true);
    document.getElementById("cloudAuthError").textContent = "";
    try {
      const data = await api("auth/login", { method: "POST", body: formDataObject(event.currentTarget) });
      await receiveBootstrap(data);
    } catch (error) {
      showAuth("login", error.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function submitRegister(event) {
    event.preventDefault();
    setAuthBusy(true);
    document.getElementById("cloudAuthError").textContent = "";
    try {
      const data = await api("auth/register", { method: "POST", body: formDataObject(event.currentTarget) });
      await receiveBootstrap(data);
    } catch (error) {
      showAuth("register", error.message);
    } finally {
      setAuthBusy(false);
    }
  }

  function avatar(name) {
    return html(String(name || "?").trim().slice(0, 1).toUpperCase());
  }

  function renderCloudBar() {
    const bar = document.getElementById("cloudBar");
    bar.hidden = false;
    document.getElementById("cloudWorkspaceName").textContent = cloudData.workspace.name;
    document.getElementById("cloudMembers").innerHTML = cloudData.members
      .slice(0, 6)
      .map((member, index) => `<span class="cloud-avatar cloud-avatar-${index % 5}" title="${html(member.name)} · ${html(member.email)}">${avatar(member.name)}</span>`)
      .join("");
  }

  function setSyncStatus(text, mode = "ok") {
    const element = document.getElementById("cloudSyncStatus");
    if (!element) return;
    element.textContent = text;
    element.dataset.mode = mode;
  }

  async function receiveBootstrap(data) {
    cloudData = data;
    cloudVersion = Number(data.document.version || 0);
    cloudHydrating = true;
    const currentDate = selectedDate || START;
    state = data.document.state ? migrateLoadedState(data.document.state) : freshTemplate();
    selectedDate = currentDate >= START && currentDate <= END ? currentDate : START;
    calendarMonth = Number(selectedDate.slice(5, 7));
    state.selectedDate = selectedDate;
    normalizeTaskOrder(state);
    undoStack = [];
    redoStack = [];
    window.__cloudSessionReady = true;
    renderAll();
    cloudHydrating = false;
    cloudBaseState = syncedState();
    cloudLastSnapshot = JSON.stringify(cloudBaseState);
    cloudReady = true;
    document.body.classList.remove("cloud-locked");
    document.getElementById("cloudAuth").classList.remove("show");
    document.getElementById("cloudAuth").hidden = true;
    renderCloudBar();
    setSyncStatus("云端已同步", "ok");
    if (!data.document.state) {
      cloudPendingAction = "初始化了家庭学习计划";
      queueCloudSave(true);
    }
    startPolling();
    if (taskRouteId) showTaskRoute();
  }

  function queueCloudSave(immediate = false) {
    if (!cloudReady || cloudHydrating) return;
    const snapshot = JSON.stringify(syncedState());
    if (snapshot === cloudLastSnapshot) return;
    setSyncStatus("等待保存…", "pending");
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = setTimeout(flushCloudSave, immediate ? 0 : 450);
  }

  async function flushCloudSave() {
    if (!cloudReady || cloudHydrating) return;
    if (cloudSyncBusy) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(flushCloudSave, 350);
      return;
    }
    let localState = syncedState();
    if (JSON.stringify(localState) === cloudLastSnapshot) return;
    cloudSyncBusy = true;
    setSyncStatus("正在保存…", "pending");
    let action = cloudPendingAction;
    cloudPendingAction = "更新了学习计划";
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await api("state", {
            method: "PUT",
            body: { version: cloudVersion, state: localState, action },
          });
          cloudVersion = Number(result.document.version);
          cloudBaseState = deepClone(localState);
          cloudLastSnapshot = JSON.stringify(localState);
          cloudData.activity = [
            { userName: cloudData.user.name, action, createdAt: "刚刚" },
            ...(cloudData.activity || []),
          ].slice(0, 12);
          setSyncStatus("刚刚已保存", "ok");
          return;
        } catch (error) {
          if (error.code !== "version_conflict" || attempt > 0) throw error;
          const remoteState = error.data.currentState || freshTemplate();
          const merged = mergeStates(cloudBaseState, localState, remoteState);
          cloudVersion = Number(error.data.currentVersion || 0);
          cloudBaseState = deepClone(remoteState);
          cloudLastSnapshot = JSON.stringify(remoteState);
          cloudHydrating = true;
          const keepDate = selectedDate;
          state = migrateLoadedState(merged.state);
          selectedDate = keepDate;
          state.selectedDate = selectedDate;
          renderAll();
          cloudHydrating = false;
          localState = syncedState();
          action = merged.conflicts
            ? `合并了协作修改（处理 ${merged.conflicts} 处同时编辑）`
            : "合并了其他成员的最新修改";
          toast(merged.conflicts ? "检测到同时修改，已自动合并" : "已合并家庭成员的更新");
        }
      }
    } catch (error) {
      setSyncStatus("保存失败，稍后重试", "error");
      if (error.code === "state_too_large") toast(error.message);
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(flushCloudSave, 5000);
    } finally {
      cloudSyncBusy = false;
      if (JSON.stringify(syncedState()) !== cloudLastSnapshot) queueCloudSave();
    }
  }

  async function pollCloud() {
    if (!cloudReady || cloudHydrating || cloudSyncBusy || document.hidden) return;
    const localSnapshot = JSON.stringify(syncedState());
    if (localSnapshot !== cloudLastSnapshot) {
      await flushCloudSave();
      return;
    }
    try {
      const result = await api(`state?since=${cloudVersion}`);
      if (result.unchanged) return;
      const documentState = result.document;
      if (!documentState.state) return;
      cloudHydrating = true;
      const keepDate = selectedDate;
      state = migrateLoadedState(documentState.state);
      selectedDate = keepDate;
      state.selectedDate = selectedDate;
      normalizeTaskOrder(state);
      undoStack = [];
      redoStack = [];
      renderAll();
      cloudHydrating = false;
      cloudVersion = Number(documentState.version);
      cloudBaseState = syncedState();
      cloudLastSnapshot = JSON.stringify(cloudBaseState);
      setSyncStatus(`已同步 ${documentState.updatedByName || "家庭成员"} 的更新`, "ok");
      toast(`${documentState.updatedByName || "家庭成员"} 更新了学习计划`);
      if (taskRouteId) showTaskRoute();
    } catch (error) {
      if (error.status === 401) {
        cloudReady = false;
        showAuth("login", "登录状态已过期，请重新登录");
      } else {
        setSyncStatus("连接暂时中断", "error");
      }
    }
  }

  function startPolling() {
    clearInterval(cloudPollTimer);
    cloudPollTimer = setInterval(pollCloud, POLL_INTERVAL);
  }

  function showTaskRoute() {
    document.querySelector(".cloud-task-missing")?.remove();
    const task = state.tasks.find((item) => item.id === taskRouteId);
    document.body.classList.add("cloud-task-route");
    if (!task) {
      originalCloseModal("detailModal");
      document.body.insertAdjacentHTML(
        "beforeend",
        `<div class="cloud-task-missing"><h2>没有找到这个任务</h2><p>它可能已被其他成员删除。</p><a href="/" data-cloud-home>返回主页</a></div>`,
      );
      document.querySelector("[data-cloud-home]").addEventListener("click", navigateHome);
      return;
    }
    originalOpenDetail(taskRouteId);
    const modal = document.getElementById("detailModal");
    modal.classList.add("cloud-detail-page");
    const close = modal.querySelector(".close");
    close.textContent = "←";
    close.setAttribute("aria-label", "返回主页");
    close.title = "返回主页";
    enhanceDetailActions(task);
    document.title = `${task.title}｜暑假宝典`;
  }

  function enhanceDetailActions(task) {
    const scroll = document.getElementById("detailScroll");
    const old = scroll.querySelector(".cloud-detail-actions");
    if (old) old.remove();
    const actions = document.createElement("div");
    actions.className = "cloud-detail-actions";
    actions.innerHTML = `
      <a class="cloud-detail-back" href="/" data-cloud-home>← 返回每日任务</a>
      <button type="button" data-detail-complete>${task.done ? "取消完成" : "✓ 标记完成"}</button>
      <button type="button" data-detail-delay ${task.fixed ? "disabled title=\"固定课程保持原日期\"" : ""}>Delay +1 天</button>
    `;
    scroll.prepend(actions);
    actions.querySelector("[data-cloud-home]").addEventListener("click", navigateHome);
    actions.querySelector("[data-detail-complete]").addEventListener("click", () => {
      toggleTask(task.id);
      originalOpenDetail(task.id);
      enhanceDetailActions(state.tasks.find((item) => item.id === task.id));
    });
    actions.querySelector("[data-detail-delay]").addEventListener("click", () => {
      if (task.fixed) return;
      delayTask(task.id);
      originalOpenDetail(task.id);
      enhanceDetailActions(state.tasks.find((item) => item.id === task.id));
    });
  }

  function openWorkspaceDialog() {
    const overlay = document.getElementById("cloudWorkspaceOverlay");
    const workspaceButtons = cloudData.workspaces
      .map(
        (workspace) => `<button class="cloud-workspace-item ${workspace.id === cloudData.workspace.id ? "active" : ""}" type="button" data-switch-workspace="${html(workspace.id)}">
          <span><strong>${html(workspace.name)}</strong><small>${workspace.role === "owner" ? "我创建的" : "协作成员"}</small></span>
          <b>${workspace.id === cloudData.workspace.id ? "当前" : "切换"}</b>
        </button>`,
      )
      .join("");
    const members = cloudData.members
      .map(
        (member) => `<li><span class="cloud-avatar">${avatar(member.name)}</span><div><strong>${html(member.name)}</strong><small>${html(member.email)}</small></div><b>${member.role === "owner" ? "创建者" : "成员"}</b></li>`,
      )
      .join("");
    const activity = (cloudData.activity || [])
      .map((item) => `<li><strong>${html(item.userName)}</strong> ${html(item.action)}<small>${html(item.createdAt)}</small></li>`)
      .join("") || "<li>还没有协作动态</li>";
    document.getElementById("cloudWorkspaceContent").innerHTML = `
      <div class="cloud-dialog-grid">
        <section class="cloud-dialog-card">
          <h3>邀请家人加入</h3>
          <p>把邀请码发给家人。对方注册后输入邀请码，就会进入同一个学习空间。</p>
          <div class="cloud-invite"><code>${html(cloudData.workspace.inviteCode)}</code><button id="cloudCopyInvite" type="button">复制邀请码</button></div>
          <ul class="cloud-member-list">${members}</ul>
        </section>
        <section class="cloud-dialog-card">
          <h3>我的工作区</h3>
          <div class="cloud-workspace-list">${workspaceButtons}</div>
          <form id="cloudJoinForm" class="cloud-inline-form"><input name="code" required maxlength="16" placeholder="输入家人的邀请码"><button type="submit">加入</button></form>
          <form id="cloudCreateForm" class="cloud-inline-form"><input name="name" required maxlength="50" placeholder="新工作区名称"><button type="submit">新建</button></form>
        </section>
      </div>
      <section class="cloud-dialog-card cloud-activity-card"><h3>最近协作动态</h3><ul class="cloud-activity-list">${activity}</ul></section>
      <p id="cloudDialogError" class="cloud-form-error"></p>`;
    overlay.hidden = false;
    overlay.classList.add("show");
    document.getElementById("cloudCopyInvite").addEventListener("click", copyInvite);
    document.getElementById("cloudJoinForm").addEventListener("submit", joinWorkspace);
    document.getElementById("cloudCreateForm").addEventListener("submit", createWorkspace);
    document.querySelectorAll("[data-switch-workspace]").forEach((button) => {
      button.addEventListener("click", () => switchWorkspace(button.dataset.switchWorkspace));
    });
  }

  function closeWorkspaceDialog() {
    const overlay = document.getElementById("cloudWorkspaceOverlay");
    overlay.classList.remove("show");
    overlay.hidden = true;
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(cloudData.workspace.inviteCode);
      toast("邀请码已复制");
    } catch {
      toast(`邀请码：${cloudData.workspace.inviteCode}`);
    }
  }

  async function workspaceMutation(path, body) {
    const errorBox = document.getElementById("cloudDialogError");
    errorBox.textContent = "";
    try {
      await flushCloudSave();
      const data = await api(path, { method: "POST", body });
      closeWorkspaceDialog();
      await receiveBootstrap(data);
      toast("工作区已切换");
    } catch (error) {
      errorBox.textContent = error.message;
    }
  }

  function joinWorkspace(event) {
    event.preventDefault();
    workspaceMutation("workspaces/join", formDataObject(event.currentTarget));
  }

  function createWorkspace(event) {
    event.preventDefault();
    workspaceMutation("workspaces/create", formDataObject(event.currentTarget));
  }

  function switchWorkspace(workspaceId) {
    if (workspaceId === cloudData.workspace.id) return;
    workspaceMutation("workspaces/switch", { workspaceId });
  }

  async function logoutCloud() {
    if (!confirm("确定退出当前账号吗？未保存的修改会先同步到云端。")) return;
    await flushCloudSave();
    try {
      await api("auth/logout", { method: "POST" });
    } finally {
      cloudReady = false;
      window.__cloudSessionReady = false;
      clearInterval(cloudPollTimer);
      document.getElementById("cloudBar").hidden = true;
      showAuth("login", "已安全退出");
    }
  }

  function labelMutation(original, label) {
    return function (...args) {
      cloudPendingAction = typeof label === "function" ? label(...args) : label;
      return original.apply(this, args);
    };
  }

  saveState = function cloudSaveState() {
    originalSaveState();
    queueCloudSave();
  };

  celebrateTaskCompletion = function cloudCompletion(name) {
    playCompletionSound();
    toast(name ? `已完成：${name}` : "任务已完成");
  };

  celebrate = function cloudCelebrationDisabled() {};
  celebrated = true;

  function resetTaskRouteView() {
    document.querySelector(".cloud-task-missing")?.remove();
    document.body.classList.remove("cloud-task-route");
    const modal = document.getElementById("detailModal");
    modal.classList.remove("cloud-detail-page");
    modal.querySelector(".cloud-detail-actions")?.remove();
    const close = modal.querySelector(".close");
    close.textContent = "×";
    close.setAttribute("aria-label", "关闭");
    close.title = "关闭";
    originalCloseModal("detailModal");
    document.title = defaultDocumentTitle;
    if (cloudReady) renderProgress();
  }

  function navigateTask(id, { replace = false } = {}) {
    taskRouteId = id;
    const url = `/task/${encodeURIComponent(id)}`;
    history[replace ? "replaceState" : "pushState"]({ taskId: id }, "", url);
    document.getElementById("petVideo")?.pause();
    showTaskRoute();
  }

  function navigateHome(event, { replace = true } = {}) {
    if (event) event.preventDefault();
    taskRouteId = "";
    history[replace ? "replaceState" : "pushState"]({}, "", "/");
    resetTaskRouteView();
  }

  openDetail = function cloudOpenDetail(id) {
    navigateTask(id);
  };

  closeModal = function cloudCloseModal(id) {
    if (id === "detailModal" && taskRouteId) {
      navigateHome();
      return;
    }
    originalCloseModal(id);
  };

  toggleTask = labelMutation(toggleTask, "更新了任务完成状态");
  deleteTask = labelMutation(deleteTask, "删除了一项任务");
  delayTask = labelMutation(delayTask, "将任务 Delay +1 天");
  moveTaskSlot = labelMutation(moveTaskSlot, "调整了任务时段");
  dropTask = labelMutation(dropTask, "拖拽调整了任务时段");
  dropOnTaskCard = labelMutation(dropOnTaskCard, "重新排列了任务顺序");
  saveEditedTask = labelMutation(saveEditedTask, "新增或编辑了一项任务");
  quickUpdate = labelMutation(quickUpdate, "更新了任务详情");
  commitSmart = labelMutation(commitSmart, "通过智能排程新增了任务");
  insertBufferDay = labelMutation(insertBufferDay, "插入了一个缓冲日");
  undoBufferDay = labelMutation(undoBufferDay, "撤销了一个缓冲日");
  undoAction = labelMutation(undoAction, "撤销了上一步操作");
  redoAction = labelMutation(redoAction, "重做了上一步操作");
  resetAll = labelMutation(resetAll, "重置了学习计划模板");
  importData = labelMutation(importData, "导入了学习进度");

  async function initCloud() {
    document.getElementById("cloudRetry").hidden = true;
    try {
      const data = await api("bootstrap");
      await receiveBootstrap(data);
    } catch (error) {
      if (error.status === 401) {
        showAuth("login", "");
      } else if (error.code === "db_not_configured") {
        showAuth("login", "Cloudflare D1 尚未绑定。请按 README 把数据库绑定名设置为 DB，然后重新部署。");
        document.getElementById("cloudRetry").hidden = false;
      } else {
        showAuth("login", `暂时无法连接云端：${error.message}`);
        document.getElementById("cloudRetry").hidden = false;
      }
    }
  }

  installShell();
  document.getElementById("celebrationOverlay").remove();
  initCloud();
  window.addEventListener("popstate", () => {
    const routeId = taskIdFromPath();
    taskRouteId = routeId;
    if (routeId) {
      if (cloudReady) showTaskRoute();
    } else {
      resetTaskRouteView();
    }
  });
  window.addEventListener("online", pollCloud);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollCloud();
  });
})();
