/**
 * Optional Amazon SES sender for Cognito user pool email (verification codes,
 * password resets). Without it Cognito uses its built-in sender, which AWS
 * caps at a low daily quota (about 50 emails per day per account).
 *
 * Two ways to supply the SES identity:
 * - Bring your own: the operator creates and verifies it in SES; WREN only
 *   points the user pool at it.
 * - `createIdentity`: WREN's `${prefix}-Email` stack creates the domain
 *   identity (and, with `hostedZoneId`, its DKIM records in Route 53). The
 *   identity is retained on stack deletion/replacement, and the stack is only
 *   synthesized while the setting is on, so omitting the setting never
 *   deletes it.
 *
 * Shared by CDK context parsing (`ses*`) and the deploy workflow (`WREN_SES_*`).
 */
export interface SesEmailConfig {
  /** Sender address, e.g. `no-reply@mail.example.ca`. */
  readonly fromEmail: string;
  /**
   * Set when the verified SES identity is a domain rather than the exact
   * address. Must equal the domain of {@link fromEmail}.
   */
  readonly verifiedDomain?: string;
  /** SES Region holding the identity. Defaults to the data-plane Region. */
  readonly region?: string;
  /**
   * Create the SES domain identity in the `${prefix}-Email` stack. Requires
   * {@link verifiedDomain}; the identity is created in the data-plane Region.
   */
  readonly createIdentity?: boolean;
  /**
   * Public Route 53 hosted zone for {@link verifiedDomain} in this account.
   * When set, the DKIM records are written to it so SES verifies on its own.
   * Its zone name must equal the domain. Requires {@link createIdentity}.
   */
  readonly hostedZoneId?: string;
}

export interface SesEmailSettingNames {
  readonly fromEmail: string;
  readonly verifiedDomain: string;
  readonly region: string;
  readonly createIdentity: string;
  readonly hostedZoneId: string;
}

/** Raw values: strings from env/context, or the JSON saved in SSM. */
export interface RawSesEmailSettings {
  readonly fromEmail?: string;
  readonly verifiedDomain?: string;
  readonly region?: string;
  readonly createIdentity?: string | boolean;
  readonly hostedZoneId?: string;
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`);
const REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/;
const HOSTED_ZONE_ID = /^Z[A-Z0-9]{1,31}$/;

function parseFlag(raw: string | boolean | undefined, name: string): boolean {
  if (raw === undefined || raw === "" || raw === false || raw === "false") return false;
  if (raw === true || raw === "true") return true;
  throw new Error(`${name} must be exactly 'true' or 'false'.`);
}

/**
 * Validate the raw SES settings. Returns `undefined` when no sender is
 * configured (Cognito keeps its default sender). Throws on malformed values,
 * or on settings that depend on one that is missing.
 *
 * `dataRegion` is the user pool Region; WREN only creates identities there
 * (the CDK bootstrap exists only in that Region and us-east-1).
 */
export function parseSesEmailConfig(
  raw: RawSesEmailSettings,
  names: SesEmailSettingNames,
  dataRegion: string,
): SesEmailConfig | undefined {
  const fromEmail = raw.fromEmail?.trim() || undefined;
  const verifiedDomain = raw.verifiedDomain?.trim() || undefined;
  const region = raw.region?.trim() || undefined;
  const createIdentity = parseFlag(
    typeof raw.createIdentity === "string" ? raw.createIdentity.trim() : raw.createIdentity,
    names.createIdentity,
  );
  const hostedZoneId = raw.hostedZoneId?.trim() || undefined;

  if (fromEmail === undefined) {
    if (verifiedDomain !== undefined || region !== undefined || createIdentity || hostedZoneId !== undefined) {
      throw new Error(
        `${names.verifiedDomain}, ${names.region}, ${names.createIdentity}, and ${names.hostedZoneId} require ${names.fromEmail}.`,
      );
    }
    return undefined;
  }
  if (!EMAIL.test(fromEmail) || fromEmail.length > 254) {
    throw new Error(
      `${names.fromEmail} must be an ASCII email address with a lowercase domain, e.g. 'no-reply@mail.example.ca'.`,
    );
  }
  if (verifiedDomain !== undefined) {
    if (verifiedDomain.length > 253 || !HOSTNAME.test(verifiedDomain)) {
      throw new Error(
        `${names.verifiedDomain} must be a bare lowercase hostname like 'mail.example.ca'.`,
      );
    }
    if (fromEmail.split("@").pop() !== verifiedDomain) {
      throw new Error(
        `${names.fromEmail} must be an address in ${names.verifiedDomain} (${verifiedDomain}).`,
      );
    }
  }
  if (region !== undefined && !REGION.test(region)) {
    throw new Error(`${names.region} must be a valid AWS region identifier.`);
  }
  if (createIdentity) {
    if (verifiedDomain === undefined) {
      throw new Error(`${names.createIdentity}=true requires ${names.verifiedDomain}; WREN only creates domain identities.`);
    }
    if (region !== undefined && region !== dataRegion) {
      throw new Error(
        `${names.createIdentity}=true creates the identity in the deployment Region (${dataRegion}); unset ${names.region} or set it to ${dataRegion}.`,
      );
    }
  }
  if (hostedZoneId !== undefined) {
    if (!createIdentity) {
      throw new Error(`${names.hostedZoneId} requires ${names.createIdentity}=true.`);
    }
    if (!HOSTED_ZONE_ID.test(hostedZoneId)) {
      throw new Error(`${names.hostedZoneId} must be a Route 53 hosted zone ID like 'Z0123456789ABCDEFGHIJ'.`);
    }
  }

  return {
    fromEmail,
    ...(verifiedDomain ? { verifiedDomain } : {}),
    ...(region ? { region } : {}),
    ...(createIdentity ? { createIdentity } : {}),
    ...(hostedZoneId ? { hostedZoneId } : {}),
  };
}

/** The SES identity name Cognito sends through: the domain, or the address. */
export function sesIdentityName(config: SesEmailConfig): string {
  return config.verifiedDomain ?? config.fromEmail;
}
