import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, haPush, makeUser } from "./helpers";

async function ringBy(userId: string) {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at) VALUES (?, ?, 'loud', 'rung', ?, ?)")
    .bind(id, userId, Date.now(), Date.now())
    .run();
  return id;
}

const reactionOf = async (ringId: string) =>
  (await env.DB.prepare("SELECT reaction FROM rings WHERE id = ?").bind(ringId).first<{ reaction: string | null }>())!.reaction;

describe("reactions", () => {
  it("lets Jan react to a friend's ring, change it and clear it", async () => {
    const jan = await makeUser("r-jan", "admin");
    const friend = await makeUser("r-friend");
    const ring = await ringBy(friend.id);

    expect((await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: "fire" })).status).toBe(200);
    expect(await reactionOf(ring)).toBe("fire");
    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: "eggplant" });
    expect(await reactionOf(ring)).toBe("eggplant");
    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: null });
    expect(await reactionOf(ring)).toBeNull();
  });

  it("shows the reaction in the friend's history", async () => {
    const jan = await makeUser("r-jan2", "admin");
    const friend = await makeUser("r-friend2");
    const ring = await ringBy(friend.id);
    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: "heart" });
    const { rings }: any = await (await call(friend.cookie, "GET", "/api/rings")).json();
    expect(rings.find((r: any) => r.id === ring).reaction).toBe("heart");
  });

  it("only allows the four reactions, only from Jan, only on friends' rings that rang", async () => {
    const jan = await makeUser("r-jan3", "admin");
    const friend = await makeUser("r-friend3");
    const friendRing = await ringBy(friend.id);
    const janRing = await ringBy(jan.id);
    expect((await call(jan.cookie, "PUT", `/api/admin/rings/${friendRing}/reaction`, { reaction: "poop" })).status).toBe(400);
    expect((await call(jan.cookie, "PUT", `/api/admin/rings/${janRing}/reaction`, { reaction: "fire" })).status).toBe(400);
    expect((await call(jan.cookie, "PUT", `/api/admin/rings/nope/reaction`, { reaction: "fire" })).status).toBe(404);
    await env.DB.prepare("UPDATE rings SET status = 'denied' WHERE id = ?").bind(friendRing).run();
    expect((await call(jan.cookie, "PUT", `/api/admin/rings/${friendRing}/reaction`, { reaction: "fire" })).status).toBe(400);
    await env.DB.prepare("UPDATE rings SET status = 'rung' WHERE id = ?").bind(friendRing).run();
    expect((await call(friend.cookie, "PUT", `/api/admin/rings/${friendRing}/reaction`, { reaction: "fire" })).status).toBe(403);
  });

  it("carries an optional comment that sticks with the reaction until it's cleared", async () => {
    const jan = await makeUser("r-jan5", "admin");
    const friend = await makeUser("r-friend5");
    const ring = await ringBy(friend.id);
    const textOf = async () =>
      (await env.DB.prepare("SELECT reaction_text FROM rings WHERE id = ?").bind(ring).first<{ reaction_text: string | null }>())!.reaction_text;
    const put = (body: unknown) => call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, body);

    const res = await put({ reaction: "fire", text: "  that one\nwas   LOUD \u202E " });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reaction: "fire", text: "that one was LOUD" });
    expect(await textOf()).toBe("that one was LOUD");

    // Switching emoji without a text keeps it; her history shows it.
    await put({ reaction: "joy" });
    expect(await textOf()).toBe("that one was LOUD");
    const { rings }: any = await (await call(friend.cookie, "GET", "/api/rings")).json();
    expect(rings.find((r: any) => r.id === ring)).toMatchObject({ reaction: "joy", reaction_text: "that one was LOUD" });
    expect(((await (await call(friend.cookie, "GET", "/api/me")).json()) as any).unseen_reaction).toMatchObject({ reaction_text: "that one was LOUD" });

    // Capped at 140, removed with "", gone with the reaction, and never without one.
    await put({ reaction: "joy", text: "m".repeat(500) });
    expect((await textOf())!.length).toBe(140);
    await put({ reaction: "joy", text: "" });
    expect(await textOf()).toBeNull();
    await put({ reaction: "heart", text: "aw" });
    await put({ reaction: null, text: "still here?" });
    expect(await textOf()).toBeNull();
    expect((await put({ reaction: "fire", text: 42 })).status).toBe(400);
  });

  it("accepts a reaction from HA's notification action, signed like any HA push", async () => {
    await makeUser("r-jan4", "admin");
    const friend = await makeUser("r-friend4");
    const ring = await ringBy(friend.id);
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "joy" })).status).toBe(200);
    expect(await reactionOf(ring)).toBe("joy");
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "joy", text: "typed reply" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT reaction_text FROM rings WHERE id = ?").bind(ring).first<{ reaction_text: string }>())!.reaction_text).toBe(
      "typed reply",
    );
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "poop" })).status).toBe(400);
    // No emoji and no text is still a bad event.
    expect((await haPush({ type: "reaction", ring_id: ring })).status).toBe(400);
    expect((await haPush({ type: "reaction", ring_id: ring, text: "   " })).status).toBe(400);
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "fire" }, { secret: "wrong" })).status).toBe(401);
    expect(await reactionOf(ring)).toBe("joy");
  });
});

