import { AwsCli } from "../scripts/operations/awsCli.js";
import { CommandError, type CommandResult, type CommandSpec } from "../scripts/operations/runner.js";

/** Runner that fails every command with the given AWS CLI stderr. */
function failingRunner(stderr: string) {
  return {
    run: (spec: CommandSpec): Promise<CommandResult> =>
      Promise.reject(
        new CommandError(spec, { exitCode: 254, stdout: "", stderr, durationMs: 0 }),
      ),
  };
}

describe("AwsCli.tryJson", () => {
  // Real stderr captured from the AWS CLI against a live account.
  it.each([
    [
      "SSM ParameterNotFound (no message text)",
      "aws: [ERROR]: An error occurred (ParameterNotFound) when calling the GetParameter operation:",
    ],
    [
      "SES NotFoundException",
      "aws: [ERROR]: An error occurred (NotFoundException) when calling the GetEmailIdentity operation: Email identity <x.example.ca> does not exist.",
    ],
    [
      "Route 53 NoSuchHostedZone",
      "aws: [ERROR]: An error occurred (NoSuchHostedZone) when calling the GetHostedZone operation: No hosted zone found with ID: Z0000000000000000000",
    ],
  ])("treats %s as absent", async (_name, stderr) => {
    const aws = new AwsCli("ca-central-1", undefined, failingRunner(stderr));
    await expect(aws.tryJson(["ssm", "get-parameter", "--name", "/x"])).resolves.toBeUndefined();
  });

  it("still throws on other errors", async () => {
    const aws = new AwsCli(
      "ca-central-1",
      undefined,
      failingRunner("aws: [ERROR]: An error occurred (AccessDeniedException) when calling the GetParameter operation: not authorized"),
    );
    await expect(aws.tryJson(["ssm", "get-parameter", "--name", "/x"])).rejects.toBeInstanceOf(CommandError);
  });
});
