// Loads dashboard/model.js, the model file the page runs too, so main.ts and the page price with the same code.
// model.js is a plain script (it must run from file:// in the browser, where modules do not load); it puts its
// functions on globalThis.RadarModel.
import '../dashboard/model.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const M = (globalThis as unknown as { RadarModel: any }).RadarModel;
