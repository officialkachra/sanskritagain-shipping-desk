/** Reports configuration presence only — never values. */
export type IntegrationKey = "SHOPIFY" | "BLUEDART" | "DELHIVERY" | "VELOCITY" | "AMAZON_SHIPPING" | "KWIKSHIP";
export type ConfigState = "NOT_CONFIGURED" | "CONFIGURED_CONTRACT_UNVERIFIED" | "READY_READ" | "READY_WRITE";
export interface IntegrationStatus {
  key: IntegrationKey; label: string; state: ConfigState;
  readSwitch: boolean; writeSwitch: boolean; contractVerified: boolean; missing: string[]; note: string;
}

const SPEC: Record<IntegrationKey, { label: string; vars: string[]; note: string }> = {
  SHOPIFY: { label: "Shopify Admin (read sync + fulfillment writeback)", vars: ["SHOPIFY_SHOP_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_API_VERSION"], note: "Dev Dashboard app (client credentials, 24h token auto-refreshed); a legacy SHOPIFY_ADMIN_ACCESS_TOKEN also works. Writeback only when SHOPIFY_WRITEBACK=true. Webhooks additionally need SHOPIFY_APP_SECRET." },
  BLUEDART: { label: "Blue Dart (direct)", vars: ["BLUEDART_ACCOUNT_CONFIG_SECRET_REF"], note: "Not used now — Blue Dart is booked via Velocity." },
  DELHIVERY: { label: "Delhivery B2C", vars: ["DELHIVERY_API_TOKEN", "DELHIVERY_PICKUP_LOCATION"], note: "Request contract read from Delhivery One portal (9 Dec 2026); confirm response shapes in LIVE_READ. DELHIVERY_ENV=production for the live host." },
  VELOCITY: { label: "Velocity (Blue Dart Surface/Air)", vars: ["VELOCITY_API_KEY", "VELOCITY_WAREHOUSE_ID", "VELOCITY_PICKUP_LOCATION", "VELOCITY_CARRIER_MAP"], note: "Weight unit (kg assumed) and Blue Dart carrier_ids must be confirmed on the account." },
  AMAZON_SHIPPING: { label: "ATS / Amazon Shipping", vars: ["AMAZON_SHIPPING_ACCOUNT_CONFIG_SECRET_REF"], note: "India onboarding/auth not yet verified." },
  KWIKSHIP: { label: "Kwik Ship (optional)", vars: ["KWIKSHIP_ACCOUNT_CONFIG_SECRET_REF"], note: "Optional; scope and pilot limits unresolved. Disabled." },
};

/** contractVerified comes from the integration-contracts ledger, not from env presence. */
export function integrationStatus(env: Record<string, string | undefined>, verified: Partial<Record<IntegrationKey, boolean>> = {}): IntegrationStatus[] {
  return (Object.keys(SPEC) as IntegrationKey[]).map(key => {
    const { label, vars, note } = SPEC[key];
    const missing = vars.filter(v => !env[v]);
    const readSwitch = env[`${key}_LIVE_READ`] === "true";
    const writeSwitch = env[`${key}_LIVE_WRITE`] === "true";
    const contractVerified = verified[key] === true;
    const state: ConfigState = missing.length ? "NOT_CONFIGURED" : !contractVerified ? "CONFIGURED_CONTRACT_UNVERIFIED" : writeSwitch && readSwitch ? "READY_WRITE" : readSwitch ? "READY_READ" : "CONFIGURED_CONTRACT_UNVERIFIED";
    return { key, label, state, readSwitch, writeSwitch, contractVerified, missing, note };
  });
}
