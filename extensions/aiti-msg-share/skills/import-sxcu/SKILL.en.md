# Import a ShareX .sxcu config

The user provides a `.sxcu` JSON config (file, pasted JSON, or a URL from the
[ShareX CustomUploaders catalog](https://github.com/ShareX/CustomUploaders)).

1. Parse and validate: required `RequestURL`; check `Body` is one of
   `MultipartFormData` / `JSON` / `FormURLEncoded` / `Binary` / `XML`;
   `DestinationType` maps to text/image/file kinds.
2. Report compatibility before import:
   - Full support: `$json:path$`, `$regex:N$`, `$base64:`, `$header:`,
     `{{content}}/{{title}}/{{tags}}` variables.
   - Partial: other ShareX functions degrade to empty strings; note them.
   - Placeholders like `<API KEY HERE>` become required fields in the target form.
3. Import via `POST /api/extensions/aiti-msg-share/import-sxcu` with the config.
4. Tell the user to open the target manager, fill any required credential
   fields, and click **Test connection**.

Never invent credentials. If the config contains a hard-coded token, warn the
user to remove it before saving (configs are stored in plain text).
