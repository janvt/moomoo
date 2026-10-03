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

  it("accepts a reaction from HA's notification action, signed like any HA push", async () => {
    await makeUser("r-jan4", "admin");
    const friend = await makeUser("r-friend4");
    const ring = await ringBy(friend.id);
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "joy" })).status).toBe(200);
    expect(await reactionOf(ring)).toBe("joy");
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "poop" })).status).toBe(400);
    expect((await haPush({ type: "reaction", ring_id: ring, reaction: "fire" }, { secret: "wrong" })).status).toBe(401);
    expect(await reactionOf(ring)).toBe("joy");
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
