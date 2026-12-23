---
"@soroban-lens/web": minor
---

Pin up to two columns in the events table (#467). A pin button in each data-column header sticks that column to the left while the rest of the table scrolls horizontally under it, so the ledger and contract columns stay in view on narrow screens. The preference is saved in `localStorage` (`lens.pinnedColumns`) with a safe fallback, and pinning is sticky positioning only, so it works with the virtualised table.
