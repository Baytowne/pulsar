// @description Makes Discord's timer next to your voice channel count how long you've been in the call
// @version 2.0.0
// @author bay
// @permissions gateway hooks discord
"use strict";
(() => {
  const { gateway } = phoenix;

  // Discord already draws a ticking timer next to an active voice channel,
  // counting from when the channel became active. While you're in a call this
  // hands Discord your own join time for that channel instead, so the same
  // timer counts your time. Nothing is sent to Discord.
  const settings = phoenix.settings.define({
    afterName: {
      type: "switch",
      title: "Also show minutes after your name in the member list",
      default: false,
      onChange: () => draw(true),
    },
  });

  const GREEN = 0xff23a55a;
  const pad = (id) => String(id).padStart(20, "0");
  const unpad = (k) => String(k).replace(/^0+(?=\d)/, "");

  let selfId = null;
  /** The call you're in: { channelId, guildId, since } with `since` in ms. */
  let call = null;
  /** channel id -> the start time Discord really has for it, to put back when you leave. */
  const real = new Map();

  const show = (channelId, guildId, seconds) =>
    guildId && phoenix.enqueue(gateway.voiceChannelStartTimeUpdate, { id: channelId, guild_id: guildId, voice_start_time: seconds });
  const showMine = () => call && show(call.channelId, call.guildId, Math.floor(call.since / 1000));

  async function guildOfChannel(channelId) {
    const rows = await phoenix.stores.sql("select substr(k, 1, 20) g from channels where substr(k, 22) = ? limit 1", pad(channelId)).catch(() => []);
    const g = rows.length ? unpad(rows[0].g) : "0";
    return g === "0" ? null : g;
  }

  function restore() {
    if (call && real.has(call.channelId)) show(call.channelId, call.guildId, real.get(call.channelId));
  }

  function join(channelId, guildId, since) {
    if (call) restore();
    call = { channelId, guildId, since };
    phoenix.storage.set("call", call);
    phoenix.log.info(`in voice: ${channelId}`);
    showMine();
    draw(true);
  }

  function leave() {
    if (!call) return;
    phoenix.log.info("left voice");
    restore();
    call = null;
    phoenix.storage.set("call", null);
    draw(true);
  }

  phoenix.on(gateway.voiceStateUpdate, (v) => {
    if (!selfId || v?.user_id !== selfId) return;
    if (!v.channel_id) leave();
    else if (v.channel_id !== call?.channelId) {
      // Joined, or moved: Vencord's timer restarts on a move too.
      const channelId = v.channel_id;
      const since = Date.now();
      if (v.guild_id) join(channelId, String(v.guild_id), since);
      else guildOfChannel(channelId).then((g) => join(channelId, g, since));
    }
  });

  // Discord's own updates for your channel keep your time.
  phoenix.hook(gateway.voiceChannelStartTimeUpdate, {
    before(p) {
      if (!p?.id) return;
      real.set(p.id, p.voice_start_time);
      if (call && p.id === call.channelId && p.voice_start_time) {
        p.voice_start_time = Math.floor(call.since / 1000);
        return p;
      }
    },
  });
  // A reconnect or a re-sent server brings Discord's own time back.
  phoenix.on(gateway.ready, (r) => {
    selfId = r?.user?.id ?? selfId;
    showMine();
  });
  phoenix.on(gateway.guildCreate, (g) => g?.id === call?.guildId && showMine());

  // --- Optional minutes after your name -------------------------------------
  let decoration = null;
  let drawnAt = 0;
  let drawnMinute = -2;
  function draw(now = false) {
    // This runtime has no timers, so gateway events tick it, at most every 5 s.
    if (!now && Date.now() - drawnAt < 5_000) return;
    drawnAt = Date.now();
    const want = settings.afterName && phoenix.ui.addMemberDecoration;
    if (want && !decoration) {
      decoration = phoenix.ui.addMemberDecoration({
        priority: -10,
        render: ({ userId }) => (call && userId === selfId ? { text: `${Math.floor((Date.now() - call.since) / 60_000)}m`, color: GREEN } : null),
      });
    } else if (!want && decoration) {
      decoration();
      decoration = null;
    }
    if (decoration && selfId) {
      const minute = call ? Math.floor((Date.now() - call.since) / 60_000) : -1;
      if (minute !== drawnMinute) {
        drawnMinute = minute;
        decoration.update?.(selfId);
      }
    }
  }
  for (const name of ["presenceUpdate", "typingStart", "messageCreate", "guildMemberListUpdate", "messageAck"]) {
    if (gateway[name]) phoenix.on(gateway[name], () => call && settings.afterName && draw());
  }

  // --- Already in a call when this loads ------------------------------------
  // Phoenix refreshes last_connected_ms while you're connected but doesn't keep
  // when you joined, so the time comes from this plugin's own note of it, or
  // starts now.
  phoenix.discord
    .me()
    .then(async (me) => {
      selfId = me?.id ?? selfId;
      if (call) return;
      const rows = await phoenix.stores
        .sql("select k, cast(v as text) v from prefs where k in ('libdiscord.voice.last_connected_ms', 'libdiscord.voice.last_session_channel')")
        .catch(() => []);
      const pref = Object.fromEntries(rows.map((r) => [r.k, JSON.parse(r.v)]));
      const seen = Number(pref["libdiscord.voice.last_connected_ms"]);
      const channel = pref["libdiscord.voice.last_session_channel"];
      if (!channel || !seen || Date.now() - seen > 120_000) {
        phoenix.storage.set("call", null);
        return;
      }
      const noted = phoenix.storage.get("call");
      const since = noted?.channelId === String(channel) && noted.since ? noted.since : Date.now();
      join(String(channel), await guildOfChannel(String(channel)), since);
    })
    .catch(() => {});

  phoenix.onUnload(() => restore());
})();
