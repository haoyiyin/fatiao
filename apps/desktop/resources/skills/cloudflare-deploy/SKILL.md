---
name: cloudflare-deploy
description: "Put a site or Worker on the public internet through Cloudflare: zero-credential first with wrangler deploy --temporary (live URL + 60-minute claim link, no account needed), then wrangler login OAuth when the user wants it permanent or on their own account. Use for deploying a folder of HTML, hosting a page or API, getting a real public URL, updating an already deployed site, or anything mentioning Cloudflare Pages, workers.dev, wrangler, deploy, 上线, 部署, 发到网上."
triggers: ["部署", "上线", "发布网站", "deploy", "deploy website", "cloudflare", "cloudflare pages", "workers", "workers.dev", "wrangler", "临时部署", "claim deployment", "公网地址", "给别人一个链接", "把网页发到网上"]
---

# Cloudflare Deploy — zero credential first, login only when it must be permanent

Two ways to put files on Cloudflare. Pick by what the user actually asked for, and say which one you
picked and why in one short sentence.

- **Path A — temporary preview account (`wrangler deploy --temporary`)**: no Cloudflare account, no
  login, no token. Wrangler creates a throwaway account, deploys, and prints the live URL plus a
  *claim link*. Live for 60 minutes; if nobody claims it, Cloudflare deletes the account and the
  deployment. This is the right default for "let me see it" / "send me a link" / a first try.
- **Path B — the user's own account (`wrangler login`)**: one browser authorization, then
  permanent hosting, `pages.dev` URLs, custom domains, redeploys. Needed for anything that must
  survive longer than an hour or live on the user's account.

Never ask the user to create an API token by hand. That was the old way (the `instant-site` skill
still documents it as a fallback) and it is the exact wall this skill exists to remove.

**Default: Path A.** Prefer the zero-credential route every time and only move to Path B when the user
asks for something that has to outlive the hour or live on their own account — "永久", "长期", "上线到
我的域名", "放到我们账号里", "以后还要更新" — or when they are already logged in to Cloudflare.

## Step 0 — is this machine even able to deploy?

`wrangler` needs Node >= 22 and npx, plus working egress to `api.cloudflare.com` and the npm registry.

```sh
node -v && npx -v            # expect v22+ / 10+; if missing → install Node LTS first
```

- No Node / too old: tell the user plainly ("你机器上没有 Node，wrangler 装不上") and offer the
  manual path — Cloudflare dashboard → Workers & Pages → create → drag the folder in. Do not silently
  brew/apt install a runtime into their machine.
- npm registry unreachable (mainland China is the common case): retry the npx download through a
  mirror — `npm_config_registry=https://registry.npmmirror.com npx -y wrangler@latest ...` — and note
  that wrangler itself honours `HTTP_PROXY`/`HTTPS_PROXY` for API calls.
- Pin a version when reproducibility matters: `wrangler@4.140.0` was verified for everything below;
  `--temporary` requires 4.102.0 or newer.

## Path A — deploy with no account at all (verified end to end)

A folder of static files (must contain `index.html`):

```sh
npx -y wrangler@latest deploy --assets ./public --name my-site --compatibility-date 2026-09-23 --temporary
```

A Worker project (a directory that already has `wrangler.jsonc`/`wrangler.toml` and a `main`):

```sh
npx -y wrangler@latest deploy --temporary
```

What the user gets — read the real output, do not paraphrase it away:

```
Temporary account ready:
	Account: Tidal Party (created)
	Claim within: 60 minutes
	Claim URL: https://dash.cloudflare.com/claim-preview?claimToken=...
Deployed cf-temp-site triggers (0.46 sec)
  https://cf-temp-site.tidal-party.workers.dev
```

Then: hand the user the **deployed URL** and the **claim URL**, and say in plain words that the link
works right now but the account (and everything on it) disappears after 60 minutes unless they open
the claim URL and sign in — signing in there *creates* their Cloudflare account and keeps the upload.
The claim URL is a bearer credential for that throwaway account: show it to the user, never paste it
into a group chat, an issue, a commit, or a log that gets shared.

## Path B — the user's own account, permanent (only on request)

Reach for this when the user said permanent / their own domain / their own account, not as a first try.
Do one quick check first: if they are already logged in (`wrangler whoami` shows an account), skipping
Path A and deploying straight to their account is the smaller surprise.

```sh
npx -y wrangler@latest login                 # opens the browser; the user clicks Allow
npx -y wrangler@latest whoami                # confirms the account/email before deploying
```

Static site (Cloudflare Pages, `*.pages.dev`):

```sh
npx -y wrangler@latest pages project create my-site --production-branch main   # first time only
npx -y wrangler@latest pages deploy ./public --project-name my-site --branch main
```

Worker (own account):

```sh
npx -y wrangler@latest deploy                # reads wrangler.jsonc in the project dir
```

`--temporary` is refused once credentials exist. If a stale login blocks the zero-credential flow,
`wrangler logout` clears it.

## Verify before you report success

Never announce a URL you have not fetched.

```sh
curl -s -o /dev/null -w '%{http_code}\n' --max-time 25 https://<returned-url>/
curl -s --max-time 25 https://<returned-url>/ | head -20      # is it the right content?
```

200 plus recognisable content = done. Anything else: read wrangler's error, fix, redeploy, re-check.
Report the URL, whether it expires (temporary) or not, and the claim step if there is one.

## Cleanup, revocation, and what to say about credentials

- `wrangler logout` → prints `Cleared temporary preview account.` and removes the cached throwaway
  credentials from `~/.config/.wrangler/`. Do this after a temporary deploy if the user does not want
  to claim it.
- A permanent login lives in wrangler's own config (`~/.config/.wrangler/`), managed by wrangler —
  never copy a token into the project directory, a `.env`, or a file in the chat.
- The user can revoke the granted app in the Cloudflare dashboard (My Profile → Access/Authorizations)
  if they ever want to.

## Pitfalls (each one cost a real run)

- Assets-only deploy **requires** a compatibility date: without `--compatibility-date` wrangler exits
  with `A compatibility_date is required when uploading a Worker` after already creating the account.
  Pass it explicitly; do not wait to be told.
- Deploying from a directory with no config makes wrangler auto-detect a framework and *ask* — with an
  agent that hangs or gets skipped. Always pass `--name` / `--assets` / `--compatibility-date` (or run
  inside a real project) so the command is non-interactive.
- A deploy that reports "Deployed ... triggers" is not proof the site answers: fetch it. Workers take
  a second or two to propagate, so retry once before calling it broken.
- With several accounts on the login, wrangler asks which one. Avoid the prompt by exporting
  `CLOUDFLARE_ACCOUNT_ID=<id>` for the command (get ids from `wrangler whoami`).
- Do not reuse wrangler's OAuth client id for another product's login page, and do not ship the
  temporary account's token anywhere — a claim URL is the only thing meant to leave the machine.
- Publishing the user's private files is a one-way door: check the folder being uploaded has no
  secrets, `.env`, database dumps, or private keys, and say what you are about to upload.
