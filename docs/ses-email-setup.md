# Custom Domain & SES Email Setup

## Overview

WREN can send Cognito email (verification codes and password resets) through Amazon SES instead of Cognito's built-in sender. The built-in sender is limited to about **50 emails per day** per AWS account.

This is optional. If you don't have a domain, skip this guide: WREN works on Cognito's default sender, with the daily limit.

> **Status:** the SES path has unit and workflow tests but has not yet been run end to end against a real SES identity. Test it in a non-production environment first, and report anything that doesn't match this guide.

## Current state

A deployment that follows the [deployment guide](./deployment-guide.md) without the `WREN_SES_*` variables uses Cognito's default sender. Every signup and every password reset counts toward the 50 emails a day, so at most about 50 new users can sign up per day, fewer if people also reset passwords.

Moving to SES replaces that limit with your SES account's sending quota. AWS sets the quota when it grants SES production access and can raise it on request. The quota varies by account; the deploy prints it, and you can check it in **SES console → Account dashboard**.

## Domain setup

SES only sends from a domain or address you have proved you own. You prove a domain with DNS records, so you need a domain before you can set up SES. The sender address will be at that domain, for example `no-reply@mail.example.ca`.

Don't use a personal mailbox, such as your own work email, as the sender. Every signup code would come from it, and replies would land in it.

WREN's frontend custom domain (`WREN_CUSTOM_DOMAIN`) is a separate setting. You can use the same domain for both, but neither depends on the other. See [Serving the frontend on a custom domain](./deployment-guide.md#serving-the-frontend-on-a-custom-domain).

### Register a domain (if you don't have one)

You can register a domain in the same AWS account through Route 53:

1. Open **Route 53 → Registered domains → Register domains**.
2. Search for a name, for example `example.ca`, and choose a TLD (`.com`, `.ca`, and so on). Prices vary by TLD.
3. Fill in the registrant contact details and complete the purchase.
4. Route 53 creates a public hosted zone for the domain and points the domain's name servers at it.

Registration is usually immediate for `.com` and `.ca`, but some TLDs take up to 3 days. Once it's done, skip to [Get the hosted zone ID](#get-the-hosted-zone-id).

> Some AWS organizations block domain registration with a service control policy. If the console refuses, ask your AWS administrator, or use a subdomain of a domain your organization already owns.

### Use a subdomain of an existing domain

If your organization owns a domain (for example `example.ca`) and will give you a subdomain (for example `wren.example.ca`), you have two choices:

