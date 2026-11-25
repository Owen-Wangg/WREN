import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";

import { resolveAppConfig } from "../lib/config.js";
import { parseSesEmailConfig, sesIdentityName, type SesEmailConfig } from "../lib/sesEmail.js";
import { CognitoStack } from "../lib/stacks/CognitoStack.js";
import { EmailStack } from "../lib/stacks/EmailStack.js";
import { configFingerprint } from "../scripts/operations/checkpoint.js";
import { parseDeploymentConfig } from "../scripts/operations/config.js";
import {
  assertEmailStackDeployable,
  cdkContextArgs,
  loadSesEmailSettings,
  verifySesEmailIdentity,
} from "../scripts/operations/deployWorkflow.js";
import type { StackSummary } from "../scripts/operations/discovery.js";
import { ActionRequiredError } from "../scripts/operations/errors.js";
import { testConfig } from "./helpers.js";

const NAMES = {
  fromEmail: "from",
  verifiedDomain: "domain",
  region: "region",
  createIdentity: "create",
  hostedZoneId: "zone",
};
const SENDER = "no-reply@mail.example.ca";
const DOMAIN = "mail.example.ca";
const BASE_ENV = {
  WREN_ALLOWED_EMAIL_DOMAINS: "example.ca",
  WREN_ENABLE_AMPLIFY: "false",
  WREN_ENABLE_CICD: "false",
};
const SES_ENV = { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN };

/** Fake AwsCli: responses keyed by "<service> <operation>"; missing keys are "not found". */
function fakeAws(responses: Record<string, unknown>) {
  const calls: (readonly string[])[] = [];
  const lookup = (args: readonly string[]) => {
    calls.push(args);
    return responses[`${args[0]} ${args[1]}`];
  };
  return {
    calls,
    tryJson: <T>(args: readonly string[]) => Promise.resolve(lookup(args) as T | undefined),
    json: <T>(args: readonly string[]) => {
      const value = lookup(args);
      return value === undefined
        ? Promise.reject(new Error(`unexpected ${args.join(" ")}`))
        : Promise.resolve(value as T);
    },
  };
}

describe("parseSesEmailConfig", () => {
  const parse = (raw: Parameters<typeof parseSesEmailConfig>[0]) =>
    parseSesEmailConfig(raw, NAMES, "ca-central-1");

  it("returns undefined when no sender is set", () => {
    expect(parse({})).toBeUndefined();
    expect(parse({ fromEmail: "  " })).toBeUndefined();
  });

  it("accepts an address identity and a domain identity", () => {
    expect(parse({ fromEmail: SENDER })).toEqual({ fromEmail: SENDER });
    expect(parse({ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: "true", hostedZoneId: "Z0123ABC" }))
      .toEqual({ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true, hostedZoneId: "Z0123ABC" });
  });

  it("accepts createIdentity as a boolean (SSM JSON round-trip)", () => {
    expect(parse({ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true })?.createIdentity).toBe(true);
    expect(parse({ fromEmail: SENDER, createIdentity: false })?.createIdentity).toBeUndefined();
  });

  it.each([
    [{ verifiedDomain: DOMAIN }, "require from"],
    [{ fromEmail: "not-an-email" }, "ASCII email"],
    [{ fromEmail: "a@other.ca", verifiedDomain: DOMAIN }, "must be an address in"],
    [{ fromEmail: SENDER, verifiedDomain: "Mail.Example.ca" }, "lowercase hostname"],
    [{ fromEmail: SENDER, region: "canada" }, "valid AWS region"],
    [{ fromEmail: SENDER, createIdentity: "true" }, "requires domain"],
    [{ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: "true", region: "us-east-1" }, "deployment Region"],
    [{ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: "yes" }, "exactly 'true' or 'false'"],
    [{ fromEmail: SENDER, verifiedDomain: DOMAIN, hostedZoneId: "Z0123ABC" }, "requires create=true"],
    [{ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: "true", hostedZoneId: "/hostedzone/Z1" }, "hosted zone ID"],
  ])("rejects %j", (raw, message) => {
    expect(() => parse(raw)).toThrow(message);
  });

  it("names the identity Cognito sends through", () => {
    expect(sesIdentityName({ fromEmail: SENDER })).toBe(SENDER);
    expect(sesIdentityName({ fromEmail: SENDER, verifiedDomain: DOMAIN })).toBe(DOMAIN);
  });
});

