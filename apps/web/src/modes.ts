import type { GameMode } from "@hangout/protocol";

export interface ModeInfo {
  readonly id: GameMode;
  readonly name: string;
  readonly blurb: string;
  readonly teams: boolean;
}

export const MODES: readonly ModeInfo[] = [
  {
    id: "individual",
    name: "Individual",
    blurb: "Everyone plays for their own score. Take turns drawing and guess in chat.",
    teams: false,
  },
  {
    id: "team",
    name: "Team Battle",
    blurb:
      "Everyone guesses. Teams rotate artists and earn average guessing points plus a drawing bonus.",
    teams: true,
  },
  {
    id: "steal",
    name: "Guess or Steal",
    blurb: "Your team gets 45 seconds to guess. If you miss, rivals have 15 seconds to steal.",
    teams: true,
  },
  {
    id: "race",
    name: "Drawing Race",
    blurb:
      "One artist picks a shared word from three choices. Each team draws on a private board. First correct guess wins the turn.",
    teams: true,
  },
  {
    id: "coop",
    name: "Co-op",
    blurb: "Take turns drawing and combine everyone's points to reach your shared goal.",
    teams: false,
  },
];

export const TEAM_LABELS = ["Mint", "Pink"] as const;
