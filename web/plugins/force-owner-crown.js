// @description Always shows a crown next to the server owner, in the member list and in chat, even in big servers
// @version 1.2.0
// @author bay
// @permissions hooks
"use strict";
(() => {
  const { gateway } = phoenix;

  const settings = phoenix.settings.define({
    memberList: { type: "switch", title: "In the member list", default: true, onChange: (on) => sync("members", on) },
    messageHeaders: { type: "switch", title: "In chat, after the owner's name", default: true, onChange: (on) => sync("headers", on) },
    debug: { type: "switch", title: "Log how the open server is found", default: false },
  });

  const GOLD = 0xfff0b232;
  const CROWN = "M2 8.5l5 4 5-7.5 5 7.5 5-4-2.2 10.5H4.2L2 8.5Z";
  // `size` of the box the crown fills, its top `top` of the way down; chat
  // icons sit in a 24px box, so they are shrunk to stay level with the name.
  const svg = ({ size, top } = { size: 1, top: 0 }) => {
    const view = 24 / size;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${(24 - view) / 2} ${-top * view} ${view} ${view}"><path d="${CROWN}"/></svg>`;
  };
  const HEADER = { size: 18 / 24, top: 0.06 };

  const pad = (id) => String(id).padStart(20, "0");
  const unpad = (k) => String(k).replace(/^0+(?=\d)/, "");
  const debug = (msg) => settings.debug && phoenix.log.info(msg);

  /** guild id -> owner user id */
  const owners = new Map();

  // --- Which server is open -------------------------------------------------
  // Decorations are drawn per user, not per server, so the crown follows the
  // server on screen. Phoenix has no "current server" a plugin can read, so it
  // is pieced together from what Phoenix sends when you switch:
  //   - analytics: guild_viewed / channel_opened / member_list_viewed / guild_onboarding_loaded
  //   - op 37 (subscribe to a server's member list, first visit)
  //   - op 8 (look up the members about to be drawn, every visit)
  //   - loading a channel's messages
  // Analytics comes in batches, so each signal carries when it happened and
  // an older one never undoes a newer one.
  let current = null;
  let currentAt = 0;
  function setCurrent(guildId, why, at = Date.now()) {
    if (at < currentAt) return;
    currentAt = at;
    if (guildId === current) return;
    const old = current;
    current = guildId;
    debug(`open server: ${guildId ?? "none (DMs)"} (from ${why})`);
    redraw(owners.get(old));
    redraw(owners.get(guildId));
  }

  const channelGuild = new Map();
  async function guildOfChannel(channelId) {
    if (channelGuild.has(channelId)) return channelGuild.get(channelId);
    const rows = await phoenix.stores.sql("select substr(k, 1, 20) g from channels where substr(k, 22) = ? limit 1", pad(channelId)).catch(() => []);
    if (!rows.length) return undefined;
    const g = unpad(rows[0].g);
    const guild = g === "0" ? null : g;
    channelGuild.set(channelId, guild);
    return guild;
  }
  const fromChannel = (channelId, why, at = Date.now()) =>
    /^\d+$/.test(channelId ?? "") && guildOfChannel(channelId).then((g) => g !== undefined && setCurrent(g, why, at));

  const VIEWS = new Set(["guild_viewed", "channel_opened", "member_list_viewed", "guild_onboarding_loaded"]);
  phoenix.discord.onRequest({ method: "POST", pathPrefix: "/science" }, (req) => {
    const events = req.json()?.events;
    if (!Array.isArray(events)) return;
    for (const e of events) {
      if (!VIEWS.has(e?.type)) continue;
      const p = e.properties ?? {};
      const at = Number(p.client_track_timestamp) || Date.now();
      if (p.guild_id) setCurrent(String(p.guild_id), e.type, at);
      else if (e.type === "channel_opened" && p.channel_id) fromChannel(String(p.channel_id), e.type, at);
    }
  });
  gateway.onSend(37, (p) => {
    const subs = p?.subscriptions ?? {};
    const shown = Object.keys(subs).filter((g) => subs[g]?.channels && Object.keys(subs[g].channels).length);
    if (shown.length === 1) setCurrent(shown[0], "op 37");
  });
  gateway.onSend(14, (p) => p?.guild_id && setCurrent(String(p.guild_id), "op 14"));
  gateway.onSend(8, (p) => {
    const ids = Array.isArray(p?.guild_id) ? p.guild_id : p?.guild_id ? [p.guild_id] : [];
    if (ids.length === 1) setCurrent(String(ids[0]), "op 8");
  });
  phoenix.discord.onRequest({ method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" }, (req) => {
    fromChannel(req.path.split("/")[2], "messages");
  });

  // --- Owners --------------------------------------------------------------
  phoenix.stores
    .sql("select k, json_extract(cast(v as text), '$.properties.owner_id') o from guilds")
    .then((rows) => {
      for (const r of rows) if (r.o) owners.set(unpad(r.k), String(r.o));
      debug(`owners known for ${owners.size} servers`);
      redraw(owners.get(current));
    })
    .catch((err) => phoenix.log.warn(`reading owners failed: ${err}`));
  const ownerFrom = (g) => {
    const owner = g?.properties?.owner_id ?? g?.owner_id;
    if (!g?.id || !owner || owners.get(g.id) === String(owner)) return;
    const old = owners.get(g.id);
    owners.set(g.id, String(owner));
    if (g.id === current) {
      redraw(old);
      redraw(String(owner));
    }
  };
  phoenix.on(gateway.guildCreate, ownerFrom);
  if (gateway.guildUpdate) phoenix.on(gateway.guildUpdate, ownerFrom);

  // --- Drawing --------------------------------------------------------------
  const render = (place) => ({ userId }) =>
    current && owners.get(current) === userId ? { text: "👑", color: GOLD, icons: [{ svg: svg(place), color: GOLD }] } : null;
  const removers = {};
  function redraw(userId) {
    if (userId) for (const r of Object.values(removers)) r.update?.(userId);
  }
  function sync(where, on) {
    if (on && !removers[where]) {
      const add = where === "members" ? phoenix.ui.addMemberDecoration : phoenix.ui.addMessageHeaderDecoration;
      const remover = add?.({ priority: 100, render: render(where === "headers" ? HEADER : undefined) });
      if (remover) removers[where] = remover;
    } else if (!on && removers[where]) {
      removers[where]();
      delete removers[where];
    }
  }
  sync("members", settings.memberList);
  sync("headers", settings.messageHeaders);
})();