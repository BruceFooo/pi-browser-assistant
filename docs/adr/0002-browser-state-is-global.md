# Browser state is global, connection state is per pi

There is one set of browser state in the extension - one followed tab, one set of
pi-owned tabs, one element-numbering registry - because there is one Chrome and the
human sees one browser. A pi session is a routing tag, not a scope: the broker stamps
`{s: <session key>}` (and that session's caps) on every `tool.call`, the extension
uses the key only for logs, attribution and per-connection delta baselines, and no UI
asks the user which pi to act on.

Trade-offs we accepted: two pi can drive the same tab in sequence (the broker keeps a
per-tab queue so calls never interleave, but there is no lock and no warning), and any
pi may close any pi-owned tab, since a per-pi guard across sessions was exactly the
confusion this change removes. Tabs a human opened stay un-closeable by pi.

Things that stay per connection, because they describe the caller and not the
browser: caps (`snapshotMaxChars`, `maxInteractiveItems`, `tools`), the snapshot delta
baseline (`viewKey`), and which tools that pi registered.
