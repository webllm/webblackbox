---
"@webblackbox/cdp-router": patch
"@webblackbox/extension": patch
---

Keep short-lived iframe and worker debugger setup off the recording queue so a missing child response cannot block capture, stop or export. Cancel further setup when a target disappears.
