// Brand icons for the agent badges and Clawd for the idle capsule.
//
// Icons come from agent-island v0.2.0 (MIT, Catabaka/agent-island,
// src/components/BrandIcon.tsx): Claude and Codex (the OpenAI mark) as SVG
// paths, ZCode as a drawn "Z", the others as the upstream PNGs. Each logo
// belongs to its vendor and is used only to name its tool.
//
// Clawd pixel animations by 风花叶 (khiqwq/clawd-400), CC BY 4.0, as cropped
// by agent-island; see src/renderer/assets/clawd/ATTRIBUTION.md.
import antigravityIcon from "../../assets/agents/antigravity.png";
import deepseekIcon from "../../assets/agents/deepseek.png";
import t3Icon from "../../assets/agents/t3code.png";
import clipBugHunt from "../../assets/clawd/bug_hunt.gif";
import clipCoffeeCode from "../../assets/clawd/coffee_code.gif";
import clipConfused from "../../assets/clawd/confused.gif";
import clipDeskThink from "../../assets/clawd/desk_think.gif";
import clipDeskTyping from "../../assets/clawd/desk_typing.gif";
import clipDizzy from "../../assets/clawd/dizzy.gif";
import clipFacepalm from "../../assets/clawd/facepalm.gif";
import clipHappySkip from "../../assets/clawd/happy_skip.gif";
import clipHourglass from "../../assets/clawd/hourglass.gif";
import clipIdea from "../../assets/clawd/idea.gif";
import clipKeyboardSmash from "../../assets/clawd/keyboard_smash.gif";
import clipLaptop from "../../assets/clawd/laptop.gif";
import clipLgtm from "../../assets/clawd/lgtm.gif";
import clipMicrowave from "../../assets/clawd/microwave.gif";
import clipPanic from "../../assets/clawd/panic.gif";
import clipPrettyPlease from "../../assets/clawd/pretty_please.gif";
import clipRubberDuck from "../../assets/clawd/rubber_duck.gif";
import clipShipIt from "../../assets/clawd/ship_it.gif";
import clipSob from "../../assets/clawd/sob.gif";
import clipTapping from "../../assets/clawd/tapping.gif";
import clipThinking from "../../assets/clawd/thinking.gif";
import clipThisIsFine from "../../assets/clawd/this_is_fine.gif";
import clipThumbsUp from "../../assets/clawd/thumbs_up.gif";
import clipVictory from "../../assets/clawd/victory.gif";
import clipWrench from "../../assets/clawd/wrench.gif";
import type { AgentKind } from "../../../shared/contracts";
import type { AgentMood } from "./agent-format";

const SVG_NS = "http://www.w3.org/2000/svg";

const CLAUDE_PATH =
  "m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z";

const OPENAI_PATH =
  "M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z";

interface SvgIcon {
  type: "svg";
  viewBox: string;
  /** Share of the badge the glyph fills. */
  scale: number;
  path: Record<string, string>;
}

interface ImageIcon {
  type: "img";
  src: string;
  scale: number;
}

export interface AgentIcon {
  /** Badge background behind the glyph. */
  background: string;
  glyph: SvgIcon | ImageIcon;
}

export const AGENT_ICONS: Readonly<Record<AgentKind, AgentIcon>> = Object.freeze({
  claude: {
    background: "#261712",
    glyph: { type: "svg", viewBox: "0 0 256 257", scale: 0.64, path: { d: CLAUDE_PATH, fill: "#D97757" } }
  },
  codex: {
    background: "#1C1C20",
    glyph: {
      type: "svg",
      viewBox: "100 100 411 411",
      scale: 0.68,
      path: { d: OPENAI_PATH, fill: "#F5F5F7", "fill-rule": "evenodd", "clip-rule": "evenodd" }
    }
  },
  t3: { background: "#18181D", glyph: { type: "img", src: t3Icon, scale: 1 } },
  antigravity: { background: "#141822", glyph: { type: "img", src: antigravityIcon, scale: 0.72 } },
  deepseek: { background: "#121829", glyph: { type: "img", src: deepseekIcon, scale: 1 } },
  zcode: {
    background: "#10211E",
    glyph: {
      type: "svg",
      viewBox: "0 0 24 24",
      scale: 0.62,
      path: {
        d: "M5 6.5h14L6 17.5h13",
        fill: "none",
        stroke: "#2DD4BF",
        "stroke-width": "2.6",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      }
    }
  }
});

/** The glyph inside a badge: an inline SVG or an image, sized by CSS. */
export function createAgentGlyph(kind: AgentKind): Element {
  const { glyph } = AGENT_ICONS[kind];
  const size = `${Math.round(glyph.scale * 100)}%`;
  if (glyph.type === "img") {
    const image = document.createElement("img");
    image.className = "agent-badge-glyph";
    image.src = glyph.src;
    image.alt = "";
    image.draggable = false;
    image.style.width = size;
    image.style.height = size;
    return image;
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "agent-badge-glyph");
  svg.setAttribute("viewBox", glyph.viewBox);
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("aria-hidden", "true");
  svg.style.width = size;
  svg.style.height = size;
  const path = document.createElementNS(SVG_NS, "path");
  for (const [name, value] of Object.entries(glyph.path)) {
    path.setAttribute(name, value);
  }
  svg.append(path);
  return svg;
}

export interface ClawdClip {
  id: string;
  /** The state this clip can stand for. */
  mood: AgentMood;
  src: string;
  /** Size in art pixels (one GIF pixel per art pixel). */
  width: number;
  height: number;
  label: string;
}

