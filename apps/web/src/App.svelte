<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { AVATAR_COUNT, CANVAS_HEIGHT, CANVAS_WIDTH } from "@hangout/protocol";
  import Avatar from "./Avatar.svelte";
  import { MODES, TEAM_LABELS } from "./modes.js";
  import { playSfx } from "./sfx.js";
  import { STICKERS, stickerIcon } from "./stickers.js";
  import { HangoutClient, type ChatEntry, type SlowUiState } from "./client/HangoutClient.js";
  import { CanvasEngine, type DrawingTool, type RgbColor } from "./engine/CanvasEngine.js";
  import { YouTubeController } from "./engine/YouTubeController.js";

  const PALETTE: readonly { name: string; rgb: RgbColor; hex: string }[] = [
    { name: "Ink", rgb: { r: 24, g: 24, b: 27 }, hex: "#18181b" },
    { name: "Red", rgb: { r: 239, g: 68, b: 68 }, hex: "#ef4444" },
    { name: "Orange", rgb: { r: 249, g: 115, b: 22 }, hex: "#f97316" },
    { name: "Yellow", rgb: { r: 234, g: 179, b: 8 }, hex: "#eab308" },
    { name: "Green", rgb: { r: 34, g: 197, b: 94 }, hex: "#22c55e" },
    { name: "Sky", rgb: { r: 14, g: 165, b: 233 }, hex: "#0ea5e9" },
    { name: "Indigo", rgb: { r: 99, g: 102, b: 241 }, hex: "#6366f1" },
    { name: "Pink", rgb: { r: 236, g: 72, b: 153 }, hex: "#ec4899" },
    { name: "Brown", rgb: { r: 146, g: 64, b: 14 }, hex: "#92400e" },
    { name: "White", rgb: { r: 255, g: 255, b: 255 }, hex: "#ffffff" },
  ];

  let nicknameInput = $state("");
  let joinRoomInput = $state("");
  let joinInviteInput = $state("");
  let chatInput = $state("");
  let ytInput = $state("");
  let chatTab = $state<"public" | "guessed">("public");
  let showStickers = $state(false);
  let chatPanelOpen = $state(false);
  let chatInfoTab = $state<"people" | "requests">("people");
  let activeTool = $state<DrawingTool>("pen");
  let activeColorHex = $state("#18181b");
  let strokeWidth = $state(6);
  let copySuccess = $state(false);
  let lobbyTab = $state<"home" | "join">("home");
  let avatarIndex = $state(0);
  let soundOn = $state(true);
  let showHelp = $state(false);
  let queueMinimized = $state(false);
  let resultDismissed = $state(false);
  let scribbleRounds = $state(3);
  let scribbleDrawSeconds = $state(80);
  let nowTickMs = $state(Date.now());

  const MODE_GROUPS = [
    { label: "Solo", items: MODES.filter((m) => !m.teams) },
    { label: "Team formats", items: MODES.filter((m) => m.teams) },
  ] as const;

  let ui = $state<SlowUiState>({
    phase: "IDLE",
    roomId: "",
    inviteCode: "",
    userId: "",
    statusMessage: "",
    notice: "",
    view: null,
    publicChat: [],
    guessedChat: [],
    stickers: [],
    mutedFallback: false,
    enteredRoom: false,
  });

  let fillCanvasEl!: HTMLCanvasElement;
  let strokeCanvasEl!: HTMLCanvasElement;
  let liveCanvasEl!: HTMLCanvasElement;
  // Only set while the hangout-zone player is mounted; the controller lives and dies with it.
  let ytHostEl = $state<HTMLDivElement | null>(null);
  // Local playback position for the custom controller; the slider shows the drag value while scrubbing.
  let ytPos = $state(0);
  let ytDur = $state(0);
  let ytScrubbing = $state(false);
  let ytScrubValue = $state(0);
  // Hold the committed seek target briefly so 250ms polling doesn't snap back before the seek lands.
  let ytPendingSeekUntilMs = 0;
  const ytShown = $derived(ytScrubbing ? ytScrubValue : ytPos);
  let chatLogEl = $state<HTMLDivElement | null>(null);
  // Follow new messages only while the reader is already at the bottom, like a messaging app.
  let stickToBottom = true;

  let client: HangoutClient;
  let canvasEngine: CanvasEngine | null = null;
  let ytController: YouTubeController | null = null;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    const params = new URLSearchParams(window.location.search);
    const r = params.get("room");
    const c = params.get("code");
    if (r) joinRoomInput = r;
    if (c) joinInviteInput = c;
    if (r || c) lobbyTab = "join";
    try {
      const saved = Number.parseInt(localStorage.getItem("hangout_avatar") ?? "", 10);
      avatarIndex = Number.isInteger(saved) && saved >= 0 && saved < AVATAR_COUNT ? saved : 0;
      const name = localStorage.getItem("hangout_nick");
      if (name) nicknameInput = name;
      if (localStorage.getItem("hangout_sound") === "off") soundOn = false;
    } catch {
      /* storage can be unavailable; defaults are fine */
    }

    client = new HangoutClient((next) => {
      ui = next;
    });

    canvasEngine = new CanvasEngine(fillCanvasEl, strokeCanvasEl, liveCanvasEl, {
      sendBinary: (bytes) => client.sendBinary(bytes),
      onNotice: (msg) => client.pushNotice(msg),
      onHydrateFailure: (code, reason) => client.handleHydrateFailure(code, reason),
      onFatalHydrateError: (msg) => client.handleFatalHydrateError(msg),
    });

    client.attachEngines(canvasEngine, null);

    countdownTimer = setInterval(() => {
      nowTickMs = Date.now();
    }, 500);
  });

  onDestroy(() => {
    if (countdownTimer) clearInterval(countdownTimer);
    client?.disconnect();
    canvasEngine?.destroy();
  });

  function cycleAvatar(step: number): void {
    avatarIndex = (avatarIndex + step + AVATAR_COUNT) % AVATAR_COUNT;
  }

  function randomizeAvatar(): void {
    avatarIndex = (avatarIndex + 1 + Math.floor(Math.random() * (AVATAR_COUNT - 1))) % AVATAR_COUNT;
  }

  function rememberProfile(): void {
    try {
      localStorage.setItem("hangout_avatar", String(avatarIndex));
      localStorage.setItem("hangout_nick", nicknameInput);
    } catch {
      /* ignore */
    }
  }

  function toggleSound(): void {
    soundOn = !soundOn;
    try {
      localStorage.setItem("hangout_sound", soundOn ? "on" : "off");
    } catch {
      /* ignore */
    }
  }

  function sfx(kind: Parameters<typeof playSfx>[0]): void {
    if (soundOn) playSfx(kind);
  }

  // One listener covers every button, including ones added later.
  function onWindowClick(ev: MouseEvent): void {
    // composedPath() still holds the button if the click already swapped out its icon.
    if (!ev.composedPath().some((el) => el instanceof HTMLButtonElement)) return;
    // Pressing Enter in a text field "clicks" the submit button; that shouldn't make a sound.
    if (ev.detail === 0 && document.activeElement instanceof HTMLInputElement) return;
    sfx("click");
  }

  function onWindowKeydown(ev: KeyboardEvent): void {
    if (ev.key === "Escape") showHelp = false;
  }

  // Destructive buttons need a second tap within 3 seconds.
  let armed = $state("");
  let armTimer: ReturnType<typeof setTimeout> | undefined;

  function confirmTap(ev: MouseEvent, key: string, action: () => void): void {
    if (ev.detail > 1) return; // a double-click must not confirm itself
    clearTimeout(armTimer);
    if (armed === key) {
      armed = "";
      action();
      return;
    }
    armed = key;
    armTimer = setTimeout(() => (armed = ""), 3000);
  }

  // Answering the last join request returns the host to the chat.
  function closeDrawerIfDone(): void {
    if (pendingCount <= 1) chatPanelOpen = false;
  }

  function createOrJoin(ev: SubmitEvent): void {
    ev.preventDefault();
    rememberProfile();
    if (lobbyTab === "home") client.createRoom(nicknameInput, avatarIndex);
    else client.joinRoom(joinRoomInput, joinInviteInput, nicknameInput, avatarIndex);
  }

  function selectTool(tool: DrawingTool): void {
    activeTool = tool;
    canvasEngine?.setTool(tool);
  }

  function selectColor(rgb: RgbColor, hex: string): void {
    activeColorHex = hex;
    canvasEngine?.setColor(rgb);
    if (activeTool === "eraser") selectTool("pen");
  }

  function onColorInputChange(ev: Event): void {
    const hex = (ev.target as HTMLInputElement).value;
    activeColorHex = hex;
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    canvasEngine?.setColor({ r, g, b });
    if (activeTool === "eraser") selectTool("pen");
  }

  function onWidthInput(ev: Event): void {
    strokeWidth = Number.parseInt((ev.target as HTMLInputElement).value, 10);
    canvasEngine?.setWidth(strokeWidth);
  }

  async function copyInviteLink(): Promise<void> {
    const url = new URL(window.location.href);
    url.searchParams.set("room", ui.roomId);
    url.searchParams.set("code", ui.inviteCode);
    const text = url.toString();

    let ok = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        /* fall through to the legacy method */
      }
    }
    if (!ok) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand("copy");
      } finally {
        document.body.removeChild(ta);
      }
    }
    if (!ok) window.prompt("Copy this invite link:", text);

    copySuccess = ok;
    setTimeout(() => (copySuccess = false), 1500);
  }

  function sendChatSubmit(ev: Event): void {
    ev.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    chatInput = "";
    stickToBottom = true;
    if (activeChatTab === "guessed") {
      client.sendControl({ t: "guessed_chat", text });
    } else {
      client.sendControl({ t: "chat", text });
    }
  }

  function sendYtAdd(ev: Event): void {
    ev.preventDefault();
    const val = ytInput.trim();
    if (!val) return;
    ytInput = "";
    client.sendControl({ t: "yt_add", videoIdOrUrl: val });
  }

  function fmtTime(sec: number): string {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }

  function onSeekInput(ev: Event): void {
    ytScrubbing = true;
    ytScrubValue = Number((ev.currentTarget as HTMLInputElement).value);
  }

  function onSeekCommit(ev: Event): void {
    const offsetSec = Number((ev.currentTarget as HTMLInputElement).value);
    ytPos = offsetSec;
    ytScrubbing = false;
    ytPendingSeekUntilMs = performance.now() + 1000;
    client.sendControl({ t: "yt_control", action: "seek", offsetSec });
  }

  function popSticker(stickerId: string): void {
    const x = Math.round(120 + Math.random() * (CANVAS_WIDTH - 240));
    const y = Math.round(120 + Math.random() * (CANVAS_HEIGHT - 240));
    client.sendControl({ t: "sticker", stickerId, x, y });
  }

  // ---- Chat presentation (grouped message thread) ----

  type ChatRow =
    | { kind: "day"; key: string; label: string }
    | { kind: "note"; key: string; entry: ChatEntry }
    | { kind: "msg"; key: string; entry: ChatEntry; mine: boolean; first: boolean };

  const NAME_COLORS = [
    "#6d3df0",
    "#d6336c",
    "#0f8f66",
    "#c2570c",
    "#0b7fb8",
    "#a16207",
    "#4f46e5",
    "#c0262d",
  ] as const;

  // Stable per-person colour so each sender is recognisable at a glance.
  function nameColor(userId: string | undefined): string {
    let h = 0;
    for (const ch of userId ?? "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return NAME_COLORS[h % NAME_COLORS.length]!;
  }

  function formatClock(ts: number): string {
    return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function dayLabel(ts: number): string {
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ts))) / 86_400_000);
    if (days === 0) return "Today";
    if (days === 1) return "Yesterday";
    return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function memberAvatar(userId: string | undefined): number | null {
    const member = ui.view?.members.find((m) => m.userId === userId);
    return member ? member.avatar : null;
  }

  function onChatScroll(): void {
    if (!chatLogEl) return;
    stickToBottom = chatLogEl.scrollHeight - chatLogEl.scrollTop - chatLogEl.clientHeight < 80;
  }

  function selectChatTab(tab: "public" | "guessed"): void {
    chatTab = tab;
    stickToBottom = true;
  }

  let isHost = $derived(ui.view?.hostUserId === ui.userId);
  let ytPlaying = $derived(Boolean(ui.view?.youtube.videoId && ui.view?.youtube.isPlaying));
  let ytHasWork = $derived(
    Boolean(ui.view?.youtube.videoId) || (ui.view?.youtube.queue.length ?? 0) > 0,
  );
  let canSeek = $derived(Boolean(ui.view?.youtube.videoId) && ytDur > 0);
  let me = $derived(ui.view?.members.find((m) => m.userId === ui.userId) ?? null);
  let isArtist = $derived(ui.view?.scribble?.artistUserIds.includes(ui.userId) ?? false);
  let canDraw = $derived(ui.view?.mode === "SCRIBBLE_DRAWING" && isArtist);
  let gameMode = $derived(ui.view?.gameMode ?? "individual");
  let modeInfo = $derived(MODES.find((m) => m.id === gameMode) ?? MODES[0]!);
  let usesTeams = $derived(modeInfo.teams);
  let inLobby = $derived(ui.view?.mode === "SCRIBBLE_LOBBY");
  let mintMembers = $derived(membersOnTeam(0));
  let pinkMembers = $derived(membersOnTeam(1));
  let memberCount = $derived(ui.view?.members.length ?? 0);
  let onlineMembers = $derived((ui.view?.members ?? []).filter((m) => m.connected));
  let mintOnlineCount = $derived(onlineMembers.filter((m) => m.team === 0).length);
  let pendingCount = $derived(ui.view?.pendingKnocks.length ?? 0);
  let activeChatInfoTab = $derived(isHost ? chatInfoTab : "people");
  let teamsReady = $derived(
    !usesTeams
      ? onlineMembers.length >= 2
      : mintOnlineCount >= 2 && onlineMembers.length - mintOnlineCount >= 2,
  );
  let scoreboardTeams = $derived(
    usesTeams && ui.view?.scribble ? ui.view.scribble.teamScores : null,
  );
  let isScribble = $derived(ui.view !== null && ui.view.mode !== "HANGOUT_FREE");
  let inGame = $derived(isScribble && !inLobby);
  let leaderboardMembers = $derived(
    [...(ui.view?.members ?? [])].sort((a, b) => b.score - a.score),
  );
  let roundDeltaByUser = $derived(
    new Map((ui.view?.scribble?.roundResults ?? []).map((r) => [r.userId, r.delta])),
  );

  type PodiumEntry = {
    member: NonNullable<SlowUiState["view"]>["members"][number];
    rank: 1 | 2 | 3;
  };

  let podiumEntries = $derived.by((): PodiumEntry[] => {
    if (usesTeams || leaderboardMembers.length === 0) return [];
    const best = leaderboardMembers[0]?.score ?? 0;
    if (best <= 0) return [];
    const top = leaderboardMembers.slice(0, 3);
    const ranked: PodiumEntry[] = [];
    for (let i = 0; i < top.length; i++) {
      const member = top[i]!;
      const prev = ranked[i - 1];
      const rank = (prev && prev.member.score === member.score ? prev.rank : i + 1) as 1 | 2 | 3;
      ranked.push({ member, rank });
    }
    // Classic podium order: 2nd (left), 1st (center), 3rd (right)
    if (ranked.length === 3) return [ranked[1]!, ranked[0]!, ranked[2]!];
    if (ranked.length === 2) return [ranked[1]!, ranked[0]!];
    return ranked;
  });
  // The YouTube player is a hangout-zone feature: it is mounted only here and torn down in games.
  let inHangout = $derived(ui.view?.mode === "HANGOUT_FREE");
  let canUseGuessedChat = $derived(
    ui.view !== null &&
      (ui.view.mode === "SCRIBBLE_DRAWING" || ui.view.mode === "SCRIBBLE_ROUND_END") &&
      (me?.solved === true || isArtist),
  );
  // The Solvers tab only exists while the player can use it; otherwise everyone sees public chat.
  let activeChatTab = $derived(canUseGuessedChat ? chatTab : "public");
  let chatSubtitle = $derived(
    [
      "You",
      ...(ui.view?.members ?? []).filter((m) => m.userId !== ui.userId).map((m) => m.nickname),
    ].join(", "),
  );
  let chatRows = $derived.by((): ChatRow[] => {
    const entries = activeChatTab === "guessed" ? ui.guessedChat : ui.publicChat;
    const rows: ChatRow[] = [];
    let prevDay = "";
    let prev: ChatEntry | null = null;
    for (const entry of entries) {
      const day = new Date(entry.ts).toDateString();
      if (day !== prevDay) {
        rows.push({ kind: "day", key: `day-${day}`, label: dayLabel(entry.ts) });
        prevDay = day;
        prev = null;
      }
      if (entry.channel === "system" || entry.channel === "whisper") {
        rows.push({ kind: "note", key: entry.id, entry });
        prev = null;
        continue;
      }
      rows.push({
        kind: "msg",
        key: entry.id,
        entry,
        mine: entry.userId === ui.userId,
        first: prev === null || prev.userId !== entry.userId,
      });
      prev = entry;
    }
    return rows;
  });
  let scribbleTimeLeftSec = $derived(
    ui.view?.scribble && ui.view.scribble.endsAtServerMs > 0
      ? Math.max(0, Math.ceil((ui.view.scribble.endsAtServerMs - nowTickMs) / 1000))
      : 0,
  );

  function membersOnTeam(team: number) {
    return (ui.view?.members ?? []).filter((m) => m.team === team);
  }

  $effect(() => {
    const el = chatLogEl;
    if (!el || chatRows.length === 0) return;
    if (stickToBottom) el.scrollTop = el.scrollHeight;
  });

  // Player lifecycle: one controller per mounted player element. Leaving the hangout zone removes
  // the element, which destroys the controller (stops audio, clock pings and sync timers).
  $effect(() => {
    const host = ytHostEl;
    if (!host) return;
    return untrack(() => {
      const controller = new YouTubeController(host, {
        sendPing: (clientTimeMs) => client.sendControl({ t: "ping", clientTimeMs }),
        reportEvent: (event, videoId, errorCode) =>
          client.sendControl({
            t: "yt_report",
            event,
            videoId,
            ...(errorCode !== undefined ? { errorCode } : {}),
          }),
        onMutedFallbackChanged: (muted) => client.setMutedFallback(muted),
        onProgress: (positionSec, durationSec) => {
          ytDur = durationSec;
          if (durationSec === 0 && positionSec === 0) {
            ytPos = 0;
            ytPendingSeekUntilMs = 0;
            return;
          }
          if (!ytScrubbing) {
            if (performance.now() < ytPendingSeekUntilMs && Math.abs(positionSec - ytPos) > 1.5) {
              return;
            }
            ytPendingSeekUntilMs = 0;
            ytPos = positionSec;
          }
        },
      });
      ytController = controller;
      client.attachEngines(canvasEngine, controller);
      // A fresh controller starts muted unless told the person already interacted with the room.
      if (ui.enteredRoom) controller.unlockAudio();
      if (ui.view) controller.updateServerState(ui.view.youtube);

      return () => {
        controller.destroy();
        if (ytController === controller) {
          ytController = null;
          client.attachEngines(canvasEngine, null);
        }
        ytPos = 0;
        ytDur = 0;
        ytScrubbing = false;
        ytPendingSeekUntilMs = 0;
        client.setMutedFallback(false);
      };
    });
  });

  let prevYtVideoId: string | null = null;
  $effect(() => {
    const vid = ui.view?.youtube.videoId ?? null;
    if (vid !== prevYtVideoId) {
      prevYtVideoId = vid;
      ytPendingSeekUntilMs = 0;
      if (!vid) {
        ytPos = 0;
        ytDur = 0;
        ytScrubbing = false;
      }
    }
  });

  // Guesses matter more than the people list once a game is running.
  $effect(() => {
    if (inGame) chatPanelOpen = false;
  });

  $effect(() => {
    if (!canSeek && ytScrubbing) ytScrubbing = false;
  });

  // Sound cues, driven by what changed in the room rather than by individual messages.
  let prevSolved = false;
  let prevMode = "";
  let prevLeft = 0;
  $effect(() => {
    if (!inLobby) resultDismissed = false;
  });
  $effect(() => {
    const solved = me?.solved ?? false;
    if (solved && !prevSolved) sfx("correct");
    prevSolved = solved;
  });
  $effect(() => {
    const mode = ui.view?.mode ?? "";
    if (mode !== prevMode) {
      if (mode === "SCRIBBLE_CHOOSING" && isArtist) sfx("turn");
      if (mode === "SCRIBBLE_ROUND_END") sfx("end");
      prevMode = mode;
    }
  });
  $effect(() => {
    const left = scribbleTimeLeftSec;
    if (ui.view?.mode === "SCRIBBLE_DRAWING" && left > 0 && left <= 5 && left !== prevLeft) {
      sfx("tick");
    }
    prevLeft = left;
  });
