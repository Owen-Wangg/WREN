import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

import { ssmParameterNames, type AppConfig } from "./config.js";
import { allowedEmailDomainsEnv } from "./signupEmailDomains.js";

/**
 * The signup allowlist value to deploy, as a comma-separated string.
 *
 * - `-c allowedEmailDomains=...` given: that exact list (validated at synth).
 * - Absent: a deploy-time reference to the
 *   `/${stackPrefix}/auth/allowed-email-domains` SSM parameter written by
 *   `npm run deploy`. A direct `cdk deploy` without the flag therefore keeps
 *   the deployed list rather than silently resetting it to deny-all. If the
 *   parameter does not exist, the CloudFormation deploy fails instead.
 *
 * The PreSignUp Lambda re-parses the value at runtime and fails closed on a
 * malformed list.
 */
export function allowedEmailDomainsValue(
  scope: Construct,
  config: Pick<AppConfig, "allowedEmailDomains" | "stackPrefix">,
): string {
  if (config.allowedEmailDomains.length > 0) {
    return allowedEmailDomainsEnv(config.allowedEmailDomains);
  }
  return StringParameter.valueForStringParameter(
    scope,
    ssmParameterNames.allowedEmailDomains(config),
  );
}
