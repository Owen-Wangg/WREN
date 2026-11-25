/**
 * Workflow-level SES tests: drive DeployWorkflow through a fake command runner
 * and assert the AWS/CDK commands it issues, in order.
 */
import { newCheckpoint } from "../scripts/operations/checkpoint.js";
import { parseDeploymentConfig } from "../scripts/operations/config.js";
import { cdkDeployArgs, DeployWorkflow } from "../scripts/operations/deployWorkflow.js";
import { ActionRequiredError } from "../scripts/operations/errors.js";
import { CommandError, type CommandResult, type CommandSpec } from "../scripts/operations/runner.js";

const SENDER = "no-reply@mail.example.ca";
const DOMAIN = "mail.example.ca";
const SES_PARAM = "/wren-dev/auth/ses-email";
const BASE_ENV = {
  WREN_ALLOWED_EMAIL_DOMAINS: "example.ca",
  WREN_ENABLE_AMPLIFY: "false",
  WREN_ENABLE_CICD: "false",
  WREN_ENGINE_IMAGE_TAG: "src-abc",
};
const NOT_FOUND = "An error occurred (ParameterNotFound) when calling the GetParameter operation:";

type AwsHandler = (args: readonly string[]) => unknown;

/**
 * Fake runner. AWS calls are answered by `handlers["<service> <operation>"]`
 * (a missing handler is a not-found error); CDK calls succeed. Every call is
 * recorded as "aws <args>" or "cdk <args>".
 */
function fakeRunner(handlers: Record<string, AwsHandler>) {
  const calls: string[] = [];
  const run = (spec: CommandSpec): Promise<CommandResult> => {
    const args = spec.args ?? [];
    const ok = (stdout: string) => Promise.resolve({ exitCode: 0, stdout, stderr: "", durationMs: 0 });
    if (spec.executable !== "aws") {
      calls.push(`cdk ${args.slice(1).join(" ")}`);
      return ok("");
    }
    const end = args.indexOf("--region");
    const command = end === -1 ? args : args.slice(0, end);
    calls.push(`aws ${command.join(" ")}`);
    const handler = handlers[`${command[0]} ${command[1]}`];
    const result = handler?.(command);
    if (result === undefined) {
      // No handler, or a handler returning undefined: the resource is absent.
      return Promise.reject(new CommandError(spec, { exitCode: 254, stdout: "", stderr: NOT_FOUND, durationMs: 0 }));
    }
    return ok(JSON.stringify(result));
  };
  return { calls, run };
}

/** Build a workflow ready to run its foundations-stage SES step. */
function workflow(env: Record<string, string>, handlers: Record<string, AwsHandler>) {
  const config = parseDeploymentConfig({ ...BASE_ENV, ...env });
  const runner = fakeRunner(handlers);
  const wf = new DeployWorkflow(config, "/repo", runner);
  const internals = wf as unknown as {
    checkpoint: unknown;
    resolveSesEmail(persist: boolean): Promise<void>;
    sesEmail: unknown;
  };
  internals.checkpoint = newCheckpoint("deploy", config, "123456789012");
  return { wf, internals, calls: runner.calls };
}

const savedParam = (value: unknown): AwsHandler => () => ({ Parameter: { Value: JSON.stringify(value) } });
const verified: AwsHandler = () => ({ IdentityType: "DOMAIN", VerifiedForSendingStatus: true });
const production: AwsHandler = () => ({ ProductionAccessEnabled: true, SendingEnabled: true });
const sandbox: AwsHandler = () => ({ ProductionAccessEnabled: false, SendingEnabled: true });
const index = (calls: readonly string[], prefix: string) => calls.findIndex((call) => call.startsWith(prefix));