describe("WREN_SES_* deploy settings", () => {
  it("is absent by default and 'none' is a sentinel", () => {
    expect(parseDeploymentConfig(BASE_ENV).sesEmail).toBeUndefined();
    expect(parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "None" }).sesEmail).toBe("none");
  });

  it("rejects 'none' combined with other SES variables", () => {
    expect(() => parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "none", WREN_SES_CREATE_IDENTITY: "true" }))
      .toThrow("cannot be combined");
  });

  it("passes every set value to CDK as context, and nothing when off", () => {
    const config = parseDeploymentConfig({
      ...BASE_ENV, ...SES_ENV, WREN_SES_CREATE_IDENTITY: "true", WREN_SES_HOSTED_ZONE_ID: "Z0123ABC",
    });
    const ses = config.sesEmail as SesEmailConfig;
    const args = cdkContextArgs(config, "tag", false, undefined, "managed", ses);
    expect(args.filter((arg) => arg.startsWith("ses"))).toEqual([
      `sesFromEmail=${SENDER}`, `sesVerifiedDomain=${DOMAIN}`, "sesCreateIdentity=true", "sesHostedZoneId=Z0123ABC",
    ]);
    expect(cdkContextArgs(config, "tag", false).some((arg) => arg.startsWith("ses"))).toBe(false);
  });

  it("keeps SES settings out of the checkpoint fingerprint so reruns can omit them", () => {
    const withSes = parseDeploymentConfig({ ...BASE_ENV, ...SES_ENV, WREN_SES_CREATE_IDENTITY: "true" });
    const withoutSes = parseDeploymentConfig(BASE_ENV);
    const none = parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "none" });
    expect(configFingerprint(withSes)).toBe(configFingerprint(withoutSes));
    expect(configFingerprint(none)).toBe(configFingerprint(withoutSes));
  });
});

describe("ses* CDK context", () => {
  const context = { sesFromEmail: SENDER, sesVerifiedDomain: DOMAIN };

  it("reads the settings, accepting sesCreateIdentity as a JSON boolean", () => {
    expect(resolveAppConfig(new App({ context })).sesEmail).toEqual({ fromEmail: SENDER, verifiedDomain: DOMAIN });
    expect(resolveAppConfig(new App({ context: { ...context, sesCreateIdentity: true } })).sesEmail?.createIdentity)
      .toBe(true);
    expect(resolveAppConfig(new App({ context: { ...context, sesCreateIdentity: "true" } })).sesEmail?.createIdentity)
      .toBe(true);
  });
});

describe("loadSesEmailSettings", () => {
  const saved = { fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true };
  const savedAws = () => fakeAws({ "ssm get-parameter": { Parameter: { Value: JSON.stringify(saved) } } });

  it("prefers WREN_SES_* over the saved settings", async () => {
    const config = parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "other@example.ca" });
    expect(await loadSesEmailSettings(savedAws(), config)).toEqual({ fromEmail: "other@example.ca" });
  });

  it("reuses the saved settings when WREN_SES_* is unset", async () => {
    expect(await loadSesEmailSettings(savedAws(), parseDeploymentConfig(BASE_ENV))).toEqual(saved);
  });

  it("returns none when nothing is saved", async () => {
    expect(await loadSesEmailSettings(fakeAws({}), parseDeploymentConfig(BASE_ENV))).toBeUndefined();
  });

  it("returns none for WREN_SES_FROM_EMAIL=none without reading SSM", async () => {
    const aws = savedAws();
    const config = parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "none" });
    expect(await loadSesEmailSettings(aws, config)).toBeUndefined();
    expect(aws.calls).toHaveLength(0);
  });

  it("ignores WREN_SES_* when useEnv is false (disarm keeps the saved sender)", async () => {
    const config = parseDeploymentConfig({ ...BASE_ENV, WREN_SES_FROM_EMAIL: "none" });
    expect(await loadSesEmailSettings(savedAws(), config, { useEnv: false })).toEqual(saved);
  });

  it("rejects a saved value that is not JSON", async () => {
    const aws = fakeAws({ "ssm get-parameter": { Parameter: { Value: "nope" } } });
    await expect(loadSesEmailSettings(aws, parseDeploymentConfig(BASE_ENV))).rejects.toThrow("not valid JSON");
  });
});

describe("verifySesEmailIdentity", () => {
  const ses: SesEmailConfig = { fromEmail: SENDER, verifiedDomain: DOMAIN };
  const verified = { IdentityType: "DOMAIN", VerifiedForSendingStatus: true };
  const production = { ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 50000 } };

  const pauseMessage = async (responses: Record<string, unknown>, config = ses): Promise<string> => {
    try {
      await verifySesEmailIdentity(fakeAws(responses), config, "ca-central-1");
    } catch (error) {
      expect(error).toBeInstanceOf(ActionRequiredError);
      return (error as Error).message;
    }
    throw new Error("expected a pause");
  };

  it("passes for a verified identity with production access", async () => {
    await expect(verifySesEmailIdentity(
      fakeAws({ "sesv2 get-email-identity": verified, "sesv2 get-account": production }), ses, "ca-central-1",
    )).resolves.toBeUndefined();
  });

  it("pauses for a missing identity, hinting at the domain variable for an address", async () => {
    expect(await pauseMessage({})).toContain("does not exist");
    expect(await pauseMessage({}, { fromEmail: SENDER })).toContain("set WREN_SES_VERIFIED_DOMAIN");
  });

  it("pauses for an unverified domain and lists its DKIM records", async () => {
    const message = await pauseMessage({
      "sesv2 get-email-identity": { IdentityType: "DOMAIN", VerifiedForSendingStatus: false, DkimAttributes: { Tokens: ["abc"] } },
    });
    expect(message).toContain(`abc._domainkey.${DOMAIN} -> abc.dkim.amazonses.com`);
  });

  it("pauses in the sandbox and points at =none, not unsetting the variable", async () => {
    const message = await pauseMessage({
      "sesv2 get-email-identity": verified,
      "sesv2 get-account": { ProductionAccessEnabled: false },
    });
    expect(message).toContain("sandbox");
    expect(message).toContain("WREN_SES_FROM_EMAIL=none");
  });
});

