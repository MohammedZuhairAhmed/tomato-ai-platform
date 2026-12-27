# The live demo on AWS

One machine runs the same Compose file as a laptop. A push to `main` goes live by itself:

```
push to main -> CI (lint, tests, secret scan, the whole system in Docker)
             -> images built and pushed to ECR, tagged with the commit
             -> SSM starts deploy.sh on the machine: database saved, one gateway at a time, checks over HTTPS
             -> smoke test over the internet with the real models (about 20 short calls)
```

If a service is not healthy or a check fails, `deploy.sh` starts the release before it again and the workflow turns red. If only the smoke test fails, the new release stays live, because a provider can have a bad minute; look at it.

| File | What it does |
|---|---|
| `platform.yml` | CloudFormation: network, machine, fixed address, rights, image stores, backups, logs, alarms |
| `secrets.sh` | Asks for the provider keys and makes the other passwords. Writes them to the Parameter Store, encrypted |
| `app.env` | Settings that are not secret |
| `deploy.sh` | Runs on the machine. Puts one commit live, or goes back |
| `compose.yml` | Sends the logs to CloudWatch |
| `../../.github/workflows/deploy.yml` | The steps above |
| `../../.github/workflows/uptime.yml` | Asks `/healthz` every 15 minutes. GitHub e-mails you when it fails |

## Who may do what

- **GitHub stores no AWS key.** Each run gets rights for an hour, and only from the `production` environment of this repository. It can push images and start one SSM document, which accepts nothing but a commit id of `main`. It cannot run free commands on the machine or read a secret.
- **The machine** can read `/tomato/*`, pull images, write logs and add backups. Containers cannot get its rights.
- **From the internet** only ports 80 and 443 are open. There is no SSH; for a shell: `aws ssm start-session --target INSTANCE_ID`.

## First setup

You need the AWS CLI (signed in), the GitHub CLI and a public repository. Put a spending limit on your OpenAI and Anthropic accounts first: the test hooks are open to anyone who finds the address.

```bash
export AWS_REGION=ap-south-1; REPO=OWNER/tomato-ai-platform
# Intel: amd64 and m7i-flex.large. ARM: arm64 and t4g.large.
TYPE=m7i-flex.large
IMAGE=$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)
ZONE=$(aws ec2 describe-instance-type-offerings --location-type availability-zone --filters Name=instance-type,Values=$TYPE --query 'InstanceTypeOfferings[0].Location' --output text)

# 1. Write the secrets
infra/aws/secrets.sh

# 2. Make the stack. This starts the costs.
aws cloudformation deploy --stack-name tomato --template-file infra/aws/platform.yml --capabilities CAPABILITY_IAM \
  --parameter-overrides ImageId="$IMAGE" Zone="$ZONE" InstanceType="$TYPE" AlarmEmail=YOU@EXAMPLE.COM \
  GitHubOwner="${REPO%/*}" GitHubRepo="${REPO#*/}" \
  GitHubOwnerId="$(gh api "repos/$REPO" --jq .owner.id)" GitHubRepoId="$(gh api "repos/$REPO" --jq .id)"
aws cloudformation describe-stacks --stack-name tomato --query 'Stacks[0].Outputs' --output table

# 3. Tell GitHub where to deploy. None of these is secret.
gh api -X PUT "repos/$REPO/environments/production" --input - <<< '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
gh api -X POST "repos/$REPO/environments/production/deployment-branch-policies" -f name=main
gh variable set AWS_REGION --body "$AWS_REGION"
gh variable set AWS_ROLE_ARN --body "(DeployRoleArn)"
gh variable set AWS_INSTANCE_ID --body "(InstanceId)"
gh variable set AWS_DEPLOY_DOCUMENT --body "(DeployDocumentName)"
gh variable set SITE_URL --body "(Url)"
# Only for a t4g machine: gh variable set IMAGE_RUNNER --body ubuntu-24.04-arm

# 4. The first deploy. Later ones start by themselves.
gh workflow run deploy.yml && gh run watch
```

- If the account already has the GitHub OIDC provider, add `CreateGitHubProvider=false`.
- Keep the same `ImageId` in later updates of the stack. A new one replaces the machine, and its data goes with it.
- **Address:** without `Domain`, the name is made from the IP address (`1-2-3-4.sslip.io`), a free service that many people share. Let's Encrypt gives such a name a limited number of certificates a week. If the certificate does not come, use `Domain=1-2-3-4.nip.io` or a domain of your own with an A record to `Ip`.

## Costs

On the AWS free plan, `m7i-flex.large` is the allowed machine type with enough memory (December 2026). In Mumbai it costs USD 0.1008 an hour. A public address costs 0.005 an hour, and the disk a few dollars a month. Together that is about USD 2.70 a day, or about 100 from 25 December to 31 January, all taken from the credits.

- **The free plan ends when the credits are used up, and AWS then stops everything.** A new account starts with 100, which is just too little. Each activity under "Explore AWS" in the console adds 20, up to 100 more. They can't be earned any more after advanced features are activated.
- The stack mails at 50% and 90% of `MonthlyBudgetUsd`. An alarm does not stop anything.
- `t4g.large` (ARM) costs less than half, 0.0448 an hour, but was not on the free plan's list. On the paid plan, credits are used first.
- Model calls are paid at OpenAI and Anthropic, not here.

## Every day

| | |
|---|---|
| Logs | CloudWatch, group `/tomato/services`, 14 days. Search for a trace id to follow one request |
| Change a key in the settings | `infra/aws/secrets.sh OPENAI_API_KEYS`, then `gh workflow run deploy.yml` |
| Add a key without a deploy | In the admin app, under Providers. Needs the key pair, once: `infra/aws/secrets.sh PROVIDER_KEYS` (with Node), then a deploy. An existing pair is never replaced. Without it everything else works, and the admin app says that key storage is not set up |
| Go back by hand | `git revert` the commit and push |
| Backups | Every night and before every deploy, in the bucket `BackupBucket`, 14 days |
| Restore | The machine can only add backups, not read them. Make a link with `aws s3 presign` on your computer, open a shell on the machine, download it and use `pg_restore --clean` in the postgres container |

## Take it down (after 31 January 2027)

```bash
aws ec2 modify-instance-attribute --instance-id INSTANCE_ID --no-disable-api-termination
aws cloudformation delete-stack --stack-name tomato
```

The backup bucket stays until you delete it. The parameters under `/tomato/` that `secrets.sh` wrote stay too.

## What is tested

The template passes `cfn-lint`. `deploy.sh` and `secrets.sh` ran against stand-ins for Docker and AWS: a first deploy, an update, going back after an unhealthy service, and a missing secret. The first deploy on AWS was on 25 December 2026, with the provider stand-in. Since 27 December the real OpenAI and Anthropic answer: see [docs/TEST_REPORT.md](../../docs/TEST_REPORT.md). Going back to the release before has not been tried on AWS.
