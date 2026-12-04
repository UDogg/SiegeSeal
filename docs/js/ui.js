// Small interface helpers shared by both pages.

// Arrow keys move between tabs, as screen-reader users expect of a tablist.
// Left/Up and Right/Down step through; Home/End jump to the ends.
export function arrowKeys(nav) {
  if (nav.dataset.keys) return;
  nav.dataset.keys = "1";
  nav.addEventListener("keydown", (e) => {
    const tabs = [...nav.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const j = step ? (i + step + tabs.length) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (j < 0) return;
    e.preventDefault();
    tabs[j].click();
    // The click re-renders the tab bar; focus the new copy of the chosen tab.
    nav.querySelectorAll('[role="tab"]')[j]?.focus();
  });
}

// A tab label with a shorter form for the phone tab bar (CSS picks one).
export function tabLabel(h, long, short) {
  return short ? [h("span", { class: "long" }, long), h("span", { class: "short", "aria-hidden": "true" }, short)] : long;
}
