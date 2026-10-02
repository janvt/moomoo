import { createPasskey, getPasskey, supported } from "./webauthn.js";

const $app = document.getElementById("app");
const PATTERN_ICON = { tinkle: "🎐", quiet: "🔔", loud: "📯", obnoxious: "🚨" };
const STATUS_TEXT = { pending: "on its way…", rung: "rang", denied: "denied", failed: "failed", lost: "lost" };

// ---------- tiny DOM helper (never uses innerHTML for data) ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

function ago(when) {
  const t = typeof when === "number" ? when : Date.parse(when);
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
const stamp = (t) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function toast(text, kind = "info") {
  const t = h("div", { class: `toast toast-${kind}`, role: "status" }, text);
  document.body.append(t);
  setTimeout(() => t.classList.add("show"), 10);
  setTimeout(() => (t.classList.remove("show"), setTimeout(() => t.remove(), 300)), 4500);
}

// ---------- shell ----------
let me = null;
let timers = [];
const clearTimers = () => (timers.forEach(clearInterval), (timers = []));

function shell(...content) {
  const nav = me
    ? h(
        "nav",
        { class: "nav" },
        h("a", { href: "#/", class: location.hash.startsWith("#/admin") ? "" : "active" }, "Bell"),
        me.user.role === "admin" && h("a", { href: "#/admin", class: location.hash.startsWith("#/admin") ? "active" : "" }, "Barn office"),
        h("button", { class: "link", onclick: logout }, "Log out"),
      )
    : null;
  $app.replaceChildren(
    h(
      "header",
      { class: "hero" },
      h(
        "div",
        { class: "mascots", "aria-hidden": "true" },
        h("img", { class: "cow", src: "/cow.svg", alt: "", width: 56, height: 56 }),
        h("span", { class: "bell" }, "🔔"),
      ),
      h("h1", {}, "MooMoo"),
      h("h2", { class: "tagline" }, "Jan's IoT cowbell. Handle with care. Or not…"),
      nav,
    ),
    h("main", {}, ...content),
    h("footer", {}, me && haStatus()),
  );
}

const HA_LABEL = { ok: "connected", unknown: "not set up yet", stale: "silent", webhook_failing: "not answering" };

function haStatus() {
  const el = h("p", { class: "ha-status", id: "ha-status" });
  renderHaStatus(el);
  return el;
}

function renderHaStatus(el = document.getElementById("ha-status")) {
  const ha = me?.ha;
  if (!el || !ha) return;
  el.className = `ha-status ha-${ha.status}`;
  el.title = ha.detail;
  el.replaceChildren(
    h("span", { class: "dot", "aria-hidden": "true" }),
    h("span", {}, `Home Assistant: ${HA_LABEL[ha.status] ?? ha.status}`),
    ha.last_seen && h("span", { class: "muted" }, `· last heard ${ago(ha.last_seen)}`),
  );
}

async function logout() {
  await api("POST", "/auth/logout").catch(() => {});
  me = null;
  location.hash = "#/";
  route();
}

// ---------- login / invite ----------
function loginView(error) {
  clearTimers();
  shell(
    h(
      "section",
      { class: "card center" },
      h("h2", {}, "Grüezi!"),
      h("p", {}, "Log in with your passkey to ring Jan's cowbell."),
      supported()
        ? h("button", { class: "btn btn-big", onclick: doLogin }, "Log in with passkey")
        : h("p", { class: "warn" }, "This browser doesn't support passkeys."),
      error && h("p", { class: "warn" }, error),
      h("p", { class: "muted small" }, "No passkey yet? Use the invite link Jan sent you."),
    ),
  );
}

async function doLogin() {
  try {
    const { flow_id, options } = await api("POST", "/auth/login/options");
    const response = await getPasskey(options);
    await api("POST", "/auth/login/verify", { flow_id, response });
    location.hash = "#/";
    await route();
  } catch (e) {
    loginView(e.name === "NotAllowedError" ? "Login was cancelled." : e.message);
  }
}

function inviteView(token, error) {
  clearTimers();
  shell(
    h(
      "section",
      { class: "card center" },
      h("h2", {}, "You've been invited to the barn"),
      h("p", {}, "Set up a passkey on this device. After that you log in with your fingerprint or face, no password needed."),
      h(
        "button",
        {
          class: "btn btn-big",
          onclick: async () => {
            try {
              const { flow_id, options } = await api("POST", "/auth/register/options", { invite: token });
              const response = await createPasskey(options);
              await api("POST", "/auth/register/verify", { flow_id, response });
              history.replaceState(null, "", "/#/");
              toast("Passkey saved. Welcome to the barn!", "ok");
              await route();
            } catch (e) {
              inviteView(token, e.name === "NotAllowedError" ? "Passkey setup was cancelled." : e.message);
            }
          },
        },
        "Create passkey",
      ),
      error && h("p", { class: "warn" }, error),
    ),
  );
}

// ---------- friend view ----------
async function bellView() {
  clearTimers();
  const rings = await api("GET", "/rings?limit=30");

  const status = h("section", { class: "card status" });
  const buttons = h("section", { class: "patterns" });
  const result = h("div", { class: "result", "aria-live": "polite" });
  let cooldown = me.cooldown_seconds;
  let pending = me.pending_ring;

  function renderStatus() {
    const s = me.state;
    const online = s.stale || s.online == null ? ["unknown", "Bell status unknown"] : s.online ? ["ok", "Bell online"] : ["bad", "Bell offline"];
    const sleep = s.stale || s.sleep == null ? null : s.sleep ? ["sleep", "Jan is asleep 🌙"] : ["ok", "Jan is awake"];
    status.replaceChildren(
      ...[
      h("span", { class: `pill pill-${online[0]}` }, online[1]),
      sleep && h("span", { class: `pill pill-${sleep[0]}` }, sleep[1]),
      h("span", { class: "pill" }, s.last_ring ? `Last rung ${ago(s.last_ring.at)} (${s.last_ring.pattern})` : "Never rung"),
      s.sleep && !s.stale && h("p", { class: "muted small" }, "The barn will probably say no right now. You can still try."),
      ].filter(Boolean),
    );
  }

  function reason() {
    if (pending) return "A ring is on its way";
    if (!me.state.stale && me.state.online === false) return "Bell is offline";
    if (cooldown > 0) return `Swinging… ${cooldown}s`;
    return null;
  }

  function renderButtons() {
    buttons.replaceChildren(
      ...me.patterns.map((p) => {
        const why = reason();
        return h(
          "button",
          { class: `pattern pattern-${p.id}`, disabled: !!why, onclick: () => ring(p.id) },
          h("span", { class: "icon", "aria-hidden": "true" }, PATTERN_ICON[p.id] ?? "🔔"),
          h("span", { class: "label" }, p.label),
          why && h("span", { class: "why" }, why),
        );
      }),
    );
  }

  async function ring(pattern) {
    try {
      const { ring } = await api("POST", "/ring", { pattern });
      pending = ring;
      result.replaceChildren(h("p", { class: "pending" }, "🐄 Sending to the barn…"));
      await refresh();
      if (ring.status === "pending") pollRing(ring.id);
      else {
        showResult(ring);
        renderHistory((await api("GET", "/rings?limit=30")).rings);
      }
    } catch (e) {
      result.replaceChildren(h("p", { class: "warn" }, e.message));
      if (e.data?.retry_after) cooldown = e.data.retry_after;
      await refresh();
    }
  }

  function pollRing(id) {
    const t = setInterval(async () => {
      try {
        const { ring } = await api("GET", `/rings/${id}`);
        if (ring.status === "pending") return;
        clearInterval(t);
        pending = null;
        showResult(ring);
        await refresh();
        renderHistory((await api("GET", "/rings?limit=30")).rings);
      } catch {}
    }, 1500);
    timers.push(t);
  }

  function showResult(r) {
    const ok = r.status === "rung";
    result.replaceChildren(
      h("p", { class: ok ? "ok" : "warn" }, ok ? `${PATTERN_ICON[r.pattern] ?? "🔔"} MOO! The bell rang.` : r.message || `Ring ${STATUS_TEXT[r.status]}.`),
    );
  }

  async function refresh() {
    me = await api("GET", "/me");
    cooldown = me.cooldown_seconds;
    pending = me.pending_ring;
    renderStatus();
    renderButtons();
    renderHaStatus();
  }

  const history = h("ol", { class: "history" });
  function renderHistory(list) {
    history.replaceChildren(
      ...(list.length
        ? list.map((r) =>
            h(
              "li",
              { class: `ring-${r.status}` },
              h("span", { class: "when" }, stamp(r.requested_at)),
              h("span", {}, `${PATTERN_ICON[r.pattern] ?? ""} ${r.pattern}`),
              h("span", { class: "st" }, STATUS_TEXT[r.status]),
              r.message && h("span", { class: "msg" }, r.message),
            ),
          )
        : [h("li", { class: "muted" }, "Nothing yet. The barn is suspiciously quiet.")]),
    );
  }
  renderHistory(rings.rings);

  shell(
    status,
    h("h2", {}, "Ring the bell"),
    buttons,
    result,
    h("section", { class: "card" }, h("h2", {}, "Reign of terror"), history),
  );
  renderStatus();
  renderButtons();
  if (pending) pollRing(pending.id);

  timers.push(
    setInterval(() => {
      if (cooldown <= 0) return;
      if (--cooldown === 0) refresh().catch(() => {});
      else renderButtons();
    }, 1000),
    setInterval(() => refresh().catch(() => {}), 15000),
  );
}

// ---------- admin view ----------
async function adminView() {
  clearTimers();
  const o = await api("GET", "/admin/overview");
  const reload = () => adminView().catch((e) => toast(e.message, "bad"));

  const users = h(
    "section",
    { class: "card" },
    h("h2", {}, "Herd"),
    h(
      "ul",
      { class: "admin-list" },
      ...o.users.map((u) =>
        h(
          "li",
          {},
          h("strong", {}, `${u.name} `, h("span", { class: "muted small" }, `${u.role} · ${u.passkeys} passkey${u.passkeys === 1 ? "" : "s"}`)),
          h("button", { class: "link", onclick: () => invite({ user_id: u.id }) }, "New passkey invite link"),
        ),
      ),
    ),
    h(
      "form",
      {
        class: "row",
        onsubmit: (e) => {
          e.preventDefault();
          invite({ name: e.target.elements.name.value });
        },
      },
      h("input", { name: "name", placeholder: "New friend's name", required: true, maxlength: 40 }),
      h("button", { class: "btn" }, "Invite"),
    ),
  );

  async function invite(body) {
    try {
      const { url, expires_at } = await api("POST", "/admin/invites", body);
      const box = h("input", { value: url, readonly: true, onclick: (e) => e.target.select() });
      users.append(h("div", { class: "invite" }, h("p", {}, `One-time link, valid until ${stamp(expires_at)}:`), box));
      box.select();
      await navigator.clipboard?.writeText(url).then(() => toast("Invite link copied.", "ok"), () => {});
    } catch (e) {
      toast(e.message, "bad");
    }
  }

  const s = o.settings;
  const field = (name, label, value) => h("label", {}, label, h("input", { name, type: "number", min: 0, value }));
  const settings = h(
    "section",
    { class: "card" },
    h("h2", {}, "Rules"),
    h(
      "form",
      {
        class: "grid2",
        onsubmit: async (e) => {
          e.preventDefault();
          const f = e.target.elements;
          try {
            await api("PUT", "/admin/settings", {
              cooldown_seconds: Number(f.cooldown_seconds.value),
              hourly_limit: Number(f.hourly_limit.value),
              ring_timeout_seconds: Number(f.ring_timeout_seconds.value),
            });
            toast("Rules saved.", "ok");
            reload();
          } catch (err) {
            toast(err.message, "bad");
          }
        },
      },
      field("cooldown_seconds", "Cooldown (s)", s.cooldown_seconds),
      field("hourly_limit", "Rings per hour per friend", s.hourly_limit),
      field("ring_timeout_seconds", "HA answer timeout (s)", s.ring_timeout_seconds),
      h("button", { class: "btn" }, "Save rules"),
    ),
  );

  shell(
    users,
    settings,
    h(
      "details",
      { class: "card" },
      h("summary", {}, h("h2", { class: "inline" }, "Audit log")),
      h("ul", { class: "audit" }, ...o.audit.map((a) => h("li", {}, h("span", { class: "when" }, stamp(a.created_at)), ` ${a.action} `, h("code", {}, a.detail ?? "")))),
    ),
  );
}

// ---------- router ----------
async function route() {
  const hash = location.hash || "#/";
  const invite = hash.match(/^#\/invite\/([A-Za-z0-9_-]+)$/);
  if (invite) return inviteView(invite[1]);
  try {
    me = await api("GET", "/me");
  } catch (e) {
    me = null;
    if (e.status === 401) return loginView();
    return loginView(e.message);
  }
  try {
    if (hash.startsWith("#/admin") && me.user.role === "admin") await adminView();
    else await bellView();
  } catch (e) {
    toast(e.message, "bad");
  }
}

window.addEventListener("hashchange", route);
route();
