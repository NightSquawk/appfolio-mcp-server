# Hosted AppFolio connector

Run `node workers/build-catalog.mjs` to generate the catalog from the source
specifications. Run `node workers/serve.mjs` with Node.js 22 or newer. The adapter
expects `/run/secrets/appfolio.json` with `listen`, `port`, `sources` (allowed
immediate peer addresses), and a `credentials` object. Keep that file outside
source control. Place the service behind private HTTPS.

The credentials object uses the existing AppFolio Reports and Database
credentials plus a separate `MCP_SERVICE_TOKEN`. Write support requires
`APPFOLIO_ENABLE_WRITES: true` and `APPFOLIO_ACCOUNT_MODE` set to `production`
or `practice`. Use a separate configuration and bearer for each account.

The `/mcp` tool accepts inline Base64 attachments up to 1 MiB decoded. The Node
adapter also serves `POST /attachment-upload` for files up to 1,000,000,000
bytes by default. Set the `APPFOLIO_MAX_BINARY_UPLOAD_BYTES` environment
variable to a positive whole number of bytes and restart the Node adapter to
raise or lower this cap on a host. For example, set
`APPFOLIO_MAX_BINARY_UPLOAD_BYTES=250000000` for a 250 MB cap. An invalid value
prevents the adapter from starting.

Send the raw file as `application/octet-stream` with `Content-Length`
equal to its size. Use the service bearer for authentication and put Base64URL
encoded UTF-8 JSON metadata in `X-AppFolio-Upload`.

```json
{
  "operation_id": "post_work_orders_workorderid_attachments",
  "path_params": {"WorkOrderId": "<approved work order ID>"},
  "file": {"filename": "example.pdf", "content_type": "application/pdf"},
  "authorization_confirmed": true
}
```

Confirm the exact destination and file before setting `authorization_confirmed`.
The service streams a multipart request to AppFolio. An attachment ID in the
response confirms creation. AppFolio can impose its own limit. If the connection
drops or the outcome is unknown, check the destination record before retrying.
