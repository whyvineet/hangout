<script lang="ts">
  interface Props {
    index: number;
    size?: number;
  }
  let { index, size = 32 }: Props = $props();

  const LOOKS = [
    { body: "#ffd93d", top: "leaf" },
    { body: "#ff8fb8", top: "cat" },
    { body: "#62e8c0", top: "antenna" },
    { body: "#6cc7ff", top: "bunny" },
    { body: "#ff9f43", top: "horns" },
    { body: "#a98bff", top: "sprout" },
    { body: "#ff7a7a", top: "crown" },
    { body: "#b8e655", top: "bear" },
  ] as const;

  let look = $derived(LOOKS[((index % LOOKS.length) + LOOKS.length) % LOOKS.length]!);
</script>

<svg
  class="avatar-svg"
  viewBox="0 0 100 100"
  width={size}
  height={size}
  role="img"
  aria-label="Mascot {index + 1}"
>
  <g stroke="#1f1740" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round">
    {#if look.top === "leaf"}
      <path d="M50 26 C40 10 30 12 28 14 C30 26 38 30 50 26Z" fill="#4ade80" />
      <path d="M50 26 C60 8 72 10 74 12 C72 26 62 30 50 26Z" fill="#22c55e" />
    {:else if look.top === "cat"}
      <path d="M24 40 L26 14 L46 28Z" fill={look.body} />
      <path d="M76 40 L74 14 L54 28Z" fill={look.body} />
    {:else if look.top === "antenna"}
      <path d="M50 26 L50 10" fill="none" />
      <circle cx="50" cy="8" r="5" fill="#ff6fa5" />
    {:else if look.top === "bunny"}
      <ellipse cx="36" cy="14" rx="7" ry="16" fill={look.body} />
      <ellipse cx="64" cy="14" rx="7" ry="16" fill={look.body} />
    {:else if look.top === "horns"}
      <path d="M28 34 L22 12 L42 26Z" fill="#fff3c4" />
      <path d="M72 34 L78 12 L58 26Z" fill="#fff3c4" />
    {:else if look.top === "sprout"}
      <path d="M50 26 L50 14" fill="none" />
      <path d="M50 14 l3 -9 l3 9 l9 3 l-9 3 l-3 9 l-3 -9 l-9 -3Z" fill="#ffd93d" />
    {:else if look.top === "crown"}
      <path d="M32 30 L30 12 L42 20 L50 8 L58 20 L70 12 L68 30Z" fill="#ffd93d" />
    {:else}
      <circle cx="28" cy="30" r="10" fill={look.body} />
      <circle cx="72" cy="30" r="10" fill={look.body} />
    {/if}

    <circle cx="16" cy="62" r="8" fill={look.body} />
    <circle cx="84" cy="62" r="8" fill={look.body} />
    <path
      d="M18 60 C18 36 32 24 50 24 C68 24 82 36 82 60 C82 80 68 90 50 90 C32 90 18 80 18 60Z"
      fill={look.body}
    />
    <path d="M32 40 C36 34 42 32 46 32" fill="none" stroke="#fff" stroke-opacity="0.7" />
  </g>
  <circle cx="38" cy="58" r="5" fill="#1f1740" />
  <circle cx="62" cy="58" r="5" fill="#1f1740" />
  <circle cx="39.5" cy="56" r="1.6" fill="#fff" />
  <circle cx="63.5" cy="56" r="1.6" fill="#fff" />
  <ellipse cx="28" cy="68" rx="6" ry="4" fill="#ff6fa5" opacity="0.7" />
  <ellipse cx="72" cy="68" rx="6" ry="4" fill="#ff6fa5" opacity="0.7" />
  <path
    d="M43 68 Q50 78 57 68Z"
    fill="#7a1f3d"
    stroke="#1f1740"
    stroke-width="3"
    stroke-linejoin="round"
  />
</svg>

<style>
  .avatar-svg {
    display: block;
    flex: none;
  }
</style>
