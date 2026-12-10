# GitHub access

## Default: your GitHub CLI sign-in

With no GitHub App configured, live mode uses the account the GitHub CLI is signed in to on the server's computer. Run `gh auth login` once as the user that runs CraftOps; there is nothing else to set up. The token is read once at startup (restart CraftOps after signing in as someone else) and is masked in everything CraftOps stores or shows.

What this means:

- **CraftOps acts as you.** Its commits, pull requests and comments are authored by your account. Commits carry your GitHub name and your GitHub no-reply address, so no private email ends up in them. If a branch rule requires an approving review, GitHub does not let you approve your own pull request, so someone else has to.
- **GitHub no longer fences it in.** Your sign-in can reach every repository you can, and push any branch you can. Only CraftOps's own rules keep it to enabled repositories, `agent/*` branches and draft pull requests. It merges nothing unless you turn on `publishing.autoMerge`, and then only its own reviewed pull requests.
- **No webhooks.** CraftOps checks GitHub on a timer instead, so changes are picked up a little later.
- CraftOps tells its own pull requests apart from ones you opened by hand by their `craftops/` branch, since both carry your login.

For a shared or unattended server, use a dedicated GitHub App instead: GitHub itself then limits what CraftOps can touch.

## Optional: a dedicated GitHub App

The app reads issues, pull requests and CI results, pushes `agent/*` branches and opens **draft** pull requests. A human reviews and merges.

Use a new app for CraftOps only. Do not reuse an app that has other duties.

## 1. Create the app

On the account that owns the repositories (for example `<owner>`): **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
|---|---|
| Name | anything unique, for example `craftops-<owner>` |
| Homepage URL | any URL you control |
| Callback URL / user authorization | leave empty; CraftOps does not sign users in |
| Webhook → Active | on |
| Webhook URL | `https://<host>/api/v1/webhooks/github` |
| Webhook secret | a long random value, for example the output of `openssl rand -hex 32` |
| SSL verification | enabled |
| Where can this app be installed? | Only on this account |

## 2. Permissions

Repository permissions, and nothing else:

| Permission | Access | Why |
|---|---|---|
| Metadata | Read | mandatory for every app |
| Contents | Read & write | clone the repository; write is needed only to push `agent/*` bot branches |
| Pull requests | Read & write | read PRs and diffs, open draft PRs |
| Issues | Read & write if review comments are enabled, otherwise Read | read issues; post the single CraftOps comment |
| Checks | Read | CI check runs |
| Commit statuses | Read | CI statuses |

Leave every other repository permission at **No access**, in particular Administration, Workflows, Actions, Secrets and Environments. Grant no organization or account permissions.

GitHub cannot limit Contents write access to a branch prefix. The `agent/*` restriction is enforced by CraftOps itself, and the branch protection in section 6 is what stops a write to `main` on the GitHub side.

## 3. Webhook events

Subscribe to exactly these:

- Issues (`issues`)
- Issue comment (`issue_comment`)
- Pull request (`pull_request`)
- Pull request review (`pull_request_review`)
- Check suite (`check_suite`)
- Check run (`check_run`)
- Status (`status`)

Installation events are delivered to every app automatically and need no subscription.

The webhook secret verifies the `X-Hub-Signature-256` header of every delivery, and the `X-GitHub-Delivery` id identifies redeliveries so they are processed once.

## 4. Private key and installation

1. On the app page, **Generate a private key**. Keep the downloaded `.pem` outside the repository and readable only by the CraftOps service user.
2. Note the **App ID** shown at the top of the app page.
3. **Install App → Only select repositories**, and pick the repositories CraftOps should work on, for example `<owner>/FigCraft`. Do not choose "All repositories".

## 5. Environment variables

| Variable | Required | Value |
|---|---|---|
| `CRAFTOPS_GITHUB_APP_ID` | yes | the App ID |
| `CRAFTOPS_GITHUB_PRIVATE_KEY` | one of the two | PEM contents; newlines may be written as `\n` |
| `CRAFTOPS_GITHUB_PRIVATE_KEY_PATH` | one of the two | path to the `.pem` file; ignored when the variable above is set |
| `CRAFTOPS_GITHUB_WEBHOOK_SECRET` | yes | the webhook secret from step 1 |
| `CRAFTOPS_GITHUB_INSTALLATION_ID` | no | pin one installation; without it the installation is looked up per repository |
| `CRAFTOPS_GITHUB_API_URL` | no | GitHub Enterprise Server API root, for example `https://<ghe-host>/api/v3` |

With none of these set, the GitHub integration is not configured. With only some of them set, loading the configuration fails with an error that names the missing variables.

## 6. Branch protection on the target repository

On `<owner>/FigCraft`, protect `main`:

- Require a pull request before merging.
- Require at least one approval, from a human. Dismiss stale approvals when new commits are pushed.
- Require status checks to pass, and list the checks that must be green.
- Do not allow bypassing these settings, and block force pushes and deletions.
- Do **not** add the CraftOps app to any bypass list or to "allow specified actors to bypass required pull requests".

### How CraftOps reads the required checks

CraftOps takes the required status checks of the pull request's base branch from both places GitHub keeps them: the classic branch protection rule and any active repository or organization ruleset. A task is reported as passing CI only when every one of them has reported and passed. A required check that has not reported yet is shown as pending.

This needs no permission beyond section 2. The classic rule is read through the branch itself (**Contents: Read**) and rulesets through the rules that apply to the branch (**Metadata: Read**). Administration access is not needed and should not be granted.

If GitHub refuses either lookup, CraftOps cannot know what is required and keeps the task waiting with the entry `required checks unknown (cannot read branch protection)`. Check that the app is installed on the repository and that the permissions above were accepted after any change to them.

## 7. What the app can never do

- **Merge on its own, unless you ask for it.** The integration never approves a pull request. It takes its own pull request out of draft once it is open and waits for CI, and nothing else. Its single merge call runs only with a merge rule turned on (`publishing.autoMerge` for CraftOps’s own pull request, `publishing.autoMergeReviewedPrs` for one it reviewed) and only at the reviewed commit; see [security.md](security.md). A test in `packages/github` fails if any other such call is added. With a GitHub App this also needs the app to be allowed to merge by your branch rules.
- **Write to someone else’s branch, unless you ask for it.** Only with `publishing.fixReviewedPrs` and `validation.runContributorCode: host` both on (with `host` alone: only to resolve a conflict with the base branch on an approved pull request, or to fix one pull request you took over in the app), and then only reviewed commits on top of the author’s, never a force push; see [security.md](security.md). A GitHub App cannot reach a fork at all, so with an app only branches inside the repository are fixed.
- **Push to protected branches.** The app is on no bypass list, so GitHub rejects the push. CraftOps also checks protection before publishing and treats a branch it cannot read as protected.
- **Change settings.** Without the Administration, Workflows and Secrets permissions GitHub refuses changes to branch protection, collaborators, repository settings, secrets and workflow files, whatever the code asks for.

Installation tokens live for one hour, are held in memory only, and reach git as an HTTP header, never inside the remote URL.