describe("Reply on Jan's HA notification", () => {
  const row = async (ringId: string) =>
    (await env.DB.prepare("SELECT reaction, reaction_text FROM rings WHERE id = ?").bind(ringId).first<{ reaction: string; reaction_text: string }>())!;

  it("keeps the emoji Jan already picked", async () => {
    await makeUser("rp-jan", "admin");
    const friend = await makeUser("rp-friend");
    const ring = await ringBy(friend.id);
    await haPush({ type: "reaction", ring_id: ring, reaction: "eggplant" });
    expect((await haPush({ type: "reaction", ring_id: ring, text: "again??" })).status).toBe(200);
    expect(await row(ring)).toEqual({ reaction: "eggplant", reaction_text: "again??" });
  });

  it("reacts ❤️ when there's no emoji yet", async () => {
    await makeUser("rp-jan2", "admin");
    const friend = await makeUser("rp-friend2");
    const ring = await ringBy(friend.id);
    expect((await haPush({ type: "reaction", ring_id: ring, text: "hi!" })).status).toBe(200);
    expect(await row(ring)).toEqual({ reaction: "heart", reaction_text: "hi!" });
    // HA renders a reply of "42" as a number.
    expect((await haPush({ type: "reaction", ring_id: ring, text: 42 })).status).toBe(200);
    expect(await row(ring)).toEqual({ reaction: "heart", reaction_text: "42" });
  });

  it("still only works on friends' rings that rang", async () => {
    const jan = await makeUser("rp-jan3", "admin");
    const ring = await ringBy(jan.id);
    expect((await haPush({ type: "reaction", ring_id: ring, text: "me" })).status).toBe(400);
    expect((await haPush({ type: "reaction", ring_id: "nope", text: "me" })).status).toBe(404);
  });
});

describe("reaction storm", () => {
  const me = async (cookie: string) => ((await (await call(cookie, "GET", "/api/me")).json()) as any).unseen_reaction;

  it("reports Jan's newest unseen reaction once, until she's seen it", async () => {
    const jan = await makeUser("s-jan", "admin");
    const elly = await makeUser("s-elly");
    const older = await ringBy(elly.id);
    const newer = await ringBy(elly.id);
    expect(await me(elly.cookie)).toBeNull();

    await call(jan.cookie, "PUT", `/api/admin/rings/${older}/reaction`, { reaction: "heart" });
    await new Promise((r) => setTimeout(r, 5));
    await call(jan.cookie, "PUT", `/api/admin/rings/${newer}/reaction`, { reaction: "eggplant" });
    const unseen = await me(elly.cookie);
    expect(unseen).toMatchObject({ ring_id: newer, reaction: "eggplant", pattern: "loud" });

    await call(elly.cookie, "POST", "/api/reactions/seen", { reacted_at: unseen.reacted_at });
    expect(await me(elly.cookie)).toBeNull();

    // Changing a reaction is a new one: another storm.
    await new Promise((r) => setTimeout(r, 5));
    await call(jan.cookie, "PUT", `/api/admin/rings/${older}/reaction`, { reaction: "joy" });
    expect(await me(elly.cookie)).toMatchObject({ ring_id: older, reaction: "joy" });
  });

  it("can't be marked seen into the future", async () => {
    const jan = await makeUser("s-jan2", "admin");
    const elly = await makeUser("s-elly2");
    await call(elly.cookie, "POST", "/api/reactions/seen", { reacted_at: Date.now() + 86_400_000 });
    const ring = await ringBy(elly.id);
    await new Promise((r) => setTimeout(r, 5));
    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: "fire" });
    expect(await me(elly.cookie)).toMatchObject({ reaction: "fire" });
  });

  it("never storms Jan himself", async () => {
    const jan = await makeUser("s-jan3", "admin");
    expect(await me(jan.cookie)).toBeNull();
  });
});
