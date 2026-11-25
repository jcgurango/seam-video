export type { TimeExpr, ParsedTimeExpr } from "./time.js";
export {
  parseTimeExpr,
  evaluateTimeExpr,
  resolveTimeExpr,
} from "./time.js";

export type { EasingFn } from "./easing.js";
export { resolveEasing } from "./easing.js";

export type { Keyframe, Keyframed, DistortCorners } from "./keyframes.js";
export {
  isKeyframed,
  sampleDistort,
  isIdentityDistort,
  sampleNumber,
  sampleVector,
  sampleColor,
  samplePadding,
  sampleLength,
  sampleInset,
  sampleVolume,
  resolveVolume,
  dbToGain,
  sampleKeyframes,
} from "./keyframes.js";

