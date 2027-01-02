# Design Engineering Motion Recipes (Vanilla CSS/JS, CSP-Safe)

> Companion reference for `skills/design-engineering/SKILL.md`. All snippets are pure vanilla CSS/JS and safe under strict mockup CSP (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`).

## 1. Motion & Easing Tokens
```css
:root {
  --ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1);
  --ease-in-out-cubic: cubic-bezier(0.65, 0, 0.35, 1);
  --dur-fast: 120ms;
  --dur-ui: 180ms;
  --dur-sheet: 240ms;
}
```

## 2. Trigger-Anchored Popover & Drawer
```css
.de-popover {
  transform-origin: top right;
  opacity: 0;
  visibility: hidden;
  transform: translateY(-4px) scale(0.95);
  transition:
    opacity var(--dur-fast) var(--ease-out-quint),
    transform var(--dur-ui) var(--ease-out-quint),
    visibility 0s linear var(--dur-ui);
}

.de-popover[data-open="true"] {
  opacity: 1;
  visibility: visible;
  transform: translateY(0) scale(1);
  transition:
    opacity var(--dur-fast) var(--ease-out-quint),
    transform var(--dur-ui) var(--ease-out-quint),
    visibility 0s linear 0s;
}
```

## 3. Hover-Guarded Control & Tactile Press
```css
.de-btn {
  transition: transform var(--dur-fast) var(--ease-out-quart);
}
.de-btn:active {
  transform: scale(0.98);
}

@media (hover: hover) and (pointer: fine) {
  .de-btn {
    transition:
      background-color var(--dur-fast) ease-out,
      border-color var(--dur-fast) ease-out,
      transform var(--dur-fast) var(--ease-out-quart);
  }
  .de-btn:hover {
    background-color: var(--surface-hover);
  }
}
```

## 4. Interruptible WAAPI FLIP Helper (No `setTimeout` Chains)
```js
function animateFlip(el, fromRect) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const toRect = el.getBoundingClientRect();
  const dx = fromRect.left - toRect.left;
  const dy = fromRect.top - toRect.top;
  if (dx === 0 && dy === 0) return;

  el.getAnimations().forEach((anim) => anim.cancel());
  el.animate(
    [
      { transform: `translate(${dx}px, ${dy}px)` },
      { transform: "translate(0, 0)" },
    ],
    { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
  );
}
```
