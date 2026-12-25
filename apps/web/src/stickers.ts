import eyerollIcon from "@twemoji/svg/1f644.svg";
import frogIcon from "@twemoji/svg/1f438.svg";
import hearthandsIcon from "@twemoji/svg/1faf6-1f3fb.svg";
import otterIcon from "@twemoji/svg/1f9a6.svg";
import partyIcon from "@twemoji/svg/1f389.svg";
import pumpkinIcon from "@twemoji/svg/1f383.svg";
import sickIcon from "@twemoji/svg/1f922.svg";
import smirkIcon from "@twemoji/svg/1f60f.svg";
import sparkleIcon from "@twemoji/svg/2728.svg";

export interface StickerDef {
  readonly id: string;
  readonly icon: string;
}

export const STICKERS: readonly StickerDef[] = [
  { id: "hearthands", icon: hearthandsIcon },
  { id: "eyeroll", icon: eyerollIcon },
  { id: "smirk", icon: smirkIcon },
  { id: "sick", icon: sickIcon },
  { id: "pumpkin", icon: pumpkinIcon },
  { id: "otter", icon: otterIcon },
  { id: "frog", icon: frogIcon },
  { id: "party", icon: partyIcon },
];

const STICKER_ICONS = new Map<string, string>(STICKERS.map((s) => [s.id, s.icon]));

export function stickerIcon(id: string): string {
  return STICKER_ICONS.get(id) ?? sparkleIcon;
}
