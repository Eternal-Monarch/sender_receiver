Easy File Portal — TWO-WAY (Receive + Send Anywhere)
====================================================

1. Close any old node / cloudflared CMD window (Ctrl+C).
2. Double-click start.bat
   - Opens fixed Admin Panel: http://127.0.0.1:4000 (no password, localhost only)
   - Auto-starts cloudflared pointing ONLY to port 3000
   - Auto-fills your live https://*.trycloudflare.com URL inside Admin Panel

SEND FILES (Laptop -> Anywhere):
  1. Open 'Send Files (Me -> Anywhere)' tab.
  2. Click 'Pick Files on PC', 'Pick Folder on PC', or paste a path.
     (Zero copying! Files stream straight from your laptop/HDD.)
  3. Choose download limit (default: 1 download -> auto-expires) & optional timer.
  4. Click 'Create & Copy Share Link' -> share the /d/<token> URL with anyone.
  - Supports Range resume (IDM & modern browsers) and stays locked while downloading.
  - Remove/Close only removes the link — NEVER deletes your original laptop files.

RECEIVE FILES (Anyone -> Laptop):
  1. Open 'Receive Files (Anyone -> Me)' tab.
  2. Click '+ Create & Copy Link' -> share the /u/<token> URL.
  3. Files save directly into E:\Received Files (configurable in Admin Panel).
  4. Click 'Send' on any received file to share it right back out!
