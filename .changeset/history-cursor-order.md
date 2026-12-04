---
"@vladbutacu/mission-control": patch
---

History pages no longer skip events when ids differ only in case. The index and the page cursor now use the same order, and indexes saved in the old order rebuild on first read.