// agent-island's working clips (src/lib/clawdCatalog.ts): 4–6 per state.
export const CLAWD_CATALOG: readonly ClawdClip[] = Object.freeze([
  { id: "laptop", mood: "running", src: clipLaptop, width: 28, height: 34, label: "笔记本打字" },
  { id: "desk_typing", mood: "running", src: clipDeskTyping, width: 33, height: 20, label: "书桌打字" },
  { id: "coffee_code", mood: "running", src: clipCoffeeCode, width: 40, height: 37, label: "咖啡变代码" },
  { id: "wrench", mood: "running", src: clipWrench, width: 39, height: 33, label: "扳手拧齿轮" },
  { id: "keyboard_smash", mood: "running", src: clipKeyboardSmash, width: 36, height: 26, label: "暴躁砸键盘" },
  { id: "bug_hunt", mood: "running", src: clipBugHunt, width: 40, height: 24, label: "放大镜找bug" },
  { id: "desk_think", mood: "thinking", src: clipDeskThink, width: 33, height: 29, label: "书桌前思考" },
  { id: "rubber_duck", mood: "thinking", src: clipRubberDuck, width: 38, height: 36, label: "小黄鸭调试" },
  { id: "idea", mood: "thinking", src: clipIdea, width: 20, height: 32, label: "灵光一闪" },
  { id: "thinking", mood: "thinking", src: clipThinking, width: 34, height: 31, label: "思考中" },
  { id: "hourglass", mood: "waiting", src: clipHourglass, width: 39, height: 30, label: "沙漏等待" },
  { id: "tapping", mood: "waiting", src: clipTapping, width: 30, height: 33, label: "不耐烦" },
  { id: "confused", mood: "waiting", src: clipConfused, width: 30, height: 32, label: "一脸问号" },
  { id: "microwave", mood: "waiting", src: clipMicrowave, width: 40, height: 27, label: "等微波炉" },
  { id: "pretty_please", mood: "waiting", src: clipPrettyPlease, width: 27, height: 29, label: "可怜巴巴" },
  { id: "happy_skip", mood: "done", src: clipHappySkip, width: 40, height: 23, label: "蹦蹦跳跳" },
  { id: "victory", mood: "done", src: clipVictory, width: 40, height: 40, label: "胜利之舞" },
  { id: "thumbs_up", mood: "done", src: clipThumbsUp, width: 34, height: 26, label: "点个赞" },
  { id: "ship_it", mood: "done", src: clipShipIt, width: 40, height: 37, label: "打包发货" },
  { id: "lgtm", mood: "done", src: clipLgtm, width: 37, height: 39, label: "盖章通过" },
  { id: "dizzy", mood: "error", src: clipDizzy, width: 34, height: 28, label: "晕头转向" },
  { id: "this_is_fine", mood: "error", src: clipThisIsFine, width: 40, height: 36, label: "服务器着火没事" },
  { id: "facepalm", mood: "error", src: clipFacepalm, width: 33, height: 34, label: "捂脸无语" },
  { id: "sob", mood: "error", src: clipSob, width: 40, height: 31, label: "嚎啕大哭" },
  { id: "panic", mood: "error", src: clipPanic, width: 40, height: 32, label: "慌得团团转" },
]);

export const CLAWD_MOODS: readonly AgentMood[] = Object.freeze(["running", "thinking", "waiting", "done", "error"]);

export const CLAWD_MOOD_LABELS: Readonly<Record<AgentMood, string>> = Object.freeze({
  running: "运行中",
  thinking: "思考中",
  waiting: "等你确认",
  done: "已完成",
  error: "出错"
});

export type ClawdWorkSet = Record<AgentMood, string>;

/** agent-island's defaults. */
export const DEFAULT_CLAWD_WORK: Readonly<ClawdWorkSet> = Object.freeze({
  running: "laptop",
  thinking: "desk_think",
  waiting: "hourglass",
  done: "happy_skip",
  error: "dizzy"
});

const CLIPS_BY_ID = new Map(CLAWD_CATALOG.map((clip) => [clip.id, clip]));

export function clawdClipsFor(mood: AgentMood) {
  return CLAWD_CATALOG.filter((clip) => clip.mood === mood);
}

/** The chosen clip for a state; an unknown id or one from another state gives the default. */
export function clawdClipFor(mood: AgentMood, work?: Partial<ClawdWorkSet>): ClawdClip {
  const chosen = CLIPS_BY_ID.get(work?.[mood] ?? "");
  return chosen && chosen.mood === mood ? chosen : CLIPS_BY_ID.get(DEFAULT_CLAWD_WORK[mood])!;
}

/** A full, valid set from anything (stored JSON included). */
export function normalizeClawdWork(raw: unknown): ClawdWorkSet {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const work = {} as ClawdWorkSet;
  for (const mood of CLAWD_MOODS) {
    const id = record[mood];
    work[mood] = clawdClipFor(mood, { [mood]: typeof id === "string" ? id : "" }).id;
  }
  return work;
}

/** Target size of one art pixel in CSS px, before snapping to whole screen pixels. */
export const CLAWD_TARGET_CELL_PX = 1.34;
/** Tallest Clawd box in the capsule (CSS px); taller clips lose their top rows. */
export const CLAWD_BOX_HEIGHT = 32;

/**
 * CSS px per art pixel such that each art pixel covers a whole number of
 * physical pixels, so the pixel art stays crisp at any display scale.
 */
export function clawdCellPx(devicePixelRatio: number) {
  const ratio = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  return Math.max(1, Math.floor(CLAWD_TARGET_CELL_PX * ratio + 1e-6)) / ratio;
}

export function clawdSize(clip: ClawdClip, devicePixelRatio: number) {
  const cell = clawdCellPx(devicePixelRatio);
  const width = clip.width * cell;
  const height = clip.height * cell;
  return { width, height, boxHeight: Math.min(height, CLAWD_BOX_HEIGHT) };
}
