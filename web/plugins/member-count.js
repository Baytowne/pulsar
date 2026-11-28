// @description Shows a server's online and total member counts in one line at the top of its member list
// @version 2.0.0
// @author bay
// @permissions gateway hooks discord
"use strict";
(() => {
  const { gateway } = phoenix;

  // Discord draws a member list header for every role group the server sends
  // ("Mods — 4"). This adds one group of its own at the top of each list, so
  // Discord draws the counts itself: "312 online — 2,194". The role exists only
  // in this client; nothing is sent to Discord.
  // One header: its name carries the online count and the trailing number
  // Discord appends to every group header carries the member total.
  const HEADER = "1500000000000000002";
  const HEADERS = 1;
  const headerRole = (name) => ({
    id: HEADER,
    name,
    color: 0x23a55a,
    colors: { primary_color: 0x23a55a, secondary_color: null, tertiary_color: null },
    hoist: true,
    position: 0,
    permissions: "0",
    managed: false,
    mentionable: false,
    icon: null,
    unicode_emoji: "🟢",
    flags: 0,
    tags: {},
  });

  /** Servers that have the two roles. */
  const roled = new Set();
  /** "guild:list" -> what its headers show, and the server's own groups. */
  const lists = new Map();

  function makeRole(guildId, name) {
    if (roled.has(guildId)) return;
    roled.add(guildId);
    const payload = { guild_id: guildId, role: headerRole(name) };
    try {
      phoenix.dispatch(gateway.guildRoleCreate, payload);
    } catch {
      phoenix.enqueue(gateway.guildRoleCreate, payload);
    }
  }

  phoenix.hook(gateway.guildMemberListUpdate, {
    before(p) {
      if (!p?.guild_id || !Array.isArray(p.ops)) return;
      const key = `${p.guild_id}:${p.id}`;
      const online = p.online_count ?? 0;
      const members = p.member_count ?? 0;
      const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      makeRole(p.guild_id, `${fmt(online)} online`);
      const headers = [{ group: { id: HEADER, count: members } }];
      const known = lists.get(key);

      // Every row sits two lower than the server thinks.
      let fresh = false;
      const ops = p.ops.map((op) => {
        if (Array.isArray(op.range)) {
          const [start, end] = op.range;
          if (op.op === "SYNC" && start === 0) {
            fresh = true;
            return { ...op, range: [0, end + HEADERS], items: [...headers, ...(op.items ?? [])] };
          }
          return { ...op, range: [start + HEADERS, end + HEADERS] };
        }
        return typeof op.index === "number" ? { ...op, index: op.index + HEADERS } : op;
      });
      if (!fresh && !known) {
        // A list Discord loaded before this plugin did.
        ops.unshift({ op: "INSERT", index: 0, item: headers[0] });
      } else if (!fresh && (known.online !== online || known.members !== members)) {
        ops.push({ op: "UPDATE", index: 0, item: headers[0] });
      }

      lists.set(key, { guildId: p.guild_id, id: p.id, online, members, groups: p.groups ?? [] });
      p.ops = ops;
      p.groups = [headers[0].group, ...(p.groups ?? [])];
      return p;
    },
  });

  // A reconnect or a re-sent server replaces its roles and lists.
  phoenix.on(gateway.ready, () => {
    roled.clear();
    lists.clear();
  });
  phoenix.on(gateway.guildCreate, (g) => {
    if (!g?.id) return;
    roled.delete(g.id);
    for (const key of [...lists.keys()]) if (key.startsWith(`${g.id}:`)) lists.delete(key);
  });

  // Turned off: take the headers and roles back out.
  phoenix.onUnload(() => {
    for (const l of lists.values()) {
      phoenix.enqueue(gateway.guildMemberListUpdate, {
        guild_id: l.guildId,
        id: l.id,
        online_count: l.online,
        member_count: l.members,
        groups: l.groups,
        ops: [{ op: "DELETE", index: 0 }],
      });
    }
    for (const guildId of roled) phoenix.enqueue(gateway.guildRoleDelete, { guild_id: guildId, role_id: HEADER });
  });
})();
