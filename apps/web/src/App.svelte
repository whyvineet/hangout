<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    AVATAR_COUNT,
    CANVAS_HEIGHT,
    CANVAS_WIDTH,
    WORD_LEVELS,
    type WordLevel,
  } from "@hangout/protocol";
  import Avatar from "./Avatar.svelte";
  import { MODES, TEAM_LABELS } from "./modes.js";
  import { playSfx } from "./sfx.js";
  import { HangoutClient, type SlowUiState } from "./client/HangoutClient.js";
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

  const STICKERS = [
    { id: "wave", emoji: "👋" },
    { id: "fire", emoji: "🔥" },
    { id: "laugh", emoji: "😂" },
    { id: "clap", emoji: "👏" },
    { id: "heart", emoji: "❤️" },
    { id: "star", emoji: "⭐" },
    { id: "mindblown", emoji: "🤯" },
    { id: "music", emoji: "🎵" },
  ] as const;

  let nicknameInput = $state("Player");
  let joinRoomInput = $state("");
  let joinInviteInput = $state("");
  let chatInput = $state("");
  let ytInput = $state("");
  let chatTab = $state<"public" | "guessed">("public");
  let showKnockDrawer = $state(false);
  let activeTool = $state<DrawingTool>("pen");
  let activeColorHex = $state("#18181b");
  let strokeWidth = $state(6);
  let copySuccess = $state(false);
  let lobbyTab = $state<"home" | "join">("home");
  let avatarIndex = $state(0);
  let level = $state<WordLevel>("easy");
  let soundOn = $state(true);
  let showHelp = $state(false);
  let nowTickMs = $state(Date.now());

  let ui = $state<SlowUiState>({
    phase: "IDLE",
    roomId: "",
    inviteCode: "",
    userId: "",
    statusMessage: "",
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
  let ytHostEl!: HTMLDivElement;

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

    ytController = new YouTubeController(ytHostEl, {
      sendPing: (clientTimeMs) => client.sendControl({ t: "ping", clientTimeMs }),
      reportEvent: (event, videoId, errorCode) =>
        client.sendControl({
          t: "yt_report",
          event,
          videoId,
          ...(errorCode !== undefined ? { errorCode } : {}),
        }),
      onMutedFallbackChanged: (muted) => client.setMutedFallback(muted),
    });

    client.attachEngines(canvasEngine, ytController);

    countdownTimer = setInterval(() => {
      nowTickMs = Date.now();
    }, 500);
  });

  onDestroy(() => {
    if (countdownTimer) clearInterval(countdownTimer);
    client?.disconnect();
    canvasEngine?.destroy();
    ytController?.destroy();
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

  function selectTool(tool: DrawingTool): void {
    activeTool = tool;
    canvasEngine?.setTool(tool);
  }

  function selectColor(rgb: RgbColor, hex: string): void {
    activeColorHex = hex;
    canvasEngine?.setColor(rgb);
  }

  function onColorInputChange(ev: Event): void {
    const hex = (ev.target as HTMLInputElement).value;
    activeColorHex = hex;
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    canvasEngine?.setColor({ r, g, b });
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
    if (chatTab === "guessed") {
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

  function popSticker(stickerId: string): void {
    const x = Math.round(120 + Math.random() * (CANVAS_WIDTH - 240));
    const y = Math.round(120 + Math.random() * (CANVAS_HEIGHT - 240));
    client.sendControl({ t: "sticker", stickerId, x, y });
  }

  function formatTime(sec: number): string {
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  function stickerEmoji(id: string): string {
    return STICKERS.find((s) => s.id === id)?.emoji ?? "✨";
  }

  let isHost = $derived(ui.view?.hostUserId === ui.userId);
  let me = $derived(ui.view?.members.find((m) => m.userId === ui.userId) ?? null);
  let isArtist = $derived(ui.view?.scribble?.artistUserIds.includes(ui.userId) ?? false);
  let canDraw = $derived(
    ui.view?.mode === "HANGOUT_FREE" || (ui.view?.mode === "SCRIBBLE_DRAWING" && isArtist),
  );
  let gameMode = $derived(ui.view?.gameMode ?? "individual");
  let modeInfo = $derived(MODES.find((m) => m.id === gameMode) ?? MODES[0]!);
  let usesTeams = $derived(modeInfo.teams);
  let inLobby = $derived(ui.view?.mode === "SCRIBBLE_LOBBY");
  let scoreboardTeams = $derived(
    usesTeams && ui.view?.scribble ? ui.view.scribble.teamScores : null,
  );
  let isScribble = $derived(ui.view !== null && ui.view.mode !== "HANGOUT_FREE");
  let canUseGuessedChat = $derived(
    ui.view !== null &&
      (ui.view.mode === "SCRIBBLE_DRAWING" || ui.view.mode === "SCRIBBLE_ROUND_END") &&
      (me?.solved === true || isArtist),
  );
  let scribbleTimeLeftSec = $derived(
    ui.view?.scribble && ui.view.scribble.endsAtServerMs > 0
      ? Math.max(0, Math.ceil((ui.view.scribble.endsAtServerMs - nowTickMs) / 1000))
      : 0,
  );

  function membersOnTeam(team: number) {
    return (ui.view?.members ?? []).filter((m) => m.team === team);
  }

  // Sound cues, driven by what changed in the room rather than by individual messages.
  let prevSolved = false;
  let prevMode = "";
  let prevLeft = 0;
  $effect(() => {
    const solved = me?.solved ?? false;
    if (solved && !prevSolved) sfx("correct");
    prevSolved = solved;
  });
  $effect(() => {
    const mode = ui.view?.mode ?? "";
    if (mode !== prevMode) {
      if (mode === "SCRIBBLE_CHOOSING" && ui.view?.scribble?.drawerUserId === ui.userId) sfx("turn");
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

{#snippet levelPicker(
  labelId: string,
  current: WordLevel,
  disabled: boolean,
  onSelect: (lv: WordLevel) => void,
)}
  <span class="field-label" id={labelId}>Level</span>
  <div class="level-row" role="radiogroup" aria-labelledby={labelId}>
    {#each WORD_LEVELS as lv (lv)}
      <button
        class="level-btn level-btn--{lv}"
        class:is-active={current === lv}
        role="radio"
        aria-checked={current === lv}
        {disabled}
        onclick={() => onSelect(lv)}
      >
        {lv[0]!.toUpperCase() + lv.slice(1)}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet helpButtons()}
  <div class="corner-actions">
    <button
      class="round-btn"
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

        <div class="lobby-form">
          <div class="field">
            <label for="nick">Your nickname</label>
            <input id="nick" class="input" maxlength="24" bind:value={nicknameInput} />
          </div>

          {#if lobbyTab === "home"}
            <div class="field">
              {@render levelPicker("level-label", level, false, (lv) => (level = lv))}
            </div>
            <button
              class="btn btn-primary btn-lg"
              onclick={() => {
                rememberProfile();
                client.createRoom(nicknameInput, avatarIndex, level);
              }}
            >
              Create room
            </button>
            <button class="btn btn-mint btn-lg" onclick={() => (lobbyTab = "join")}>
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
              class="btn btn-mint btn-lg"
              disabled={!joinRoomInput.trim() || !joinInviteInput.trim()}
              onclick={() => {
                rememberProfile();
                client.joinRoom(joinRoomInput, joinInviteInput, nicknameInput, avatarIndex);
              }}
            >
              Ask to join
            </button>
            <button class="btn btn-ghost" onclick={() => (lobbyTab = "home")}>Back</button>
          {/if}
        </div>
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
        Hangout is a private room. Watch videos together and doodle on a shared canvas, or switch to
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

<!-- Workspace stays mounted so the 3 canvases and single root YouTube IFrame never reparent -->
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
            onclick={() => client.sendControl({ t: "host_mode", mode: "HANGOUT_FREE" })}
            >Hangout</button
          >
          <button
            class:is-active={isScribble}
            aria-pressed={isScribble}
            onclick={() => client.sendControl({ t: "host_mode", mode: "SCRIBBLE" })}
            >Game</button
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
        <button
          class="btn btn-sm"
          class:has-badge={(ui.view?.pendingKnocks.length ?? 0) > 0}
          onclick={() => (showKnockDrawer = !showKnockDrawer)}
        >
          Requests
          {#if (ui.view?.pendingKnocks.length ?? 0) > 0}
            <span class="badge">{ui.view?.pendingKnocks.length}</span>
          {/if}
        </button>
      {/if}
      <button
        class="round-btn round-btn--sm"
        aria-label={soundOn ? "Turn sound off" : "Turn sound on"}
        aria-pressed={soundOn}
        onclick={toggleSound}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 9v6h4l5 4V5L8 9z" />
          {#if soundOn}<path d="M16 9a4 4 0 0 1 0 6" />{:else}<path d="M16 9l5 6M21 9l-5 6" />{/if}
        </svg>
      </button>
      <button class="round-btn round-btn--sm" aria-label="How to play" onclick={() => (showHelp = true)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01" /></svg
        >
      </button>
      <button class="btn btn-sm" onclick={() => client.disconnect()}>Leave</button>
    </div>
  </header>

  {#if ui.statusMessage || ui.mutedFallback}
    <div class="strip">
      {#if ui.statusMessage}
        <div class="notice grow">{ui.statusMessage}</div>
      {/if}
      {#if ui.mutedFallback}
        <button class="btn btn-primary btn-sm" onclick={() => ytController?.unlockAudio()}>
          Turn on sound
        </button>
      {/if}
    </div>
  {/if}

  {#if isHost && showKnockDrawer && (ui.view?.pendingKnocks.length ?? 0) > 0}
    <div class="strip">
      <div class="panel knocks">
        <h2 class="panel-title">Join requests</h2>
        {#each ui.view?.pendingKnocks ?? [] as knock (knock.userId)}
          <div class="row">
            <span class="avatar-wrap"><Avatar index={knock.avatar} size={30} /></span>
            <span class="grow truncate">{knock.nickname}</span>
            <button
              class="btn btn-primary btn-sm"
              onclick={() => client.sendControl({ t: "host_approve", userId: knock.userId })}
            >
              Let in
            </button>
            <button
              class="btn btn-sm"
              onclick={() =>
                client.sendControl({ t: "host_reject", userId: knock.userId, deny: false })}
            >
              Decline
            </button>
            <button
              class="btn btn-ghost btn-sm text-danger"
              onclick={() =>
                client.sendControl({ t: "host_reject", userId: knock.userId, deny: true })}
            >
              Block
            </button>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  <main class="workspace-grid">
    <section class="stage-col">
      {#if ui.view?.scribble}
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
              >{formatTime(scribbleTimeLeftSec)}</span
            >
          {/if}
        </div>
      {/if}

      {#if ui.view?.scribble && ui.view.mode !== "SCRIBBLE_LOBBY"}
        {#if scoreboardTeams}
          <div class="scoreboard" aria-label="Team scores">
            <span class="team-score team-score--0">
              <b>Mint</b>
              {scoreboardTeams[0]}
            </span>
            <span class="team-score team-score--1">
              {scoreboardTeams[1]}
              <b>Pink</b>
            </span>
          </div>
        {:else if gameMode === "coop"}
          <div class="coop" aria-label="Shared goal">
            <div
              class="coop-bar"
              role="progressbar"
              aria-valuemin="0"
              aria-valuemax={ui.view.scribble.coopGoal}
              aria-valuenow={Math.min(ui.view.scribble.coopScore, ui.view.scribble.coopGoal)}
            >
              <div
                class="coop-fill"
                style="width: {Math.min(
                  100,
                  (ui.view.scribble.coopScore / Math.max(1, ui.view.scribble.coopGoal)) * 100,
                )}%"
              ></div>
            </div>
            <span class="coop-num">{ui.view.scribble.coopScore} / {ui.view.scribble.coopGoal}</span>
          </div>
        {/if}
        {#if gameMode === "race" && ui.view.mode === "SCRIBBLE_DRAWING"}
          <p class="race-note">Your team has a private board. First correct guess wins the turn.</p>
        {/if}
      {/if}

      <div class="canvas-wrap" class:canvas-wrap--setup={inLobby}>
        <canvas bind:this={fillCanvasEl} class="canvas-layer"></canvas>
        <canvas bind:this={strokeCanvasEl} class="canvas-layer"></canvas>
        <canvas bind:this={liveCanvasEl} class="canvas-layer canvas-layer--live"></canvas>

        <div class="sticker-layer">
          {#each ui.stickers as sticker (sticker.id)}
            <div
              class="sticker-item"
              style="left: {(sticker.x / CANVAS_WIDTH) * 100}%; top: {(sticker.y / CANVAS_HEIGHT) *
                100}%;"
            >
              <span class="sticker-emoji">{stickerEmoji(sticker.stickerId)}</span>
              <span class="sticker-author">{sticker.nickname}</span>
            </div>
          {/each}
        </div>

        {#if inLobby && ui.view}
          <div class="overlay-banner overlay-banner--setup">
            <div class="setup">
              {#if ui.view.scribble?.result}
                <div class="result-banner">
                  <strong>Game over</strong>
                  <span>{ui.view.scribble.result}</span>
                </div>
              {/if}
              <h2 class="dialog-title">{isHost ? "Pick a game mode" : "Game mode"}</h2>
              <div class="mode-grid" role="radiogroup" aria-label="Game mode">
                {#each MODES as m (m.id)}
                  <button
                    class="mode-card"
                    class:is-active={gameMode === m.id}
                    role="radio"
                    aria-checked={gameMode === m.id}
                    disabled={!isHost}
                    onclick={() => client.sendControl({ t: "host_game_settings", gameMode: m.id })}
                  >
                    <span class="mode-name">{m.name}</span>
                    <span class="mode-blurb">{m.blurb}</span>
                  </button>
                {/each}
              </div>

              <div class="setup-row">
                {@render levelPicker("room-level-label", ui.view.level, !isHost, (lv) =>
                  client.sendControl({ t: "host_game_settings", level: lv }),
                )}
              </div>

              {#if usesTeams}
                <div class="teams">
                  {#each [0, 1] as t (t)}
                    <div class="team-col team-col--{t}">
                      <div class="team-head">
                        <b>Team {TEAM_LABELS[t]}</b>
                        {#if me?.team !== t}
                          <button
                            class="btn btn-sm"
                            onclick={() =>
                              client.sendControl({ t: "set_team", team: t === 0 ? 0 : 1 })}
                          >
                            Join
                          </button>
                        {/if}
                      </div>
                      <ul>
                        {#each membersOnTeam(t) as m (m.userId)}
                          <li><Avatar index={m.avatar} size={22} /> {m.nickname}</li>
                        {:else}
                          <li class="empty">Nobody yet</li>
                        {/each}
                      </ul>
                    </div>
                  {/each}
                </div>
              {/if}

              {#if isHost}
                <button
                  class="btn btn-primary btn-lg"
                  onclick={() =>
                    client.sendControl({ t: "host_scribble_start", rounds: 3, drawSeconds: 80 })}
                >
                  Start game
                </button>
              {:else}
                <p class="muted">Waiting for the host to start.</p>
              {/if}
            </div>
          </div>
        {:else if ui.view?.mode === "SCRIBBLE_CHOOSING" && ui.view.scribble?.wordChoices}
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
          {#if isHost || (ui.view?.mode === "SCRIBBLE_DRAWING" && canDraw)}
            <button
              class="tool tool--text"
              title="Clear the canvas"
              onclick={() => canvasEngine?.clearCanvas()}
            >
              Clear
            </button>
          {/if}
        </div>
      </div>
    </section>

    <aside class="sidebar">
      <!-- Single root-mounted YouTube player; docked solely via CSS classes -->
      <section class="yt-section" class:yt-section--mini={isScribble}>
        <div class="yt-frame-box">
          <div bind:this={ytHostEl}></div>
        </div>

        <div class="yt-meta">
          <div class="yt-title truncate">
            {ui.view?.youtube.title ?? "Nothing playing yet"}
          </div>
          {#if isHost}
            <div class="yt-controls">
              <button
                class="tool"
                title="Play"
                aria-label="Play"
                onclick={() => client.sendControl({ t: "yt_control", action: "play" })}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5l12 7-12 7z" /></svg>
              </button>
              <button
                class="tool"
                title="Pause"
                aria-label="Pause"
                onclick={() => client.sendControl({ t: "yt_control", action: "pause" })}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"
                  ><path d="M8 5v14M16 5v14" /></svg
                >
              </button>
              <button
                class="tool"
                title="Next video"
                aria-label="Next video"
                onclick={() => client.sendControl({ t: "yt_control", action: "next" })}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"
                  ><path d="M6 5l9 7-9 7z" /><path d="M18 5v14" /></svg
                >
              </button>
            </div>
          {/if}
        </div>

        <form class="row" onsubmit={sendYtAdd}>
          <input
            class="input grow"
            placeholder="Add a YouTube link"
            aria-label="YouTube link or ID"
            bind:value={ytInput}
          />
          <button class="btn btn-sm" type="submit">Add</button>
        </form>

        {#if (ui.view?.youtube.queue.length ?? 0) > 0}
          <ul class="queue-list">
            {#each ui.view?.youtube.queue ?? [] as item (item.id)}
              <li class="queue-item">
                <span class="grow truncate">{item.title}</span>
                <span class="queue-by truncate">{item.addedByNickname}</span>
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
        {/if}
      </section>

      <section class="panel">
        <h2 class="panel-title">
          People <span class="count">{ui.view?.members.length ?? 0}</span>
        </h2>
        <ul class="people">
          {#each ui.view?.members ?? [] as member (member.userId)}
            <li class:is-offline={!member.connected}>
              <span class="avatar-wrap" class:is-drawer={member.isDrawer}>
                <Avatar index={member.avatar} size={30} />
              </span>
              <span class="grow truncate person-name">
                {member.nickname}
                {#if member.userId === ui.view?.hostUserId}<span class="tag">host</span>{/if}
                {#if usesTeams && ui.view?.mode !== "HANGOUT_FREE"}<span
                    class="tag tag--team{member.team}">{TEAM_LABELS[member.team]}</span
                  >{/if}
                {#if member.isDrawer}<span class="tag tag--accent">drawing</span>{/if}
                {#if member.solved}<span class="tag tag--ok">guessed</span>{/if}
                {#if !member.connected}<span class="tag">offline</span>{/if}
              </span>
              {#if isScribble}<span class="score mono">{member.score}</span>{/if}
              {#if isHost && member.userId !== ui.userId}
                <button
                  class="icon-btn kick"
                  title="Remove {member.nickname}"
                  aria-label="Remove {member.nickname}"
                  onclick={() =>
                    client.sendControl({ t: "host_kick", userId: member.userId, ban: false })}
                >
                  ×
                </button>
              {/if}
            </li>
          {/each}
        </ul>
      </section>

      <section class="panel chat-box">
        <div class="chat-tabs" role="tablist">
          <button
            role="tab"
            aria-selected={chatTab === "public"}
            class:is-active={chatTab === "public"}
            onclick={() => (chatTab = "public")}
          >
            {isScribble ? "Guesses & chat" : "Chat"}
          </button>
          {#if canUseGuessedChat}
            <button
              role="tab"
              aria-selected={chatTab === "guessed"}
              class:is-active={chatTab === "guessed"}
              onclick={() => (chatTab = "guessed")}
            >
              Solvers
            </button>
          {/if}
        </div>

        <div class="chat-log" aria-live="polite">
          {#each chatTab === "guessed" ? ui.guessedChat : ui.publicChat as entry (entry.id)}
            <div
              class="chat-line"
              class:chat-line--system={entry.channel === "system"}
              class:chat-line--whisper={entry.channel === "whisper"}
              class:chat-line--guessed={entry.channel === "guessed"}
            >
              {#if entry.nickname}<strong>{entry.nickname}</strong>{/if}
              {entry.text}
            </div>
          {:else}
            <p class="empty">No messages yet. Say hi.</p>
          {/each}
        </div>

        <div class="stickers" role="group" aria-label="Send a sticker">
          {#each STICKERS as st (st.id)}
            <button class="sticker-btn" aria-label="Send {st.id} sticker" onclick={() => popSticker(st.id)}
              >{st.emoji}</button
            >
          {/each}
        </div>

        <form class="row" onsubmit={sendChatSubmit}>
          <input
            class="input grow"
            maxlength="300"
            aria-label="Message"
            placeholder={chatTab === "guessed"
              ? "Message other solvers"
              : isScribble
                ? gameMode === "race"
                  ? "Guess for your team"
                  : "Type your guess"
                : "Write a message"}
            bind:value={chatInput}
          />
          <button class="btn btn-primary btn-sm" type="submit">Send</button>
        </form>
      </section>
    </aside>
  </main>
</div>
