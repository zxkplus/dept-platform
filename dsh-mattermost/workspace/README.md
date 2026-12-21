# Mattermost PoC workspace

This directory is the default working directory (`cwd`) of every Mattermost thread session.

`outbox/` is the **only** local directory the outbound media guard lets the model send files from:

- `im_send_file` with a path inside `outbox/` (for example `outbox/sample.png`) uploads the file to Mattermost as an
  attachment.
- Any other `file:` path, any `http(s):` URL, any `satori:` URL and any markdown link/image to such a target is dropped
  by the `im/before-send` guard before a Mattermost request is made.

`outbox/sample.png` and `outbox/sample.txt` are sample files for verification. Do not put secrets here: anything in this
directory can be read and sent by the agent session.
