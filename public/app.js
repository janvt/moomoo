import { createPasskey, getPasskey, supported } from "./webauthn.js";

const $app = document.getElementById("app");
const PATTERN_ICON = { tinkle: "🎐", quiet: "🔔", loud: "📯", obnoxious: "🚨", rhythm: "🥁" };
const REACTIONS = { heart: "❤️", fire: "🔥", joy: "😂", eggplant: "🍆" };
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
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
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
// Home Screen apps on iOS resume instead of reloading, so they'd run old code
// forever. /api/me carries the deployed version; when it changes, reload.
let loadedVersion = null;
const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;

function reloadIfNewVersion(m) {
  if (!m?.version) return;
  if (loadedVersion === null) return void (loadedVersion = m.version);
  if (m.version === loadedVersion || m.pending_ring) return;
  // While a deploy rolls out, old and new versions can answer alternately:
  // reload at most once a minute so that can't turn into a reload loop.
  let last = 0;
  try {
    last = Number(sessionStorage.getItem("moomoo-reloaded-at")) || 0;
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem("moomoo-reloaded-at", String(Date.now()));
  } catch {}
  location.reload();
}
let timers = [];
// Called when the tab becomes visible again; set by the current view.
let onVisible = null;
const clearTimers = () => (timers.forEach(clearInterval), (timers = []), (onVisible = null));
// A background tab (e.g. a forgotten desktop tab) shouldn't poll the API all day.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) onVisible?.();
});

