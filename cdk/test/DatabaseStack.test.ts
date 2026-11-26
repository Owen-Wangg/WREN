import { Match, Template } from "aws-cdk-lib/assertions";
import { synthStacks } from "./helpers";

/**
 * Security-posture and snapshot tests for `${StackPrefix}-Database`.
 *
 * Validates the at-rest / in-transit protection the persistence base must
 * enforce (Requirements 39.2, 46.3):
 *   - storage encrypted at rest;
 *   - TLS required for all client connections (`rds.force_ssl = 1` + proxy
 *     `RequireTLS`);
 *   - deletion protection on and RETAIN removal/replace policies, so personal
 *     data is never silently destroyed;
 *   - the instance is not publicly accessible.
 */
describe("DatabaseStack", () => {
  const { databaseStack } = synthStacks();
  const template = Template.fromStack(databaseStack);

  it("encrypts RDS storage at rest (REQ 39.2)", () => {
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      StorageEncrypted: true,
    });
  });

  it("enforces TLS via rds.force_ssl on the parameter group (REQ 39.2)", () => {
    template.hasResourceProperties("AWS::RDS::DBParameterGroup", {
      Parameters: Match.objectLike({ "rds.force_ssl": "1" }),
    });
  });

  it("requires TLS on the RDS Proxy (REQ 39.2)", () => {
    template.hasResourceProperties("AWS::RDS::DBProxy", {
      RequireTLS: true,
    });
  });

  it("enables deletion protection on the instance", () => {
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      DeletionProtection: true,
    });
  });

  it("retains the database instance on stack removal/replacement", () => {
    template.hasResource("AWS::RDS::DBInstance", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  it("does not expose the instance publicly", () => {
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      PubliclyAccessible: false,
    });
  });

  it("exports PostgreSQL engine + upgrade logs to CloudWatch (gap 3.3)", () => {
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      EnableCloudwatchLogsExports: Match.arrayWith(["postgresql", "upgrade"]),
    });
  });

  it("bounds the RDS engine log group with a retention (30 days in non-prod)", () => {
    // cloudwatchLogsRetention makes CDK emit a LogRetention custom resource for
    // the auto-created /aws/rds/instance/{id}/postgresql (and upgrade) groups.
    const retentions = template.findResources("Custom::LogRetention");
    const rdsRetentions = Object.values(retentions).filter((r) =>
      JSON.stringify(r.Properties?.LogGroupName ?? "").includes("/aws/rds/instance/"),
    );
    expect(rdsRetentions.length).toBeGreaterThan(0);
    for (const retention of rdsRetentions) {
      expect(retention.Properties?.RetentionInDays).toBe(30);
    }
  });

  it("keeps exporting the RDS admin secret while Compute still imports it", () => {
    const outputs = template.findOutputs("*");
    const exported = Object.values(outputs).some((output) => {
      const exportName = (output as { Export?: { Name?: unknown } }).Export?.Name;
      return (
        typeof exportName === "string" &&
        exportName.includes("DatabaseInstanceSecretAttachment")
      );
    });
    expect(exported).toBe(true);
  });

  it("generates DB credentials into Secrets Manager (never inlined)", () => {
    // dbadmin + 7 app roles.
    template.resourceCountIs("AWS::SecretsManager::Secret", 8);
    const proxies = template.findResources("AWS::RDS::DBProxy");
    const auth = Object.values(proxies)[0]?.Properties?.Auth as unknown[];
    expect(auth).toHaveLength(8);
    // The instance's MasterUserPassword must resolve from the secret, not a
    // plaintext literal — regardless of whether CDK emits a resolve token
    // string or an intrinsic Join.
    const instances = template.findResources("AWS::RDS::DBInstance");
    for (const instance of Object.values(instances)) {
      const password = instance.Properties?.MasterUserPassword;
      expect(JSON.stringify(password)).toContain("secretsmanager");
    }
  });

  it("provisions nothing for the retired wren_audit role", () => {
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toContain("wren_audit");
    expect(json).not.toContain("WrenAudit");
  });

  it("matches the synthesized template snapshot", () => {
    // Lambda asset keys are content hashes of the built bundles, which differ
    // between machines (OS, line endings, esbuild output). Mask them so the
    // snapshot checks the template, not the build host. The migrations
    // fingerprint is line-ending-normalized and stays in the snapshot.
    const masked = JSON.parse(
      JSON.stringify(template.toJSON()).replace(/"[0-9a-f]{64}\.zip"/g, '"<asset-hash>.zip"'),
    ) as unknown;
    expect(masked).toMatchSnapshot();
  });

  it("fingerprints migrations independently of line endings", () => {
    // The snapshot pins the exact value, computed from LF-normalized SQL so it
    // matches on Windows and Linux. A new or changed migration changes it;
    // update the snapshot with `npx jest -u test/DatabaseStack.test.ts`.
    const resources = Object.values(template.findResources("AWS::CloudFormation::CustomResource"));
    const fingerprints = resources
      .map((resource) => resource.Properties?.migrationsFingerprint as string | undefined)
      .filter((value): value is string => typeof value === "string");
    expect(fingerprints).toHaveLength(1);
    expect(fingerprints[0]).toMatch(/^[0-9a-f]{16}$/);
  });
});
