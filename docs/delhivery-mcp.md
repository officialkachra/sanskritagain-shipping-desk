# Delhivery connector for Claude (MCP)

The web app exposes a Delhivery MCP server at `https://<app>/api/mcp/<MCP_SECRET>`.
Claude can use it as a custom connector, so you don't have to log in to the Delhivery One panel.

## Vercel env
| Var | Value |
|---|---|
| `DELHIVERY_API_TOKEN` | Delhivery One → Settings → API Setup → token (Secret type) |
| `DELHIVERY_PICKUP_LOCATION` | exact warehouse name as registered in Delhivery |
| `DELHIVERY_ENV` | `production` |
| `DELHIVERY_LIVE_READ` | `true` (tracking, pincode, cost, labels, NDR status) |
| `DELHIVERY_LIVE_WRITE` | `true` only when write tools (re-attempt, edit, cancel, book, pickup) should be on |
| `MCP_SECRET` | long random string, at least 24 chars (Secret type) |

## Tools
Read: `track_shipments`, `check_pincode`, `estimate_shipping_cost`, `get_label_links`, `ndr_status`.
Write (Claude asks before each): `ndr_reattempt`, `update_shipment`, `cancel_shipment`, `create_shipment`, `create_pickup_request`.

Not available through Delhivery's public API: support tickets, and bulk-editing orders that were synced into the panel from Shopify.

## Add to Claude
Settings → Connectors → Add custom connector → paste the full URL with the secret. Keep the URL private; to revoke it, change `MCP_SECRET`.
