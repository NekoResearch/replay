export const CURSOR_OVERLAY_SCRIPT = String.raw`(() => {
  if (window.top !== window) {
    return;
  }
  const attach = () => {
    if (document.getElementById("replay-cursor")) {
      return;
    }
    const style = document.createElement("style");
    style.setAttribute("data-replay-cursor-style", "");
    style.textContent = [
      "#replay-cursor{position:fixed;left:50vw;top:50vh;width:24px;height:24px;",
      "margin-left:-4px;margin-top:-2px;z-index:2147483647;pointer-events:none;",
      "transition:left 90ms linear,top 90ms linear;will-change:left,top;}",
      "#replay-cursor svg{display:block;width:24px;height:24px;",
      "filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));",
      "transition:transform 80ms ease-out;transform-origin:4px 2px;}",
      "#replay-cursor.replay-cursor-down svg{transform:scale(.84);}",
      "#replay-cursor::after{content:'';position:absolute;left:4px;top:2px;",
      "width:22px;height:22px;border-radius:9999px;",
      "border:2px solid rgba(59,130,246,.9);opacity:0;",
      "transform:translate(-11px,-11px);pointer-events:none;}",
      "#replay-cursor.replay-cursor-pulse::after{",
      "animation:replay-cursor-pulse 320ms ease-out forwards;}",
      "@keyframes replay-cursor-pulse{",
      "0%{opacity:.9;transform:translate(-11px,-11px) scale(.25);}",
      "100%{opacity:0;transform:translate(-11px,-11px) scale(1.8);}}",
    ].join("");
    const cursor = document.createElement("div");
    cursor.id = "replay-cursor";
    cursor.setAttribute("aria-hidden", "true");
    cursor.innerHTML =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 2 L4 19.5 L9.3 14.7 L12.8 22.5 L16.2 20.9 ' +
      'L12.8 13.1 L19.5 12.8 Z" fill="#ffffff" stroke="#111827" ' +
      'stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(cursor);
    let pulseTimer = 0;
    const place = (x, y) => {
      cursor.style.left = String(x) + "px";
      cursor.style.top = String(y) + "px";
    };
    window.addEventListener("mousemove", (event) => place(event.clientX, event.clientY), true);
    window.addEventListener("mousedown", (event) => {
      place(event.clientX, event.clientY);
      cursor.classList.add("replay-cursor-down");
    }, true);
    window.addEventListener("mouseup", () => {
      cursor.classList.remove("replay-cursor-down");
    }, true);
    window.addEventListener("click", (event) => {
      place(event.clientX, event.clientY);
      cursor.classList.remove("replay-cursor-pulse");
      void cursor.offsetWidth;
      cursor.classList.add("replay-cursor-pulse");
      window.clearTimeout(pulseTimer);
      pulseTimer = window.setTimeout(
        () => cursor.classList.remove("replay-cursor-pulse"),
        360,
      );
    }, true);
    place(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
  };
  if (document.documentElement) {
    attach();
  } else {
    window.addEventListener("DOMContentLoaded", attach, { once: true });
  }
})()`;
