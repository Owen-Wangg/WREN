import { CfnOutput, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";

import type { AppConfig } from "../config.js";
import type { SesEmailConfig } from "../sesEmail.js";

export interface EmailStackProps extends StackProps {
  readonly config: AppConfig;
  /** Must have `createIdentity` and `verifiedDomain` set. */
  readonly sesEmail: SesEmailConfig;
}

/**
 * `${prefix}-Email` — the SES domain identity Cognito sends through.
 *
 * Only synthesized while `sesCreateIdentity=true` (see bin/wren.ts), so a
 * deploy without the setting never touches it. The identity and its DKIM
 * records are RETAINED on stack deletion and on replacement (for example a
 * domain change), so CloudFormation never deletes them; remove them in the
 * SES and Route 53 consoles if unwanted.
 *
 * With `sesHostedZoneId`, the three DKIM CNAME records are written to that
 * Route 53 zone and SES verifies on its own. Without it, the records are
 * stack outputs for the operator to add at their DNS provider.
 */
export class EmailStack extends Stack {
  public readonly identity: ses.EmailIdentity;

  public constructor(scope: Construct, id: string, props: EmailStackProps) {
    super(scope, id, props);
    const { sesEmail } = props;
    const domain = sesEmail.verifiedDomain;
    if (!sesEmail.createIdentity || domain === undefined) {
      throw new Error("EmailStack requires sesEmail.createIdentity and sesEmail.verifiedDomain.");
    }

    const identity = sesEmail.hostedZoneId
      ? ses.Identity.publicHostedZone(
          route53.PublicHostedZone.fromPublicHostedZoneAttributes(this, "HostedZone", {
            hostedZoneId: sesEmail.hostedZoneId,
            zoneName: domain,
          }),
        )
      : ses.Identity.domain(domain);

    this.identity = new ses.EmailIdentity(this, "SesIdentity", { identity });
    this.identity.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // Retain the DKIM records with the identity. Otherwise deleting this stack
    // (or a zone change) would delete them while the identity stays, and SES
    // would later fail DKIM for an identity Cognito may still be using.
    for (const child of this.identity.node.children) {
      if (child instanceof route53.CfnRecordSet) child.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }

    new CfnOutput(this, "SesIdentityName", {
      value: domain,
      description: "SES domain identity used by Cognito",
    });
    if (!sesEmail.hostedZoneId) {
      const tokens = [
        [this.identity.dkimDnsTokenName1, this.identity.dkimDnsTokenValue1],
        [this.identity.dkimDnsTokenName2, this.identity.dkimDnsTokenValue2],
        [this.identity.dkimDnsTokenName3, this.identity.dkimDnsTokenValue3],
      ] as const;
      tokens.forEach(([name, value], index) => {
        new CfnOutput(this, `DkimRecord${index + 1}`, {
          value: `${name} CNAME ${value}`,
          description: `DKIM CNAME record ${index + 1} to add at your DNS provider`,
        });
      });
    }
  }
}
