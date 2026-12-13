document.addEventListener(
  "pointerdown",
  (event) =>
    document.documentElement.toggleAttribute("data-touch-input", event.pointerType === "touch"),
  true,
);
document.addEventListener(
  "keydown",
  () => document.documentElement.removeAttribute("data-touch-input"),
  true,
);