</script>

<svelte:window onclick={onWindowClick} onkeydown={onWindowKeydown} />

{#snippet rosterMember(m: NonNullable<SlowUiState["view"]>["members"][number])}
  <Avatar index={m.avatar} size={30} />
  <span class="grow truncate">{m.nickname}</span>
  {#if m.userId === ui.userId}<span class="tag tag--accent">you</span>{/if}
  {#if m.userId === ui.view?.hostUserId}<span class="tag">host</span>{/if}
  {#if !m.connected}<span class="tag">offline</span>{/if}
{/snippet}

{#snippet stickerLayer()}
  <div class="sticker-layer">
    {#each ui.stickers as sticker (sticker.id)}
      <div
        class="sticker-item"
        style="left: {(sticker.x / CANVAS_WIDTH) * 100}%; top: {(sticker.y / CANVAS_HEIGHT) *
          100}%;"
      >
        <img
          class="sticker-emoji"
          src={stickerIcon(sticker.stickerId)}
          alt=""
          aria-hidden="true"
          draggable="false"
        />
        <span class="sticker-author">{sticker.nickname}</span>
      </div>
    {/each}
  </div>
{/snippet}

{#snippet soundToggle(small = false)}
  <button
    class="round-btn"
    class:round-btn--sm={small}
    aria-label={soundOn ? "Turn sound off" : "Turn sound on"}
    aria-pressed={soundOn}
    onclick={toggleSound}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9v6h4l5 4V5L8 9z" />
      {#if soundOn}
        <path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" />
      {:else}
        <path d="M16 9l5 6M21 9l-5 6" />
      {/if}
    </svg>
  </button>
{/snippet}

{#snippet helpButtons()}
  <div class="corner-actions">
    {@render soundToggle(false)}
    <button class="pill-btn" onclick={() => (showHelp = true)}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01" />
      </svg>
      How to play
    </button>
  </div>
{/snippet}

{#if ui.phase === "IDLE" || ui.phase === "ERROR" || ui.phase === "KICKED"}
  <main class="gate gate--lobby">
    {@render helpButtons()}

    <svg class="doodle doodle--star" viewBox="0 0 100 100" aria-hidden="true">
      <path d="M50 8l11 27 29 3-22 19 7 29-25-15-25 15 7-29L10 38l29-3z" />
    </svg>
    <svg class="doodle doodle--plane" viewBox="0 0 100 100" aria-hidden="true">
      <path d="M6 44L94 8 62 92 48 58z" /><path d="M94 8L48 58" />
    </svg>
    <svg class="doodle doodle--planet" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="26" /><path d="M8 58C4 40 80 30 92 44c6 10-30 24-60 18" />
    </svg>
    <svg class="doodle doodle--pencil" viewBox="0 0 100 100" aria-hidden="true">
      <path d="M20 80l4-16L66 22a8 8 0 0 1 12 12L36 76z" /><path d="M60 28l12 12" />
    </svg>

    <div class="gate-inner gate-inner--wide">
      <h1 class="wordmark wordmark--xl wordmark--rainbow" aria-label="hangout">
        {#each "hangout".split("") as ch, i (i)}<span style="--i: {i}" aria-hidden="true">{ch}</span
          >{/each}
      </h1>

      {#if ui.statusMessage}
        <div class="notice" role="alert">{ui.statusMessage}</div>
      {/if}

      <div class="card lobby-card">
        <div class="picker">
          <div class="picker-row">
            <button class="round-btn round-btn--sm" aria-label="Previous mascot" onclick={() => cycleAvatar(-1)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
            </button>
            <div class="picker-stage"><Avatar index={avatarIndex} size={150} /></div>
            <button class="round-btn round-btn--sm" aria-label="Next mascot" onclick={() => cycleAvatar(1)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            </button>
          </div>
          <button class="btn btn-yellow btn-sm" onclick={randomizeAvatar}>Randomize</button>
        </div>

        <form class="lobby-form" onsubmit={createOrJoin}>
          <div class="field">
            <label for="nick">Your nickname</label>
            <input
              id="nick"
              class="input"
              maxlength="24"
              placeholder="Pick a nickname"
              bind:value={nicknameInput}
            />
          </div>

          {#if lobbyTab === "home"}
            <button type="submit" class="btn btn-primary btn-lg">Create room</button>
            <button type="button" class="btn btn-mint btn-lg" onclick={() => (lobbyTab = "join")}>
              Join room
            </button>
          {:else}
            <div class="field-row">
              <div class="field">
                <label for="room-id">Room ID</label>
                <input id="room-id" class="input" placeholder="a1b2c3" bind:value={joinRoomInput} />
              </div>
              <div class="field">
                <label for="inv">Invite code</label>
                <input id="inv" class="input" placeholder="Paste code" bind:value={joinInviteInput} />
              </div>
            </div>
            <button
              type="submit"
              class="btn btn-mint btn-lg"
              disabled={!joinRoomInput.trim() || !joinInviteInput.trim()}
            >
              Ask to join
            </button>
            <button type="button" class="btn btn-ghost" onclick={() => (lobbyTab = "home")}>
              Back
            </button>
          {/if}
        </form>
      </div>

      <p class="gate-foot">
        <svg viewBox="0 0 24 24" aria-hidden="true"
          ><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg
        >
        {lobbyTab === "join"
          ? "The host will see your request and let you in."
          : "Anyone can host · Invite-only rooms"}
      </p>
    </div>
  </main>
{:else if ui.phase === "CONNECTING" || ui.phase === "PENDING"}
  <main class="gate">
    <div class="gate-inner gate-inner--center card">
      <span class="spinner" aria-hidden="true"></span>
      <h1 class="gate-title">{ui.phase === "PENDING" ? "Waiting for the host" : "Connecting"}</h1>
      <p class="gate-lede">{ui.statusMessage}</p>
      {#if ui.roomId}<p class="hint">Room <span class="mono">{ui.roomId}</span></p>{/if}
      <button class="btn" onclick={() => client.disconnect()}>Cancel</button>
    </div>
  </main>
{/if}

{#if showHelp}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(e) => e.target === e.currentTarget && (showHelp = false)}
  >
    <div class="dialog dialog--help" role="dialog" aria-modal="true" aria-labelledby="help-title">
      <h2 id="help-title" class="dialog-title">How to play</h2>
      <p class="muted">
        Hangout is a private room. Watch videos together, or switch to
        a game: one person draws a secret word and everyone else guesses it in chat.
      </p>
      <ul class="help-modes">
        {#each MODES as m (m.id)}
          <li><strong>{m.name}</strong><span>{m.blurb}</span></li>
        {/each}
      </ul>
      <button class="btn btn-primary" onclick={() => (showHelp = false)}>Got it</button>
    </div>
  </div>
{/if}

{#if ui.phase === "ADMITTED" && !ui.enteredRoom}
  <div class="modal-backdrop">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="enter-title">
      <h2 id="enter-title" class="dialog-title">You're in</h2>
      <p class="muted">Enter the room to turn on synced video and sound.</p>
      <button class="btn btn-primary btn-lg" onclick={() => client.enterRoomWithGesture()}>
        Enter room
      </button>
    </div>
  </div>
{/if}

<!-- Workspace stays mounted so the 3 canvases never reparent. The YouTube player is mounted only
     in the hangout zone. -->
<div class="app-layout" class:is-hidden={ui.phase !== "ADMITTED"}>
  <header class="topbar">
    <div class="topbar-group">
      <span class="wordmark wordmark--bar">hangout</span>
      <span class="chip" title="Room ID">
        <span class="chip-dot" class:is-live={!ui.statusMessage}></span>
        <span class="mono">{ui.roomId}</span>
      </span>
      {#if isHost && ui.inviteCode}
        <button class="btn btn-ghost btn-sm" onclick={copyInviteLink}>
          {copySuccess ? "Link copied" : "Copy invite link"}
        </button>
      {/if}
    </div>

    <div class="topbar-group">
      {#if isHost}
        <div class="segmented segmented--sm" role="group" aria-label="Mode">
          <button
            class:is-active={!isScribble}
            aria-pressed={!isScribble}
            onclick={(e) => {
              const go = () => client.sendControl({ t: "host_mode", mode: "HANGOUT_FREE" });
              if (inGame) confirmTap(e, "end-game", go);
              else if (isScribble) go();
            }}>{armed === "end-game" ? "End game?" : "Hangout"}</button
          >
          <button
            class:is-active={isScribble}
            aria-pressed={isScribble}
            onclick={() => {
              // Re-sending the current mode would reset the running game.
              if (!isScribble) client.sendControl({ t: "host_mode", mode: "SCRIBBLE" });
            }}>Game</button
          >
        </div>
        {#if ui.view?.mode === "SCRIBBLE_DRAWING" || ui.view?.mode === "SCRIBBLE_CHOOSING"}
          <button
            class="btn btn-sm"
            onclick={() => client.sendControl({ t: "host_scribble_skip" })}
          >
            Skip turn
          </button>
        {/if}
      {/if}
      {@render soundToggle(true)}
      <button class="round-btn round-btn--sm" aria-label="How to play" onclick={() => (showHelp = true)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01" /></svg
        >
      </button>
      <button
        class="btn btn-sm"
        class:btn-yellow={armed === "leave"}
        onclick={(e) => confirmTap(e, "leave", () => client.disconnect())}
      >
        {armed === "leave" ? "Leave?" : "Leave"}
      </button>
    </div>
  </header>

  {#if ui.statusMessage}
    <div class="strip">
      <div class="notice grow" role="status">{ui.statusMessage}</div>
    </div>
  {/if}
  {#if ui.notice}
    <div class="strip">
      <div class="notice notice--dismissible grow" role="alert">
        <span>{ui.notice}</span>
        <button
          type="button"
          class="icon-btn"
          title="Dismiss"
          aria-label="Dismiss notice"
          onclick={() => client.dismissNotice()}
        >
          ×
        </button>
      </div>
    </div>
  {/if}

  <main
    class="workspace-grid"
    class:is-lobby={inLobby}
    class:is-playing={inGame}
    class:no-left={!ui.view || (inHangout && queueMinimized)}
  >
    {#if (inHangout && !queueMinimized) || inLobby || inGame}
      <aside class="sidebar sidebar--left">
        {#if inHangout}
          <section class="panel queue-panel">
            <div class="panel-head">
              <h2 class="panel-title">
                Up next <span class="count">{ui.view?.youtube.queue.length ?? 0}</span>
              </h2>
              <button
                type="button"
                class="icon-btn panel-min-btn"
                title="Minimize Up next"
                aria-label="Minimize Up next"
                aria-expanded="true"
                onclick={() => (queueMinimized = true)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 12h12" />
                </svg>
              </button>
            </div>

            <form class="row queue-add" onsubmit={sendYtAdd}>
              <input
                class="input grow"
                placeholder="Paste YouTube link"
                aria-label="YouTube link or ID"
                bind:value={ytInput}
              />
              <button class="btn btn-primary btn-sm" type="submit" disabled={!ytInput.trim()}>
                Add
              </button>
            </form>

            {#if (ui.view?.youtube.queue.length ?? 0) > 0}
              <ul class="queue-list">
                {#each ui.view?.youtube.queue ?? [] as item, i (item.id)}
                  <li class="queue-item">
                    <span class="queue-index mono">{i + 1}</span>
                    <div class="queue-info grow">
                      <span class="queue-item-title truncate">{item.title}</span>
                      <span class="queue-by truncate">Added by {item.addedByNickname}</span>
                    </div>
                    {#if isHost || item.addedByUserId === ui.userId}
                      <button
                        class="icon-btn"
                        aria-label="Remove {item.title}"
                        onclick={() => client.sendControl({ t: "yt_remove", queueItemId: item.id })}
                      >
                        ×
                      </button>
                    {/if}
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="queue-empty">Queue is empty. Add a link above to line up videos.</p>
            {/if}
          </section>
        {:else if inLobby && ui.view}
          <section class="panel format-panel" aria-label="Game format">
            <h2 class="panel-title">Game format</h2>

            <div class="format-list" role="radiogroup" aria-label="Game mode">
              {#each MODE_GROUPS as group (group.label)}
                <div class="format-group">
                  <div class="format-label">{group.label}</div>
                  {#each group.items as m (m.id)}
                    <button
                      class="format-item"
                      class:is-active={gameMode === m.id}
                      role="radio"
                      aria-checked={gameMode === m.id}
                      disabled={!isHost}
                      onclick={() => client.sendControl({ t: "host_game_settings", gameMode: m.id })}
                    >
                      <span class="format-item-name">{m.name}</span>
                      <span class="mode-tag">{m.tag}</span>
                    </button>
                  {/each}
                </div>
              {/each}
            </div>

            {#if isHost}
              <div class="format-settings">
                <label class="format-opt">
                  <span>Rounds</span>
                  <select class="setup-select" bind:value={scribbleRounds}>
                    {#each [1, 2, 3, 4, 5, 6, 8, 10] as r (r)}
                      <option value={r}>{r}</option>
                    {/each}
                  </select>
                </label>
                {#if gameMode === "steal"}
                  <div class="format-opt-note">
                    <span>Turn time</span>
                    <strong>45s + 15s</strong>
                  </div>
                {:else}
                  <label class="format-opt">
                    <span>Turn time</span>
                    <select class="setup-select" bind:value={scribbleDrawSeconds}>
                      {#each [40, 60, 80, 100, 120] as s (s)}
                        <option value={s}>{s}s</option>
                      {/each}
                    </select>
                  </label>
                {/if}
              </div>
            {/if}
          </section>
        {:else if inGame && ui.view}
          <section class="panel leaderboard-panel" aria-label="Leaderboard">
            <div class="panel-head">
              <h2 class="panel-title">
                Leaderboard <span class="count">{memberCount}</span>
              </h2>
              {#if ui.view.scribble && ui.view.scribble.round > 0}
                <span class="tag">
                  R{ui.view.scribble.round}/{ui.view.scribble.maxRounds}
                </span>
              {/if}
            </div>

            {#if scoreboardTeams}
              {@const [mintScore, pinkScore] = scoreboardTeams}
              <div class="lb-teams" aria-label="Team standings">
                <div class="lb-team lb-team--0" class:is-leading={mintScore > pinkScore}>
                  <span class="lb-team-name">
                    <span class="team-dot" aria-hidden="true"></span>
                    Mint
                  </span>
                  <span class="lb-team-score mono">{mintScore}</span>
                </div>
                <div class="lb-team lb-team--1" class:is-leading={pinkScore > mintScore}>
                  <span class="lb-team-name">
                    <span class="team-dot" aria-hidden="true"></span>
                    Pink
                  </span>
                  <span class="lb-team-score mono">{pinkScore}</span>
                </div>
              </div>
            {/if}

            <ul class="lb-list">
              {#each leaderboardMembers as m, i (m.userId)}
                {@const isLeader = m.score > 0 && m.score === leaderboardMembers[0]?.score}
                {@const delta = roundDeltaByUser.get(m.userId) ?? 0}
                <li
                  class="lb-row"
                  class:is-me={m.userId === ui.userId}
                  class:is-drawer={m.isDrawer}
                  class:is-solved={m.solved}
                  class:is-offline={!m.connected}
                >
                  <span class="lb-rank mono" class:is-leader={isLeader}>{i + 1}</span>
                  <span class="avatar-wrap lb-avatar" class:is-drawer={m.isDrawer}>
                    <Avatar index={m.avatar} size={26} />
                  </span>
                  <div class="lb-info grow">
                    <div class="lb-name-row">
                      <span class="lb-name truncate">{m.nickname}</span>
                      {#if m.userId === ui.userId}
                        <span class="tag tag--accent">you</span>
                      {/if}
                    </div>
                    <div class="lb-badges">
                      {#if usesTeams}
                        <span class="tag tag--team{m.team}">{TEAM_LABELS[m.team]}</span>
                      {/if}
                      {#if m.isDrawer}
                        <span class="tag tag--accent">drawing</span>
                      {:else if m.solved}
                        <span class="tag tag--ok">guessed</span>
                      {/if}
                      {#if !m.connected}
                        <span class="tag">offline</span>
                      {/if}
                    </div>
                  </div>
                  <div class="lb-points">
                    <span class="lb-score mono">{m.score}</span>
                    {#if ui.view.mode === "SCRIBBLE_ROUND_END" && delta > 0}
                      <span class="lb-delta mono">+{delta}</span>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      </aside>
    {/if}

    <section class="stage-col">
      {#if ui.view?.scribble && !inLobby}
        <div class="game-strip">
          <span class="game-meta">
            {ui.view.scribble.round > 0
              ? `Round ${ui.view.scribble.round} of ${ui.view.scribble.maxRounds} · ${modeInfo.name}`
              : modeInfo.name}
            {#if gameMode === "steal" && ui.view.mode === "SCRIBBLE_DRAWING"}
              <span class="stage-pill" class:is-steal={ui.view.scribble.stage === "steal"}>
                {ui.view.scribble.stage === "steal" ? "Steal!" : "Guessing"}
              </span>
            {/if}
          </span>
          {#if ui.view.scribble.secretWord}
            <span class="game-word" aria-label="Your word">{ui.view.scribble.secretWord}</span>
          {:else if ui.view.scribble.maskedWord}
            <span class="game-word game-word--masked">{ui.view.scribble.maskedWord}</span>
          {:else}
            <span class="game-word"></span>
          {/if}
          {#if ui.view.scribble.endsAtServerMs > 0}
            <span
              class="game-timer"
              class:is-low={scribbleTimeLeftSec > 0 && scribbleTimeLeftSec <= 10}
              >{fmtTime(scribbleTimeLeftSec)}</span
            >
          {/if}
        </div>
        {#if gameMode === "race" && ui.view.mode === "SCRIBBLE_DRAWING"}
          <p class="race-note">Your team has a private board. First correct guess wins the turn.</p>
        {/if}
      {/if}

      {#if inHangout}
        <section class="yt-section yt-stage" class:is-expanded={queueMinimized}>
          <div class="yt-frame-box">
            <!-- inert: nobody can click, focus or key into the YouTube iframe; only the controller below drives it. -->
            <div class="yt-host-wrap" inert>
              <div class="yt-host" bind:this={ytHostEl}></div>
            </div>
            {#if !ui.view?.youtube.videoId}
              <div class="yt-empty">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="3" y="5" width="18" height="14" rx="3" />
                  <path d="M10 9.5l5 2.5-5 2.5z" />
                </svg>
                <strong>Nothing playing yet</strong>
                <span>Paste a YouTube link in Up next to watch together.</span>
                {#if queueMinimized}
                  <button
                    type="button"
                    class="btn btn-yellow btn-sm yt-empty-btn"
                    onclick={() => (queueMinimized = false)}
                  >
                    Open Up next
                  </button>
                {/if}
              </div>
            {/if}
            {@render stickerLayer()}
          </div>

          <div class="yt-meta">
            <span
              class="yt-status"
              class:is-playing={Boolean(ui.view?.youtube.videoId && ui.view?.youtube.isPlaying)}
              aria-hidden="true"
            ></span>
            <div class="yt-title truncate">
              {ui.view?.youtube.title ?? "Nothing playing yet"}
            </div>
            {#if ui.mutedFallback}
              <button class="btn btn-yellow btn-sm" onclick={() => ytController?.unlockAudio()}>
                Turn on sound
              </button>
            {/if}
            {#if queueMinimized}
              <button
                type="button"
                class="btn btn-sm queue-restore-btn"
                aria-expanded="false"
                onclick={() => (queueMinimized = false)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h10M4 12h10M4 17h7M17 14v6M14 17h6" />
                </svg>
                Up next
                <span class="queue-restore-count">{ui.view?.youtube.queue.length ?? 0}</span>
              </button>
            {/if}
          </div>

          <div class="yt-bar">
            <button
              class="tool"
              title={ytPlaying ? "Pause" : "Play"}
              aria-label={ytPlaying ? "Pause" : "Play"}
              disabled={!ytHasWork}
              onclick={() =>
                client.sendControl({ t: "yt_control", action: ytPlaying ? "pause" : "play" })}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {#if ytPlaying}
                  <path d="M8 5v14M16 5v14" />
                {:else}
                  <path d="M7 5l12 7-12 7z" />
                {/if}
              </svg>
            </button>
            <button
              class="tool"
              title="Next video"
              aria-label="Next video"
              disabled={!ytHasWork}
              onclick={() => client.sendControl({ t: "yt_control", action: "next" })}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"
                ><path d="M6 5l9 7-9 7z" /><path d="M18 5v14" /></svg
              >
            </button>
            <span class="yt-time">{fmtTime(ytShown)}</span>
            <input
              class="yt-seek"
              type="range"
              min="0"
              max={ytDur > 0 ? ytDur : 1}
              step="any"
              value={ytDur > 0 ? Math.min(ytShown, ytDur) : 0}
              style="--p: {ytDur > 0 ? Math.min(100, (ytShown / ytDur) * 100) : 0}%"
              aria-label="Seek"
              aria-valuetext={`${fmtTime(ytShown)} of ${fmtTime(ytDur)}`}
              disabled={!canSeek}
              oninput={onSeekInput}
              onchange={onSeekCommit}
            />
            <span class="yt-time">{fmtTime(ytDur)}</span>
          </div>
        </section>
      {/if}

      {#if inLobby && ui.view}
        <section class="game-setup" aria-label="Game setup">
          {@render stickerLayer()}

          {#if ui.view.scribble?.result && !resultDismissed}
            <section class="podium-card" aria-label="Game results">
              <div class="podium-head">
                <span class="podium-badge">Game over</span>
                <button
                  type="button"
                  class="icon-btn podium-close"
                  title="Dismiss"
                  aria-label="Dismiss results"
                  onclick={() => (resultDismissed = true)}
                >
                  ×
                </button>
              </div>

              <p class="podium-headline">{ui.view.scribble.result}</p>

              {#if usesTeams && ui.view.scribble}
                {@const [mintScore, pinkScore] = ui.view.scribble.teamScores}
                {#if mintScore > 0 || pinkScore > 0}
                  <div class="podium-stage podium-stage--teams">
                    {#each [0, 1] as t (t)}
                      {@const teamScore = t === 0 ? mintScore : pinkScore}
                      {@const otherScore = t === 0 ? pinkScore : mintScore}
                      {@const isWin = teamScore > otherScore}
                      {@const isTie = teamScore === otherScore}
                      {@const rank = isWin || isTie ? 1 : 2}
                      {@const roster = t === 0 ? mintMembers : pinkMembers}
                      <div class="podium-col" class:is-winner={isWin || isTie}>
                        {#if isWin || isTie}
                          <svg class="podium-crown" viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M3 18h18l-1.5-10-4.5 4-3-6-3 6-4.5-4z" />
                          </svg>
                        {/if}
                        <div class="podium-team-avatars">
                          {#each roster.slice(0, 4) as m (m.userId)}
                            <span class="podium-mini-avatar">
                              <Avatar index={m.avatar} size={32} />
                            </span>
                          {/each}
                        </div>
                        <span class="podium-name">Team {TEAM_LABELS[t]}</span>
                        <span class="podium-pts mono">{teamScore} pts</span>
                        <div class="podium-step podium-step--team{t} podium-step--r{rank}">
                          <span class="podium-rank">{isTie ? "=" : rank}</span>
                        </div>
                      </div>
                    {/each}
                  </div>
                {/if}
              {:else if podiumEntries.length > 0}
                <div class="podium-stage">
                  {#each podiumEntries as entry (entry.member.userId)}
                    <div class="podium-col" class:is-winner={entry.rank === 1}>
                      {#if entry.rank === 1}
                        <svg class="podium-crown" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M3 18h18l-1.5-10-4.5 4-3-6-3 6-4.5-4z" />
                        </svg>
                      {/if}
                      <div class="podium-avatar" class:is-winner={entry.rank === 1}>
                        <Avatar index={entry.member.avatar} size={entry.rank === 1 ? 54 : 42} />
                      </div>
                      <span class="podium-name truncate">{entry.member.nickname}</span>
                      <span class="podium-pts mono">{entry.member.score} pts</span>
                      <div class="podium-step podium-step--r{entry.rank}">
                        <span class="podium-rank">{entry.rank}</span>
                      </div>
                    </div>
                  {/each}
                </div>
              {/if}
            </section>
          {/if}

          <header class="setup-hero">
            <div class="setup-hero-top">
              <div class="setup-hero-title">
                <h2 class="dialog-title">{modeInfo.name}</h2>
                <span class="mode-tag is-hero">{modeInfo.tag}</span>
              </div>
              <span class="chip setup-count">
                {memberCount} {memberCount === 1 ? "player" : "players"}
              </span>
            </div>
            <p class="setup-hero-blurb">{modeInfo.blurb}</p>
          </header>

          <div class="setup-roster">
            {#if usesTeams}
              <div class="setup-section-head">
                <h3 class="setup-section-title">Pick your team</h3>
                <span class="setup-status" class:is-ready={teamsReady}>
                  {teamsReady ? "Teams ready" : "Need at least 2 online players per team"}
                </span>
              </div>
              <div class="teams-grid">
                {#each [0, 1] as t (t)}
                  {@const teamMembers = t === 0 ? mintMembers : pinkMembers}
                  <div class="team-col team-col--{t}">
                    <div class="team-head">
                      <span class="team-title">
                        <span class="team-dot" aria-hidden="true"></span>
                        <b>Team {TEAM_LABELS[t]}</b>
                        <span class="team-count">{teamMembers.length}</span>
                      </span>
                      {#if me?.team === t}
                        <span class="team-you">Your team</span>
                      {:else}
                        <button
                          class="btn btn-sm"
                          onclick={() =>
                            client.sendControl({ t: "set_team", team: t === 0 ? 0 : 1 })}
                        >
                          Join
                        </button>
                      {/if}
                    </div>
                    <ul class="team-members">
                      {#each teamMembers as m (m.userId)}
                        <li class:is-offline={!m.connected}>{@render rosterMember(m)}</li>
                      {:else}
                        <li class="team-empty">No players yet — click Join</li>
                      {/each}
                    </ul>
                  </div>
                {/each}
              </div>
            {:else}
              <div class="setup-section-head">
                <h3 class="setup-section-title">Players</h3>
                <div class="setup-section-badges">
                  <span class="setup-format-note">No teams — everyone plays for their own score</span>
                  <span class="setup-status" class:is-ready={teamsReady}>
                    {teamsReady ? "Ready to start" : "Need at least 2 online players"}
                  </span>
                </div>
              </div>
              <ul class="solo-roster">
                {#each ui.view.members as m (m.userId)}
                  <li class="solo-chip" class:is-offline={!m.connected}>{@render rosterMember(m)}</li>
                {/each}
              </ul>
            {/if}
          </div>

          <footer class="setup-footer">
            {#if isHost}
              <span class="setup-summary">
                {scribbleRounds} {scribbleRounds === 1 ? "round" : "rounds"} · {gameMode === "steal"
                  ? "45s + 15s steal"
                  : `${scribbleDrawSeconds}s per turn`}
              </span>
              <button
                class="btn btn-primary btn-lg setup-start"
                disabled={!teamsReady}
                onclick={() =>
                  client.sendControl({
                    t: "host_scribble_start",
                    rounds: scribbleRounds,
                    drawSeconds: scribbleDrawSeconds,
                  })}
              >
                Start game
              </button>
            {:else}
              <p class="setup-wait">Waiting for the host to start the game…</p>
            {/if}
          </footer>
        </section>
      {/if}

      <div class="canvas-wrap" hidden={inHangout || inLobby}>
        <canvas bind:this={fillCanvasEl} class="canvas-layer"></canvas>
        <canvas bind:this={strokeCanvasEl} class="canvas-layer"></canvas>
        <canvas
          bind:this={liveCanvasEl}
          class="canvas-layer canvas-layer--live"
          data-tool={canDraw ? activeTool : undefined}
        ></canvas>

        {@render stickerLayer()}

        {#if ui.view?.mode === "SCRIBBLE_CHOOSING" && ui.view.scribble?.wordChoices}
          <div class="overlay-banner">
            <div class="dialog">
              <h2 class="dialog-title">Pick a word to draw</h2>
              <p class="muted">{scribbleTimeLeftSec}s left to choose</p>
              <div class="choices">
                {#each ui.view.scribble.wordChoices as word, idx (word)}
                  <button
                    class="btn btn-lg"
                    onclick={() => client.sendControl({ t: "scribble_choose_word", index: idx })}
                  >
                    {word}
                  </button>
                {/each}
              </div>
            </div>
          </div>
        {:else if ui.view?.mode === "SCRIBBLE_ROUND_END" && ui.view.scribble}
          <div class="overlay-banner">
            <div class="dialog">
              <h2 class="dialog-title">Round over</h2>
              <p class="muted">
                The word was <strong class="ink">{ui.view.scribble.secretWord}</strong>
              </p>
              <ul class="results">
                {#each ui.view.scribble.roundResults as res (res.userId)}
                  <li>
                    <span class="grow truncate">{res.nickname}</span>
                    <span class="delta">+{res.delta}</span>
                    <span class="total">{res.total}</span>
                  </li>
                {/each}
              </ul>
            </div>
          </div>
        {/if}
      </div>

      {#if inGame && isArtist}
        <div class="toolbar" class:is-disabled={!canDraw} role="toolbar" aria-label="Drawing tools">
          <div class="tool-group">
            <button
              class="tool"
              class:is-active={activeTool === "pen"}
              aria-pressed={activeTool === "pen"}
              title="Pen"
              aria-label="Pen"
              disabled={!canDraw}
              onclick={() => selectTool("pen")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"
                ><path d="M4 20l4-1L19.5 7.5a2.1 2.1 0 0 0-3-3L5 16l-1 4z" /><path d="M14.5 6.5l3 3" /></svg
              >
            </button>
            <button
              class="tool"
              class:is-active={activeTool === "eraser"}
              aria-pressed={activeTool === "eraser"}
              title="Eraser"
              aria-label="Eraser"
              disabled={!canDraw}
              onclick={() => selectTool("eraser")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"
                ><path d="M3 15L13 5l7 7-8 8H8l-5-5z" /><path d="M8 10l7 7M12 20h9" /></svg
              >
            </button>
            <button
              class="tool"
              class:is-active={activeTool === "fill"}
              aria-pressed={activeTool === "fill"}
              title="Fill"
              aria-label="Fill"
              disabled={!canDraw}
              onclick={() => selectTool("fill")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"
                ><path d="M5 11l6-6 8 8-6 6a2 2 0 0 1-2.8 0L5 13.8A2 2 0 0 1 5 11z" /><path
                  d="M20 18.5c0 1-.8 1.8-1.5 1.8s-1.5-.8-1.5-1.8 1.5-3 1.5-3 1.5 2 1.5 3z"
                /></svg
              >
            </button>
          </div>

          <div class="tool-group swatches" role="group" aria-label="Colors">
            {#each PALETTE as swatch (swatch.hex)}
              <button
                class="swatch"
                class:is-active={activeColorHex === swatch.hex}
                class:swatch--light={swatch.hex === "#ffffff"}
                style="--c: {swatch.hex};"
                aria-label={swatch.name}
                title={swatch.name}
                disabled={!canDraw}
                onclick={() => selectColor(swatch.rgb, swatch.hex)}
              ></button>
            {/each}
            <label class="swatch swatch--custom" title="Custom color">
              <input
                type="color"
                value={activeColorHex}
                disabled={!canDraw}
                oninput={onColorInputChange}
                aria-label="Custom color"
              />
            </label>
          </div>

          <label class="size">
            <span class="size-dot" style="--s: {Math.max(4, Math.min(18, strokeWidth / 2.5))}px"
            ></span>
            <input
              type="range"
              min="1"
              max="64"
              value={strokeWidth}
              disabled={!canDraw}
              aria-label="Brush size"
              oninput={onWidthInput}
            />
            <span class="size-num mono">{strokeWidth}</span>
          </label>

          <div class="tool-group">
            <button
              class="tool"
              title="Undo"
              aria-label="Undo"
              disabled={!canDraw}
              onclick={() => canvasEngine?.undoLatest()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"
                ><path d="M9 14L4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></svg
              >
            </button>
            {#if canDraw}
              <button
                class="tool tool--text"
                title="Clear the canvas"
                onclick={(e) => confirmTap(e, "clear", () => canvasEngine?.clearCanvas())}
              >
                {armed === "clear" ? "Clear all?" : "Clear"}
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </section>

    <aside class="sidebar sidebar--right">
      <section class="panel chat-box chat-thread">
        <header class="chat-head" class:is-open={chatPanelOpen}>
          <button
            type="button"
            class="chat-head-main"
            aria-expanded={chatPanelOpen}
            aria-label={chatPanelOpen ? "Back to messages" : "Show people and join requests"}
            onclick={() => {
              if (chatPanelOpen) {
                chatPanelOpen = false;
              } else {
                chatInfoTab = "people";
                chatPanelOpen = true;
              }
            }}
          >
            <span class="chat-group-avatar" aria-hidden="true">
              {#if chatPanelOpen}
                <svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6" /></svg>
              {:else}
                <svg viewBox="0 0 24 24">
                  <circle cx="9" cy="8" r="3.2" /><path d="M3 19c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" />
                  <circle cx="17" cy="9" r="2.4" /><path d="M16.5 13.8c2.6 0 4.5 1.7 4.5 4.2" />
                </svg>
              {/if}
            </span>
            <div class="chat-head-text">
              <div class="chat-title-row">
                <span class="chat-title truncate">{isScribble ? "Guesses & chat" : "Room chat"}</span>
                {#if isHost && pendingCount > 0 && chatPanelOpen}
                  <span class="chat-ping" aria-label="{pendingCount} pending requests">
                    <span class="chat-ping-dot" aria-hidden="true"></span>
                    {pendingCount}
                  </span>
                {/if}
              </div>
              <div class="chat-sub truncate">
                {chatPanelOpen ? "Back to messages" : chatSubtitle}
              </div>
            </div>
            <span class="chat-head-caret" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                {#if chatPanelOpen}
                  <path d="M18 6L6 18M6 6l12 12" />
                {:else}
                  <path d="M9 6l6 6-6 6" />
                {/if}
              </svg>
            </span>
          </button>

          {#if isHost && pendingCount > 0 && !chatPanelOpen}
            <button
              type="button"
              class="chat-ping-btn"
              title="{pendingCount} join {pendingCount === 1 ? 'request' : 'requests'}"
              aria-label="{pendingCount} pending join {pendingCount === 1 ? 'request' : 'requests'}"
              onclick={() => {
                chatInfoTab = "requests";
                chatPanelOpen = true;
              }}
            >
              <span class="chat-ping-dot" aria-hidden="true"></span>
              <span>{pendingCount}</span>
            </button>
          {/if}
        </header>

        {#if chatPanelOpen}
          <div class="chat-drawer">
            {#if isHost}
              <div class="drawer-switch" role="tablist" aria-label="Room participants">
                <span
                  class="drawer-switch-thumb"
                  class:is-right={activeChatInfoTab === "requests"}
                  aria-hidden="true"
                ></span>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeChatInfoTab === "people"}
                  class:is-active={activeChatInfoTab === "people"}
                  onclick={() => (chatInfoTab = "people")}
                >
                  People <span class="drawer-count">{memberCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeChatInfoTab === "requests"}
                  class:is-active={activeChatInfoTab === "requests"}
                  onclick={() => (chatInfoTab = "requests")}
                >
                  Requests
                  {#if pendingCount > 0}
                    <span class="drawer-req-badge">
                      <span class="chat-ping-dot" aria-hidden="true"></span>
                      {pendingCount}
                    </span>
                  {:else}
                    <span class="drawer-count">0</span>
                  {/if}
                </button>
              </div>
            {:else}
              <div class="drawer-bar">
                <span>People</span>
                <span class="drawer-count">{memberCount}</span>
              </div>
            {/if}

            <div class="drawer-viewport">
              <div class="drawer-track" class:is-requests={activeChatInfoTab === "requests"}>
                <div class="drawer-pane">
                  <ul class="people">
                    {#each ui.view?.members ?? [] as member (member.userId)}
                      <li class:is-offline={!member.connected} class:is-drawer-row={member.isDrawer}>
                        <span class="avatar-wrap" class:is-drawer={member.isDrawer}>
                          <Avatar index={member.avatar} size={30} />
                        </span>
                        <span class="grow truncate person-name">
                          {member.nickname}
                          {#if member.userId === ui.userId}<span class="tag tag--accent">you</span>{/if}
                          {#if member.userId === ui.view?.hostUserId}<span class="tag">host</span>{/if}
                          {#if usesTeams && ui.view?.mode !== "HANGOUT_FREE"}<span
                              class="tag tag--team{member.team}">{TEAM_LABELS[member.team]}</span
                            >{/if}
                          {#if member.isDrawer}<span class="tag tag--accent">drawing</span>{/if}
                          {#if member.solved}<span class="tag tag--ok">guessed</span>{/if}
                          {#if !member.connected}<span class="tag">offline</span>{/if}
                        </span>
                        {#if isHost && member.userId !== ui.userId}
                          <button
                            class="icon-btn kick"
                            class:is-armed={armed === `kick-${member.userId}`}
                            title="Remove {member.nickname}"
                            aria-label="Remove {member.nickname}"
                            onclick={(e) =>
                              confirmTap(e, `kick-${member.userId}`, () =>
                                client.sendControl({ t: "host_kick", userId: member.userId }),
                              )}
                          >
                            {armed === `kick-${member.userId}` ? "Remove?" : "×"}
                          </button>
                        {/if}
                      </li>
                    {/each}
                  </ul>
                </div>

                {#if isHost}
                  <div class="drawer-pane">
                    {#if pendingCount > 0}
                      <ul class="knocks-list">
                        {#each ui.view?.pendingKnocks ?? [] as knock (knock.userId)}
                          <li class="knock-item">
                            <div class="row">
                              <span class="avatar-wrap"><Avatar index={knock.avatar} size={28} /></span>
                              <span class="grow truncate person-name">{knock.nickname}</span>
                            </div>
                            <div class="knock-actions">
                              <button
                                class="btn btn-primary btn-sm"
                                onclick={() => {
                                  closeDrawerIfDone();
                                  client.sendControl({ t: "host_approve", userId: knock.userId });
                                  }}
                              >
                                Let in
                              </button>
                              <button
                                class="btn btn-sm"
                                onclick={() => {
                                  closeDrawerIfDone();
                                  client.sendControl({
                                    t: "host_reject",
                                    userId: knock.userId,
                                    deny: false,
                                  });
                                  }}
                              >
                                Decline
                              </button>
                              <button
                                class="btn btn-ghost btn-sm text-danger"
                                onclick={() => {
                                  closeDrawerIfDone();
                                  client.sendControl({
                                    t: "host_reject",
                                    userId: knock.userId,
                                    deny: true,
                                  });
                                  }}
                              >
                                Block
                              </button>
                            </div>
                          </li>
                        {/each}
                      </ul>
                    {:else}
                      <div class="drawer-empty">
                        <p>No pending join requests right now.</p>
                        {#if ui.inviteCode}
                          <button class="btn btn-sm" onclick={copyInviteLink}>
                            {copySuccess ? "Link copied" : "Copy invite link"}
                          </button>
                        {/if}
                      </div>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>
          </div>
        {:else}
          {#if canUseGuessedChat}
            <div class="chat-tabs" role="tablist">
              <button
                role="tab"
                aria-selected={activeChatTab === "public"}
                class:is-active={activeChatTab === "public"}
                onclick={() => selectChatTab("public")}
              >
                Everyone
              </button>
              <button
                role="tab"
                aria-selected={activeChatTab === "guessed"}
                class:is-active={activeChatTab === "guessed"}
                onclick={() => selectChatTab("guessed")}
              >
                Solvers
              </button>
            </div>
          {/if}

          <div class="chat-log" bind:this={chatLogEl} onscroll={onChatScroll} aria-live="polite">
            {#each chatRows as row (row.key)}
              {#if row.kind === "day"}
                <div class="chat-day"><span>{row.label}</span></div>
              {:else if row.kind === "note"}
                <div class="chat-note" class:chat-note--whisper={row.entry.channel === "whisper"}>
                  <span>{row.entry.text}</span>
                </div>
              {:else}
                {@const avatar = memberAvatar(row.entry.userId)}
                <div class="chat-msg" class:chat-msg--mine={row.mine} class:chat-msg--first={row.first}>
                  {#if !row.mine}
                    <span class="chat-avatar">
                      {#if row.first && avatar !== null}<Avatar index={avatar} size={28} />{/if}
                    </span>
                  {/if}
                  <div class="chat-bubble">
                    {#if row.first && !row.mine && row.entry.nickname}
                      <span class="chat-sender" style="color: {nameColor(row.entry.userId)}"
                        >{row.entry.nickname}</span
                      >
                    {/if}
                    <span class="chat-text">{row.entry.text}</span>
                    <time class="chat-time" datetime={new Date(row.entry.ts).toISOString()}
                      >{formatClock(row.entry.ts)}</time
                    >
                  </div>
                </div>
              {/if}
            {:else}
              <p class="chat-empty">No messages yet. Say hi.</p>
            {/each}
          </div>

          {#if showStickers}
            <div class="chat-stickers" role="group" aria-label="Send a sticker to the screen">
              {#each STICKERS as st (st.id)}
                <button
                  type="button"
                  class="chat-sticker"
                  aria-label="Send {st.id} sticker"
                  onclick={() => popSticker(st.id)}
                >
                  <img
                    class="chat-sticker-icon"
                    src={st.icon}
                    alt=""
                    aria-hidden="true"
                    draggable="false"
                  />
                </button>
              {/each}
            </div>
          {/if}

          <form class="chat-composer" onsubmit={sendChatSubmit}>
            <div class="chat-field">
              <button
                type="button"
                class="chat-icon"
                aria-label="Stickers"
                title="Stickers pop up on screen"
                aria-pressed={showStickers}
                onclick={() => (showStickers = !showStickers)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" /><path d="M8.5 14.2a4.2 4.2 0 0 0 7 0M9 9.8h.01M15 9.8h.01" />
                </svg>
              </button>
              <input
                class="chat-input"
                maxlength="300"
                autocomplete="off"
                aria-label="Message"
                placeholder={activeChatTab === "guessed"
                  ? "Message other solvers"
                  : isScribble
                    ? gameMode === "race"
                      ? "Guess for your team"
                      : "Type your guess"
                    : "Type a message"}
                bind:value={chatInput}
              />
            </div>
            <button class="chat-send" type="submit" aria-label="Send" disabled={!chatInput.trim()}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 20.5l17-8.5-17-8.5 2.6 7.6L14 12l-7.9 1z" /></svg>
            </button>
          </form>
        {/if}
      </section>
    </aside>
  </main>
</div>