function shell(...content) {
  const nav = me
    ? h(
        "nav",
        { class: "nav" },
        h("a", { href: "#/", class: /^#\/(admin|viehschau)/.test(location.hash) ? "" : "active" }, "Bell"),
        me.user.role === "admin" && h("a", { href: "#/viehschau", class: location.hash.startsWith("#/viehschau") ? "active" : "" }, "🎀 Viehschau"),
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
    h(
      "footer",
      {},
      me && haStatus(),
      // Installed apps have no reload button or pull-to-refresh.
      standalone && h("p", {}, h("button", { class: "link", onclick: () => location.reload() }, "↻ Reload")),
    ),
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
    const { options } = await api("POST", "/auth/login/options");
    const response = await getPasskey(options);
    await api("POST", "/auth/login/verify", { response });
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
  const [rings, stats] = await Promise.all([api("GET", "/rings?limit=10"), api("GET", "/stats")]);
  // Friends collect achievements; Jan doesn't.
  const trophies = me.user.role === "admin" ? null : trophyCard();
  const statsSlot = h("div", {}, statsCard(stats));
  const refreshStats = async () => statsSlot.replaceChildren(statsCard(await api("GET", "/stats")));

  const status = h("section", { class: "card status" });
  // Optional note that goes with the next ring (shown in Jan's notification).
  const note = h("input", { class: "ring-note", type: "text", maxlength: 140, placeholder: "Add a note (optional)", autocomplete: "off", enterkeyhint: "done", "aria-label": "Note for Jan" });
  const buttons = h("section", { class: "patterns" });
  const result = h("div", { class: "result", "aria-live": "polite" });
  let cooldown = me.cooldown_seconds;
  let pending = me.pending_ring;
  // After cooldown/pending: the tap pad renders right away and asks reason().
  const tapPad = rhythmCard(() => reason(), (taps) => send("/ring/rhythm", { taps }));

  function renderStatus() {
    const s = me.state;
    const online = s.stale || s.online == null ? ["unknown", "Bell status unknown"] : s.online ? ["ok", "Bell online"] : ["bad", "Bell offline"];
    const sleep = s.stale || s.sleep == null ? null : s.sleep ? ["sleep", "Jan is asleep 🌙"] : ["ok", "Jan is awake"];
    const home = s.stale || s.home == null ? null : s.home ? ["ok", "Jan is home 🏠"] : ["unknown", "Jan is out"];
    const muted = !s.stale && s.muted === true;
    status.replaceChildren(
      ...[
      h("span", { class: `pill pill-${online[0]}` }, online[1]),
      muted && h("span", { class: "pill pill-bad" }, "🔇 MooMoo is on mute"),
      home && h("span", { class: `pill pill-${home[0]}` }, home[1]),
      sleep && h("span", { class: `pill pill-${sleep[0]}` }, sleep[1]),
      h("span", { class: "pill" }, s.last_ring ? `Last rung ${ago(s.last_ring.at)} (${s.last_ring.pattern})` : "Never rung"),
      muted
        ? h("p", { class: "muted small" }, s.mute_reason ? `Jan says: “${s.mute_reason}”. Rings are refused until he unmutes.` : "Jan hit the big snooze button. Rings are refused until he unmutes.")
        : s.stale
          ? null
          : s.sleep
            ? h("p", { class: "muted small" }, "Jan's asleep: your ring waits and plays when he wakes up ⏰")
            : s.home === false && h("p", { class: "muted small" }, "Jan's out: your ring waits and plays when he gets home 🏠"),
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
    tapPad.render();
  }

  const ring = (pattern) => send("/ring", { pattern });

  /** Sends a ring (a profile or a tap rhythm) with the note, then follows it. Resolves true if it was accepted. */
  async function send(path, body) {
    try {
      const { ring } = await api("POST", path, { ...body, note: note.value });
      note.value = "";
      pending = ring;
      result.replaceChildren(h("p", { class: "pending" }, "🐄 Sending to the barn…"));
      await refresh();
      if (ring.status === "pending") pollRing(ring.id);
      else {
        showResult(ring);
        renderHistory((await api("GET", "/rings?limit=10")).rings);
      }
      await refreshStats();
      return true;
    } catch (e) {
      result.replaceChildren(h("p", { class: "warn" }, e.message));
      if (e.data?.retry_after) cooldown = e.data.retry_after;
      await refresh();
      await refreshStats();
      return false;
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
        renderHistory((await api("GET", "/rings?limit=10")).rings);
        await refreshStats();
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
    reloadIfNewVersion(me);
    maybeStorm(me);
    maybeTrophyStorm(me, trophies);
    cooldown = me.cooldown_seconds;
    pending = me.pending_ring;
    renderStatus();
    renderButtons();
    renderHaStatus();
  }

  const history = h("ol", { class: "history" });
  const isAdmin = me.user.role === "admin";
  let historyList = [];

  // Jan reacts to friends' rings (optionally with a comment); friends see both on theirs.
  // Ring id → what to confirm under its comment on the next render ("sent" / "removed").
  const commentNews = new Map();

  async function saveReaction(r, reaction, text) {
    const before = r.reaction_text ?? null;
    try {
      const out = await api("PUT", `/admin/rings/${r.id}/reaction`, { reaction, text });
      r.reaction = out.reaction;
      r.reaction_text = out.text;
      if (out.reaction && out.text !== before) commentNews.set(r.id, out.text ? "sent" : "removed");
      renderHistory(historyList);
      return true;
    } catch (e) {
      toast(e.message, "bad");
      return false;
    }
  }

  /** The comment under Jan's emoji: type, then Send (or Enter). Says what's unsent, sending, sent or failed. */
  function commentForm(r) {
    const saved = r.reaction_text ?? "";
    const input = h("input", {
      class: "react-text",
      type: "text",
      maxlength: 140,
      value: saved,
      placeholder: "Add a comment (optional)",
      autocomplete: "off",
      enterkeyhint: "send",
      "aria-label": "Comment with your reaction",
    });
    const send = h("button", { class: "react-send", type: "submit", disabled: true }, saved ? "Update" : "Send");
    const news = commentNews.get(r.id);
    commentNews.delete(r.id);
    const status = h(
      "span",
      { class: `react-status${news ? " react-status-done" : ""}`, role: "status", "aria-live": "polite" },
      news === "sent" ? "Sent ✓ She's been told." : news === "removed" ? "Comment removed." : "",
    );
    const setStatus = (text, kind = "") => {
      status.className = `react-status${kind ? ` react-status-${kind}` : ""}`;
      status.textContent = text;
    };
    const dirty = () => input.value.trim() !== saved;
    input.addEventListener("input", () => {
      input.classList.toggle("dirty", dirty());
      send.disabled = !dirty();
      setStatus(dirty() ? "Not sent yet." : "", dirty() ? "pending" : "");
    });
    return h(
      "form",
      {
        class: "react-comment",
        onsubmit: async (e) => {
          e.preventDefault();
          if (!dirty() || input.disabled) return;
          input.disabled = send.disabled = true;
          send.textContent = "Sending…";
          setStatus("");
          // Success re-renders the row with "Sent ✓"; a failure keeps the text here to retry.
          if (!(await saveReaction(r, r.reaction, input.value.trim()))) {
            input.disabled = send.disabled = false;
            send.textContent = saved ? "Update" : "Send";
            setStatus("Couldn't send. Try again.", "bad");
            input.focus();
          }
        },
      },
      input,
      send,
      status,
    );
  }

  function reactionRow(r) {
    if (isAdmin && r.user_role === "friend" && r.status === "rung") {
      // The comment rides along with the emoji; it only shows once one is picked.
      const form = r.reaction && commentForm(r);
      const comment = form?.querySelector("input");
      const buttons = h(
        "span",
        { class: "reactions", role: "group", "aria-label": "React" },
        ...Object.entries(REACTIONS).map(([id, emoji]) =>
          h(
            "button",
            {
              class: `react${r.reaction === id ? " picked" : ""}`,
              "aria-pressed": String(r.reaction === id),
              title: r.reaction === id ? "Remove reaction" : `React ${emoji}`,
              // Switching emoji keeps the comment; removing the reaction removes it too.
              onclick: () => saveReaction(r, r.reaction === id ? null : id, r.reaction === id ? null : (comment?.value.trim() ?? "")),
            },
            emoji,
          ),
        ),
      );
      return form ? [buttons, form] : buttons;
    }
    return (
      r.reaction &&
      h("span", { class: "reacted", title: "Jan's reaction" }, `Jan: ${REACTIONS[r.reaction] ?? ""}${r.reaction_text ? ` “${r.reaction_text}”` : ""}`)
    );
  }

  function renderHistory(list) {
    historyList = list;
    history.replaceChildren(
      ...(list.length
        ? list.map((r) =>
            h(
              "li",
              { class: r.queued ? "ring-queued" : `ring-${r.status}` },
              h("span", { class: "when" }, stamp(r.requested_at)),
              h(
                "span",
                {},
                `${PATTERN_ICON[r.pattern] ?? ""} ${r.pattern}`,
                isAdmin && r.user_name ? h("span", { class: "muted small" }, ` · ${r.user_name}`) : null,
                r.rhythm && h("button", { class: "replay", title: "Play this rhythm", "aria-label": "Play this rhythm", onclick: () => playRhythm(JSON.parse(r.rhythm)) }, "▶"),
              ),
              h("span", { class: "st" }, r.queued ? "queued ⏰" : STATUS_TEXT[r.status]),
              typeof r.loudness === "number" && h("span", { class: "loud", title: "How loud it was at the bell" }, `📢 ${Math.round(r.loudness)} dB`),
              r.note && h("span", { class: "note" }, `“${r.note}”`),
              r.message && h("span", { class: "msg" }, r.message),
              reactionRow(r),
            ),
          )
        : [h("li", { class: "muted" }, "Nothing yet. The barn is suspiciously quiet.")]),
    );
  }
  renderHistory(rings.rings);

  shell(
    status,
    h("h2", {}, "Ring the bell"),
    note,
    buttons,
    tapPad.el,
    result,
    statsSlot,
    trophies,
    h("section", { class: "card" }, h("h2", {}, "Reign of terror"), history),
    !isAdmin && pushCard(),
  );
  renderStatus();
  renderButtons();
  if (pending) pollRing(pending.id);
  maybeStorm(me);
  maybeTrophyStorm(me, trophies);

  timers.push(
    setInterval(() => {
      if (cooldown <= 0) return;
      if (--cooldown === 0) refresh().catch(() => {});
      else renderButtons();
    }, 1000),
    setInterval(() => {
      if (!document.hidden) poll();
    }, 15000),
  );
  onVisible = poll;

  // Also picks up Jan's reactions (and rings from other devices) without a reload.
  function poll() {
    refresh().catch(() => {});
    api("GET", "/rings?limit=10").then((r) => {
      // Don't yank a reaction comment out from under Jan while he's typing or hasn't sent it.
      if (!document.activeElement?.classList.contains("react-text") && !history.querySelector(".react-text.dirty")) renderHistory(r.rings);
    }, () => {});
  }
}

// ---------- tap rhythm ----------
// She taps a rhythm on the pad; the bell plays it back, one swing per tap.
// Longer presses mean bigger swings. Mirrors src/lib/rhythm.ts.
const RHYTHM = { maxHits: 40, maxSpanMs: 15_000, softMs: 80, hardMs: 500, ampMin: 35, ampMax: 80, speed: 1200, accel: 8000 };
const tapStrength = (d) => Math.min(1, Math.max(0, (d - RHYTHM.softMs) / (RHYTHM.hardMs - RHYTHM.softMs)));
const tapAmp = (d) => RHYTHM.ampMin + tapStrength(d) * (RHYTHM.ampMax - RHYTHM.ampMin);
/** ms the bell needs to swing `d` steps. */
function swingMs(d) {
  const { speed: v, accel: a } = RHYTHM;
  return 1000 * (d >= (v * v) / a ? d / v + v / a : 2 * Math.sqrt(d / a));
}

let audioCtx;
/** Plays taps as cowbell clonks on the phone, so she hears it before the bell does. */
function playRhythm(taps, onHit) {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch {
    return;
  }
  const start = audioCtx.currentTime + 0.08;
  taps.forEach((tap, i) => {
    const at = start + tap.t / 1000;
    const s = tapStrength(tap.d);
    // A cowbell is roughly two detuned square waves through a band-pass, decaying fast.
    const out = audioCtx.createGain();
    const band = audioCtx.createBiquadFilter();
    band.type = "bandpass";
    band.frequency.value = 2640;
    band.Q.value = 1.2;
    band.connect(out).connect(audioCtx.destination);
    out.gain.setValueAtTime(0.0001, at);
    out.gain.exponentialRampToValueAtTime(0.15 + 0.55 * s, at + 0.004);
    out.gain.exponentialRampToValueAtTime(0.0001, at + 0.25 + 0.5 * s);
    for (const f of [587, 845]) {
      const o = audioCtx.createOscillator();
      o.type = "square";
      o.frequency.value = f;
      o.connect(band);
      o.start(at);
      o.stop(at + 0.8 + 0.5 * s);
    }
    if (onHit) setTimeout(() => onHit(i), (at - audioCtx.currentTime) * 1000);
  });
}

/** The tap pad card. `why()` says why ringing is blocked right now; `send(taps)` rings. */
function rhythmCard(why, send) {
  let taps = [];
  let start = null;
  let downAt = null;
  const pad = h("button", { class: "tap-pad", type: "button", "aria-label": "Tap pad: tap a rhythm" }, h("span", {}, "TAP"), h("span", { class: "small" }, "hold longer for a bigger swing"));
  const strip = h("div", { class: "tap-strip", "aria-hidden": "true" });
  const info = h("p", { class: "muted small tap-info" });
  const preview = h("button", { class: "btn btn-ghost", type: "button" }, "▶ Preview");
  const clear = h("button", { class: "btn btn-ghost", type: "button" }, "↺ Start over");
  const go = h("button", { class: "btn", type: "button" }, "🥁 Send to the bell");
  const el = h(
    "details",
    { class: "card rhythm" },
    h("summary", {}, h("h2", { class: "inline" }, "🥁 Tap a rhythm")),
    h("p", { class: "muted small" }, "Tap a rhythm and the bell plays it back. Up to 40 taps within 15 seconds."),
    pad,
    strip,
    info,
    h("div", { class: "tap-actions" }, preview, clear, go),
  );

  const now = () => performance.now();
  pad.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (taps.length >= RHYTHM.maxHits) return;
    const t = now();
    if (start !== null && t - start > RHYTHM.maxSpanMs) return render("That's 15 seconds: the cow's attention span. Send it or start over.");
    start ??= t;
    downAt = t;
    pad.classList.add("down");
  });
  const up = () => {
    if (downAt === null) return;
    taps.push({ t: Math.round(downAt - start), d: Math.round(now() - downAt) });
    downAt = null;
    pad.classList.remove("down");
    render();
  };
  pad.addEventListener("pointerup", up);
  pad.addEventListener("pointercancel", up);
  pad.addEventListener("pointerleave", up);
  pad.addEventListener("contextmenu", (e) => e.preventDefault());

  preview.onclick = () => playRhythm(taps, (i) => flash(i));
  clear.onclick = () => {
    taps = [];
    start = null;
    render();
  };
  go.onclick = async () => {
    go.disabled = true;
    if (await send(taps)) {
      taps = [];
      start = null;
    }
    render();
  };

  function flash(i) {
    const dot = strip.children[i];
    if (!dot) return;
    dot.classList.add("hit");
    setTimeout(() => dot.classList.remove("hit"), 180);
  }

  function render(note) {
    const span = taps.length ? taps.at(-1).t : 0;
    strip.replaceChildren(
      ...taps.map((tap) => {
        const dot = h("span", { class: "tap-dot" });
        // CSP: positions and sizes are set from script, not style attributes.
        dot.style.left = `${span ? (tap.t / span) * 100 : 0}%`;
        const size = 10 + tapStrength(tap.d) * 18;
        dot.style.width = dot.style.height = `${size}px`;
        return dot;
      }),
    );
    // Taps closer together than the bell can swing will land a little late.
    const rushed = taps.some((tap, i) => i > 0 && tap.t - taps[i - 1].t < swingMs(tapAmp(tap.d) + tapAmp(taps[i - 1].d)));
    info.textContent =
      note ??
      (taps.length === 0
        ? "Nothing yet. Go on, tap."
        : `${taps.length} ${taps.length === 1 ? "tap" : "taps"} · ${(span / 1000).toFixed(1)} s${taps.length >= RHYTHM.maxHits ? " · that's the maximum" : ""}${rushed ? " · some taps are faster than the bell can swing, they'll land a little late" : ""}`);
    const blocked = why();
    preview.disabled = taps.length === 0;
    clear.disabled = taps.length === 0;
    go.disabled = taps.length < 2 || !!blocked;
    go.textContent = blocked && taps.length >= 2 ? `🥁 ${blocked}` : "🥁 Send to the bell";
  }

  render();
  return { el, render: () => render() };
}

// ---------- reaction storm ----------
// iMessage-style: a burst of the reaction emoji floats up across the screen.
function emojiStorm(emoji, count = 36) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const layer = h("div", { class: "storm", "aria-hidden": "true" });
  document.body.append(layer);
  const n = calm ? 1 : count;
  const rise = innerHeight + 160;
  let finished = 0;
  for (let i = 0; i < n; i++) {
    const el = h("span", { class: calm ? "storm-emoji storm-calm" : "storm-emoji" }, emoji);
    // Set from script: the CSP forbids inline style attributes.
    el.style.fontSize = `${calm ? 96 : 22 + Math.random() * 42}px`;
    if (!calm) el.style.left = `${Math.random() * 96}%`;
    layer.append(el);
    const sway = (Math.random() - 0.5) * 140;
    const tilt = (Math.random() - 0.5) * 70;
    const anim = calm
      ? el.animate(
          [
            { opacity: 0, transform: "translate(-50%, -50%) scale(0.6)" },
            { opacity: 1, transform: "translate(-50%, -50%) scale(1.15)", offset: 0.3 },
            { opacity: 0, transform: "translate(-50%, -50%) scale(1.2)" },
          ],
          { duration: 1800, easing: "ease-out", fill: "both" },
        )
      : el.animate(
          [
            { opacity: 0, transform: "translate(0, 0) rotate(0deg) scale(0.5)" },
            { opacity: 1, offset: 0.08 },
            { opacity: 1, transform: `translate(${sway * 0.6}px, ${-rise * 0.55}px) rotate(${tilt * 0.6}deg) scale(1)`, offset: 0.6 },
            { opacity: 0, transform: `translate(${sway}px, ${-rise}px) rotate(${tilt}deg) scale(1.1)` },
          ],
          { duration: 2200 + Math.random() * 1500, delay: Math.random() * 900, easing: "cubic-bezier(.2,.65,.3,1)", fill: "both" },
        );
    anim.onfinish = () => {
      el.remove();
      if (++finished === n) layer.remove();
    };
  }
}

let stormedAt = 0;
/** Plays the storm for Jan's newest unseen reaction once, then marks it seen. */
function maybeStorm(m) {
  const r = m?.unseen_reaction;
  if (!r || r.reacted_at <= stormedAt || document.hidden) return;
  stormedAt = r.reacted_at;
  const emoji = REACTIONS[r.reaction] ?? "🐄";
  emojiStorm(emoji);
  toast(`Jan reacted ${emoji} to your ${r.pattern} ring${r.reaction_text ? `: “${r.reaction_text}”` : ""}`, "ok");
  api("POST", "/reactions/seen", { reacted_at: r.reacted_at }).catch(() => {});
}

// ---------- Viehschau (achievements) ----------
// Like a Swiss cattle show: every achievement is a rosette, the hardest ones crown a Grand Champion.
const TIERS = [
  ["legendary", "Grand Champion"],
  ["gold", "Gold rosette"],
  ["silver", "Silver rosette"],
  ["bronze", "Bronze rosette"],
];

/** The rosettes grouped by placing, as badge grids. Shared by her card and Jan's tab. */
function viehschauTiers(barn) {
  return TIERS.map(([tier, label]) => {
    const items = barn.achievements.filter((a) => a.tier === tier);
    return h(
      "section",
      { class: `tier tier-${tier}` },
      h("h3", {}, `${label} · ${items.filter((a) => a.unlocked_at).length}/${items.length}`),
      h(
        "ul",
        { class: "badges" },
        ...items.map((a) => {
          const bar = a.progress && h("span", { class: "badge-progress" }, barFill((a.progress[0] / a.progress[1]) * 100));
          return h(
            "li",
            {
              class: `badge${a.unlocked_at ? " got" : ""}${a.secret ? " secret" : ""}`,
              title: a.unlocked_at ? `Unlocked ${stamp(a.unlocked_at)}` : a.progress ? `${a.progress[0]} / ${a.progress[1]}` : "Locked",
            },
            h("span", { class: "badge-emoji", "aria-hidden": "true" }, a.emoji),
            h("span", { class: "badge-name" }, a.name),
            h("span", { class: "badge-desc" }, a.description),
            bar,
            a.progress && h("span", { class: "badge-count" }, `${a.progress[0]} / ${a.progress[1]}`),
          );
        }),
      ),
    );
  });
}

function trophyCard() {
  const card = h("details", { class: "card trophies" });
  async function render() {
    const barn = await api("GET", "/achievements");
    const latest = barn.achievements
      .filter((a) => a.unlocked_at)
      .sort((a, b) => b.unlocked_at - a.unlocked_at)
      .slice(0, 5)
      .map((a) => a.emoji)
      .join(" ");
    const open = card.open;
    card.replaceChildren(
      h(
        "summary",
        {},
        h("h2", { class: "inline" }, "🎀 Viehschau"),
        h("span", { class: "trophy-count" }, ` ${barn.unlocked} / ${barn.total}`),
        latest && h("span", { class: "trophy-latest" }, ` ${latest}`),
      ),
      ...viehschauTiers(barn),
    );
    card.open = open;
  }
  render().catch(() => card.replaceChildren(h("summary", {}, h("h2", { class: "inline" }, "🎀 Viehschau"))));
  card.refresh = render;
  return card;
}

const celebrated = new Set();
/** 🎀 storm and toast for rosettes her page hasn't celebrated yet. */
async function maybeTrophyStorm(m, card) {
  const ids = (m?.unseen_achievements ?? []).filter((id) => !celebrated.has(id));
  if (!ids.length || document.hidden) return;
  ids.forEach((id) => celebrated.add(id));
  const barn = await api("GET", "/achievements").catch(() => null);
  const fresh = barn?.achievements.filter((a) => ids.includes(a.id)) ?? [];
  emojiStorm("🎀", 30);
  toast(fresh.length === 1 ? `🎀 New rosette: ${fresh[0].name} ${fresh[0].emoji}` : `🎀 ${ids.length} new rosettes at the Viehschau!`, "ok");
  api("POST", "/achievements/seen", { ids }).catch(() => {});
  card?.refresh?.().catch(() => {});
}

// ---------- Jan's Viehschau tab ----------
async function viehschauView(reveal = false) {
  clearTimers();
  const { friends } = await api("GET", `/admin/viehschau${reveal ? "?reveal=1" : ""}`);
  const toggle = h(
    "label",
    { class: "reveal" },
    h("input", { type: "checkbox", checked: reveal, onchange: (e) => viehschauView(e.target.checked).catch((err) => toast(err.message, "bad")) }),
    " Reveal secrets 🤫",
  );
  const recompute = h(
    "button",
    {
      class: "btn btn-ghost",
      type: "button",
      onclick: async (e) => {
        if (!confirm("Recompute every friend's rosettes now? New ones are pushed to her straight away.")) return;
        e.target.disabled = true;
        try {
          const res = await api("POST", "/admin/viehschau/recompute");
          const who = res.friends.filter((f) => f.unlocked.length).map((f) => `${f.name} +${f.unlocked.length}`);
          toast(res.unlocked ? `🎀 ${res.unlocked} new rosette${res.unlocked === 1 ? "" : "s"}: ${who.join(", ")}` : "Recomputed. Nothing new to pin on. 🐄", "ok");
          await viehschauView(reveal);
        } catch (err) {
          toast(err.message, "bad");
          e.target.disabled = false;
        }
      },
    },
    "🔄 Recompute rosettes",
  );
  shell(
    h(
      "section",
      { class: "card" },
      h("h2", {}, "🎀 Viehschau"),
      h("p", { class: "muted small" }, "Every friend's rosettes. Secrets she hasn't earned stay hidden unless you reveal them."),
      toggle,
      h("p", { class: "muted small" }, "Rosettes are checked after every ring and hourly. Recompute to check them all right now, e.g. after adding new ones."),
      recompute,
    ),
    ...(friends.length
      ? friends.map((f) => {
          const recent = f.achievements
            .filter((a) => a.unlocked_at)
            .sort((a, b) => b.unlocked_at - a.unlocked_at)
            .slice(0, 5);
          return h(
            "section",
            { class: "card trophies" },
            h("h2", {}, `${f.name} `, h("span", { class: "trophy-count" }, `${f.unlocked} / ${f.total}`)),
            recent.length
              ? h(
                  "ul",
                  { class: "recent-rosettes" },
                  ...recent.map((a) => h("li", {}, h("span", {}, `${a.emoji} ${a.name}`), h("span", { class: "muted small" }, ago(a.unlocked_at)))),
                )
              : h("p", { class: "muted" }, "No rosettes yet."),
            ...viehschauTiers(f),
          );
        })
      : [h("section", { class: "card" }, h("p", { class: "muted" }, "No friends in the herd yet."))]),
  );
}

// ---------- notifications (Web Push) ----------
const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

function pushCard() {
  const body = h("div", { class: "stack" });
  const card = h("section", { class: "card" }, h("h2", {}, "Notifications"), body);
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const pitch = "Get a notification when Jan reacts to one of your rings.";

  async function subscription() {
    const reg = await navigator.serviceWorker.register("/sw.js");
    return { reg, sub: await reg.pushManager.getSubscription() };
  }

  async function render() {
    // iPhone only allows web push for sites added to the Home Screen (iOS 16.4+).
    if (isIOS && !standalone) {
      return body.replaceChildren(
        h("p", {}, pitch),
        h("p", { class: "muted small" }, "On iPhone: tap Share, then “Add to Home Screen”, and open MooMoo from there. The switch shows up in that version."),
      );
    }
    if (!supported) return body.replaceChildren(h("p", { class: "muted small" }, "This browser can't do notifications."));
    const key = await api("GET", "/push/key");
    if (!key.enabled) return body.replaceChildren(h("p", { class: "muted small" }, "Notifications aren't set up on the server yet."));
    if (Notification.permission === "denied") {
      return body.replaceChildren(h("p", { class: "muted small" }, "Notifications are blocked for MooMoo. Allow them in your phone's Settings → Notifications → MooMoo."));
    }
    const { sub } = await subscription();
    // Re-register an existing subscription in case the server dropped it.
    if (sub) api("POST", "/push/subscribe", sub.toJSON()).catch(() => {});
    body.replaceChildren(
      h("p", {}, sub ? "On. You'll get a notification when Jan reacts to one of your rings." : pitch),
      h(
        "div",
        { class: "row" },
        sub ? h("button", { class: "btn btn-ghost", onclick: () => turnOff(sub) }, "Turn off") : h("button", { class: "btn", onclick: () => turnOn(key.publicKey) }, "Turn on notifications"),
        sub && h("button", { class: "link", onclick: test }, "Send a test"),
      ),
    );
  }

  async function turnOn(publicKey) {
    try {
      // Must be called straight from the tap, or iOS refuses to ask.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return render();
      const { reg } = await subscription();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
      await api("POST", "/push/subscribe", sub.toJSON());
      toast("Notifications on. Moo!", "ok");
    } catch (e) {
      toast(`Couldn't turn on notifications: ${e.message}`, "bad");
    }
    render();
  }

  async function turnOff(sub) {
    try {
      await api("POST", "/push/unsubscribe", { endpoint: sub.endpoint });
      await sub.unsubscribe();
      toast("Notifications off.", "ok");
    } catch (e) {
      toast(e.message, "bad");
    }
    render();
  }

  async function test() {
    try {
      const r = await api("POST", "/push/test");
      toast(r.sent ? "Test sent. It should arrive in a moment." : "Nothing was sent. Try turning notifications off and on again.", r.sent ? "ok" : "bad");
    } catch (e) {
      toast(e.message, "bad");
    }
  }

  render().catch((e) => body.replaceChildren(h("p", { class: "muted small" }, `Notifications unavailable: ${e.message}`)));
  return card;
}

// ---------- stats ----------
const REFUSAL_LABEL = { cooldown: "cooldown", hourly_limit: "hourly limit", offline: "bell offline", busy: "ring in flight" };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function tile(label, value, sub) {
  return h("div", { class: "tile" }, h("span", { class: "tile-label" }, label), h("span", { class: "tile-value" }, value), sub && h("span", { class: "tile-sub" }, sub));
}

// The CSP forbids inline style attributes; setting the property from script is allowed.
function barFill(pct) {
  const el = h("span", { class: "bar-fill" });
  el.style.width = `${pct}%`;
  return el;
}

function statsCard(s) {
  const mine = me.user.role !== "admin";
  const trend = s.this_week - s.last_week;
  const label = (p) => me.patterns.find((x) => x.id === p)?.label ?? p;
  const hour = (n) => `${String(n).padStart(2, "0")}:00`;
  const refusedBits = Object.entries(s.refused)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${REFUSAL_LABEL[k] ?? k}`)
    .join(" · ");
  const loudTile = (title, icon, x) =>
    x && tile(title, `${icon} ${Math.round(x.loudness)} dB`, `${PATTERN_ICON[x.pattern] ?? ""} ${label(x.pattern)}, ${new Date(x.at).toLocaleDateString(undefined, { dateStyle: "medium" })}`);

  return h(
    "section",
    { class: "card stats" },
    h("h2", {}, mine ? "Your moo-tistics" : "Moo-tistics (whole herd)"),
    terrorMeter(s.terror, mine),
    h(
      "p",
      { class: "hero-stat" },
      h("span", { class: "hero-number" }, String(s.total_rung)),
      h("span", {}, s.total_rung === 1 ? " ring that rang" : " rings that rang"),
      s.first_ring_at && h("span", { class: "muted small" }, ` since ${new Date(s.first_ring_at).toLocaleDateString(undefined, { dateStyle: "medium" })}`),
    ),
    h(
      "div",
      { class: "tiles" },
      tile("This week", String(s.this_week), s.last_week || s.this_week ? `${trend > 0 ? "▲" : trend < 0 ? "▼" : "="} ${Math.abs(trend)} vs last week` : null),
      tile("Favourite", s.favourite ? `${PATTERN_ICON[s.favourite] ?? ""} ${label(s.favourite)}` : "–"),
      loudTile("Loudest ring", "📢", s.loudest),
      loudTile("Quietest ring", "🤫", s.quietest),
      tile("Longest streak", plural(s.longest_streak_days, "day"), s.current_streak_days ? `current: ${plural(s.current_streak_days, "day")}` : "no current streak"),
      tile("Busiest hour", s.busiest_hour == null ? "–" : `${hour(s.busiest_hour)}–${hour((s.busiest_hour + 1) % 24)}`, s.busiest_hour == null ? null : plural(s.busiest_hour_count, "ring")),
      tile(mine ? "Tried while Jan slept" : "Tries while Jan slept", String(s.tried_while_asleep), s.denied_total ? `${s.denied_total} denied by HA in total` : null),
      tile("Blocked by the barn door", String(s.refused_total), refusedBits || null),
    ),
    barList("Rings per profile", Object.entries(s.by_pattern).map(([p, n]) => [`${PATTERN_ICON[p] ?? ""} ${label(p)}`, n, plural(n, "ring")])),
    reactionStats(s.reactions, mine),
  );
}

const TERROR_TOP = { heart: "❤️", fire: "🔥", joy: "😂", eggplant: "🍆", unreacted: "rings left on read", asleep: "midnight moos", medley: "wake-up ambushes ⏰", refused: "cooldown stampedes" };

function terrorMeter(t, mine) {
  if (!t) return null;
  const level = t.score >= 80 ? "high" : t.score >= 55 ? "mid" : t.score >= 30 ? "low" : "calm";
  const diff = t.score - t.week_ago;
  const fill = h("span", { class: `terror-fill terror-${level}` });
  fill.style.width = `${t.score}%`; // CSP: set from script, not a style attribute
  return h(
    "div",
    { class: "terror", title: `${t.points} terror points (decayed)` },
    h("span", { class: "tile-label" }, mine ? "Your Reign of Terror factor" : "Reign of Terror factor (whole herd)"),
    h("div", { class: "terror-head" }, h("span", { class: "hero-number" }, String(t.score)), h("span", { class: "terror-title" }, `${t.emoji} ${t.title}`)),
    h("span", { class: "terror-track", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": t.score, "aria-label": "Reign of terror factor" }, fill),
    h(
      "span",
      { class: "tile-sub" },
      [
        diff > 0 ? `▲ ${diff} moo than last week` : diff < 0 ? `▼ ${-diff}, moo-ving in the right direction` : "steady as a cow",
        t.top && `mostly ${TERROR_TOP[t.top] ?? t.top}`,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  );
}

/** Horizontal bars for a few counts: [label, value, hover text]. */
function barList(title, rows) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  return [
    h("h3", { class: "bars-title" }, title),
    h(
      "ul",
      { class: "bars", "aria-label": title },
      ...rows.map(([text, n, hover]) =>
        h(
          "li",
          { title: `${text}: ${hover}`, tabindex: 0 },
          h("span", { class: "bar-label" }, text),
          h("span", { class: "bar-track" }, barFill((n / max) * 100)),
          h("span", { class: "bar-value" }, String(n)),
        ),
      ),
    ),
  ];
}

function reactionStats(r, mine) {
  if (!r?.reactable) return null;
  const pct = Math.round((r.total / r.reactable) * 100);
  const human = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3600_000).toFixed(1)} h`);
  return [
    h(
      "div",
      { class: "tiles tiles-gap" },
      tile(mine ? "Jan reacted to" : "Reacted to", `${pct}%`, `${r.total} of ${mine ? "your " : ""}${plural(r.reactable, "ring")}`),
      tile("Favourite reaction", r.favourite ? REACTIONS[r.favourite] : "–", r.median_reaction_ms == null ? null : `typically ${human(r.median_reaction_ms)} after the ring`),
    ),
    r.total > 0 && barList(mine ? "Jan's reactions" : "Reactions", Object.entries(r.by_reaction).map(([k, n]) => [REACTIONS[k] ?? k, n, plural(n, "time")])),
  ];
}

function reliabilityCard(r) {
  const ms = (v) => (v == null ? "–" : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);
  const dur = (v) => (v < 3600_000 ? `${Math.round(v / 60_000)} min` : `${(v / 3600_000).toFixed(1)} h`);
  const share = (o) => {
    const total = Object.values(o).reduce((a, b) => a + b, 0);
    if (!total) return "no rings yet";
    return Object.entries(o)
      .filter(([, n]) => n)
      .map(([k, n]) => `${Math.round((n / total) * 100)}% ${k}`)
      .join(" · ");
  };
  return h(
    "section",
    { class: "card stats" },
    h("h2", {}, "Reliability"),
    h(
      "div",
      { class: "tiles" },
      tile("Last 30 days", String(Object.values(r.outcomes_30d).reduce((a, b) => a + b, 0)) + " rings", share(r.outcomes_30d)),
      tile("All time", String(Object.values(r.outcomes_all).reduce((a, b) => a + b, 0)) + " rings", share(r.outcomes_all)),
      tile("HA response", ms(r.median_response_ms), r.p90_response_ms == null ? null : `median · p90 ${ms(r.p90_response_ms)}`),
      r.current_outage_since
        ? tile("HA quiet since", stamp(r.current_outage_since), "ongoing")
        : tile("Last HA outage", r.last_outage ? dur(r.last_outage.duration_ms) : "none", r.last_outage ? `ended ${ago(r.last_outage.to)}` : null),
    ),
  );
}

// ---------- admin view ----------
async function adminView() {
  clearTimers();
  const [o, rel] = await Promise.all([api("GET", "/admin/overview"), api("GET", "/admin/reliability")]);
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
          h(
            "strong",
            {},
            `${u.name} `,
            h(
              "span",
              { class: "muted small" },
              [u.role, u.is_me && "you", plural(u.sessions, "session"), u.open_invites && plural(u.open_invites, "open invite"), u.push_devices && `🔔 ${plural(u.push_devices, "device")}`, u.role === "friend" && `🎀 ${u.trophies}`].filter(Boolean).join(" · "),
            ),
          ),
          u.passkeys.length
            ? h(
                "ul",
                { class: "passkeys" },
                ...u.passkeys.map((k, i) =>
                  h(
                    "li",
                    {},
                    h(
                      "div",
                      {},
                      h("div", {}, `🔑 Passkey ${i + 1}`),
                      h("div", { class: "muted small" }, `added ${stamp(k.created_at)} · ${k.last_used_at ? `last used ${ago(k.last_used_at)}` : "never used to log in"}`),
                    ),
                    // Your own last passkey can't be deleted (the server refuses too).
                    !(u.is_me && u.passkeys.length === 1) &&
                      h("button", { class: "link danger", onclick: confirmed(`Delete ${u.name}'s passkey ${i + 1}? That device can't log in any more.`, () => api("DELETE", `/admin/credentials/${encodeURIComponent(k.id)}`), "Passkey deleted.") }, "Delete"),
                  ),
                ),
              )
            : h("span", { class: "muted small" }, "No passkeys."),
          h(
            "div",
            { class: "row" },
            h("button", { class: "link", onclick: () => invite({ user_id: u.id }) }, "New passkey invite link"),
            u.sessions > (u.is_me ? 1 : 0) &&
              h("button", { class: "link", onclick: confirmed(u.is_me ? "Sign out all your other devices?" : `Sign ${u.name} out on every device?`, () => api("POST", `/admin/users/${u.id}/sessions/revoke`), "Signed out.") }, u.is_me ? "Sign out other devices" : "Sign out everywhere"),
            u.open_invites > 0 &&
              h("button", { class: "link", onclick: confirmed(`Cancel ${u.name}'s open invite links?`, () => api("POST", `/admin/users/${u.id}/invites/cancel`), "Invites cancelled.") }, "Cancel invites"),
            !u.is_me &&
              h("button", { class: "link danger", onclick: confirmed(`Lock ${u.name} out? This deletes all their passkeys, signs them out everywhere and cancels open invites. Send a new invite to let them back in.`, () => api("POST", `/admin/users/${u.id}/lockout`), `${u.name} is locked out.`) }, "Lock out (lost phone)"),
          ),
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

  // Runs an admin action after a confirm() prompt, then reloads the Barn office.
  function confirmed(question, fn, done) {
    return async () => {
      if (!confirm(question)) return;
      try {
        await fn();
        toast(done, "ok");
        reload();
      } catch (e) {
        toast(e.message, "bad");
      }
    };
  }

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
              wake_queue_max: Number(f.wake_queue_max.value),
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
      field("wake_queue_max", "Wake-up queue: max rings (0 = off)", s.wake_queue_max),
      h("button", { class: "btn" }, "Save rules"),
    ),
  );

  shell(
    reliabilityCard(rel),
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
    reloadIfNewVersion(me);
  } catch (e) {
    me = null;
    if (e.status === 401) return loginView();
    return loginView(e.message);
  }
  try {
    if (hash.startsWith("#/admin") && me.user.role === "admin") await adminView();
    else if (hash.startsWith("#/viehschau") && me.user.role === "admin") await viehschauView();
    else await bellView();
  } catch (e) {
    toast(e.message, "bad");
  }
}

window.addEventListener("hashchange", route);
route();