describe("resolveSesEmail", () => {
  it("uses Cognito's default sender when nothing is set or saved", async () => {
    const { internals, calls } = workflow({}, {});
    await internals.resolveSesEmail(true);
    expect(internals.sesEmail).toBeUndefined();
    expect(calls).toEqual([`aws ssm get-parameter --name ${SES_PARAM}`]);
  });

  it("verifies an existing identity, then saves the settings", async () => {
    const { internals, calls } = workflow(
      { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN },
      { "sesv2 get-email-identity": verified, "sesv2 get-account": production, "ssm put-parameter": () => ({}) },
    );
    await internals.resolveSesEmail(true);
    expect(internals.sesEmail).toEqual({ fromEmail: SENDER, verifiedDomain: DOMAIN });
    expect(index(calls, "aws sesv2 get-account")).toBeGreaterThanOrEqual(0);
    expect(index(calls, "aws sesv2 get-account")).toBeLessThan(index(calls, "aws ssm put-parameter"));
    expect(calls.some((call) => call.startsWith("cdk"))).toBe(false);
  });

  it("does not save an existing identity that fails verification", async () => {
    const { internals, calls } = workflow(
      { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN },
      { "sesv2 get-email-identity": verified, "sesv2 get-account": sandbox },
    );
    await expect(internals.resolveSesEmail(true)).rejects.toBeInstanceOf(ActionRequiredError);
    expect(index(calls, "aws ssm put-parameter")).toBe(-1);
  });

  it("reuses saved settings when WREN_SES_* is unset, without rewriting them", async () => {
    const { internals, calls } = workflow({}, {
      "ssm get-parameter": savedParam({ fromEmail: SENDER, verifiedDomain: DOMAIN }),
      "sesv2 get-email-identity": verified,
      "sesv2 get-account": production,
    });
    await internals.resolveSesEmail(true);
    expect(internals.sesEmail).toEqual({ fromEmail: SENDER, verifiedDomain: DOMAIN });
    expect(index(calls, "aws ssm put-parameter")).toBe(-1);
  });

  it("deletes saved settings for WREN_SES_FROM_EMAIL=none", async () => {
    const { internals, calls } = workflow({ WREN_SES_FROM_EMAIL: "none" }, {
      "ssm get-parameter": savedParam({ fromEmail: SENDER }),
      "ssm delete-parameter": () => ({}),
    });
    await internals.resolveSesEmail(true);
    expect(internals.sesEmail).toBeUndefined();
    expect(calls).toContain(`aws ssm delete-parameter --name ${SES_PARAM}`);
  });

  it("creates the identity: preflight, deploy Email, save, then verify", async () => {
    const { internals, calls } = workflow(
      { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN, WREN_SES_CREATE_IDENTITY: "true" },
      {
        // No identity yet for the preflight; verified once the stack exists.
        "sesv2 get-email-identity": () => (calls.some((call) => call.startsWith("cdk")) ? verified([]) : undefined),
        "sesv2 get-account": production,
        "ssm put-parameter": () => ({}),
      },
    );
    await internals.resolveSesEmail(true);
    const preflight = index(calls, "aws cloudformation describe-stacks --stack-name wren-dev-Email");
    const deploy = index(calls, "cdk deploy wren-dev-Email");
    const save = index(calls, "aws ssm put-parameter");
    const verify = index(calls, "aws sesv2 get-account");
    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeLessThan(deploy);
    expect(deploy).toBeLessThan(save);
    expect(save).toBeLessThan(verify);
    expect(calls[deploy]).toContain("sesCreateIdentity=true");
  });

  it("does not deploy the Email stack over an identity it doesn't own", async () => {
    const { internals, calls } = workflow(
      { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN, WREN_SES_CREATE_IDENTITY: "true" },
      { "sesv2 get-email-identity": verified },
    );
    await expect(internals.resolveSesEmail(true)).rejects.toThrow("CloudFormation cannot adopt it");
    expect(index(calls, "cdk deploy")).toBe(-1);
    expect(index(calls, "aws ssm put-parameter")).toBe(-1);
  });

  it("dry run reports a pause but writes and deploys nothing", async () => {
    const { internals, calls } = workflow(
      { WREN_SES_FROM_EMAIL: SENDER, WREN_SES_VERIFIED_DOMAIN: DOMAIN },
      { "sesv2 get-email-identity": verified, "sesv2 get-account": sandbox },
    );
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await internals.resolveSesEmail(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("would pause here"));
    } finally {
      warn.mockRestore();
    }
    expect(calls.some((call) => /put-parameter|delete-parameter|^cdk/.test(call))).toBe(false);
  });
});

describe("disarm and SES", () => {
  it("deploys Compute only, without reading or applying SES settings", async () => {
    const { wf, calls } = workflow({}, {
      // Saved create-identity settings that a full redeploy would apply.
      "ssm get-parameter": (args) =>
        args.includes(SES_PARAM)
          ? { Parameter: { Value: JSON.stringify({ fromEmail: SENDER, verifiedDomain: DOMAIN, createIdentity: true }) } }
          : { Parameter: { Value: "subject-123" } },
      "ssm put-parameter": () => ({}),
      "ssm delete-parameter": () => ({}),
      "lambda get-function-configuration": () => ({ Environment: { Variables: {} } }),
    });
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await wf.disarmAdministratorBootstrap();
    } finally {
      log.mockRestore();
    }
    const deploys = calls.filter((call) => call.startsWith("cdk deploy"));
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toMatch(/^cdk deploy wren-dev-Compute /);
    expect(deploys[0]).toContain("--exclusively");
    expect(deploys[0]).not.toContain("ses");
    expect(calls).not.toContain(`aws ssm get-parameter --name ${SES_PARAM}`);
  });
});

describe("cdkDeployArgs", () => {
  it("adds --exclusively only when asked", () => {
    expect(cdkDeployArgs(["s"], ["-c", "a=b"], "never")).toEqual(["deploy", "s", "-c", "a=b", "--require-approval", "never"]);
    expect(cdkDeployArgs(["s"], [], "never", { exclusively: true })).toContain("--exclusively");
  });
});