- **Delegate the subdomain to Route 53** (follow the steps below). WREN can then write the DKIM records itself and SES verifies on its own.
- **Keep DNS with your organization.** WREN creates the identity and prints three records for your DNS administrator to add. See [Alternative: DNS outside Route 53](#alternative-dns-outside-route-53).

### Create a Route 53 hosted zone

1. Open **Route 53 → Hosted zones → Create hosted zone**.
2. Enter the **full** subdomain name, for example `wren.example.ca`. Choose **Public hosted zone**.
3. Open the new zone. The **NS** record lists four name servers. Send them to your domain's DNS administrator.

> **What to tell your admin:** "Please add an NS record for `wren.example.ca` pointing to these four name servers: [paste the four values]. This delegates DNS for the subdomain to our AWS account."
>
> **What happens next:** once the admin adds the NS record and it propagates (5 minutes to 48 hours), Route 53 answers for the subdomain and WREN can create the SES records in it.
>
> **How to check it worked:** run `nslookup -type=NS wren.example.ca`. When it returns the four Route 53 name servers, delegation is complete.

### Get the hosted zone ID

```bash
aws route53 list-hosted-zones-by-name --dns-name wren.example.ca --query "HostedZones[0].Id" --output text
```

The output looks like `/hostedzone/Z0123456789ABCDEFGHIJ`. Use only the part after `/hostedzone/`.

## First-time setup (new environment)

Unlike some projects, WREN does this in one command. `npm run deploy` creates the SES identity, waits for it to verify, and only then switches Cognito to SES. If something isn't ready, it pauses with exit code 3 and tells you what to do; rerun the same command afterwards.

### Step 1: Request SES production access (one time per account and Region)

New AWS accounts start in the SES sandbox, where SES only delivers to verified addresses. Cognito couldn't email new users, so the deploy won't switch to SES until production access is granted. Request it first, because approval can take a day.

Go to **SES console → Account dashboard → Request production access** in the deployment Region (default `ca-central-1`):

- Mail type: **Transactional**
- Website URL: your WREN URL
- Use case: "Account verification codes and password reset codes for a university writing-feedback application. Recipients are users who signed up themselves. Bounces and complaints are handled through the SES account-level suppression list."

Check the status with:

```bash
aws sesv2 get-account --region ca-central-1 --query "{production: ProductionAccessEnabled, dailyQuota: SendQuota.Max24HourSend}"
```

### Step 2: Deploy with the SES variables

Add these to the [standard deployment variables](./deployment-guide.md#variables-for-the-standard-deployment):

```bash
export WREN_SES_FROM_EMAIL=no-reply@wren.example.ca
export WREN_SES_VERIFIED_DOMAIN=wren.example.ca
export WREN_SES_CREATE_IDENTITY=true
export WREN_SES_HOSTED_ZONE_ID=Z0123456789ABCDEFGHIJ
npm run deploy
```

```powershell
$env:WREN_SES_FROM_EMAIL = "no-reply@wren.example.ca"
$env:WREN_SES_VERIFIED_DOMAIN = "wren.example.ca"
$env:WREN_SES_CREATE_IDENTITY = "true"
$env:WREN_SES_HOSTED_ZONE_ID = "Z0123456789ABCDEFGHIJ"
npm run deploy
```

During the `foundations` stage the deploy:

1. Checks the hosted zone is public and named exactly `WREN_SES_VERIFIED_DOMAIN`.
2. Deploys the `${stackPrefix}-Email` stack, which creates the SES domain identity and three DKIM records in the zone.
3. Saves the settings to the SSM parameter `/${stackPrefix}/auth/ses-email`.
4. Waits up to 10 minutes for SES to show the domain as verified.
5. Checks SES production access.
6. Deploys the `Cognito` stack with SES as the sender.

You should see `SES identity ... verified; 24-hour send quota ...` and then `Cognito email: SES sender ...`.

### Step 3: If the deploy pauses

- **`... is not verified yet`:** DKIM can take longer than 10 minutes, rarely up to 72 hours. Check **SES console → Verified identities**, and rerun `npm run deploy` when the identity shows **Verified** and DKIM shows **Successful**.
- **`... is still in the sandbox`:** wait for production access (Step 1), then rerun.
- **`... already exists ... but is not managed by ${stackPrefix}-Email`:** see [Troubleshooting](#ses-identity--already-exists--but-is-not-managed-by-stackprefix-email).

The settings were saved in Step 2, so reruns don't need the `WREN_SES_*` variables.

To deploy on Cognito's default sender while you wait, rerun with `WREN_SES_FROM_EMAIL=none`. Unsetting the variable isn't enough: once Step 2 has saved the settings, the deploy reuses them and pauses again. Turning SES back on later means setting the `WREN_SES_*` variables again.

### Step 4: Verify

1. **Cognito console → User pools → `<stackPrefix>-pool` → Authentication methods → Email configuration** shows **Send email from Amazon SES** with your address.
2. Sign up with a test account in an allowed domain and confirm the code arrives from your sender.
3. In the email's headers, check for `dkim=pass` for your domain.

## Variables

| Variable | Default | Description | Required |
| -------- | ------- | ----------- | -------- |
| `WREN_SES_FROM_EMAIL` | unset | Sender address, for example `no-reply@wren.example.ca`. Turns SES on. `none` switches back to Cognito's default sender and deletes the saved settings. | Yes (for SES) |
| `WREN_SES_VERIFIED_DOMAIN` | unset | The SES domain identity. Must equal the domain of `WREN_SES_FROM_EMAIL`. | Yes, when WREN creates the identity |
| `WREN_SES_CREATE_IDENTITY` | `false` | `true` to create the identity in the `${stackPrefix}-Email` stack. | No |
| `WREN_SES_HOSTED_ZONE_ID` | unset | Public Route 53 zone named exactly `WREN_SES_VERIFIED_DOMAIN`, in the same account. WREN writes the DKIM records to it. Requires `WREN_SES_CREATE_IDENTITY=true`. | No |
| `WREN_SES_REGION` | `WREN_REGION` | SES Region holding an identity you created yourself. When WREN creates the identity, leave it unset. | No |

The values are validated before any AWS call and saved to SSM, so you set them once.

## Day-to-day deployment

After the first setup, deploy as usual. The `WREN_SES_*` variables are **not** needed on later deploys:

```bash
npm run deploy
```

The deploy reads the saved settings from `/${stackPrefix}/auth/ses-email`, checks the identity is still verified, and keeps Cognito on SES. Forgetting the variables does not switch Cognito back to the 50/day sender, and no deploy deletes the SES identity.

`npm run disarm` never changes the email sender. It redeploys only the Compute stack, so Cognito and the `Email` stack stay as the last `npm run deploy` left them. It ignores any `WREN_SES_*` variables; only `npm run deploy` changes the sender.

Set the variables again only to change the settings.

## What gets created

| Resource | Stack | Purpose |
| -------- | ----- | ------- |
| `AWS::SES::EmailIdentity` | `${stackPrefix}-Email` | Domain identity with DKIM. Retained if the stack is deleted or the domain changes. |
| 3 Route 53 CNAME records | `${stackPrefix}-Email` | DKIM keys, only when `WREN_SES_HOSTED_ZONE_ID` is set. Retained with the identity, so SES keeps passing DKIM if the stack is deleted. |
| SSM parameter `/${stackPrefix}/auth/ses-email` | written by `npm run deploy` | Saved SES settings |
| User pool email configuration | `${stackPrefix}-Cognito` | `EmailSendingAccount=DEVELOPER`, sender `"<WREN_APP_NAME> <WREN_SES_FROM_EMAIL>"` |
| Cognito service-linked role | created by Cognito | Lets Cognito send through SES. The deploying role needs `iam:CreateServiceLinkedRole`; the default CDK bootstrap role has it. |

The `Email` stack exists only while `WREN_SES_CREATE_IDENTITY=true`.

## How it works

- Cognito sends all its emails (verification codes, password resets) through SES.
- Emails come from `WREN_SES_FROM_EMAIL`, with `WREN_APP_NAME` as the sender name.
- DKIM signatures let receiving servers confirm the email came from your domain, which keeps it out of spam.
- No WREN Lambda calls SES directly. All email is sent by Cognito.

## Changing or removing the sender

- **Change the domain:** set the new values and run `npm run deploy`. WREN creates the new identity; the old one is retained, not deleted.
- **Switch back to Cognito's sender:** run `npm run deploy` with `WREN_SES_FROM_EMAIL=none`. Cognito returns to the 50/day limit and the saved settings are deleted. The SES identity and the `Email` stack stay. Deleting the `Email` stack leaves the identity and its DKIM records in place; delete them in the SES and Route 53 consoles if you no longer need them.
- **Turn WREN-created SES back on after deleting the `Email` stack:** the identity still exists, and CloudFormation can't take it over, so the deploy pauses. Use it as an existing identity instead: set `WREN_SES_FROM_EMAIL` and `WREN_SES_VERIFIED_DOMAIN`, with `WREN_SES_CREATE_IDENTITY=false` and no hosted zone ID.

`npm run undeploy` never deletes the `Email` stack, the identity, or its DKIM records. It lists all three in its retained-resources manifest.

## Troubleshooting

### `Route 53 hosted zone ... was not found` or `... must be the public zone named exactly ...`

`WREN_SES_HOSTED_ZONE_ID` must be a public zone in the deploying account whose name exactly equals the domain. For a subdomain, use a zone for the subdomain itself, not the parent domain's zone. To add the DKIM records yourself instead, rerun with `WREN_SES_FROM_EMAIL`, `WREN_SES_VERIFIED_DOMAIN` and `WREN_SES_CREATE_IDENTITY=true` set and `WREN_SES_HOSTED_ZONE_ID` unset. Setting the variables again is needed because just unsetting the zone ID would reuse the saved settings, zone ID included.

### `SES identity ... is not verified yet`

Wait longer; DKIM propagation can take up to 72 hours in rare cases. If you're adding the records yourself, check them with `nslookup -type=CNAME <token>._domainkey.<domain>`.

### `... is still in the sandbox` / emails only reach some addresses

The SES account is still in the sandbox, which only delivers to verified addresses. Request production access from the SES console. To deploy meanwhile, rerun with `WREN_SES_FROM_EMAIL=none`. Unsetting it isn't reliable, because it reuses any SES settings an earlier run saved.

### `SES identity ... already exists ... but is not managed by ${stackPrefix}-Email`

`WREN_SES_CREATE_IDENTITY=true` was set for a domain that already has an SES identity, created by hand or kept from an earlier, deleted `Email` stack. CloudFormation can't take over an existing identity. Rerun with `WREN_SES_FROM_EMAIL` and `WREN_SES_VERIFIED_DOMAIN` set and `WREN_SES_CREATE_IDENTITY=false` to use it as it is.

### `${stackPrefix}-Email is UPDATE_ROLLBACK_FAILED` (or another in-progress or failed state)

The deploy won't update an `Email` stack that is mid-update or stuck. Check its events in the CloudFormation console, resolve it (for example with **Continue update rollback**), and rerun.

### `SES identity ... does not exist in <region>`

You're using an identity you created yourself, and it's in a different Region or wasn't created. Create it, set `WREN_SES_REGION` to its Region, or use `WREN_SES_CREATE_IDENTITY=true`.

### `WREN_SES_FROM_EMAIL must be an address in WREN_SES_VERIFIED_DOMAIN`

The sender's domain must match exactly. `no-reply@wren.example.ca` matches `wren.example.ca`, not `example.ca`.

### CloudFormation error on the `Cognito` stack about the email configuration or a service-linked role

The deploying role lacks `iam:CreateServiceLinkedRole`, or the SES Region isn't supported for your user pool's Region. Check the CloudFormation events for the exact message.

### Emails stop arriving after working

Check **SES console → Account dashboard** for a sending pause, high bounce or complaint rates, or a reached daily quota. Addresses that hard-bounce go on the SES suppression list.

---

## Alternative: DNS outside Route 53

Use this if your organization manages DNS itself (for example university DNS) and won't delegate a subdomain to Route 53.

### Option 1: WREN creates the identity, your DNS admin adds the records

Deploy with the same variables as [Step 2](#step-2-deploy-with-the-ses-variables), but **without** `WREN_SES_HOSTED_ZONE_ID`:

```bash
export WREN_SES_FROM_EMAIL=no-reply@wren.example.ca
export WREN_SES_VERIFIED_DOMAIN=wren.example.ca
export WREN_SES_CREATE_IDENTITY=true
npm run deploy
```

The deploy creates the identity and pauses, printing three CNAME records. They're also in the `${stackPrefix}-Email` stack outputs (`DkimRecord1` to `DkimRecord3`). Send them to your DNS administrator:

| Name | Type | Value |
| ---- | ---- | ----- |
| `<token>._domainkey.wren.example.ca` | CNAME | `<token>.dkim.amazonses.com` |

Once SES shows the domain as **Verified**, rerun `npm run deploy`.

### Option 2: create the identity yourself

Use this if the identity already exists, or if you want to verify a single address instead of a domain. A single address needs no DNS work, only a click on the link AWS emails to it, but without DKIM for your domain its emails are more likely to land in spam.

1. **SES console → Verified identities → Create identity**, in the deployment Region. Choose **Domain** or **Email address**.
2. For a domain, send the three DKIM CNAME records to your DNS administrator. For an address, open the verification link.
3. When the identity shows **Verified**, deploy without `WREN_SES_CREATE_IDENTITY`:

   ```bash
   export WREN_SES_FROM_EMAIL=no-reply@wren.example.ca
   export WREN_SES_VERIFIED_DOMAIN=wren.example.ca   # omit when you verified a single address
   npm run deploy
   ```

WREN never manages an identity you created this way.

---

## Direct `cdk deploy`

Plain `cdk` commands don't read `WREN_SES_*` or the saved SSM parameter. Pass the settings as context on every `cdk deploy` that includes the `Cognito` stack:

```bash
npx cdk deploy wren-dev-Cognito \
  -c sesFromEmail=no-reply@wren.example.ca \
  -c sesVerifiedDomain=wren.example.ca \
  -c sesCreateIdentity=true \
  -c sesHostedZoneId=Z0123456789ABCDEFGHIJ
```

A direct deploy doesn't wait for SES verification. Deploy `wren-dev-Email` first, wait for **Verified**, then deploy `wren-dev-Cognito`.

> **Warning:** a direct `cdk deploy` without `-c sesFromEmail` switches Cognito back to its default sender. This applies to `Cognito` itself and to any stack that deploys it as a dependency: `Compute`, `Api`, `Amplify`, and `--all`. It doesn't delete the identity, and the next `npm run deploy` restores SES. To avoid retyping the keys, add them to your user-level `~/.cdk.json` (Windows: `%USERPROFILE%\.cdk.json`), as described for [`allowedEmailDomains`](./deployment-guide.md#restricting-signup-to-email-domains). `"sesCreateIdentity": true` works there as a JSON boolean or the string `"true"`.

The CI/CD pipeline deploys only the `Compute` stack, so it never changes the Cognito email setting.

## Files

| File | SES-related content |
| ---- | ------------------- |
| `cdk/lib/sesEmail.ts` | Parses and validates the SES settings |
| `cdk/lib/config.ts` | Reads the `ses*` CDK context; SSM parameter name |
| `cdk/lib/stacks/EmailStack.ts` | Creates the SES identity and DKIM records |
| `cdk/lib/stacks/CognitoStack.ts` | Points the user pool at SES |
| `cdk/bin/wren.ts` | Adds the `Email` stack when `sesCreateIdentity=true` |
| `cdk/scripts/operations/config.ts` | Reads the `WREN_SES_*` variables |
| `cdk/scripts/operations/deployWorkflow.ts` | Creates, waits for, and checks the identity; saves the settings |

## Glossary

- **Domain:** a name like `wren-writing.ca` or `wren.example.ca`. You either register one or use a subdomain of one your organization owns.
- **Hosted zone:** a Route 53 container for a domain's DNS records.
- **NS (name server) records:** tell the internet which DNS servers answer for a domain. A new hosted zone comes with four.
- **Delegation:** the parent domain's DNS adds NS records pointing a subdomain at Route 53, which lets Route 53 manage the subdomain.
- **SES (Simple Email Service):** AWS's email sending service. Cognito uses it to send verification and password-reset emails from your domain.
- **SES identity:** a domain or address you've proved you own. SES only sends from verified identities.
- **DKIM:** a signature added to each email so receiving servers can confirm it came from your domain. SES publishes the keys in three CNAME records.
- **SES sandbox:** the starting state of an SES account. It only sends to verified addresses until production access is granted.

## References

- [Email settings for Amazon Cognito user pools](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html)
- [Integrate Amazon SES with Amazon Cognito (AWS re:Post)](https://repost.aws/knowledge-center/cognito-user-pool-ses-integration)