describe("assertEmailStackDeployable", () => {
  const ses: SesEmailConfig = { fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true };
  const stack = (status?: string, disposition: StackSummary["disposition"] = status ? "complete" : "absent") => ({
    stackName: "wren-dev-Email",
    ...(status ? { status } : {}),
    disposition,
    outputs: {},
  });
  const discovery = (summary: StackSummary, physicalId?: string) => ({
    stack: () => Promise.resolve(summary),
    stackResources: () => Promise.resolve(
      physicalId ? [{ logicalId: "SesIdentity", type: "AWS::SES::EmailIdentity", physicalId }] : [],
    ),
  });
  const run = (summary: StackSummary, identityExists: boolean, physicalId?: string) =>
    assertEmailStackDeployable(
      {
        aws: fakeAws(identityExists ? { "sesv2 get-email-identity": { IdentityType: "DOMAIN" } } : {}),
        discovery: discovery(summary, physicalId),
      },
      "wren-dev-Email",
      ses,
      "ca-central-1",
    );

  it("allows a first create and an update of a stack that owns the identity", async () => {
    await expect(run(stack(), false)).resolves.toBeUndefined();
    await expect(run(stack("UPDATE_COMPLETE"), true, DOMAIN)).resolves.toBeUndefined();
  });

  it("pauses when the identity exists outside the stack", async () => {
    await expect(run(stack(), true)).rejects.toThrow("CloudFormation cannot adopt it");
    await expect(run(stack("UPDATE_COMPLETE"), true, "other.example.ca")).rejects.toThrow("not managed by");
  });

  it("pauses when the stack is mid-update or stuck", async () => {
    await expect(run(stack("UPDATE_IN_PROGRESS", "in-progress"), false)).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(run(stack("UPDATE_ROLLBACK_FAILED", "blocked"), false)).rejects.toThrow("UPDATE_ROLLBACK_FAILED");
  });
});

describe("EmailStack", () => {
  const synth = (hostedZoneId?: string) => {
    const sesEmail: SesEmailConfig = {
      fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true, ...(hostedZoneId ? { hostedZoneId } : {}),
    };
    const config = testConfig({ sesEmail });
    return Template.fromStack(new EmailStack(new App(), "wren-test-Email", { env: config.env, config, sesEmail }));
  };

  it("retains the identity and its Route 53 DKIM records", () => {
    const template = synth("Z0123ABC");
    template.hasResource("AWS::SES::EmailIdentity", { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
    const records = Object.values(template.findResources("AWS::Route53::RecordSet"));
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.DeletionPolicy).toBe("Retain");
      expect(record.UpdateReplacePolicy).toBe("Retain");
    }
  });

  it("outputs the DKIM records instead when there is no hosted zone", () => {
    const template = synth();
    template.resourceCountIs("AWS::Route53::RecordSet", 0);
    expect(Object.keys(template.toJSON().Outputs ?? {})).toEqual(
      expect.arrayContaining(["DkimRecord1", "DkimRecord2", "DkimRecord3"]),
    );
  });

  it("refuses to build without createIdentity and a domain", () => {
    const sesEmail: SesEmailConfig = { fromEmail: SENDER };
    const config = testConfig({ sesEmail });
    expect(() => new EmailStack(new App(), "x", { env: config.env, config, sesEmail })).toThrow("requires");
  });
});

describe("CognitoStack email sender", () => {
  const emailConfiguration = (sesEmail?: SesEmailConfig) => {
    const config = testConfig(sesEmail ? { sesEmail } : {});
    const template = Template.fromStack(new CognitoStack(new App(), "wren-test-Cognito", { env: config.env, config }));
    return Object.values(template.findResources("AWS::Cognito::UserPool"))[0]?.Properties?.EmailConfiguration;
  };

  it("keeps Cognito's default sender when SES is off", () => {
    expect(emailConfiguration()).toBeUndefined();
  });

  it("sends through the SES domain identity when configured", () => {
    const config = emailConfiguration({ fromEmail: SENDER, verifiedDomain: DOMAIN });
    expect(config.EmailSendingAccount).toBe("DEVELOPER");
    expect(config.From).toBe(`LEON <${SENDER}>`);
    expect(JSON.stringify(config.SourceArn)).toContain(`:ses:ca-central-1:123456789012:identity/${DOMAIN}`);
  });
});
