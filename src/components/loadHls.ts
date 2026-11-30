export const loadHls = () =>
  import("hls.js/light").then((module) => module.default);
