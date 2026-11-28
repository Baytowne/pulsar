// @description Tells you when someone unfriends you, cancels a friend request, or removes you from a server or group DM
// @version 1.0.0
// @author bay
// @permissions gateway discord
"use strict";
(() => {
  const { gateway } = phoenix;

  const settings = phoenix.settings.define({
    friends: { type: "switch", title: "Friend removals", description: "Someone unfriends or blocks you", default: true },
    requests: {
      type: "switch",
      title: "Friend request cancels",
      description: "Someone cancels a request they sent you, or turns down yours",
      default: true,
    },
    servers: { type: "switch", title: "Server removals", description: "You're kicked or banned, or a server is deleted", default: true },
    groups: { type: "switch", title: "Group DM removals", description: "Someone removes you from a group DM", default: true },
    offline: {
      type: "switch",
      title: "Removals while you were away",
      description: "When Discord starts, report friends and servers that went missing while it was closed",
      default: true,
    },
    sticky: {
      type: "switch",
      title: "Keep notifications until closed",
      description: "Off: they disappear after 15 seconds",
      default: true,
    },
    history: { type: "button", title: "Show recent removals", onPress: () => showHistory() },
  });

  const RED = 0xfff23f43;
  const unpad = (k) => String(k).replace(/^0+(?=\d)/, "");

  // QuickJS here has no setTimeout, so delayed work runs on the next gateway
  // event after its time. A busy account gets several every second.
  const timers = [];
  const later = (ms, fn) => timers.push({ at: Date.now() + ms, fn });
  const tick = () => {
    if (!timers.length) return;
    const now = Date.now();
    for (let i = timers.length - 1; i >= 0; i--) {
      if (timers[i].at <= now) {
        const [t] = timers.splice(i, 1);
        try {
          t.fn();
        } catch (err) {
          phoenix.log.error(`${err}`);
        }
      }
    }
  };
  for (const name of ["presenceUpdate", "typingStart", "messageCreate", "messageUpdate", "guildMemberListUpdate", "voiceStateUpdate", "messageAck"]) {
    if (gateway[name]) phoenix.on(gateway[name], tick);
  }

  /** @type {Map<string, string>} */ const guildNames = new Map();
  /** @type {Map<string, {name: string, type: number}>} */ const relationships = new Map();
  /** @type {Map<string, string>} */ const groupNames = new Map();
  /** @type {Map<string, string>} */ const userNames = new Map();
  /** Ids you acted on yourself recently, so your own unfriends and leaves stay quiet. */
  const mine = new Map();
  let selfId = null;
  let loaded = false;

  const userName = (user) => user?.global_name || user?.username || null;
  const rememberUser = (user) => {
    const name = userName(user);
    if (user?.id && name) {
      userNames.set(user.id, name);
      if (userNames.size > 20_000) userNames.delete(userNames.keys().next().value);
    }
  };
  const nameOf = (id) => relationships.get(id)?.name || userNames.get(id) || `user ${id}`;
  const markMine = (id) => id && /^\d+$/.test(id) && mine.set(id, Date.now());
  const isMine = (id) => {
    const at = mine.get(id);
    return at !== undefined && Date.now() - at < 60_000;
  };

  function report(title, body) {
    phoenix.ui.notify({ title, body, accent: RED, durationMs: settings.sticky ? 0 : 15_000 });
    phoenix.log.info(`${title}: ${body}`);
    const list = phoenix.storage.get("history") ?? [];
    list.unshift({ at: Date.now(), title, body });
    phoenix.storage.set("history", list.slice(0, 100));
  }

  function showHistory() {
    const list = phoenix.storage.get("history") ?? [];
    const pad = (n) => String(n).padStart(2, "0");
    const when = (at) => {
      const d = new Date(at);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const text = list.length ? list.map((e) => `${when(e.at)}  ${e.title}\n    ${e.body}`).join("\n\n") : "Nothing yet.";
    phoenix.ui.showSheet({ title: "Recent removals", text, options: ["Close"] });
  }

  // --- What you do yourself -------------------------------------------------
  const ownAction = (filter, idAt) =>
    phoenix.discord.onRequest(filter, (req) => {
      markMine(req.path.split("?")[0].split("/")[idAt]);
    });
  ownAction({ method: "DELETE", pathPrefix: "/users/@me/relationships/" }, 4); // unfriend, cancel, ignore
  ownAction({ method: "PUT", pathPrefix: "/users/@me/relationships/" }, 4); // block, accept
  ownAction({ method: "PATCH", pathPrefix: "/users/@me/relationships/" }, 4);
  ownAction({ method: "DELETE", pathPrefix: "/users/@me/guilds/" }, 4); // leave a server
  ownAction({ method: "POST", pathPrefix: "/guilds/", pathSuffix: "/delete" }, 2); // delete your own server
  ownAction({ method: "DELETE", pathPrefix: "/channels/" }, 2); // leave or close a DM

  // --- Keeping names while things still exist -------------------------------
  const watch = (sig, fn) => sig && phoenix.on(sig, fn);
  watch(gateway.ready, (ready) => {
    selfId = ready?.user?.id ?? selfId;
    // READY's after hooks run before Phoenix applies it; give the cache time.
    later(20_000, checkOffline);
  });
  watch(gateway.guildCreate, (g) => {
    const name = g?.properties?.name ?? g?.name;
    if (g?.id && name) guildNames.set(g.id, name);
    if (loaded) saveSnapshot();
  });
  watch(gateway.guildUpdate, (g) => g?.id && g.name && guildNames.set(g.id, g.name));
  watch(gateway.relationshipAdd, (r) => {
    rememberUser(r?.user);
    if (r?.id) relationships.set(r.id, { name: userName(r.user) || nameOf(r.id), type: r.type });
    if (loaded) saveSnapshot();
  });
  watch(gateway.relationshipUpdate, (r) => {
    const known = r?.id && relationships.get(r.id);
    if (known && typeof r.type === "number") known.type = r.type;
  });
  watch(gateway.channelCreate, (c) => c?.type === 3 && groupNames.set(c.id, groupLabel(c)));
  watch(gateway.channelUpdate, (c) => c?.type === 3 && groupNames.set(c.id, groupLabel(c)));
  watch(gateway.messageCreate, (m) => rememberUser(m?.author));

  function groupLabel(channel) {
    if (channel.name) return channel.name;
    const names = (channel.recipients ?? []).map(userName).filter(Boolean);
    return names.length ? names.join(", ") : "a group DM";
  }

  // --- The removals ---------------------------------------------------------
  // `before`, so names are read before Phoenix forgets the thing.
  const before = (sig, fn) =>
    sig &&
    phoenix.hook(sig, {
      before: (p) => {
        try {
          fn(p);
        } catch (err) {
          phoenix.log.error(`${err}`);
        }
      },
    });

  before(gateway.relationshipRemove, (r) => {
    const id = r?.id;
    if (!id) return;
    const known = relationships.get(id);
    const type = typeof r.type === "number" ? r.type : known?.type;
    relationships.delete(id);
    if (!isMine(id)) {
      const name = known?.name || nameOf(id);
      if (type === 1 && settings.friends) report("Friend removed", `${name} is no longer your friend.`);
      else if (type === 3 && settings.requests) report("Friend request cancelled", `${name} cancelled their friend request.`);
      else if (type === 4 && settings.requests) report("Friend request declined", `${name} turned down your friend request.`);
    }
    if (loaded) saveSnapshot();
  });

  before(gateway.guildDelete, (g) => {
    const id = g?.id;
    if (!id || g.unavailable) return; // an outage, not a removal
    const name = guildNames.get(id) ?? `server ${id}`;
    guildNames.delete(id);
    if (!isMine(id) && settings.servers) {
      report("Removed from a server", `You're no longer in ${name}: you were kicked or banned, or it was deleted.`);
    }
    if (loaded) saveSnapshot();
  });

  before(gateway.channelRecipientRemove, (p) => {
    if (!p?.channel_id || !selfId || p.user?.id !== selfId || isMine(p.channel_id)) return;
    if (settings.groups) report("Removed from a group DM", `You were removed from ${groupNames.get(p.channel_id) ?? "a group DM"}.`);
  });

  before(gateway.channelDelete, (c) => {
    if (c?.type !== 3) return;
    const name = groupNames.get(c.id) ?? groupLabel(c);
    groupNames.delete(c.id);
    if (!isMine(c.id) && settings.groups) report("Removed from a group DM", `${name} is gone from your DMs.`);
  });

  // --- Loading what Phoenix already knows ----------------------------------
  const sql = (q) => phoenix.stores.sql(q).catch((err) => (phoenix.log.warn(`query failed: ${err}`), []));

  async function loadCache() {
    const [guilds, rels, groups] = await Promise.all([
      sql("select k, json_extract(cast(v as text), '$.properties.name') n from guilds"),
      sql(
        "select r.k k, json_extract(cast(r.v as text), '$.type') t, " +
          "coalesce(json_extract(cast(u.v as text), '$.global_name'), json_extract(cast(u.v as text), '$.username')) n " +
          "from relationships r left join users u on u.k = r.k",
      ),
      sql(
        "select json_extract(cast(v as text), '$.id') id, json_extract(cast(v as text), '$.name') n " +
          "from channels where k like '00000000000000000000:%' and json_extract(cast(v as text), '$.type') = 3",
      ),
    ]);
    const guildMap = new Map(guilds.filter((g) => g.n).map((g) => [unpad(g.k), g.n]));
    const relMap = new Map(rels.map((r) => [unpad(r.k), { name: r.n || `user ${unpad(r.k)}`, type: Number(r.t) }]));
    for (const g of groups) if (g.id && !groupNames.has(g.id)) groupNames.set(g.id, g.n || "a group DM");
    return { guildMap, relMap };
  }

  // Friends and servers as of now, to compare with on the next start.
  function saveSnapshot() {
    const friends = {};
    for (const [id, r] of relationships) if (r.type === 1) friends[id] = r.name;
    phoenix.storage.set("snapshot", { friends, guilds: Object.fromEntries(guildNames) });
  }

  async function checkOffline() {
    const { guildMap, relMap } = await loadCache();
    for (const [id, name] of guildMap) guildNames.set(id, name);
    for (const [id, r] of relMap) relationships.set(id, r);
    const old = phoenix.storage.get("snapshot");
    if (old && settings.offline) {
      const goneFriends = Object.keys(old.friends ?? {}).filter((id) => relMap.get(id)?.type !== 1 && !isMine(id));
      const goneGuilds = Object.keys(old.guilds ?? {}).filter((id) => !guildMap.has(id) && !isMine(id));
      // A half-loaded cache would look like mass removals, so only trust a full one.
      const friendCount = [...relMap.values()].filter((r) => r.type === 1).length;
      const mostlyThere = (now, before) => now >= before * 0.8;
      const trustFriends =
        goneFriends.length <= 10 && (goneFriends.length <= 3 || mostlyThere(friendCount, Object.keys(old.friends ?? {}).length));
      const trustGuilds =
        goneGuilds.length <= 5 && (goneGuilds.length <= 2 || mostlyThere(guildMap.size, Object.keys(old.guilds ?? {}).length));
      if (settings.friends && trustFriends) {
        for (const id of goneFriends) report("Friend removed while you were away", `${old.friends[id]} is no longer your friend.`);
      }
      if (settings.servers && trustGuilds) {
        for (const id of goneGuilds) report("Removed from a server while you were away", `You're no longer in ${old.guilds[id]}.`);
      }
      if (!trustFriends || !trustGuilds) phoenix.log.warn("skipped part of the away check: the cache looked incomplete");
    }
    loaded = true;
    saveSnapshot();
    phoenix.log.info(`watching ${guildNames.size} servers and ${[...relationships.values()].filter((r) => r.type === 1).length} friends`);
  }

  phoenix.discord.me().then((me) => (selfId = me?.id ?? selfId)).catch(() => {});
  // Turned on or reloaded mid-session, the cache is current: compare soon.
  later(3_000, checkOffline);
})();
