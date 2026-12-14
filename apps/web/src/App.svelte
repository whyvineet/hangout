<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { CANVAS_HEIGHT, CANVAS_WIDTH } from "@hangout/protocol";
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
  let lobbyTab = $state<"create" | "join">("create");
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

  function initial(name: string): string {
    return (name.trim()[0] ?? "?").toUpperCase();
  }

  function formatTime(sec: number): string {
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  function stickerEmoji(id: string): string {
    return STICKERS.find((s) => s.id === id)?.emoji ?? "✨";
  }

  let isHost = $derived(ui.view?.hostUserId === ui.userId);
  let me = $derived(ui.view?.members.find((m) => m.userId === ui.userId) ?? null);
  let canDraw = $derived(
    ui.view?.mode === "HANGOUT_FREE" ||
      (ui.view?.mode === "SCRIBBLE_DRAWING" && ui.view.scribble?.drawerUserId === ui.userId),
  );
  let isScribble = $derived(ui.view !== null && ui.view.mode !== "HANGOUT_FREE");
  let canUseGuessedChat = $derived(
    ui.view !== null &&
      (ui.view.mode === "SCRIBBLE_DRAWING" || ui.view.mode === "SCRIBBLE_ROUND_END") &&
      (me?.solved === true || ui.view.scribble?.drawerUserId === ui.userId),
  );
  let scribbleTimeLeftSec = $derived(
    ui.view?.scribble && ui.view.scribble.endsAtServerMs > 0
      ? Math.max(0, Math.ceil((ui.view.scribble.endsAtServerMs - nowTickMs) / 1000))
      : 0,
  );
</script>

{#if ui.phase === "IDLE" || ui.phase === "ERROR" || ui.phase === "KICKED"}
  <main class="gate">
    <div class="gate-inner">
      <h1 class="wordmark wordmark--xl">hangout</h1>
      <p class="gate-lede">Watch videos, doodle and play Scribble with friends in a private room.</p>

      {#if ui.statusMessage}
        <div class="notice" role="alert">{ui.statusMessage}</div>
      {/if}

      <div class="segmented" role="tablist" aria-label="Start or join">
        <button
          role="tab"
          aria-selected={lobbyTab === "create"}
          class:is-active={lobbyTab === "create"}
          onclick={() => (lobbyTab = "create")}>Create a room</button
        >
        <button
          role="tab"
          aria-selected={lobbyTab === "join"}
          class:is-active={lobbyTab === "join"}
          onclick={() => (lobbyTab = "join")}>Join a room</button
        >
      </div>

      <div class="field">
        <label for="nick">Your nickname</label>
        <input id="nick" class="input" maxlength="24" bind:value={nicknameInput} />
      </div>

      {#if lobbyTab === "create"}
        <button class="btn btn-primary btn-lg" onclick={() => client.createRoom(nicknameInput)}>
          Create room
        </button>
        <p class="hint">You'll be the host and can approve who joins.</p>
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
          class="btn btn-primary btn-lg"
          disabled={!joinRoomInput.trim() || !joinInviteInput.trim()}
          onclick={() => client.joinRoom(joinRoomInput, joinInviteInput, nicknameInput)}
        >
          Ask to join
        </button>
        <p class="hint">The host will see your request and let you in.</p>
      {/if}
    </div>
  </main>
{:else if ui.phase === "CONNECTING" || ui.phase === "PENDING"}
  <main class="gate">
    <div class="gate-inner gate-inner--center">
      <span class="spinner" aria-hidden="true"></span>
      <h1 class="gate-title">{ui.phase === "PENDING" ? "Waiting for the host" : "Connecting"}</h1>
      <p class="gate-lede">{ui.statusMessage}</p>
      {#if ui.roomId}<p class="hint">Room <span class="mono">{ui.roomId}</span></p>{/if}
      <button class="btn" onclick={() => client.disconnect()}>Cancel</button>
    </div>
  </main>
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
      <span class="wordmark">hangout</span>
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
            >Scribble</button
          >
        </div>
        {#if ui.view?.mode === "SCRIBBLE_LOBBY"}
          <button
            class="btn btn-primary btn-sm"
            onclick={() =>
              client.sendControl({ t: "host_scribble_start", rounds: 3, drawSeconds: 80 })}
          >
            Start game
          </button>
        {:else if ui.view?.mode === "SCRIBBLE_DRAWING" || ui.view?.mode === "SCRIBBLE_CHOOSING"}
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
      <button class="btn btn-ghost btn-sm" onclick={() => client.disconnect()}>Leave</button>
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
            <span class="avatar">{initial(knock.nickname)}</span>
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
              ? `Round ${ui.view.scribble.round} of ${ui.view.scribble.maxRounds}`
              : "Waiting for the host to start"}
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

      <div class="canvas-wrap">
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
              <span class="avatar" class:is-drawer={member.isDrawer}>{initial(member.nickname)}</span>
              <span class="grow truncate person-name">
                {member.nickname}
                {#if member.userId === ui.view?.hostUserId}<span class="tag">host</span>{/if}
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
                ? "Type your guess"
                : "Write a message"}
            bind:value={chatInput}
          />
          <button class="btn btn-primary btn-sm" type="submit">Send</button>
        </form>
      </section>
    </aside>
  </main>
</div>
